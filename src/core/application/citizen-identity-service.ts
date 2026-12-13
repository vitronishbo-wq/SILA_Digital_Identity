/**
 * SILA GovOS — Hexagonal Application Service: Citizen Identity Lifecycle (Fase 03.B)
 *
 * - Reuses Phase 00 (DomainEvent, LoALevel), Phase 01 (evaluateAccess), and Phase 02
 *   (CivilCryptoPort, CivilActRepositoryPort, canonicalizeJson, projectCivilState).
 * - Pre-projection cryptographic verification (SHA-256 + Ed25519) for both civil acts and identity events.
 * - Idempotent CIVIL_DEATH_RECORDED consumer with cryptographic & civil-ledger verification.
 * - Fails explicitly if CitizenIdentityRepositoryPort lacks atomic state + outbox commit support.
 */

import {
  evaluateAccess,
  type AccessSubject,
  type Permission,
  type ResourceScope,
  type SessionState,
} from '../domain/access-control';
import {
  canonicalizeJson,
  extractActCanonicalBody,
  extractSignedPayloadBody,
  GENESIS_ACT_HASH,
  projectCivilState,
  type CivilActRecord,
  type CivilActRepositoryPort,
  type CivilCryptoPort,
  type ProjectedCivilState,
} from '../domain/civil-registry';
import {
  extractIdentityEventCanonicalBody,
  extractIdentitySignedPayloadBody,
  IdentityDomainError,
  isWithinRenewalWindow,
  projectIdentityState,
  resolveDocumentValidityForAge,
  validateIdentityValidityPolicy,
  type CitizenIdentityRepositoryPort,
  type CredentialInvalidationReason,
  type IdentityTransitionEvent,
  type IdentityTransitionType,
  type IdentityValidityPolicy,
  type ProjectedIdentityState,
  type RevocationReason,
} from '../domain/citizen-identity';
import type { DomainEvent, LoALevel, SignedEnvelope } from '../domain/identity';

export interface IdentityCommandAuth {
  readonly subject: AccessSubject;
  readonly session: SessionState;
  readonly purpose: string;
  readonly targetTerritory?: string;
}

export interface ProvisionIdentityCommand {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly citizenUid: string;
  readonly nuiRaw: string;
  readonly loaLevel: LoALevel;
  readonly piiPayload: Record<string, unknown>;
  readonly occurredAt?: string;
  readonly auth: IdentityCommandAuth;
}

export interface ActivateIdentityCommand {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly citizenUid: string;
  readonly subjectAgeYears: number;
  readonly loaLevel: LoALevel;
  readonly piiPayload: Record<string, unknown>;
  readonly expectedSequence: number;
  readonly occurredAt?: string;
  readonly auth: IdentityCommandAuth;
}

export interface RenewIdentityCommand {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly citizenUid: string;
  readonly subjectAgeYears: number;
  readonly loaLevel: LoALevel;
  readonly replacementReason?: CredentialInvalidationReason;
  readonly piiPayload: Record<string, unknown>;
  readonly expectedSequence: number;
  readonly occurredAt?: string;
  readonly auth: IdentityCommandAuth;
}

export interface SuspendIdentityCommand {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly citizenUid: string;
  readonly reason: string;
  readonly piiPayload: Record<string, unknown>;
  readonly expectedSequence: number;
  readonly occurredAt?: string;
  readonly auth: IdentityCommandAuth;
}

export interface LiftSuspensionCommand {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly citizenUid: string;
  readonly justification: string;
  readonly piiPayload: Record<string, unknown>;
  readonly expectedSequence: number;
  readonly occurredAt?: string;
  readonly auth: IdentityCommandAuth;
}

export interface RevokeIdentityCommand {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly citizenUid: string;
  readonly reason: RevocationReason;
  readonly piiPayload: Record<string, unknown>;
  readonly expectedSequence: number;
  readonly occurredAt?: string;
  readonly auth: IdentityCommandAuth;
}

export interface ConsumeCivilDeathEventInput {
  readonly event: DomainEvent;
  readonly signature: SignedEnvelope;
  readonly keyId: string;
  readonly actorUid: string;
  readonly occurredAt?: string;
}

export interface IdentityCommandResult {
  readonly state: ProjectedIdentityState;
  readonly transitionEvent?: IdentityTransitionEvent;
  readonly idempotentReplay: boolean;
}

export interface CitizenIdentityServiceDeps {
  readonly identityRepository: CitizenIdentityRepositoryPort;
  readonly civilActRepository: CivilActRepositoryPort;
  readonly crypto: CivilCryptoPort;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly policy: IdentityValidityPolicy;
}

interface VerifiedCivilAnchor {
  readonly projectedCivil: ProjectedCivilState;
  readonly birthActSequence: number;
  readonly birthActEntryHash: string;
  readonly civilStateAsOfSequence: number;
  readonly civilStateAsOfEntryHash: string;
  readonly vitalStatus: 'ALIVE' | 'DECEASED';
}

export class CitizenIdentityService {
  private readonly identityRepo: CitizenIdentityRepositoryPort;
  private readonly civilActRepo: CivilActRepositoryPort;
  private readonly crypto: CivilCryptoPort;
  private readonly trustedKeysById: Readonly<Record<string, string>>;
  private readonly policy: IdentityValidityPolicy;

  constructor(deps: CitizenIdentityServiceDeps) {
    if (
      typeof deps.identityRepository.commitTransitionWithOutbox !== 'function'
    ) {
      throw new IdentityDomainError(
        'ATOMIC_COMMIT_UNSUPPORTED',
        'CitizenIdentityRepositoryPort deve implementar commitTransitionWithOutbox atómico.'
      );
    }
    this.identityRepo = deps.identityRepository;
    this.civilActRepo = deps.civilActRepository;
    this.crypto = deps.crypto;
    this.trustedKeysById = deps.trustedKeysById;
    this.policy = deps.policy;
  }

  private assertAuthorized(
    auth: IdentityCommandAuth,
    resource: ResourceScope,
    permission: Permission
  ): void {
    const decision = evaluateAccess({
      subject: auth.subject,
      session: auth.session,
      resource,
      permission,
      purpose: auth.purpose,
      targetTerritory: auth.targetTerritory,
    });
    if (!decision.allowed) {
      throw new IdentityDomainError(decision.policyCode, decision.reason);
    }
  }

  private verifyWithTrustedKeys(canonicalUtf8: string, signatureB64: string): boolean {
    const pems = Object.values(this.trustedKeysById).filter(
      (pem) => typeof pem === 'string' && pem.trim().length > 0
    );
    if (pems.length === 0) return false;
    return pems.some((pem) => this.crypto.verifySignature(canonicalUtf8, signatureB64, pem));
  }

  private async verifyCivilAnchor(citizenUid: string): Promise<VerifiedCivilAnchor> {
    const acts: readonly CivilActRecord[] =
      await this.civilActRepo.listChainForSubjects([citizenUid]);

    if (acts.length === 0) {
      throw new IdentityDomainError(
        'CIVIL_LEDGER_MISSING',
        `Nenhum assento civil encontrado para ${citizenUid}.`
      );
    }

    for (const act of acts) {
      const recomputedHash = this.crypto.hashCanonical(extractActCanonicalBody(act));
      if (recomputedHash !== act.entryHash) {
        throw new IdentityDomainError(
          'CIVIL_ACT_HASH_MISMATCH',
          `Hash divergente no assento civil ${act.id}.`
        );
      }
      if (act.signature.alg !== 'Ed25519') {
        throw new IdentityDomainError(
          'CIVIL_ACT_INVALID_SIG_ALG',
          `Algoritmo inválido no assento ${act.id}.`
        );
      }
      const signedBody = extractSignedPayloadBody(act);
      if (act.signature.payloadHashSha256 !== this.crypto.hashCanonical(signedBody)) {
        throw new IdentityDomainError(
          'CIVIL_ACT_DIGEST_MISMATCH',
          `Digest assinado divergente no assento ${act.id}.`
        );
      }
      if (!this.verifyWithTrustedKeys(canonicalizeJson(signedBody), act.signature.signatureB64)) {
        throw new IdentityDomainError(
          'CIVIL_ACT_INVALID_SIGNATURE',
          `Assinatura Ed25519 inválida no assento ${act.id}.`
        );
      }
    }

    const projectedCivil = projectCivilState(acts);
    const subject = projectedCivil.subjects[citizenUid];
    if (!subject || !subject.registeredBirth) {
      throw new IdentityDomainError(
        'CIVIL_BIRTH_REQUIRED',
        `Identidade exige assento de nascimento verificado para ${citizenUid}.`
      );
    }

    const birthAct = acts.find((a) => a.actType === 'BIRTH' && a.subjectUid === citizenUid);
    if (!birthAct) {
      throw new IdentityDomainError(
        'CIVIL_BIRTH_ACT_NOT_FOUND',
        `Ato de nascimento ausente para ${citizenUid}.`
      );
    }

    const lastAct = acts[acts.length - 1];
    return {
      projectedCivil,
      birthActSequence: birthAct.sequence,
      birthActEntryHash: birthAct.entryHash,
      civilStateAsOfSequence: lastAct.sequence,
      civilStateAsOfEntryHash: lastAct.entryHash,
      vitalStatus: subject.vitalStatus,
    };
  }

  private async loadAndVerifyIdentity(
    citizenUid: string
  ): Promise<ProjectedIdentityState | null> {
    const stream = await this.identityRepo.loadIdentityStream(citizenUid);
    if (!stream) return null;

    for (const event of stream.events) {
      const recomputedHash = this.crypto.hashCanonical(
        extractIdentityEventCanonicalBody(event)
      );
      if (recomputedHash !== event.entryHash) {
        throw new IdentityDomainError(
          'IDENTITY_EVENT_HASH_MISMATCH',
          `Hash divergente no evento de identidade ${event.id}.`
        );
      }
      if (event.signature.alg !== 'Ed25519') {
        throw new IdentityDomainError(
          'IDENTITY_EVENT_INVALID_SIG_ALG',
          `Algoritmo inválido no evento ${event.id}.`
        );
      }
      const signedBody = extractIdentitySignedPayloadBody(event);
      if (event.signature.payloadHashSha256 !== this.crypto.hashCanonical(signedBody)) {
        throw new IdentityDomainError(
          'IDENTITY_EVENT_DIGEST_MISMATCH',
          `Digest assinado divergente no evento ${event.id}.`
        );
      }
      if (!this.verifyWithTrustedKeys(canonicalizeJson(signedBody), event.signature.signatureB64)) {
        throw new IdentityDomainError(
          'IDENTITY_EVENT_INVALID_SIGNATURE',
          `Assinatura Ed25519 inválida no evento ${event.id}.`
        );
      }
    }

    return projectIdentityState(stream.events, stream.baseState);
  }

  private buildSignedTransition(params: {
    readonly eventId: string;
    readonly citizenUid: string;
    readonly nuiHash: string;
    readonly transitionType: IdentityTransitionType;
    readonly occurredAt: string;
    readonly actorUid: string;
    readonly purpose: string;
    readonly loaLevel: LoALevel;
    readonly anchor: VerifiedCivilAnchor;
    readonly piiPayload: Record<string, unknown>;
    readonly policyVersion: string;
    readonly policyLegalBasis: string;
    readonly expiresAt: string | null;
    readonly lifetimeDocumentValidity: boolean;
    readonly credentialVersion?: number;
    readonly credentialInvalidationReason?: CredentialInvalidationReason;
    readonly revocationReason?: RevocationReason;
    readonly suspensionReason?: string;
    readonly sourceEventId?: string;
    readonly sequence: number;
    readonly prevHash: string;
  }): IdentityTransitionEvent {
    const aad = `SILA_IDENTITY:${params.citizenUid}:${params.transitionType}:${params.sequence}`;
    const encryptedPii = this.crypto.encryptPayload(params.piiPayload, aad);

    const body = {
      id: params.eventId,
      citizenUid: params.citizenUid,
      nuiHash: params.nuiHash,
      transitionType: params.transitionType,
      occurredAt: params.occurredAt,
      actorUid: params.actorUid,
      purpose: params.purpose,
      loaLevel: params.loaLevel,
      birthActSequence: params.anchor.birthActSequence,
      birthActEntryHash: params.anchor.birthActEntryHash,
      civilStateAsOfSequence: params.anchor.civilStateAsOfSequence,
      civilStateAsOfEntryHash: params.anchor.civilStateAsOfEntryHash,
      encryptedPii,
      policyVersion: params.policyVersion,
      policyLegalBasis: params.policyLegalBasis,
      expiresAt: params.expiresAt,
      lifetimeDocumentValidity: params.lifetimeDocumentValidity,
      ...(params.credentialVersion !== undefined
        ? { credentialVersion: params.credentialVersion }
        : {}),
      ...(params.credentialInvalidationReason !== undefined
        ? { credentialInvalidationReason: params.credentialInvalidationReason }
        : {}),
      ...(params.revocationReason !== undefined
        ? { revocationReason: params.revocationReason }
        : {}),
      ...(params.suspensionReason !== undefined
        ? { suspensionReason: params.suspensionReason }
        : {}),
      ...(params.sourceEventId !== undefined ? { sourceEventId: params.sourceEventId } : {}),
      sequence: params.sequence,
      prevHash: params.prevHash,
    };

    const entryHash = this.crypto.hashCanonical(body);
    const signature = this.crypto.signPayload({
      entryHash,
      prevHash: params.prevHash,
      sequence: params.sequence,
      citizenUid: params.citizenUid,
      nuiHash: params.nuiHash,
      transitionType: params.transitionType,
      occurredAt: params.occurredAt,
    });

    return {
      ...body,
      entryHash,
      signature,
    };
  }

  private async checkIdempotentReplay(
    idempotencyKey: string,
    citizenUid: string
  ): Promise<ProjectedIdentityState | null> {
    if (!idempotencyKey?.trim()) {
      throw new IdentityDomainError('MISSING_IDEMPOTENCY_KEY', 'idempotencyKey obrigatório.');
    }
    const existing = await this.identityRepo.findByIdempotencyKey(idempotencyKey);
    if (!existing) return null;
    if (existing.citizenUid !== citizenUid) {
      throw new IdentityDomainError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey já utilizado para outro citizenUid.'
      );
    }
    return existing;
  }

  async provisionIdentity(cmd: ProvisionIdentityCommand): Promise<IdentityCommandResult> {
    this.assertAuthorized(cmd.auth, 'CITIZEN', 'CREATE');
    const occurredAt = cmd.occurredAt ?? new Date().toISOString();
    validateIdentityValidityPolicy(this.policy, occurredAt);

    const replay = await this.checkIdempotentReplay(cmd.idempotencyKey, cmd.citizenUid);
    if (replay) return { state: replay, idempotentReplay: true };

    const anchor = await this.verifyCivilAnchor(cmd.citizenUid);
    if (anchor.vitalStatus !== 'ALIVE') {
      throw new IdentityDomainError(
        'CANNOT_PROVISION_DECEASED',
        'Não é possível aprovisionar identidade para cidadão em óbito.'
      );
    }

    const existing = await this.loadAndVerifyIdentity(cmd.citizenUid);
    if (existing) {
      throw new IdentityDomainError(
        'IDENTITY_ALREADY_EXISTS',
        `Identidade ${cmd.citizenUid} já existe.`
      );
    }

    const nuiHash = this.crypto.hashBlindIdentifier(cmd.nuiRaw, 'BI');
    const nuiCollision = await this.identityRepo.findByNuiHash(nuiHash);
    if (nuiCollision && nuiCollision.citizenUid !== cmd.citizenUid) {
      throw new IdentityDomainError('NUI_ALREADY_BOUND', 'nuiHash já associado a outro titular.');
    }

    const transitionEvent = this.buildSignedTransition({
      eventId: cmd.eventId,
      citizenUid: cmd.citizenUid,
      nuiHash,
      transitionType: 'PROVISIONED',
      occurredAt,
      actorUid: cmd.auth.subject.uid,
      purpose: cmd.auth.purpose,
      loaLevel: cmd.loaLevel,
      anchor,
      piiPayload: cmd.piiPayload,
      policyVersion: this.policy.policyVersion,
      policyLegalBasis: this.policy.legalBasis,
      expiresAt: null,
      lifetimeDocumentValidity: false,
      sequence: 1,
      prevHash: GENESIS_ACT_HASH,
    });

    const nextState = projectIdentityState([transitionEvent]);
    const outboxEvent: DomainEvent = {
      id: `EVT-${transitionEvent.id}`,
      aggregateId: cmd.citizenUid,
      aggregateType: 'IDENTITY',
      eventType: 'IDENTITY_PROVISIONED',
      payload: {
        citizenUid: cmd.citizenUid,
        nuiHash,
        sequence: transitionEvent.sequence,
        entryHash: transitionEvent.entryHash,
        birthActSequence: anchor.birthActSequence,
      },
      idempotencyKey: `IDENTITY_PROVISIONED:${cmd.idempotencyKey}`,
      occurredAt,
      status: 'pending',
    };

    await this.identityRepo.commitTransitionWithOutbox({
      event: transitionEvent,
      nextState,
      outboxEvents: [outboxEvent],
      expectedSequence: 0,
      idempotencyKey: cmd.idempotencyKey,
    });

    return { state: nextState, transitionEvent, idempotentReplay: false };
  }

  async activateIdentity(cmd: ActivateIdentityCommand): Promise<IdentityCommandResult> {
    this.assertAuthorized(cmd.auth, 'CITIZEN', 'APPROVE');
    const occurredAt = cmd.occurredAt ?? new Date().toISOString();
    const validity = resolveDocumentValidityForAge(
      this.policy,
      cmd.subjectAgeYears,
      occurredAt
    );

    const replay = await this.checkIdempotentReplay(cmd.idempotencyKey, cmd.citizenUid);
    if (replay) return { state: replay, idempotentReplay: true };

    const anchor = await this.verifyCivilAnchor(cmd.citizenUid);
    if (anchor.vitalStatus !== 'ALIVE') {
      throw new IdentityDomainError(
        'CANNOT_ACTIVATE_DECEASED',
        'Ativação bloqueada: estado vital civil é DECEASED.'
      );
    }

    const currentState = await this.loadAndVerifyIdentity(cmd.citizenUid);
    if (!currentState) {
      throw new IdentityDomainError('IDENTITY_NOT_FOUND', `Identidade ${cmd.citizenUid} ausente.`);
    }
    if (currentState.lastSequence !== cmd.expectedSequence) {
      throw new IdentityDomainError(
        'OPTIMISTIC_CONCURRENCY_CONFLICT',
        `Sequência esperada ${cmd.expectedSequence}, atual ${currentState.lastSequence}.`
      );
    }

    const transitionEvent = this.buildSignedTransition({
      eventId: cmd.eventId,
      citizenUid: cmd.citizenUid,
      nuiHash: currentState.nuiHash,
      transitionType: 'ACTIVATED',
      occurredAt,
      actorUid: cmd.auth.subject.uid,
      purpose: cmd.auth.purpose,
      loaLevel: cmd.loaLevel,
      anchor,
      piiPayload: cmd.piiPayload,
      policyVersion: validity.policyVersion,
      policyLegalBasis: validity.legalBasis,
      expiresAt: validity.expiresAtIso,
      lifetimeDocumentValidity: validity.lifetimeDocumentValidity,
      credentialVersion: 1,
      sequence: currentState.lastSequence + 1,
      prevHash: currentState.lastHash,
    });

    const nextState = projectIdentityState([transitionEvent], currentState);
    const outboxEvent: DomainEvent = {
      id: `EVT-${transitionEvent.id}`,
      aggregateId: cmd.citizenUid,
      aggregateType: 'IDENTITY',
      eventType: 'IDENTITY_ACTIVATED',
      payload: {
        citizenUid: cmd.citizenUid,
        credentialVersion: nextState.credentialVersion,
        policyVersion: validity.policyVersion,
        expiresAt: validity.expiresAtIso,
        lifetimeDocumentValidity: validity.lifetimeDocumentValidity,
        sequence: transitionEvent.sequence,
      },
      idempotencyKey: `IDENTITY_ACTIVATED:${cmd.idempotencyKey}`,
      occurredAt,
      status: 'pending',
    };

    await this.identityRepo.commitTransitionWithOutbox({
      event: transitionEvent,
      nextState,
      outboxEvents: [outboxEvent],
      expectedSequence: cmd.expectedSequence,
      idempotencyKey: cmd.idempotencyKey,
    });

    return { state: nextState, transitionEvent, idempotentReplay: false };
  }

  async renewIdentity(cmd: RenewIdentityCommand): Promise<IdentityCommandResult> {
    this.assertAuthorized(cmd.auth, 'ISSUANCE', 'CREATE');
    const occurredAt = cmd.occurredAt ?? new Date().toISOString();
    const validity = resolveDocumentValidityForAge(
      this.policy,
      cmd.subjectAgeYears,
      occurredAt
    );

    const replay = await this.checkIdempotentReplay(cmd.idempotencyKey, cmd.citizenUid);
    if (replay) return { state: replay, idempotentReplay: true };

    const anchor = await this.verifyCivilAnchor(cmd.citizenUid);
    if (anchor.vitalStatus !== 'ALIVE') {
      throw new IdentityDomainError(
        'CANNOT_RENEW_DECEASED',
        'Renovação bloqueada: estado vital civil é DECEASED.'
      );
    }

    const currentState = await this.loadAndVerifyIdentity(cmd.citizenUid);
    if (!currentState) {
      throw new IdentityDomainError('IDENTITY_NOT_FOUND', `Identidade ${cmd.citizenUid} ausente.`);
    }
    if (currentState.lastSequence !== cmd.expectedSequence) {
      throw new IdentityDomainError(
        'OPTIMISTIC_CONCURRENCY_CONFLICT',
        `Sequência esperada ${cmd.expectedSequence}, atual ${currentState.lastSequence}.`
      );
    }

    const isIncidentReplacement =
      cmd.replacementReason === 'LOST_OR_STOLEN' || cmd.replacementReason === 'COMPROMISED';

    if (
      currentState.status === 'ACTIVE' &&
      !isIncidentReplacement &&
      currentState.expiresAt !== null &&
      !isWithinRenewalWindow({
        policy: this.policy,
        expiresAt: currentState.expiresAt,
        asOfIso: occurredAt,
      })
    ) {
      throw new IdentityDomainError(
        'OUTSIDE_STATUTORY_RENEWAL_WINDOW',
        `Renovação ordinária permitida apenas nos ${this.policy.renewalWindowMonthsBeforeExpiry} meses anteriores ao termo (Lei n.º 4/09, art. 21.º).`
      );
    }

    const invalidationReason: CredentialInvalidationReason =
      cmd.replacementReason ?? 'SUPERSEDED_BY_RENEWAL';

    const transitionEvent = this.buildSignedTransition({
      eventId: cmd.eventId,
      citizenUid: cmd.citizenUid,
      nuiHash: currentState.nuiHash,
      transitionType: 'RENEWED',
      occurredAt,
      actorUid: cmd.auth.subject.uid,
      purpose: cmd.auth.purpose,
      loaLevel: cmd.loaLevel,
      anchor,
      piiPayload: cmd.piiPayload,
      policyVersion: validity.policyVersion,
      policyLegalBasis: validity.legalBasis,
      expiresAt: validity.expiresAtIso,
      lifetimeDocumentValidity: validity.lifetimeDocumentValidity,
      credentialVersion: currentState.credentialVersion + 1,
      credentialInvalidationReason: invalidationReason,
      sequence: currentState.lastSequence + 1,
      prevHash: currentState.lastHash,
    });

    const nextState = projectIdentityState([transitionEvent], currentState);
    const outboxEvent: DomainEvent = {
      id: `EVT-${transitionEvent.id}`,
      aggregateId: cmd.citizenUid,
      aggregateType: 'IDENTITY',
      eventType: 'IDENTITY_RENEWED',
      payload: {
        citizenUid: cmd.citizenUid,
        previousCredentialVersion: currentState.credentialVersion,
        newCredentialVersion: nextState.credentialVersion,
        invalidationReason,
        policyVersion: validity.policyVersion,
        expiresAt: validity.expiresAtIso,
        sequence: transitionEvent.sequence,
      },
      idempotencyKey: `IDENTITY_RENEWED:${cmd.idempotencyKey}`,
      occurredAt,
      status: 'pending',
    };

    await this.identityRepo.commitTransitionWithOutbox({
      event: transitionEvent,
      nextState,
      outboxEvents: [outboxEvent],
      expectedSequence: cmd.expectedSequence,
      idempotencyKey: cmd.idempotencyKey,
    });

    return { state: nextState, transitionEvent, idempotentReplay: false };
  }

  async suspendIdentity(cmd: SuspendIdentityCommand): Promise<IdentityCommandResult> {
    this.assertAuthorized(cmd.auth, 'CITIZEN', 'APPROVE');
    const occurredAt = cmd.occurredAt ?? new Date().toISOString();
    validateIdentityValidityPolicy(this.policy, occurredAt);

    if (!cmd.reason?.trim()) {
      throw new IdentityDomainError('MISSING_SUSPENSION_REASON', 'Motivo de suspensão obrigatório.');
    }

    const replay = await this.checkIdempotentReplay(cmd.idempotencyKey, cmd.citizenUid);
    if (replay) return { state: replay, idempotentReplay: true };

    const anchor = await this.verifyCivilAnchor(cmd.citizenUid);
    const currentState = await this.loadAndVerifyIdentity(cmd.citizenUid);
    if (!currentState) {
      throw new IdentityDomainError('IDENTITY_NOT_FOUND', `Identidade ${cmd.citizenUid} ausente.`);
    }
    if (currentState.lastSequence !== cmd.expectedSequence) {
      throw new IdentityDomainError(
        'OPTIMISTIC_CONCURRENCY_CONFLICT',
        `Sequência esperada ${cmd.expectedSequence}, atual ${currentState.lastSequence}.`
      );
    }

    const transitionEvent = this.buildSignedTransition({
      eventId: cmd.eventId,
      citizenUid: cmd.citizenUid,
      nuiHash: currentState.nuiHash,
      transitionType: 'SUSPENDED',
      occurredAt,
      actorUid: cmd.auth.subject.uid,
      purpose: cmd.auth.purpose,
      loaLevel: currentState.loaLevel,
      anchor,
      piiPayload: cmd.piiPayload,
      policyVersion: currentState.policyVersion,
      policyLegalBasis: currentState.policyLegalBasis,
      expiresAt: currentState.expiresAt,
      lifetimeDocumentValidity: currentState.lifetimeDocumentValidity,
      suspensionReason: cmd.reason,
      sequence: currentState.lastSequence + 1,
      prevHash: currentState.lastHash,
    });

    const nextState = projectIdentityState([transitionEvent], currentState);
    const outboxEvent: DomainEvent = {
      id: `EVT-${transitionEvent.id}`,
      aggregateId: cmd.citizenUid,
      aggregateType: 'IDENTITY',
      eventType: 'IDENTITY_SUSPENDED',
      payload: {
        citizenUid: cmd.citizenUid,
        reason: cmd.reason,
        sequence: transitionEvent.sequence,
      },
      idempotencyKey: `IDENTITY_SUSPENDED:${cmd.idempotencyKey}`,
      occurredAt,
      status: 'pending',
    };

    await this.identityRepo.commitTransitionWithOutbox({
      event: transitionEvent,
      nextState,
      outboxEvents: [outboxEvent],
      expectedSequence: cmd.expectedSequence,
      idempotencyKey: cmd.idempotencyKey,
    });

    return { state: nextState, transitionEvent, idempotentReplay: false };
  }

  async liftSuspension(cmd: LiftSuspensionCommand): Promise<IdentityCommandResult> {
    this.assertAuthorized(cmd.auth, 'CITIZEN', 'APPROVE');
    const occurredAt = cmd.occurredAt ?? new Date().toISOString();
    validateIdentityValidityPolicy(this.policy, occurredAt);

    if (!cmd.justification?.trim()) {
      throw new IdentityDomainError(
        'MISSING_SUSPENSION_LIFT_JUSTIFICATION',
        'Justificação auditável obrigatória para levantar suspensão.'
      );
    }

    const replay = await this.checkIdempotentReplay(cmd.idempotencyKey, cmd.citizenUid);
    if (replay) return { state: replay, idempotentReplay: true };

    const anchor = await this.verifyCivilAnchor(cmd.citizenUid);
    if (anchor.vitalStatus !== 'ALIVE') {
      throw new IdentityDomainError(
        'CANNOT_UNSUSPEND_DECEASED',
        'Levantamento bloqueado: estado vital civil é DECEASED.'
      );
    }

    const currentState = await this.loadAndVerifyIdentity(cmd.citizenUid);
    if (!currentState) {
      throw new IdentityDomainError('IDENTITY_NOT_FOUND', `Identidade ${cmd.citizenUid} ausente.`);
    }
    if (currentState.lastSequence !== cmd.expectedSequence) {
      throw new IdentityDomainError(
        'OPTIMISTIC_CONCURRENCY_CONFLICT',
        `Sequência esperada ${cmd.expectedSequence}, atual ${currentState.lastSequence}.`
      );
    }

    const transitionEvent = this.buildSignedTransition({
      eventId: cmd.eventId,
      citizenUid: cmd.citizenUid,
      nuiHash: currentState.nuiHash,
      transitionType: 'SUSPENSION_LIFTED',
      occurredAt,
      actorUid: cmd.auth.subject.uid,
      purpose: cmd.auth.purpose,
      loaLevel: currentState.loaLevel,
      anchor,
      piiPayload: cmd.piiPayload,
      policyVersion: currentState.policyVersion,
      policyLegalBasis: currentState.policyLegalBasis,
      expiresAt: currentState.expiresAt,
      lifetimeDocumentValidity: currentState.lifetimeDocumentValidity,
      suspensionReason: cmd.justification,
      sequence: currentState.lastSequence + 1,
      prevHash: currentState.lastHash,
    });

    const nextState = projectIdentityState([transitionEvent], currentState);
    const outboxEvent: DomainEvent = {
      id: `EVT-${transitionEvent.id}`,
      aggregateId: cmd.citizenUid,
      aggregateType: 'IDENTITY',
      eventType: 'IDENTITY_SUSPENSION_LIFTED',
      payload: {
        citizenUid: cmd.citizenUid,
        resultingStatus: nextState.status,
        sequence: transitionEvent.sequence,
      },
      idempotencyKey: `IDENTITY_SUSPENSION_LIFTED:${cmd.idempotencyKey}`,
      occurredAt,
      status: 'pending',
    };

    await this.identityRepo.commitTransitionWithOutbox({
      event: transitionEvent,
      nextState,
      outboxEvents: [outboxEvent],
      expectedSequence: cmd.expectedSequence,
      idempotencyKey: cmd.idempotencyKey,
    });

    return { state: nextState, transitionEvent, idempotentReplay: false };
  }

  async revokeIdentity(cmd: RevokeIdentityCommand): Promise<IdentityCommandResult> {
    this.assertAuthorized(cmd.auth, 'CITIZEN', 'APPROVE');
    const occurredAt = cmd.occurredAt ?? new Date().toISOString();
    validateIdentityValidityPolicy(this.policy, occurredAt);

    const replay = await this.checkIdempotentReplay(cmd.idempotencyKey, cmd.citizenUid);
    if (replay) return { state: replay, idempotentReplay: true };

    const anchor = await this.verifyCivilAnchor(cmd.citizenUid);
    const currentState = await this.loadAndVerifyIdentity(cmd.citizenUid);
    if (!currentState) {
      throw new IdentityDomainError('IDENTITY_NOT_FOUND', `Identidade ${cmd.citizenUid} ausente.`);
    }
    if (currentState.lastSequence !== cmd.expectedSequence) {
      throw new IdentityDomainError(
        'OPTIMISTIC_CONCURRENCY_CONFLICT',
        `Sequência esperada ${cmd.expectedSequence}, atual ${currentState.lastSequence}.`
      );
    }

    const transitionEvent = this.buildSignedTransition({
      eventId: cmd.eventId,
      citizenUid: cmd.citizenUid,
      nuiHash: currentState.nuiHash,
      transitionType: 'REVOKED',
      occurredAt,
      actorUid: cmd.auth.subject.uid,
      purpose: cmd.auth.purpose,
      loaLevel: currentState.loaLevel,
      anchor,
      piiPayload: cmd.piiPayload,
      policyVersion: currentState.policyVersion,
      policyLegalBasis: currentState.policyLegalBasis,
      expiresAt: currentState.expiresAt,
      lifetimeDocumentValidity: currentState.lifetimeDocumentValidity,
      revocationReason: cmd.reason,
      sequence: currentState.lastSequence + 1,
      prevHash: currentState.lastHash,
    });

    const nextState = projectIdentityState([transitionEvent], currentState);
    const outboxEvent: DomainEvent = {
      id: `EVT-${transitionEvent.id}`,
      aggregateId: cmd.citizenUid,
      aggregateType: 'IDENTITY',
      eventType: 'IDENTITY_REVOKED',
      payload: {
        citizenUid: cmd.citizenUid,
        reason: cmd.reason,
        sequence: transitionEvent.sequence,
        entryHash: transitionEvent.entryHash,
      },
      idempotencyKey: `IDENTITY_REVOKED:${cmd.idempotencyKey}`,
      occurredAt,
      status: 'pending',
    };

    await this.identityRepo.commitTransitionWithOutbox({
      event: transitionEvent,
      nextState,
      outboxEvents: [outboxEvent],
      expectedSequence: cmd.expectedSequence,
      idempotencyKey: cmd.idempotencyKey,
    });

    return { state: nextState, transitionEvent, idempotentReplay: false };
  }

  /**
   * Idempotent consumer for CIVIL_DEATH_RECORDED.
   * Verifies event Ed25519 signature, cross-checks verified civil ledger DECEASED state,
   * deduplicates by event.id, and atomically commits REVOKED (CIVIL_DEATH) + outbox.
   */
  async onCivilRegistryEvent(input: ConsumeCivilDeathEventInput): Promise<IdentityCommandResult> {
    const { event, signature, keyId } = input;
    if (event.eventType !== 'CIVIL_DEATH_RECORDED') {
      throw new IdentityDomainError(
        'UNSUPPORTED_CIVIL_EVENT',
        `Evento civil não suportado neste consumidor: ${event.eventType}.`
      );
    }

    const publicKeyPem = this.trustedKeysById[keyId];
    if (!publicKeyPem?.trim()) {
      throw new IdentityDomainError(
        'UNKNOWN_EVENT_SIGNING_KEY',
        `keyId ${keyId} ausente de trustedKeysById.`
      );
    }

    const expectedHash = this.crypto.hashCanonical(event);
    if (signature.alg !== 'Ed25519' || signature.payloadHashSha256 !== expectedHash) {
      throw new IdentityDomainError(
        'EVENT_DIGEST_MISMATCH',
        'Digest criptográfico do evento CIVIL_DEATH_RECORDED inválido.'
      );
    }

    const validSig = this.crypto.verifySignature(
      canonicalizeJson(event),
      signature.signatureB64,
      publicKeyPem
    );
    if (!validSig) {
      throw new IdentityDomainError(
        'EVENT_SIGNATURE_INVALID',
        'Assinatura Ed25519 do evento CIVIL_DEATH_RECORDED inválida.'
      );
    }

    const citizenUid = event.aggregateId;
    const occurredAt = input.occurredAt ?? new Date().toISOString();
    validateIdentityValidityPolicy(this.policy, occurredAt);

    const anchor = await this.verifyCivilAnchor(citizenUid);
    if (anchor.vitalStatus !== 'DECEASED') {
      throw new IdentityDomainError(
        'CIVIL_DEATH_NOT_CONFIRMED_IN_LEDGER',
        'Livro civil verificado não confirma estado DECEASED para revogação.'
      );
    }

    const currentState = await this.loadAndVerifyIdentity(citizenUid);
    if (!currentState) {
      throw new IdentityDomainError(
        'IDENTITY_NOT_FOUND_FOR_DEATH_EVENT',
        `Identidade ${citizenUid} não encontrada.`
      );
    }

    if (
      currentState.processedEventIds.includes(event.id) ||
      currentState.status === 'REVOKED'
    ) {
      return { state: currentState, idempotentReplay: true };
    }

    const idempotencyKey = `CIVIL_DEATH_CONSUMER:${event.id}`;
    const replay = await this.checkIdempotentReplay(idempotencyKey, citizenUid);
    if (replay) return { state: replay, idempotentReplay: true };

    const transitionEvent = this.buildSignedTransition({
      eventId: `ID-REV-${event.id}`,
      citizenUid,
      nuiHash: currentState.nuiHash,
      transitionType: 'REVOKED',
      occurredAt,
      actorUid: input.actorUid,
      purpose: 'REVOGACAO_AUTOMATICA_POR_OBITO_CIVIL',
      loaLevel: currentState.loaLevel,
      anchor,
      piiPayload: {
        revocationBasis: 'CIVIL_DEATH_RECORDED',
        sourceEventId: event.id,
        civilActSequence: anchor.civilStateAsOfSequence,
      },
      policyVersion: currentState.policyVersion,
      policyLegalBasis: currentState.policyLegalBasis,
      expiresAt: currentState.expiresAt,
      lifetimeDocumentValidity: currentState.lifetimeDocumentValidity,
      revocationReason: 'CIVIL_DEATH',
      sourceEventId: event.id,
      sequence: currentState.lastSequence + 1,
      prevHash: currentState.lastHash,
    });

    const nextState = projectIdentityState([transitionEvent], currentState);
    const outboxEvent: DomainEvent = {
      id: `EVT-${transitionEvent.id}`,
      aggregateId: citizenUid,
      aggregateType: 'IDENTITY',
      eventType: 'IDENTITY_REVOKED_BY_CIVIL_DEATH',
      payload: {
        citizenUid,
        sourceCivilEventId: event.id,
        revocationReason: 'CIVIL_DEATH',
        sequence: transitionEvent.sequence,
        entryHash: transitionEvent.entryHash,
      },
      idempotencyKey: `IDENTITY_REVOKED_BY_CIVIL_DEATH:${event.id}`,
      occurredAt,
      status: 'pending',
    };

    await this.identityRepo.commitTransitionWithOutbox({
      event: transitionEvent,
      nextState,
      outboxEvents: [outboxEvent],
      expectedSequence: currentState.lastSequence,
      idempotencyKey,
    });

    return { state: nextState, transitionEvent, idempotentReplay: false };
  }
}
