import {
  evaluateAccess,
  type AccessSubject,
  type Permission,
  type SessionState,
} from '../domain/access-control';
import {
  canonicalizeJson,
  CivilDomainError,
  evaluateStatutoryTimeliness,
  extractActCanonicalBody,
  extractSignedPayloadBody,
  GENESIS_ACT_HASH,
  projectCivilState,
  type AnnotationKind,
  type CivilActRecord,
  type CivilActRepositoryPort,
  type CivilActType,
  type CivilCryptoPort,
  type FiliationKind,
  type ProjectedCivilState,
  type StatutoryTimelinessResult,
} from '../domain/civil-registry';
import type { BlindIdentifierNamespace, DomainEvent } from '../domain/identity';

export interface CivilCommandAuth {
  readonly subject: AccessSubject;
  readonly session: SessionState;
  readonly purpose: string;
  readonly targetTerritory?: string;
}

export interface BlindIdentifierInput {
  readonly namespace: BlindIdentifierNamespace;
  readonly value: string;
}

export interface RegisterBirthCommand {
  readonly actId: string;
  readonly subjectUid: string;
  readonly factDate: string;
  readonly recordedAt?: string;
  readonly approvalDate?: string;
  readonly isExempt?: boolean;
  readonly piiPayload: Record<string, unknown>;
  readonly identifiers: readonly BlindIdentifierInput[];
  readonly expectedSequence: number;
  readonly auth: CivilCommandAuth;
}

export interface RecordFiliationCommand {
  readonly actId: string;
  readonly subjectUid: string;
  readonly parentUid: string;
  readonly filiationKind: FiliationKind;
  readonly factDate: string;
  readonly recordedAt?: string;
  readonly isExempt?: boolean;
  readonly piiPayload: Record<string, unknown>;
  readonly identifiers: readonly BlindIdentifierInput[];
  readonly expectedSequence: number;
  readonly auth: CivilCommandAuth;
}

export interface RegisterMarriageCommand {
  readonly actId: string;
  readonly spouseAUid: string;
  readonly spouseBUid: string;
  readonly factDate: string;
  readonly recordedAt?: string;
  readonly isExempt?: boolean;
  readonly piiPayload: Record<string, unknown>;
  readonly identifiers: readonly BlindIdentifierInput[];
  readonly expectedSequence: number;
  readonly auth: CivilCommandAuth;
}

export interface RegisterDeathCommand {
  readonly actId: string;
  readonly subjectUid: string;
  readonly factDate: string;
  readonly recordedAt?: string;
  readonly subjectAgeYears?: number;
  readonly isExempt?: boolean;
  readonly piiPayload: Record<string, unknown>;
  readonly identifiers: readonly BlindIdentifierInput[];
  readonly expectedSequence: number;
  readonly auth: CivilCommandAuth;
}

export interface AppendAnnotationCommand {
  readonly actId: string;
  readonly subjectUid: string;
  readonly targetActId: string;
  readonly annotationKind: AnnotationKind;
  readonly factDate: string;
  readonly recordedAt?: string;
  readonly isExempt?: boolean;
  readonly piiPayload: Record<string, unknown>;
  readonly identifiers: readonly BlindIdentifierInput[];
  readonly expectedSequence: number;
  readonly auth: CivilCommandAuth;
}

export interface CivilCommandResult {
  readonly act: CivilActRecord;
  readonly state: ProjectedCivilState;
  readonly timeliness: StatutoryTimelinessResult;
}

export interface CivilRegistryServiceDeps {
  readonly repository: CivilActRepositoryPort;
  readonly crypto: CivilCryptoPort;
  readonly publicKeyPem?: string;
}

export class CivilRegistryService {
  private readonly repository: CivilActRepositoryPort;
  private readonly crypto: CivilCryptoPort;
  private readonly publicKeyPem?: string;

  constructor(deps: CivilRegistryServiceDeps) {
    this.repository = deps.repository;
    this.crypto = deps.crypto;
    this.publicKeyPem = deps.publicKeyPem;
  }

  private assertAuthorized(auth: CivilCommandAuth, permission: Permission): void {
    const decision = evaluateAccess({
      subject: auth.subject,
      session: auth.session,
      resource: 'CITIZEN',
      permission,
      purpose: auth.purpose,
      targetTerritory: auth.targetTerritory,
    });
    if (!decision.allowed) {
      throw new CivilDomainError(decision.policyCode, decision.reason);
    }
  }

  private verifyActsAndProject(acts: readonly CivilActRecord[]): ProjectedCivilState {
    for (const act of acts) {
      const canonicalBody = extractActCanonicalBody(act);
      const recomputedHash = this.crypto.hashCanonical(canonicalBody);
      if (recomputedHash !== act.entryHash) {
        throw new CivilDomainError(
          'INTEGRITY_HASH_MISMATCH',
          `Hash canónico divergente no ato ${act.id} (sequência ${act.sequence}).`
        );
      }

      if (act.signature.alg !== 'Ed25519') {
        throw new CivilDomainError(
          'INVALID_SIGNATURE_ALG',
          `Algoritmo de assinatura inválido no ato ${act.id}.`
        );
      }

      const signedBody = extractSignedPayloadBody(act);
      const expectedPayloadHash = this.crypto.hashCanonical(signedBody);
      if (act.signature.payloadHashSha256 !== expectedPayloadHash) {
        throw new CivilDomainError(
          'SIGNATURE_PAYLOAD_MISMATCH',
          `Digest assinado divergente no ato ${act.id}.`
        );
      }

      const verified = this.crypto.verifySignature(
        canonicalizeJson(signedBody),
        act.signature.signatureB64,
        this.publicKeyPem
      );
      if (!verified) {
        throw new CivilDomainError(
          'INVALID_ED25519_SIGNATURE',
          `Assinatura Ed25519 inválida no ato ${act.id}.`
        );
      }
    }

    return projectCivilState(acts);
  }

  private buildSignedAct(params: {
    readonly actId: string;
    readonly actType: CivilActType;
    readonly subjectUid: string;
    readonly relatedSubjectUids: readonly string[];
    readonly filiationKind?: FiliationKind;
    readonly annotationKind?: AnnotationKind;
    readonly targetActId?: string;
    readonly factDate: string;
    readonly recordedAt: string;
    readonly approvalDate?: string;
    readonly timeliness: StatutoryTimelinessResult;
    readonly piiPayload: Record<string, unknown>;
    readonly identifiers: readonly BlindIdentifierInput[];
    readonly currentState: ProjectedCivilState;
    readonly expectedSequence: number;
  }): CivilActRecord {
    if (params.currentState.lastSequence !== params.expectedSequence) {
      throw new CivilDomainError(
        'OPTIMISTIC_CONCURRENCY_CONFLICT',
        `Sequência esperada ${params.expectedSequence}, atual ${params.currentState.lastSequence}.`
      );
    }

    const sequence = params.currentState.lastSequence + 1;
    const prevHash =
      params.currentState.lastSequence === 0 ? GENESIS_ACT_HASH : params.currentState.lastHash;

    const aad = `SILA_CIVIL:${params.actType}:${params.subjectUid}:${sequence}`;
    const encryptedPayload = this.crypto.encryptPayload(params.piiPayload, aad);
    const blindIndexHashes = params.identifiers.map((item) =>
      this.crypto.hashBlindIdentifier(item.value, item.namespace)
    );

    const body = {
      id: params.actId,
      actType: params.actType,
      subjectUid: params.subjectUid,
      relatedSubjectUids: params.relatedSubjectUids,
      ...(params.filiationKind !== undefined ? { filiationKind: params.filiationKind } : {}),
      ...(params.annotationKind !== undefined ? { annotationKind: params.annotationKind } : {}),
      ...(params.targetActId !== undefined ? { targetActId: params.targetActId } : {}),
      factDate: params.factDate,
      recordedAt: params.recordedAt,
      ...(params.approvalDate !== undefined ? { approvalDate: params.approvalDate } : {}),
      timeliness: params.timeliness,
      encryptedPayload,
      blindIndexHashes,
      sequence,
      prevHash,
    };

    const entryHash = this.crypto.hashCanonical(body);
    const signature = this.crypto.signPayload({
      entryHash,
      prevHash,
      sequence,
      subjectUid: params.subjectUid,
      actType: params.actType,
      factDate: params.factDate,
      recordedAt: params.recordedAt,
    });

    return {
      ...body,
      entryHash,
      signature,
    };
  }

  async registerBirth(cmd: RegisterBirthCommand): Promise<CivilCommandResult> {
    this.assertAuthorized(cmd.auth, 'CREATE');

    const recordedAt = cmd.recordedAt ?? new Date().toISOString();
    const existingActs = await this.repository.listChainForSubjects([cmd.subjectUid]);
    const currentState = this.verifyActsAndProject(existingActs);

    const timeliness = evaluateStatutoryTimeliness({
      actType: 'BIRTH',
      factDate: cmd.factDate,
      recordedAt,
      approvalDate: cmd.approvalDate,
      isExempt: cmd.isExempt,
    });

    const act = this.buildSignedAct({
      actId: cmd.actId,
      actType: 'BIRTH',
      subjectUid: cmd.subjectUid,
      relatedSubjectUids: [],
      factDate: cmd.factDate,
      recordedAt,
      approvalDate: cmd.approvalDate,
      timeliness,
      piiPayload: cmd.piiPayload,
      identifiers: cmd.identifiers,
      currentState,
      expectedSequence: cmd.expectedSequence,
    });

    const nextState = projectCivilState([...existingActs, act]);

    const outboxEvent: DomainEvent = {
      id: `EVT-${act.id}`,
      aggregateId: cmd.subjectUid,
      aggregateType: 'IDENTITY',
      eventType: 'CIVIL_BIRTH_REGISTERED',
      payload: {
        actId: act.id,
        subjectUid: cmd.subjectUid,
        sequence: act.sequence,
        entryHash: act.entryHash,
        withinStatutoryWindow: timeliness.withinStatutoryWindow,
        feeEligibility: timeliness.feeEligibility,
      },
      idempotencyKey: `CIVIL_BIRTH_REGISTERED:${act.id}`,
      occurredAt: recordedAt,
      status: 'pending',
    };

    await this.repository.appendActWithOutbox({
      act,
      outboxEvents: [outboxEvent],
      expectedSequence: cmd.expectedSequence,
    });

    return { act, state: nextState, timeliness };
  }

  async recordFiliation(cmd: RecordFiliationCommand): Promise<CivilCommandResult> {
    this.assertAuthorized(cmd.auth, 'UPDATE');

    const recordedAt = cmd.recordedAt ?? new Date().toISOString();
    const existingActs = await this.repository.listChainForSubjects([
      cmd.subjectUid,
      cmd.parentUid,
    ]);
    const currentState = this.verifyActsAndProject(existingActs);

    const timeliness = evaluateStatutoryTimeliness({
      actType: 'FILIATION',
      factDate: cmd.factDate,
      recordedAt,
      isExempt: cmd.isExempt,
    });

    const act = this.buildSignedAct({
      actId: cmd.actId,
      actType: 'FILIATION',
      subjectUid: cmd.subjectUid,
      relatedSubjectUids: [cmd.parentUid],
      filiationKind: cmd.filiationKind,
      factDate: cmd.factDate,
      recordedAt,
      timeliness,
      piiPayload: cmd.piiPayload,
      identifiers: cmd.identifiers,
      currentState,
      expectedSequence: cmd.expectedSequence,
    });

    const nextState = projectCivilState([...existingActs, act]);

    const outboxEvent: DomainEvent = {
      id: `EVT-${act.id}`,
      aggregateId: cmd.subjectUid,
      aggregateType: 'IDENTITY',
      eventType: 'CIVIL_FILIATION_RECORDED',
      payload: {
        actId: act.id,
        subjectUid: cmd.subjectUid,
        parentUid: cmd.parentUid,
        filiationKind: cmd.filiationKind,
        sequence: act.sequence,
        entryHash: act.entryHash,
      },
      idempotencyKey: `CIVIL_FILIATION_RECORDED:${act.id}`,
      occurredAt: recordedAt,
      status: 'pending',
    };

    await this.repository.appendActWithOutbox({
      act,
      outboxEvents: [outboxEvent],
      expectedSequence: cmd.expectedSequence,
    });

    return { act, state: nextState, timeliness };
  }

  async registerMarriage(cmd: RegisterMarriageCommand): Promise<CivilCommandResult> {
    this.assertAuthorized(cmd.auth, 'CREATE');

    const recordedAt = cmd.recordedAt ?? new Date().toISOString();
    const existingActs = await this.repository.listChainForSubjects([
      cmd.spouseAUid,
      cmd.spouseBUid,
    ]);
    const currentState = this.verifyActsAndProject(existingActs);

    const timeliness = evaluateStatutoryTimeliness({
      actType: 'MARRIAGE',
      factDate: cmd.factDate,
      recordedAt,
      isExempt: cmd.isExempt,
    });

    const act = this.buildSignedAct({
      actId: cmd.actId,
      actType: 'MARRIAGE',
      subjectUid: cmd.spouseAUid,
      relatedSubjectUids: [cmd.spouseBUid],
      factDate: cmd.factDate,
      recordedAt,
      timeliness,
      piiPayload: cmd.piiPayload,
      identifiers: cmd.identifiers,
      currentState,
      expectedSequence: cmd.expectedSequence,
    });

    const nextState = projectCivilState([...existingActs, act]);

    const outboxEvent: DomainEvent = {
      id: `EVT-${act.id}`,
      aggregateId: cmd.spouseAUid,
      aggregateType: 'IDENTITY',
      eventType: 'CIVIL_MARRIAGE_REGISTERED',
      payload: {
        actId: act.id,
        spouseAUid: cmd.spouseAUid,
        spouseBUid: cmd.spouseBUid,
        effectiveFrom: cmd.factDate,
        sequence: act.sequence,
        entryHash: act.entryHash,
      },
      idempotencyKey: `CIVIL_MARRIAGE_REGISTERED:${act.id}`,
      occurredAt: recordedAt,
      status: 'pending',
    };

    await this.repository.appendActWithOutbox({
      act,
      outboxEvents: [outboxEvent],
      expectedSequence: cmd.expectedSequence,
    });

    return { act, state: nextState, timeliness };
  }

  async registerDeath(cmd: RegisterDeathCommand): Promise<CivilCommandResult> {
    this.assertAuthorized(cmd.auth, 'APPROVE');

    const recordedAt = cmd.recordedAt ?? new Date().toISOString();
    const existingActs = await this.repository.listChainForSubjects([cmd.subjectUid]);
    const currentState = this.verifyActsAndProject(existingActs);

    const timeliness = evaluateStatutoryTimeliness({
      actType: 'DEATH',
      factDate: cmd.factDate,
      recordedAt,
      subjectAgeYears: cmd.subjectAgeYears,
      isExempt: cmd.isExempt,
    });

    const act = this.buildSignedAct({
      actId: cmd.actId,
      actType: 'DEATH',
      subjectUid: cmd.subjectUid,
      relatedSubjectUids: [],
      factDate: cmd.factDate,
      recordedAt,
      timeliness,
      piiPayload: cmd.piiPayload,
      identifiers: cmd.identifiers,
      currentState,
      expectedSequence: cmd.expectedSequence,
    });

    const nextState = projectCivilState([...existingActs, act]);

    const deathEvent: DomainEvent = {
      id: `EVT-${act.id}`,
      aggregateId: cmd.subjectUid,
      aggregateType: 'IDENTITY',
      eventType: 'CIVIL_DEATH_RECORDED',
      payload: {
        actId: act.id,
        subjectUid: cmd.subjectUid,
        factDate: cmd.factDate,
        recordedAt,
        sequence: act.sequence,
        entryHash: act.entryHash,
        blindIndexHashes: act.blindIndexHashes,
        withinStatutoryWindow: timeliness.withinStatutoryWindow,
        feeEligibility: timeliness.feeEligibility,
      },
      idempotencyKey: `CIVIL_DEATH_RECORDED:${act.id}`,
      occurredAt: recordedAt,
      status: 'pending',
    };

    await this.repository.appendActWithOutbox({
      act,
      outboxEvents: [deathEvent],
      expectedSequence: cmd.expectedSequence,
    });

    return { act, state: nextState, timeliness };
  }

  async appendAnnotation(cmd: AppendAnnotationCommand): Promise<CivilCommandResult> {
    this.assertAuthorized(cmd.auth, 'UPDATE');

    const recordedAt = cmd.recordedAt ?? new Date().toISOString();
    const existingActs = await this.repository.listChainForSubjects([cmd.subjectUid]);
    const currentState = this.verifyActsAndProject(existingActs);

    const timeliness = evaluateStatutoryTimeliness({
      actType: 'ANNOTATION',
      factDate: cmd.factDate,
      recordedAt,
      isExempt: cmd.isExempt,
    });

    const act = this.buildSignedAct({
      actId: cmd.actId,
      actType: 'ANNOTATION',
      subjectUid: cmd.subjectUid,
      relatedSubjectUids: [],
      annotationKind: cmd.annotationKind,
      targetActId: cmd.targetActId,
      factDate: cmd.factDate,
      recordedAt,
      timeliness,
      piiPayload: cmd.piiPayload,
      identifiers: cmd.identifiers,
      currentState,
      expectedSequence: cmd.expectedSequence,
    });

    const nextState = projectCivilState([...existingActs, act]);

    const outboxEvent: DomainEvent = {
      id: `EVT-${act.id}`,
      aggregateId: cmd.subjectUid,
      aggregateType: 'IDENTITY',
      eventType: 'CIVIL_ANNOTATION_APPENDED',
      payload: {
        actId: act.id,
        subjectUid: cmd.subjectUid,
        targetActId: cmd.targetActId,
        annotationKind: cmd.annotationKind,
        sequence: act.sequence,
        entryHash: act.entryHash,
      },
      idempotencyKey: `CIVIL_ANNOTATION_APPENDED:${act.id}`,
      occurredAt: recordedAt,
      status: 'pending',
    };

    await this.repository.appendActWithOutbox({
      act,
      outboxEvents: [outboxEvent],
      expectedSequence: cmd.expectedSequence,
    });

    return { act, state: nextState, timeliness };
  }
}
