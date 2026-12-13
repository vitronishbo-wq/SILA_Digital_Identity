/**
 * SILA GovOS — Fase 05.A: Camada Comercial B2B e-KYC & Recibo de Evidência Contratual
 * Pure Domain Core (zero imports of Firebase, HTTP, or node:crypto).
 *
 * Baseline:
 * - Lei n.º 22/11 (Angola): consentimento explícito ligado à finalidade, minimização estrita de claims,
 *   allowlist fechada de atributos e revogabilidade verificada na persistência confiável.
 * - Separação institucional: camada B2B nunca emite, altera, renova ou revoga BI ou assentos civis;
 *   recibo rotulado CONTRACTUAL_EVIDENCE_RECEIPT atesta exclusivamente integridade da evidência.
 */

import type {
  DigitalIdCryptoStatus,
  DigitalIdRevocationStatus,
  OfflineVerificationLimits,
} from '../application/identity-credential-issuer';
import type { ConsentGrant, DomainEvent, EventOutboxPort, SignedEnvelope } from './identity';

export const ALLOWED_REQUESTED_CLAIM_KEYS = [
  'credential_validity',
  'age_over_18',
  'age_over_21',
  'full_name',
  'nui_hash',
  'nationality',
  'birth_date',
  'province_of_residence',
] as const;

export type RequestedClaimKey = (typeof ALLOWED_REQUESTED_CLAIM_KEYS)[number];

const ALLOWED_CLAIM_KEY_SET: ReadonlySet<string> = new Set<string>(ALLOWED_REQUESTED_CLAIM_KEYS);

export type ContractEvidenceType = 'CONTRACTUAL_EVIDENCE_RECEIPT';

export type ContractualEvidenceLegalDisclaimer =
  'EVIDENCE_INTEGRITY_ONLY_NOT_LEGAL_CONTRACT_VALIDITY_OR_STATE_QES';

export interface TrustedConsentRecord extends ConsentGrant {
  readonly keyId?: string;
}

export interface EkycVerificationSessionCore {
  readonly schemaVersion: '1.0';
  readonly sessionId: string;
  readonly relyingPartyOrgId: string;
  readonly subjectUid: string;
  readonly consentId: string;
  readonly purpose: string;
  readonly requestedClaims: readonly RequestedClaimKey[];
  readonly verifiedClaims: Readonly<Partial<Record<RequestedClaimKey, string | boolean>>>;
  readonly credentialId: string;
  readonly credentialVersion: number;
  readonly nuiHash: string;
  readonly credentialCryptoStatus: DigitalIdCryptoStatus;
  readonly credentialRevocationStatus: DigitalIdRevocationStatus;
  readonly temporalValid: boolean;
  readonly verificationReasonCode: string;
  readonly offlineLimits: OfflineVerificationLimits;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly actorUid: string;
  readonly keyId: string;
}

export interface EkycVerificationSession extends EkycVerificationSessionCore {
  readonly canonicalDigest: string;
  readonly signature: SignedEnvelope;
}

export type ContractEvidenceSource =
  | {
      readonly kind: 'BYTES';
      readonly documentBytes: Uint8Array;
    }
  | {
      readonly kind: 'TRUSTED_REF';
      readonly documentRefId: string;
    };

export interface ContractEvidenceRequest {
  readonly receiptId: string;
  readonly idempotencyKey: string;
  readonly sessionId: string;
  readonly relyingPartyOrgId: string;
  readonly subjectUid: string;
  readonly consentId: string;
  readonly purpose: string;
  readonly keyId: string;
  readonly verifiedAt?: string;
  readonly document: ContractEvidenceSource;
}

export interface ContractEvidenceReceiptCore {
  readonly schemaVersion: '1.0';
  readonly receiptType: ContractEvidenceType;
  readonly receiptId: string;
  readonly sessionId: string;
  readonly relyingPartyOrgId: string;
  readonly subjectUid: string;
  readonly purpose: string;
  readonly consentId: string;
  readonly documentSha256: string;
  readonly credentialCryptoStatus: DigitalIdCryptoStatus;
  readonly credentialRevocationStatus: DigitalIdRevocationStatus;
  readonly verifiedAt: string;
  readonly keyId: string;
  readonly legalDisclaimer: ContractualEvidenceLegalDisclaimer;
}

export interface ContractEvidenceReceipt extends ContractEvidenceReceiptCore {
  readonly canonicalDigest: string;
  readonly signatureB64: string;
  readonly signature: SignedEnvelope;
}

export interface ReceiptIdempotencyBinding {
  readonly idempotencyKey: string;
  readonly relyingPartyOrgId: string;
  readonly sessionId: string;
  readonly documentSha256: string;
  readonly consentId: string;
  readonly canonicalRequestDigest: string;
}

export interface ConsentLookupPort {
  findConsentById(consentId: string): Promise<TrustedConsentRecord | null>;
}

export interface TrustedDocumentResolverPort {
  loadDocumentBytes(params: {
    readonly documentRefId: string;
    readonly relyingPartyOrgId: string;
  }): Promise<Uint8Array | null>;
}

export interface B2bEvidenceRepositoryPort {
  findSessionById(sessionId: string): Promise<EkycVerificationSession | null>;
  findSessionByIdempotencyKey(params: {
    readonly relyingPartyOrgId: string;
    readonly idempotencyKey: string;
  }): Promise<{
    readonly session: EkycVerificationSession;
    readonly canonicalRequestDigest: string;
  } | null>;
  saveSessionWithOutbox(params: {
    readonly session: EkycVerificationSession;
    readonly outboxEvents: readonly DomainEvent[];
    readonly idempotencyKey: string;
    readonly canonicalRequestDigest: string;
  }): Promise<void>;
  findReceiptByIdempotency(binding: ReceiptIdempotencyBinding): Promise<{
    readonly receipt: ContractEvidenceReceipt;
    readonly binding: ReceiptIdempotencyBinding;
  } | null>;
  saveReceiptWithOutbox(params: {
    readonly receipt: ContractEvidenceReceipt;
    readonly outboxEvents: readonly DomainEvent[];
    readonly binding: ReceiptIdempotencyBinding;
  }): Promise<void>;
}

export type B2bOutboxPort = EventOutboxPort;

export class B2bDomainError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'B2bDomainError';
    this.code = code;
  }
}

export function validateRequestedClaimKeys(
  requestedClaims: readonly unknown[],
  consentedScopes: readonly string[]
): readonly RequestedClaimKey[] {
  if (!Array.isArray(requestedClaims) || requestedClaims.length === 0) {
    throw new B2bDomainError(
      'EMPTY_REQUESTED_CLAIMS',
      'Pedido B2B e-KYC exige pelo menos um atributo da allowlist fechada.'
    );
  }

  const consentedSet = new Set<string>(consentedScopes);
  const seen = new Set<RequestedClaimKey>();
  const validated: RequestedClaimKey[] = [];

  for (const rawKey of requestedClaims) {
    if (typeof rawKey !== 'string' || !ALLOWED_CLAIM_KEY_SET.has(rawKey)) {
      throw new B2bDomainError(
        'UNALLOWED_CLAIM_KEY',
        `Atributo '${String(rawKey)}' rejeitado pela allowlist fechada de e-KYC.`
      );
    }

    const claimKey = rawKey as RequestedClaimKey;
    if (!consentedSet.has(claimKey)) {
      throw new B2bDomainError(
        'CLAIM_OUTSIDE_CONSENT_SCOPE',
        `Atributo '${claimKey}' excede o escopo consentido pelo titular.`
      );
    }

    if (!seen.has(claimKey)) {
      seen.add(claimKey);
      validated.push(claimKey);
    }
  }

  return validated;
}
