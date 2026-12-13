/**
 * SILA GovOS — Hexagonal Domain Core: Citizen Identity Lifecycle (Fase 03.A)
 * Zero imports of Firebase, HTTP, or node:crypto.
 *
 * Legal & Standards Baseline:
 * - Lei n.º 4/09 (alterada pela Lei n.º 3/21), arts. 18.º e 21.º: parameterized & versioned validity policy,
 *   disjoint age brackets (20 / 55 years), 6-month pre-expiry renewal window, immutable historical policy snapshots.
 * - Nova Lei da Identificação Civil e Criminal (novembro de 2026): modeled strictly as PENDING_PUBLICATION;
 *   expired-BI exceptions and fee exemptions remain disabled by default until confirmed in Diário da República.
 * - Lei n.º 22/11: encrypted PII (AES-256-GCM) and HMAC-SHA256 blind index (nuiHash).
 */

import type {
  DomainEvent,
  EncryptedEnvelope,
  LoALevel,
  SignedEnvelope,
} from './identity';
import { GENESIS_ACT_HASH } from './civil-registry';

export type IdentityLifecycleStatus =
  | 'PENDING_ISSUANCE'
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'EXPIRED'
  | 'REVOKED';

export type RevocationReason = 'CIVIL_DEATH' | 'CONFIRMED_FRAUD' | 'JUDICIAL_ORDER';

export type CredentialInvalidationReason =
  | 'SUPERSEDED_BY_RENEWAL'
  | 'LOST_OR_STOLEN'
  | 'COMPROMISED';

export type PolicyApprovalStatus = 'IN_FORCE' | 'PENDING_PUBLICATION' | 'SUPERSEDED';

export interface AgeValidityBracket {
  readonly bracketId: string;
  readonly minAgeYearsInclusive: number;
  readonly maxAgeYearsExclusive: number | null;
  readonly validityYears: number | null;
  readonly lifetimeDocumentValidity: boolean;
}

export interface PendingLegislativeRegimeConfig {
  readonly regimeCode: 'LEI_IDENTIFICACAO_CIVIL_CRIMINAL_2026_11';
  readonly approvalStatus: PolicyApprovalStatus;
  readonly officialGazetteRef: string | null;
  readonly effectiveFrom: string | null;
  readonly allowExpiredBiExceptions: boolean;
  readonly allowFeeExemptions: boolean;
}

export interface IdentityValidityPolicy {
  readonly policyVersion: string;
  readonly legalBasis: string;
  readonly effectiveFrom: string;
  readonly effectiveUntil: string | null;
  readonly approvalStatus: PolicyApprovalStatus;
  readonly renewalWindowMonthsBeforeExpiry: number;
  readonly ageBrackets: readonly AgeValidityBracket[];
  readonly pending2026Regime: PendingLegislativeRegimeConfig;
}

export interface CredentialRecord {
  readonly credentialVersion: number;
  readonly status: 'ACTIVE' | 'INVALIDATED';
  readonly invalidationReason?: CredentialInvalidationReason;
  readonly issuedAt: string;
  readonly expiresAt: string | null;
  readonly invalidatedAt?: string;
  readonly policyVersion: string;
}

export type IdentityTransitionType =
  | 'PROVISIONED'
  | 'ACTIVATED'
  | 'RENEWED'
  | 'SUSPENDED'
  | 'SUSPENSION_LIFTED'
  | 'EXPIRED'
  | 'REVOKED';

export interface IdentityTransitionCanonicalBody {
  readonly id: string;
  readonly citizenUid: string;
  readonly nuiHash: string;
  readonly transitionType: IdentityTransitionType;
  readonly occurredAt: string;
  readonly actorUid: string;
  readonly purpose: string;
  readonly loaLevel: LoALevel;
  readonly birthActSequence: number;
  readonly birthActEntryHash: string;
  readonly civilStateAsOfSequence: number;
  readonly civilStateAsOfEntryHash: string;
  readonly encryptedPii: EncryptedEnvelope;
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
}

export interface IdentityTransitionEvent extends IdentityTransitionCanonicalBody {
  readonly entryHash: string;
  readonly signature: SignedEnvelope;
}

export interface ProjectedIdentityState {
  readonly citizenUid: string;
  readonly nuiHash: string;
  readonly status: IdentityLifecycleStatus;
  readonly loaLevel: LoALevel;
  readonly birthActSequence: number;
  readonly birthActEntryHash: string;
  readonly civilStateAsOfSequence: number;
  readonly civilStateAsOfEntryHash: string;
  readonly credentialVersion: number;
  readonly credentials: readonly CredentialRecord[];
  readonly policyVersion: string;
  readonly policyLegalBasis: string;
  readonly expiresAt: string | null;
  readonly lifetimeDocumentValidity: boolean;
  readonly revocationReason?: RevocationReason;
  readonly revokedAt?: string;
  readonly suspensionReason?: string;
  readonly lastSequence: number;
  readonly lastHash: string;
  readonly processedEventIds: readonly string[];
  readonly canAuthenticate: boolean;
  readonly canIssueValidCredential: boolean;
}

export interface ResolvedDocumentValidity {
  readonly policyVersion: string;
  readonly legalBasis: string;
  readonly bracketId: string;
  readonly validityYears: number | null;
  readonly lifetimeDocumentValidity: boolean;
  readonly expiresAtIso: string | null;
  readonly renewalOpensAtIso: string | null;
}

export interface CitizenIdentityRepositoryPort {
  loadIdentityStream(citizenUid: string): Promise<{
    readonly baseState?: ProjectedIdentityState;
    readonly events: readonly IdentityTransitionEvent[];
  } | null>;
  findByNuiHash(nuiHash: string): Promise<ProjectedIdentityState | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<ProjectedIdentityState | null>;
  commitTransitionWithOutbox(params: {
    readonly event: IdentityTransitionEvent;
    readonly nextState: ProjectedIdentityState;
    readonly outboxEvents: readonly DomainEvent[];
    readonly expectedSequence: number;
    readonly idempotencyKey: string;
  }): Promise<void>;
}

export class IdentityDomainError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'IdentityDomainError';
    this.code = code;
  }
}

export function extractIdentityEventCanonicalBody(
  event: IdentityTransitionEvent
): IdentityTransitionCanonicalBody {
  return {
    id: event.id,
    citizenUid: event.citizenUid,
    nuiHash: event.nuiHash,
    transitionType: event.transitionType,
    occurredAt: event.occurredAt,
    actorUid: event.actorUid,
    purpose: event.purpose,
    loaLevel: event.loaLevel,
    birthActSequence: event.birthActSequence,
    birthActEntryHash: event.birthActEntryHash,
    civilStateAsOfSequence: event.civilStateAsOfSequence,
    civilStateAsOfEntryHash: event.civilStateAsOfEntryHash,
    encryptedPii: event.encryptedPii,
    policyVersion: event.policyVersion,
    policyLegalBasis: event.policyLegalBasis,
    expiresAt: event.expiresAt,
    lifetimeDocumentValidity: event.lifetimeDocumentValidity,
    ...(event.credentialVersion !== undefined
      ? { credentialVersion: event.credentialVersion }
      : {}),
    ...(event.credentialInvalidationReason !== undefined
      ? { credentialInvalidationReason: event.credentialInvalidationReason }
      : {}),
    ...(event.revocationReason !== undefined
      ? { revocationReason: event.revocationReason }
      : {}),
    ...(event.suspensionReason !== undefined
      ? { suspensionReason: event.suspensionReason }
      : {}),
    ...(event.sourceEventId !== undefined ? { sourceEventId: event.sourceEventId } : {}),
    sequence: event.sequence,
    prevHash: event.prevHash,
  };
}

export function extractIdentitySignedPayloadBody(event: IdentityTransitionEvent) {
  return {
    entryHash: event.entryHash,
    prevHash: event.prevHash,
    sequence: event.sequence,
    citizenUid: event.citizenUid,
    nuiHash: event.nuiHash,
    transitionType: event.transitionType,
    occurredAt: event.occurredAt,
  };
}

function parseIsoMs(iso: string, field: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new IdentityDomainError('INVALID_ISO_DATE', `Data ISO inválida em ${field}.`);
  }
  return ms;
}

function addMonthsUtc(iso: string, months: number): string {
  const dt = new Date(parseIsoMs(iso, 'addMonthsUtc'));
  dt.setUTCMonth(dt.getUTCMonth() + months);
  return dt.toISOString();
}

function addYearsUtc(iso: string, years: number): string {
  const dt = new Date(parseIsoMs(iso, 'addYearsUtc'));
  dt.setUTCFullYear(dt.getUTCFullYear() + years);
  return dt.toISOString();
}

/**
 * Validates that configured age brackets (e.g. boundaries at 20 and 55 years) are strictly
 * contiguous, disjoint, and cover all ages from 0 upwards without gaps or overlaps.
 * Never resolves ambiguity automatically; fails closed on any overlap or gap.
 */
export function validateAgeBrackets(brackets: readonly AgeValidityBracket[]): void {
  if (!brackets || brackets.length === 0) {
    throw new IdentityDomainError(
      'INVALID_POLICY_AGE_BRACKETS',
      'Política exige intervalos etários explícitos e disjuntos.'
    );
  }

  let expectedMin = 0;
  for (let i = 0; i < brackets.length; i += 1) {
    const b = brackets[i];
    if (!b.bracketId || !b.bracketId.trim()) {
      throw new IdentityDomainError('INVALID_POLICY_AGE_BRACKETS', 'bracketId obrigatório.');
    }
    if (!Number.isFinite(b.minAgeYearsInclusive) || b.minAgeYearsInclusive < 0) {
      throw new IdentityDomainError(
        'INVALID_POLICY_AGE_BRACKETS',
        `minAgeYearsInclusive inválido em ${b.bracketId}.`
      );
    }
    if (b.minAgeYearsInclusive !== expectedMin) {
      throw new IdentityDomainError(
        'POLICY_AGE_GAP_OR_OVERLAP',
        `Sobreposição ou lacuna etária em ${b.bracketId}: esperado início ${expectedMin}, recebido ${b.minAgeYearsInclusive}.`
      );
    }

    const isLast = i === brackets.length - 1;
    if (b.maxAgeYearsExclusive === null) {
      if (!isLast) {
        throw new IdentityDomainError(
          'POLICY_AGE_OVERLAP',
          `Intervalo aberto em ${b.bracketId} só é permitido no último escalão.`
        );
      }
    } else {
      if (!Number.isFinite(b.maxAgeYearsExclusive) || b.maxAgeYearsExclusive <= b.minAgeYearsInclusive) {
        throw new IdentityDomainError(
          'INVALID_POLICY_AGE_BRACKETS',
          `Intervalo etário inválido em ${b.bracketId}.`
        );
      }
      if (isLast) {
        throw new IdentityDomainError(
          'POLICY_AGE_UNBOUNDED_GAP',
          'Último escalão etário deve ser aberto (maxAgeYearsExclusive: null) para evitar lacunas.'
        );
      }
      expectedMin = b.maxAgeYearsExclusive;
    }

    if (b.lifetimeDocumentValidity) {
      if (b.validityYears !== null) {
        throw new IdentityDomainError(
          'INVALID_LIFETIME_BRACKET',
          `Escalão vitalício ${b.bracketId} deve definir validityYears: null.`
        );
      }
    } else if (!Number.isInteger(b.validityYears) || (b.validityYears ?? 0) <= 0) {
      throw new IdentityDomainError(
        'INVALID_FINITE_BRACKET',
        `Escalão não vitalício ${b.bracketId} exige validityYears > 0.`
      );
    }
  }
}

export function validateIdentityValidityPolicy(
  policy: IdentityValidityPolicy,
  asOfIso: string
): void {
  if (!policy.policyVersion?.trim() || !policy.legalBasis?.trim()) {
    throw new IdentityDomainError('INVALID_POLICY_METADATA', 'policyVersion e legalBasis obrigatórios.');
  }
  if (policy.approvalStatus !== 'IN_FORCE') {
    throw new IdentityDomainError(
      'POLICY_NOT_IN_FORCE',
      `Política ${policy.policyVersion} não está vigente (estado: ${policy.approvalStatus}).`
    );
  }
  if (!Number.isInteger(policy.renewalWindowMonthsBeforeExpiry) || policy.renewalWindowMonthsBeforeExpiry <= 0) {
    throw new IdentityDomainError(
      'INVALID_RENEWAL_WINDOW',
      'renewalWindowMonthsBeforeExpiry deve ser inteiro positivo.'
    );
  }

  const asOfMs = parseIsoMs(asOfIso, 'asOfIso');
  const fromMs = parseIsoMs(policy.effectiveFrom, 'policy.effectiveFrom');
  if (asOfMs < fromMs) {
    throw new IdentityDomainError(
      'POLICY_NOT_YET_EFFECTIVE',
      `Política ${policy.policyVersion} só entra em vigor em ${policy.effectiveFrom}.`
    );
  }
  if (policy.effectiveUntil !== null) {
    const untilMs = parseIsoMs(policy.effectiveUntil, 'policy.effectiveUntil');
    if (asOfMs > untilMs) {
      throw new IdentityDomainError(
        'POLICY_EXPIRED',
        `Política ${policy.policyVersion} cessou vigência em ${policy.effectiveUntil}.`
      );
    }
  }

  const pending = policy.pending2026Regime;
  const pendingEnabled = pending.allowExpiredBiExceptions || pending.allowFeeExemptions;
  if (
    pendingEnabled &&
    (pending.approvalStatus !== 'IN_FORCE' ||
      !pending.officialGazetteRef?.trim() ||
      !pending.effectiveFrom?.trim() ||
      asOfMs < parseIsoMs(pending.effectiveFrom, 'pending2026Regime.effectiveFrom'))
  ) {
    throw new IdentityDomainError(
      'PENDING_2026_REGIME_BLOCKED',
      'Exceções da Lei de Novembro de 2026 permanecem desativadas até confirmação de publicação no Diário da República e entrada em vigor.'
    );
  }

  validateAgeBrackets(policy.ageBrackets);
}

export function resolveDocumentValidityForAge(
  policy: IdentityValidityPolicy,
  subjectAgeYears: number,
  issuedAtIso: string
): ResolvedDocumentValidity {
  validateIdentityValidityPolicy(policy, issuedAtIso);
  if (!Number.isFinite(subjectAgeYears) || subjectAgeYears < 0) {
    throw new IdentityDomainError('INVALID_SUBJECT_AGE', 'Idade do cidadão inválida.');
  }

  const matches = policy.ageBrackets.filter(
    (b) =>
      subjectAgeYears >= b.minAgeYearsInclusive &&
      (b.maxAgeYearsExclusive === null || subjectAgeYears < b.maxAgeYearsExclusive)
  );

  if (matches.length !== 1) {
    throw new IdentityDomainError(
      'AMBIGUOUS_AGE_BRACKET',
      `Resolução etária ambígua para ${subjectAgeYears} anos.`
    );
  }

  const bracket = matches[0];
  if (bracket.lifetimeDocumentValidity) {
    return {
      policyVersion: policy.policyVersion,
      legalBasis: policy.legalBasis,
      bracketId: bracket.bracketId,
      validityYears: null,
      lifetimeDocumentValidity: true,
      expiresAtIso: null,
      renewalOpensAtIso: null,
    };
  }

  const expiresAtIso = addYearsUtc(issuedAtIso, bracket.validityYears!);
  const renewalOpensAtIso = addMonthsUtc(expiresAtIso, -policy.renewalWindowMonthsBeforeExpiry);

  return {
    policyVersion: policy.policyVersion,
    legalBasis: policy.legalBasis,
    bracketId: bracket.bracketId,
    validityYears: bracket.validityYears,
    lifetimeDocumentValidity: false,
    expiresAtIso,
    renewalOpensAtIso,
  };
}

export function isWithinRenewalWindow(params: {
  readonly policy: IdentityValidityPolicy;
  readonly expiresAt: string | null;
  readonly asOfIso: string;
}): boolean {
  if (!params.expiresAt) return false;
  const expiresMs = parseIsoMs(params.expiresAt, 'expiresAt');
  const opensMs = parseIsoMs(
    addMonthsUtc(params.expiresAt, -params.policy.renewalWindowMonthsBeforeExpiry),
    'renewalOpensAt'
  );
  const asOfMs = parseIsoMs(params.asOfIso, 'asOfIso');
  return asOfMs >= opensMs && asOfMs <= expiresMs;
}

export function projectIdentityState(
  events: readonly IdentityTransitionEvent[],
  baseState?: ProjectedIdentityState
): ProjectedIdentityState {
  if (!baseState && events.length === 0) {
    throw new IdentityDomainError(
      'EMPTY_IDENTITY_STREAM',
      'Não é possível projetar estado de identidade sem evento inicial ou estado base.'
    );
  }

  let state: ProjectedIdentityState | undefined = baseState;
  let expectedSeq = baseState ? baseState.lastSequence + 1 : 1;
  let expectedPrevHash = baseState ? baseState.lastHash : GENESIS_ACT_HASH;
  const seenEventIds = new Set<string>(baseState ? baseState.processedEventIds : []);

  for (const event of events) {
    if (event.sequence !== expectedSeq) {
      throw new IdentityDomainError(
        'IDENTITY_CHAIN_SEQUENCE_MISMATCH',
        `Sequência esperada ${expectedSeq}, recebida ${event.sequence}.`
      );
    }
    if (event.prevHash !== expectedPrevHash) {
      throw new IdentityDomainError(
        'IDENTITY_CHAIN_HASH_BROKEN',
        `Quebra na cadeia hash da identidade em sequência ${event.sequence}.`
      );
    }
    if (!event.entryHash || !event.entryHash.trim()) {
      throw new IdentityDomainError('MISSING_ENTRY_HASH', 'entryHash obrigatório na cadeia.');
    }
    if (seenEventIds.has(event.id)) {
      throw new IdentityDomainError('DUPLICATE_IDENTITY_EVENT', `Evento duplicado: ${event.id}.`);
    }
    if (
      event.birthActSequence < 1 ||
      !event.birthActEntryHash?.trim() ||
      event.civilStateAsOfSequence < event.birthActSequence ||
      !event.civilStateAsOfEntryHash?.trim()
    ) {
      throw new IdentityDomainError(
        'INVALID_CIVIL_ANCHOR',
        'Ancoragem civil inválida (birthActSequence/birthActEntryHash/civilStateAsOfSequence).'
      );
    }

    parseIsoMs(event.occurredAt, 'event.occurredAt');

    if (state) {
      if (event.citizenUid !== state.citizenUid || event.nuiHash !== state.nuiHash) {
        throw new IdentityDomainError(
          'IDENTITY_ANCHOR_MISMATCH',
          'Divergência de citizenUid ou nuiHash na cadeia de identidade.'
        );
      }
      if (event.civilStateAsOfSequence < state.civilStateAsOfSequence) {
        throw new IdentityDomainError(
          'CIVIL_SEQUENCE_REGRESSION',
          'Regressão em civilStateAsOfSequence não permitida.'
        );
      }
      if (state.status === 'REVOKED') {
        throw new IdentityDomainError(
          'IDENTITY_REVOKED_TERMINAL',
          'Estado REVOKED é terminal e irreversível.'
        );
      }
    }

    const recordedId = event.sourceEventId ?? event.id;
    const nextProcessedIds =
      event.sourceEventId && !seenEventIds.has(event.sourceEventId)
        ? [...(state?.processedEventIds ?? []), event.id, event.sourceEventId]
        : [...(state?.processedEventIds ?? []), event.id];

    switch (event.transitionType) {
      case 'PROVISIONED': {
        if (state) {
          throw new IdentityDomainError(
            'IDENTITY_ALREADY_PROVISIONED',
            `Identidade ${event.citizenUid} já aprovisionada.`
          );
        }
        state = {
          citizenUid: event.citizenUid,
          nuiHash: event.nuiHash,
          status: 'PENDING_ISSUANCE',
          loaLevel: event.loaLevel,
          birthActSequence: event.birthActSequence,
          birthActEntryHash: event.birthActEntryHash,
          civilStateAsOfSequence: event.civilStateAsOfSequence,
          civilStateAsOfEntryHash: event.civilStateAsOfEntryHash,
          credentialVersion: 0,
          credentials: [],
          policyVersion: event.policyVersion,
          policyLegalBasis: event.policyLegalBasis,
          expiresAt: event.expiresAt,
          lifetimeDocumentValidity: event.lifetimeDocumentValidity,
          lastSequence: event.sequence,
          lastHash: event.entryHash,
          processedEventIds: nextProcessedIds,
          canAuthenticate: false,
          canIssueValidCredential: false,
        };
        break;
      }

      case 'ACTIVATED': {
        if (!state || state.status !== 'PENDING_ISSUANCE') {
          throw new IdentityDomainError(
            'INVALID_ACTIVATION_STATE',
            'Ativação só é válida a partir de PENDING_ISSUANCE.'
          );
        }
        const version = 1;
        const cred: CredentialRecord = {
          credentialVersion: version,
          status: 'ACTIVE',
          issuedAt: event.occurredAt,
          expiresAt: event.expiresAt,
          policyVersion: event.policyVersion,
        };
        state = {
          ...state,
          status: 'ACTIVE',
          loaLevel: event.loaLevel,
          civilStateAsOfSequence: event.civilStateAsOfSequence,
          civilStateAsOfEntryHash: event.civilStateAsOfEntryHash,
          credentialVersion: version,
          credentials: [cred],
          policyVersion: event.policyVersion,
          policyLegalBasis: event.policyLegalBasis,
          expiresAt: event.expiresAt,
          lifetimeDocumentValidity: event.lifetimeDocumentValidity,
          lastSequence: event.sequence,
          lastHash: event.entryHash,
          processedEventIds: nextProcessedIds,
          canAuthenticate: true,
          canIssueValidCredential: true,
        };
        break;
      }

      case 'RENEWED': {
        if (!state || (state.status !== 'ACTIVE' && state.status !== 'EXPIRED')) {
          throw new IdentityDomainError(
            'INVALID_RENEWAL_STATE',
            'Renovação exige estado ACTIVE ou EXPIRED.'
          );
        }
        const invalidReason: CredentialInvalidationReason =
          event.credentialInvalidationReason ?? 'SUPERSEDED_BY_RENEWAL';
        const nextVersion = state.credentialVersion + 1;
        const updatedCredentials: CredentialRecord[] = state.credentials.map((c) =>
          c.status === 'ACTIVE'
            ? {
                ...c,
                status: 'INVALIDATED',
                invalidationReason: invalidReason,
                invalidatedAt: event.occurredAt,
              }
            : c
        );
        updatedCredentials.push({
          credentialVersion: nextVersion,
          status: 'ACTIVE',
          issuedAt: event.occurredAt,
          expiresAt: event.expiresAt,
          policyVersion: event.policyVersion,
        });

        state = {
          ...state,
          status: 'ACTIVE',
          loaLevel: event.loaLevel,
          civilStateAsOfSequence: event.civilStateAsOfSequence,
          civilStateAsOfEntryHash: event.civilStateAsOfEntryHash,
          credentialVersion: nextVersion,
          credentials: updatedCredentials,
          policyVersion: event.policyVersion,
          policyLegalBasis: event.policyLegalBasis,
          expiresAt: event.expiresAt,
          lifetimeDocumentValidity: event.lifetimeDocumentValidity,
          lastSequence: event.sequence,
          lastHash: event.entryHash,
          processedEventIds: nextProcessedIds,
          canAuthenticate: true,
          canIssueValidCredential: true,
        };
        break;
      }

      case 'SUSPENDED': {
        if (!state || (state.status !== 'ACTIVE' && state.status !== 'EXPIRED')) {
          throw new IdentityDomainError(
            'INVALID_SUSPENSION_STATE',
            'Suspensão exige estado ACTIVE ou EXPIRED.'
          );
        }
        state = {
          ...state,
          status: 'SUSPENDED',
          civilStateAsOfSequence: event.civilStateAsOfSequence,
          civilStateAsOfEntryHash: event.civilStateAsOfEntryHash,
          suspensionReason: event.suspensionReason ?? 'SUSPENSAO_CAUTELAR',
          lastSequence: event.sequence,
          lastHash: event.entryHash,
          processedEventIds: nextProcessedIds,
          canAuthenticate: false,
          canIssueValidCredential: false,
        };
        break;
      }

      case 'SUSPENSION_LIFTED': {
        if (!state || state.status !== 'SUSPENDED') {
          throw new IdentityDomainError(
            'INVALID_SUSPENSION_LIFT_STATE',
            'Levantamento de suspensão só é permitido a partir de SUSPENDED.'
          );
        }
        const expired =
          state.expiresAt !== null &&
          parseIsoMs(event.occurredAt, 'occurredAt') > parseIsoMs(state.expiresAt, 'expiresAt');
        const nextStatus: IdentityLifecycleStatus = expired ? 'EXPIRED' : 'ACTIVE';

        state = {
          ...state,
          status: nextStatus,
          civilStateAsOfSequence: event.civilStateAsOfSequence,
          civilStateAsOfEntryHash: event.civilStateAsOfEntryHash,
          suspensionReason: undefined,
          lastSequence: event.sequence,
          lastHash: event.entryHash,
          processedEventIds: nextProcessedIds,
          canAuthenticate: nextStatus === 'ACTIVE',
          canIssueValidCredential: nextStatus === 'ACTIVE',
        };
        break;
      }

      case 'EXPIRED': {
        if (!state || state.status !== 'ACTIVE') {
          throw new IdentityDomainError(
            'INVALID_EXPIRATION_STATE',
            'Expiração só ocorre a partir de ACTIVE.'
          );
        }
        state = {
          ...state,
          status: 'EXPIRED',
          civilStateAsOfSequence: event.civilStateAsOfSequence,
          civilStateAsOfEntryHash: event.civilStateAsOfEntryHash,
          lastSequence: event.sequence,
          lastHash: event.entryHash,
          processedEventIds: nextProcessedIds,
          canAuthenticate: false,
          canIssueValidCredential: false,
        };
        break;
      }

      case 'REVOKED': {
        if (!state) {
          throw new IdentityDomainError(
            'REVOKE_REQUIRES_EXISTING_IDENTITY',
            'Revogação exige identidade previamente aprovisionada.'
          );
        }
        if (!event.revocationReason) {
          throw new IdentityDomainError(
            'MISSING_REVOCATION_REASON',
            'Revogação exige revocationReason explícito.'
          );
        }
        const invalidatedCreds: CredentialRecord[] = state.credentials.map((c) =>
          c.status === 'ACTIVE'
            ? {
                ...c,
                status: 'INVALIDATED',
                invalidationReason: 'COMPROMISED',
                invalidatedAt: event.occurredAt,
              }
            : c
        );

        state = {
          ...state,
          status: 'REVOKED',
          civilStateAsOfSequence: event.civilStateAsOfSequence,
          civilStateAsOfEntryHash: event.civilStateAsOfEntryHash,
          credentials: invalidatedCreds,
          revocationReason: event.revocationReason,
          revokedAt: event.occurredAt,
          suspensionReason: undefined,
          lastSequence: event.sequence,
          lastHash: event.entryHash,
          processedEventIds: nextProcessedIds,
          canAuthenticate: false,
          canIssueValidCredential: false,
        };
        break;
      }
    }

    seenEventIds.add(event.id);
    if (recordedId !== event.id) seenEventIds.add(recordedId);
    expectedSeq += 1;
    expectedPrevHash = event.entryHash;
  }

  return state!;
}
