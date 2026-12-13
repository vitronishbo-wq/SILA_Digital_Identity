/**
 * SILA GovOS — Hexagonal Domain Core: Identity, Consent & Assurance
 * Pure domain types and ports (zero infrastructure, Firebase, or HTTP imports).
 * Compliance baseline:
 * - Lei n.º 22/11 (Angola): purpose-bound consent, rectification, revocation, PII minimization
 * - ISO/IEC 29115: LoALevel 1 | 2 | 3 (LoA >= 2 requires OCR/MRZ + ISO/IEC 30107-3 liveness)
 * - ISO/IEC 27001: Zero Trust boundaries and encrypted-at-rest envelopes
 */

export type LoALevel = 1 | 2 | 3;

export type RevocationState = 'active' | 'revoked' | 'suspended' | 'expired';

export type BlindIdentifierNamespace = 'BI' | 'NIF' | 'PASSPORT';

export interface EncryptedEnvelope {
  readonly alg: 'AES-256-GCM';
  readonly ivB64: string;
  readonly tagB64: string;
  readonly ciphertextB64: string;
  readonly aad?: string;
}

export interface SignedEnvelope {
  readonly alg: 'Ed25519';
  readonly payloadHashSha256: string;
  readonly signatureB64: string;
  readonly signedAt: string;
}

export interface AssuranceEvidence {
  readonly loaLevel: LoALevel;
  readonly ocrMrzVerified: boolean;
  readonly livenessStandard?: 'ISO/IEC 30107-3';
  readonly livenessPassed?: boolean;
  readonly verifiedAt: string;
}

/**
 * Minimized identity aggregate persisted in storage adapters.
 * Raw PII is never stored in cleartext; only an AES-256-GCM envelope and HMAC-SHA256 blind index.
 */
export interface IdentityRecord {
  readonly uid: string;
  readonly blindIdHash: string;
  readonly blindNamespace: BlindIdentifierNamespace;
  readonly encryptedPayload: EncryptedEnvelope;
  readonly loaLevel: LoALevel;
  readonly status: RevocationState;
  readonly assurance: AssuranceEvidence;
  readonly rectificationVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revokedAt?: string;
}

/**
 * Explicit, purpose-bound citizen consent record under Lei n.º 22/11.
 */
export interface ConsentGrant {
  readonly id: string;
  readonly subjectUid: string;
  readonly relyingPartyId: string;
  readonly purpose: string;
  readonly minimizedScopes: readonly string[];
  readonly status: 'active' | 'revoked';
  readonly grantedAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string;
  readonly signature: SignedEnvelope;
}

export interface DomainEvent<TPayload = Record<string, unknown>> {
  readonly id: string;
  readonly aggregateId: string;
  readonly aggregateType: 'IDENTITY' | 'CONSENT' | 'ASSURANCE';
  readonly eventType: string;
  readonly payload: TPayload;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly status: 'pending' | 'dispatched' | 'failed';
}

export interface AuditEntry {
  readonly id: string;
  readonly sequence: number;
  readonly subjectUid: string;
  readonly actorUid: string;
  readonly action: string;
  readonly purpose: string;
  readonly resourcePath: string;
  readonly prevHash: string;
  readonly entryHash: string;
  readonly timestamp: string;
  readonly signature: SignedEnvelope;
}

export interface CivilRegistryMatch {
  readonly verified: boolean;
  readonly source: 'MINJUSDH' | 'SME';
  readonly blindIdHash: string;
  readonly status: 'VALID' | 'REVOKED' | 'NOT_FOUND' | 'UNAVAILABLE';
  readonly checkedAt: string;
}

export interface LivenessAssessment {
  readonly passed: boolean;
  readonly standard: 'ISO/IEC 30107-3';
  readonly confidence: number;
  readonly padLevel: 1 | 2;
  readonly evaluatedAt: string;
}

// ============================================================================
// HEXAGONAL PORTS (DRIVEN ADAPTER CONTRACTS)
// ============================================================================

export interface IdentityRepositoryPort {
  findByUid(uid: string): Promise<IdentityRecord | null>;
  findByBlindHash(blindIdHash: string): Promise<IdentityRecord | null>;
  save(record: IdentityRecord): Promise<void>;
  rectify(uid: string, encryptedPayload: EncryptedEnvelope, updatedAt: string): Promise<void>;
  revoke(uid: string, revokedAt: string): Promise<void>;
}

export interface KeyManagementPort {
  encryptPayload(plaintext: unknown, aad?: string): EncryptedEnvelope;
  decryptPayload<T = unknown>(envelope: EncryptedEnvelope, expectedAad?: string): T;
  hashBlindIdentifier(identifier: string, namespace?: BlindIdentifierNamespace): string;
  signPayload(payload: unknown): SignedEnvelope;
}

export interface CivilRegistryPort {
  verifyByBlindHash(
    blindIdHash: string,
    namespace: BlindIdentifierNamespace
  ): Promise<CivilRegistryMatch>;
}

export interface LivenessPort {
  verifyISO30107_3(sessionToken: string, challengeId: string): Promise<LivenessAssessment>;
}

export interface EventOutboxPort {
  enqueue(event: DomainEvent): Promise<void>;
  claimPending(limit: number): Promise<readonly DomainEvent[]>;
  markDispatched(eventId: string, dispatchedAt: string): Promise<void>;
  markFailed(eventId: string, reason: string): Promise<void>;
}
