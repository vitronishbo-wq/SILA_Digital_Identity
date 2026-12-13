/**
 * SILA GovOS — Fase 03.C: Digital ID Credential Issuance & Offline Verification
 *
 * - Reuses Phases 00, 01, 02, and 03.A/03.B contracts without duplicating crypto or canonicalization.
 * - Lei n.º 4/09 (alterada pela Lei n.º 3/21): policy-driven validity; lifetime => expiresAt === null.
 * - Lei n.º 22/11: minimized QR payload (zero sensitive PII), AES-256-GCM full attribute envelope, Ed25519.
 * - Strictly separates cryptographic validity, clock-bound expiration, signed revocation list status, and offline limits.
 */

import {
  evaluateAccess,
  type AccessSubject,
  type SessionState,
} from '../domain/access-control';
import {
  canonicalizeJson,
  extractActCanonicalBody,
  extractSignedPayloadBody,
  projectCivilState,
  type CivilActRecord,
  type CivilActRepositoryPort,
  type CivilCryptoPort,
} from '../domain/civil-registry';
import {
  extractIdentityEventCanonicalBody,
  extractIdentitySignedPayloadBody,
  IdentityDomainError,
  projectIdentityState,
  resolveDocumentValidityForAge,
  validateIdentityValidityPolicy,
  type CitizenIdentityRepositoryPort,
  type CredentialInvalidationReason,
  type IdentityValidityPolicy,
  type ProjectedIdentityState,
  type RevocationReason,
} from '../domain/citizen-identity';
import type { DomainEvent, EncryptedEnvelope, SignedEnvelope } from '../domain/identity';

export interface DigitalIdQrCorePayload {
  readonly credentialId: string;
  readonly nuiHash: string;
  readonly credentialVersion: number;
  readonly issuedAt: string;
  readonly expiresAt: string | null;
  readonly isLifetime: boolean;
  readonly issuerId: string;
  readonly keyId: string;
}

export interface DigitalIdQrPayload extends DigitalIdQrCorePayload {
  readonly canonicalDigest: string;
  readonly signature: SignedEnvelope;
}

export interface DigitalIdCredentialRecord {
  readonly id: string;
  readonly citizenUid: string;
  readonly nuiHash: string;
  readonly credentialVersion: number;
  readonly identityAsOfSequence: number;
  readonly identityAsOfEntryHash: string;
  readonly birthActSequence: number;
  readonly birthActEntryHash: string;
  readonly policyVersion: string;
  readonly policyLegalBasis: string;
  readonly issuedAt: string;
  readonly expiresAt: string | null;
  readonly isLifetime: boolean;
  readonly issuerId: string;
  readonly keyId: string;
  readonly encryptedAttributes: EncryptedEnvelope;
  readonly canonicalDigest: string;
  readonly signature: SignedEnvelope;
  readonly status: 'ACTIVE';
}

export interface DigitalIdCredentialRepositoryPort {
  findByIdempotencyKey?(idempotencyKey: string): Promise<DigitalIdCredentialRecord | null>;
  issueCredentialWithOutbox(params: {
    readonly record: DigitalIdCredentialRecord;
    readonly outboxEvents: readonly DomainEvent[];
    readonly idempotencyKey: string;
  }): Promise<void>;
}

export interface IssueDigitalIdCommand {
  readonly credentialId: string;
  readonly idempotencyKey: string;
  readonly citizenUid: string;
  readonly subjectAgeYears: number;
  readonly issuedAt?: string;
  readonly issuerId: string;
  readonly keyId: string;
  readonly fullAttributes: Record<string, unknown>;
  readonly auth: {
    readonly subject: AccessSubject;
    readonly session: SessionState;
    readonly purpose: string;
    readonly targetTerritory?: string;
  };
}

export interface IssueDigitalIdDeps {
  readonly identityRepository: CitizenIdentityRepositoryPort;
  readonly civilActRepository: CivilActRepositoryPort;
  readonly credentialRepository: DigitalIdCredentialRepositoryPort;
  readonly crypto: CivilCryptoPort;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly policy: IdentityValidityPolicy;
}

export interface IssueDigitalIdResult {
  readonly record: DigitalIdCredentialRecord;
  readonly qrPayload: DigitalIdQrPayload;
  readonly idempotentReplay: boolean;
}

export interface IdentityRevocationEntry {
  readonly credentialId: string;
  readonly nuiHash: string;
  readonly credentialVersion: number;
  readonly status: 'REVOKED' | 'SUPERSEDED';
  readonly reason: RevocationReason | CredentialInvalidationReason;
  readonly effectiveAt: string;
}

export interface SignedIdentityRevocationList {
  readonly version: number;
  readonly sequence: number;
  readonly issuerId: string;
  readonly keyId: string;
  readonly updatedAt: string;
  readonly maxFreshnessSeconds: number;
  readonly entries: readonly IdentityRevocationEntry[];
  readonly canonicalDigest: string;
  readonly signature: SignedEnvelope;
}

export type DigitalIdCryptoStatus = 'CRYPTOGRAPHICALLY_VALID' | 'INVALID';
export type DigitalIdRevocationStatus =
  | 'ACTIVE'
  | 'REVOKED'
  | 'SUPERSEDED'
  | 'REVOCATION_STATUS_UNKNOWN';

export interface OfflineVerificationLimits {
  readonly replayPreventionGuaranteed: false;
  readonly instantRevocationGuaranteed: false;
  readonly clockSourceTrustAssumption: 'VERIFIER_PROVIDED_CLOCK';
  readonly cryptographicallyValidMeansIdentityCurrentlyActive: false;
  readonly notes: readonly string[];
}

export interface VerifyDigitalIdOfflineInput {
  readonly qrPayload: DigitalIdQrPayload;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly crypto: Pick<CivilCryptoPort, 'hashCanonical' | 'verifySignature'>;
  readonly revocationList?: SignedIdentityRevocationList | null;
  readonly verifiedAt?: string;
  readonly maxRevocationAgeSeconds?: number;
}

export interface VerifyDigitalIdOfflineResult {
  readonly cryptoStatus: DigitalIdCryptoStatus;
  readonly revocationStatus: DigitalIdRevocationStatus;
  readonly revocationReason?: RevocationReason | CredentialInvalidationReason;
  readonly temporalValid: boolean;
  readonly reasonCode: string;
  readonly verifiedAt: string;
  readonly offlineLimits: OfflineVerificationLimits;
}

const HEX_64_REGEX = /^[a-f0-9]{64}$/i;

const OFFLINE_LIMITS: OfflineVerificationLimits = {
  replayPreventionGuaranteed: false,
  instantRevocationGuaranteed: false,
  clockSourceTrustAssumption: 'VERIFIER_PROVIDED_CLOCK',
  cryptographicallyValidMeansIdentityCurrentlyActive: false,
  notes: [
    'Verificação offline não garante prevenção contra replay de QR.',
    'Verificação offline não garante revogação instantânea fora da frescura da lista assinada.',
    'Validação temporal depende da fiabilidade do relógio fornecido ao verificador.',
    'CRYPTOGRAPHICALLY_VALID atesta apenas integridade e assinatura no momento da emissão, não estado ativo atual da identidade.',
  ],
};

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function verifyTrustedSignature(
  crypto: Pick<CivilCryptoPort, 'verifySignature'>,
  trustedKeysById: Readonly<Record<string, string>>,
  canonicalUtf8: string,
  signatureB64: string
): boolean {
  const keys = Object.values(trustedKeysById).filter((pem) => isNonEmptyString(pem));
  if (keys.length === 0) return false;
  return keys.some((pem) => crypto.verifySignature(canonicalUtf8, signatureB64, pem));
}

function verifyAndProjectIdentity(params: {
  readonly citizenUid: string;
  readonly stream: Awaited<ReturnType<CitizenIdentityRepositoryPort['loadIdentityStream']>>;
  readonly civilActs: readonly CivilActRecord[];
  readonly crypto: CivilCryptoPort;
  readonly trustedKeysById: Readonly<Record<string, string>>;
}): ProjectedIdentityState {
  if (!params.stream) {
    throw new IdentityDomainError(
      'IDENTITY_NOT_FOUND',
      `Identidade ${params.citizenUid} não encontrada.`
    );
  }

  for (const event of params.stream.events) {
    const recomputedHash = params.crypto.hashCanonical(extractIdentityEventCanonicalBody(event));
    if (recomputedHash !== event.entryHash) {
      throw new IdentityDomainError(
        'IDENTITY_EVENT_HASH_MISMATCH',
        `Hash divergente no evento de identidade ${event.id}.`
      );
    }
    if (event.signature.alg !== 'Ed25519') {
      throw new IdentityDomainError(
        'IDENTITY_EVENT_INVALID_SIG_ALG',
        `Algoritmo inválido no evento de identidade ${event.id}.`
      );
    }
    const signedBody = extractIdentitySignedPayloadBody(event);
    if (event.signature.payloadHashSha256 !== params.crypto.hashCanonical(signedBody)) {
      throw new IdentityDomainError(
        'IDENTITY_EVENT_DIGEST_MISMATCH',
        `Digest assinado divergente no evento de identidade ${event.id}.`
      );
    }
    if (
      !verifyTrustedSignature(
        params.crypto,
        params.trustedKeysById,
        canonicalizeJson(signedBody),
        event.signature.signatureB64
      )
    ) {
      throw new IdentityDomainError(
        'IDENTITY_EVENT_INVALID_SIGNATURE',
        `Assinatura Ed25519 inválida no evento de identidade ${event.id}.`
      );
    }
  }

  const projectedIdentity = projectIdentityState(params.stream.events, params.stream.baseState);

  if (params.civilActs.length === 0) {
    throw new IdentityDomainError(
      'CIVIL_LEDGER_MISSING',
      `Assento civil ausente para ${params.citizenUid}.`
    );
  }

  for (const act of params.civilActs) {
    const recomputedHash = params.crypto.hashCanonical(extractActCanonicalBody(act));
    if (recomputedHash !== act.entryHash) {
      throw new IdentityDomainError(
        'CIVIL_ACT_HASH_MISMATCH',
        `Hash divergente no assento civil ${act.id}.`
      );
    }
    if (act.signature.alg !== 'Ed25519') {
      throw new IdentityDomainError(
        'CIVIL_ACT_INVALID_SIG_ALG',
        `Algoritmo inválido no assento civil ${act.id}.`
      );
    }
    const signedBody = extractSignedPayloadBody(act);
    if (act.signature.payloadHashSha256 !== params.crypto.hashCanonical(signedBody)) {
      throw new IdentityDomainError(
        'CIVIL_ACT_DIGEST_MISMATCH',
        `Digest assinado divergente no assento civil ${act.id}.`
      );
    }
    if (
      !verifyTrustedSignature(
        params.crypto,
        params.trustedKeysById,
        canonicalizeJson(signedBody),
        act.signature.signatureB64
      )
    ) {
      throw new IdentityDomainError(
        'CIVIL_ACT_INVALID_SIGNATURE',
        `Assinatura Ed25519 inválida no assento civil ${act.id}.`
      );
    }
  }

  const projectedCivil = projectCivilState(params.civilActs);
  const civilSubject = projectedCivil.subjects[params.citizenUid];
  if (!civilSubject || !civilSubject.registeredBirth || civilSubject.vitalStatus !== 'ALIVE') {
    throw new IdentityDomainError(
      'CIVIL_ANCHOR_INVALID_FOR_CREDENTIAL',
      'Ancoragem civil incompatível com emissão de credencial (exige nascimento registado e estado ALIVE).'
    );
  }

  const birthAct = params.civilActs.find(
    (a) => a.actType === 'BIRTH' && a.subjectUid === params.citizenUid
  );
  if (
    !birthAct ||
    birthAct.sequence !== projectedIdentity.birthActSequence ||
    birthAct.entryHash !== projectedIdentity.birthActEntryHash
  ) {
    throw new IdentityDomainError(
      'BIRTH_ANCHOR_MISMATCH',
      'Âncora de nascimento da identidade não corresponde ao assento civil verificado.'
    );
  }

  return projectedIdentity;
}

export async function issueDigitalIdCredential(
  cmd: IssueDigitalIdCommand,
  deps: IssueDigitalIdDeps
): Promise<IssueDigitalIdResult> {
  const decision = evaluateAccess({
    subject: cmd.auth.subject,
    session: cmd.auth.session,
    resource: 'ISSUANCE',
    permission: 'ISSUE_CARD',
    purpose: cmd.auth.purpose,
    targetTerritory: cmd.auth.targetTerritory,
  });

  if (!decision.allowed) {
    throw new IdentityDomainError(decision.policyCode, decision.reason);
  }

  if (!isNonEmptyString(cmd.idempotencyKey)) {
    throw new IdentityDomainError(
      'MISSING_IDEMPOTENCY_KEY',
      'Chave de idempotência obrigatória para emissão de credencial.'
    );
  }

  if (typeof deps.credentialRepository?.issueCredentialWithOutbox !== 'function') {
    throw new IdentityDomainError(
      'ATOMIC_OUTBOX_UNSUPPORTED',
      'Adaptador de credenciais não suporta transação atómica credencial + outbox.'
    );
  }

  const publicKeyPem = deps.trustedKeysById[cmd.keyId];
  if (!isNonEmptyString(publicKeyPem)) {
    throw new IdentityDomainError(
      'UNKNOWN_SIGNING_KEY_ID',
      `keyId ${cmd.keyId} ausente de trustedKeysById.`
    );
  }

  const issuedAt = cmd.issuedAt ?? new Date().toISOString();
  const issuedMs = Date.parse(issuedAt);
  if (!Number.isFinite(issuedMs)) {
    throw new IdentityDomainError('INVALID_ISSUED_AT', 'issuedAt inválido.');
  }

  validateIdentityValidityPolicy(deps.policy, issuedAt);
  const resolvedValidity = resolveDocumentValidityForAge(
    deps.policy,
    cmd.subjectAgeYears,
    issuedAt
  );

  const isLifetime = resolvedValidity.lifetimeDocumentValidity;
  const expiresAt = isLifetime ? null : resolvedValidity.expiresAtIso;
  if (isLifetime && expiresAt !== null) {
    throw new IdentityDomainError(
      'LIFETIME_EXPIRY_INVARIANT',
      'Credencial vitalícia exige obrigatoriamente expiresAt === null.'
    );
  }
  if (!isLifetime && (!expiresAt || !Number.isFinite(Date.parse(expiresAt)))) {
    throw new IdentityDomainError(
      'MISSING_POLICY_EXPIRY',
      'Política não vitalícia deve resolver data de expiração determinística.'
    );
  }

  const [identityStream, civilActs] = await Promise.all([
    deps.identityRepository.loadIdentityStream(cmd.citizenUid),
    deps.civilActRepository.listChainForSubjects([cmd.citizenUid]),
  ]);

  const projectedIdentity = verifyAndProjectIdentity({
    citizenUid: cmd.citizenUid,
    stream: identityStream,
    civilActs,
    crypto: deps.crypto,
    trustedKeysById: deps.trustedKeysById,
  });

  if (projectedIdentity.status !== 'ACTIVE' || !projectedIdentity.canIssueValidCredential) {
    throw new IdentityDomainError(
      'IDENTITY_NOT_ACTIVE',
      `Emissão bloqueada: estado da identidade é ${projectedIdentity.status}.`
    );
  }

  if (
    projectedIdentity.expiresAt !== null &&
    issuedMs > Date.parse(projectedIdentity.expiresAt)
  ) {
    throw new IdentityDomainError(
      'IDENTITY_DOCUMENT_EXPIRED',
      'Identidade encontra-se expirada na data de emissão.'
    );
  }

  const activeCredential = projectedIdentity.credentials.find(
    (c) =>
      c.credentialVersion === projectedIdentity.credentialVersion && c.status === 'ACTIVE'
  );
  if (!activeCredential) {
    throw new IdentityDomainError(
      'NO_ACTIVE_CREDENTIAL_VERSION',
      'Nenhuma versão de credencial ativa ancorada na identidade.'
    );
  }

  const existingByIdem = deps.credentialRepository.findByIdempotencyKey
    ? await deps.credentialRepository.findByIdempotencyKey(cmd.idempotencyKey)
    : null;

  if (existingByIdem) {
    if (
      existingByIdem.citizenUid !== cmd.citizenUid ||
      existingByIdem.credentialVersion !== projectedIdentity.credentialVersion ||
      existingByIdem.identityAsOfSequence !== projectedIdentity.lastSequence ||
      existingByIdem.identityAsOfEntryHash !== projectedIdentity.lastHash ||
      existingByIdem.birthActSequence !== projectedIdentity.birthActSequence ||
      existingByIdem.birthActEntryHash !== projectedIdentity.birthActEntryHash ||
      existingByIdem.isLifetime !== isLifetime ||
      existingByIdem.expiresAt !== expiresAt ||
      existingByIdem.issuerId !== cmd.issuerId ||
      existingByIdem.keyId !== cmd.keyId
    ) {
      throw new IdentityDomainError(
        'IDEMPOTENCY_CONFLICT',
        'Chave de idempotência já utilizada para parâmetros divergentes.'
      );
    }

    const replayCore: DigitalIdQrCorePayload = {
      credentialId: existingByIdem.id,
      nuiHash: existingByIdem.nuiHash,
      credentialVersion: existingByIdem.credentialVersion,
      issuedAt: existingByIdem.issuedAt,
      expiresAt: existingByIdem.expiresAt,
      isLifetime: existingByIdem.isLifetime,
      issuerId: existingByIdem.issuerId,
      keyId: existingByIdem.keyId,
    };

    return {
      record: existingByIdem,
      qrPayload: {
        ...replayCore,
        canonicalDigest: existingByIdem.canonicalDigest,
        signature: existingByIdem.signature,
      },
      idempotentReplay: true,
    };
  }

  const qrCore: DigitalIdQrCorePayload = {
    credentialId: cmd.credentialId,
    nuiHash: projectedIdentity.nuiHash,
    credentialVersion: projectedIdentity.credentialVersion,
    issuedAt,
    expiresAt,
    isLifetime,
    issuerId: cmd.issuerId,
    keyId: cmd.keyId,
  };

  const canonicalDigest = deps.crypto.hashCanonical(qrCore);
  const signature = deps.crypto.signPayload(qrCore);
  if (signature.alg !== 'Ed25519' || signature.payloadHashSha256 !== canonicalDigest) {
    throw new IdentityDomainError(
      'SIGNING_DIGEST_MISMATCH',
      'Assinatura Ed25519 divergente do digest canónico da credencial.'
    );
  }

  const selfVerified = deps.crypto.verifySignature(
    canonicalizeJson(qrCore),
    signature.signatureB64,
    publicKeyPem
  );
  if (!selfVerified) {
    throw new IdentityDomainError(
      'KEY_ID_PUBLIC_MISMATCH',
      `Assinatura gerada não corresponde à chave pública para keyId=${cmd.keyId}.`
    );
  }

  const aad = `SILA_CREDENTIAL:${cmd.credentialId}:${cmd.citizenUid}:${projectedIdentity.credentialVersion}`;
  const encryptedAttributes = deps.crypto.encryptPayload(cmd.fullAttributes, aad);

  const record: DigitalIdCredentialRecord = {
    id: cmd.credentialId,
    citizenUid: cmd.citizenUid,
    nuiHash: projectedIdentity.nuiHash,
    credentialVersion: projectedIdentity.credentialVersion,
    identityAsOfSequence: projectedIdentity.lastSequence,
    identityAsOfEntryHash: projectedIdentity.lastHash,
    birthActSequence: projectedIdentity.birthActSequence,
    birthActEntryHash: projectedIdentity.birthActEntryHash,
    policyVersion: resolvedValidity.policyVersion,
    policyLegalBasis: resolvedValidity.legalBasis,
    issuedAt,
    expiresAt,
    isLifetime,
    issuerId: cmd.issuerId,
    keyId: cmd.keyId,
    encryptedAttributes,
    canonicalDigest,
    signature,
    status: 'ACTIVE',
  };

  const outboxEvent: DomainEvent = {
    id: `EVT-CRED-${cmd.credentialId}`,
    aggregateId: cmd.citizenUid,
    aggregateType: 'IDENTITY',
    eventType: 'IDENTITY_DIGITAL_CREDENTIAL_ISSUED',
    payload: {
      credentialId: cmd.credentialId,
      citizenUid: cmd.citizenUid,
      nuiHash: projectedIdentity.nuiHash,
      credentialVersion: projectedIdentity.credentialVersion,
      identityAsOfSequence: projectedIdentity.lastSequence,
      identityAsOfEntryHash: projectedIdentity.lastHash,
      birthActSequence: projectedIdentity.birthActSequence,
      birthActEntryHash: projectedIdentity.birthActEntryHash,
      policyVersion: resolvedValidity.policyVersion,
      isLifetime,
      expiresAt,
      keyId: cmd.keyId,
    },
    idempotencyKey: `IDENTITY_DIGITAL_CREDENTIAL_ISSUED:${cmd.idempotencyKey}`,
    occurredAt: issuedAt,
    status: 'pending',
  };

  await deps.credentialRepository.issueCredentialWithOutbox({
    record,
    outboxEvents: [outboxEvent],
    idempotencyKey: cmd.idempotencyKey,
  });

  return {
    record,
    qrPayload: {
      ...qrCore,
      canonicalDigest,
      signature,
    },
    idempotentReplay: false,
  };
}

function isValidQrSchema(qr: DigitalIdQrPayload): boolean {
  if (!qr || typeof qr !== 'object') return false;
  if (
    !isNonEmptyString(qr.credentialId) ||
    !HEX_64_REGEX.test(qr.nuiHash) ||
    !Number.isInteger(qr.credentialVersion) ||
    qr.credentialVersion < 1 ||
    typeof qr.isLifetime !== 'boolean' ||
    !isNonEmptyString(qr.issuerId) ||
    !isNonEmptyString(qr.keyId)
  ) {
    return false;
  }

  if (qr.isLifetime) {
    if (qr.expiresAt !== null) return false;
  } else {
    if (!isNonEmptyString(qr.expiresAt) || !Number.isFinite(Date.parse(qr.expiresAt))) {
      return false;
    }
  }

  if (!Number.isFinite(Date.parse(qr.issuedAt))) return false;
  if (!HEX_64_REGEX.test(qr.canonicalDigest)) return false;

  return (
    Boolean(qr.signature) &&
    qr.signature.alg === 'Ed25519' &&
    isNonEmptyString(qr.signature.signatureB64) &&
    HEX_64_REGEX.test(qr.signature.payloadHashSha256)
  );
}

function evaluateIdentityRevocationList(params: {
  readonly qr: DigitalIdQrPayload;
  readonly revocationList?: SignedIdentityRevocationList | null;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly crypto: Pick<CivilCryptoPort, 'hashCanonical' | 'verifySignature'>;
  readonly verifiedAtMs: number;
  readonly maxRevocationAgeSeconds?: number;
}): {
  readonly revocationStatus: DigitalIdRevocationStatus;
  readonly revocationReason?: RevocationReason | CredentialInvalidationReason;
} {
  const rl = params.revocationList;
  if (!rl || typeof rl !== 'object') {
    return { revocationStatus: 'REVOCATION_STATUS_UNKNOWN' };
  }

  if (
    !Number.isInteger(rl.version) ||
    rl.version < 1 ||
    !Number.isInteger(rl.sequence) ||
    rl.sequence < 1 ||
    !isNonEmptyString(rl.issuerId) ||
    !isNonEmptyString(rl.keyId) ||
    !Number.isFinite(rl.maxFreshnessSeconds) ||
    rl.maxFreshnessSeconds <= 0 ||
    !Array.isArray(rl.entries) ||
    !HEX_64_REGEX.test(rl.canonicalDigest) ||
    !rl.signature ||
    rl.signature.alg !== 'Ed25519' ||
    !isNonEmptyString(rl.signature.signatureB64)
  ) {
    return { revocationStatus: 'REVOCATION_STATUS_UNKNOWN' };
  }

  const updatedAtMs = Date.parse(rl.updatedAt);
  if (!Number.isFinite(updatedAtMs) || updatedAtMs > params.verifiedAtMs) {
    return { revocationStatus: 'REVOCATION_STATUS_UNKNOWN' };
  }

  const effectiveFreshnessSec =
    params.maxRevocationAgeSeconds && params.maxRevocationAgeSeconds > 0
      ? Math.min(rl.maxFreshnessSeconds, params.maxRevocationAgeSeconds)
      : rl.maxFreshnessSeconds;

  if (params.verifiedAtMs - updatedAtMs > effectiveFreshnessSec * 1000) {
    return { revocationStatus: 'REVOCATION_STATUS_UNKNOWN' };
  }

  const rlPubKey = params.trustedKeysById[rl.keyId];
  if (!isNonEmptyString(rlPubKey)) {
    return { revocationStatus: 'REVOCATION_STATUS_UNKNOWN' };
  }

  const rlCore = {
    version: rl.version,
    sequence: rl.sequence,
    issuerId: rl.issuerId,
    keyId: rl.keyId,
    updatedAt: rl.updatedAt,
    maxFreshnessSeconds: rl.maxFreshnessSeconds,
    entries: rl.entries,
  };

  try {
    const recomputedDigest = params.crypto.hashCanonical(rlCore);
    if (
      recomputedDigest !== rl.canonicalDigest ||
      rl.signature.payloadHashSha256 !== rl.canonicalDigest
    ) {
      return { revocationStatus: 'REVOCATION_STATUS_UNKNOWN' };
    }

    const sigValid = params.crypto.verifySignature(
      canonicalizeJson(rlCore),
      rl.signature.signatureB64,
      rlPubKey
    );
    if (!sigValid) {
      return { revocationStatus: 'REVOCATION_STATUS_UNKNOWN' };
    }

    for (const entry of rl.entries) {
      if (
        !entry ||
        !isNonEmptyString(entry.credentialId) ||
        !HEX_64_REGEX.test(entry.nuiHash) ||
        !Number.isInteger(entry.credentialVersion) ||
        !Number.isFinite(Date.parse(entry.effectiveAt))
      ) {
        return { revocationStatus: 'REVOCATION_STATUS_UNKNOWN' };
      }
    }

    // Bind strictly to credentialId + nuiHash + credentialVersion; never infer status from an unsigned latestActiveVersion.
    const matched = rl.entries.find(
      (entry) =>
        entry.credentialId === params.qr.credentialId &&
        entry.nuiHash === params.qr.nuiHash &&
        entry.credentialVersion === params.qr.credentialVersion
    );

    if (!matched) {
      return { revocationStatus: 'ACTIVE' };
    }

    return matched.status === 'REVOKED'
      ? { revocationStatus: 'REVOKED', revocationReason: matched.reason }
      : { revocationStatus: 'SUPERSEDED', revocationReason: matched.reason };
  } catch {
    return { revocationStatus: 'REVOCATION_STATUS_UNKNOWN' };
  }
}

export function verifyDigitalIdCredentialOffline(
  input: VerifyDigitalIdOfflineInput
): VerifyDigitalIdOfflineResult {
  const verifiedAt = input.verifiedAt ?? new Date().toISOString();
  const verifiedAtMs = Date.parse(verifiedAt);

  if (!Number.isFinite(verifiedAtMs) || !isValidQrSchema(input.qrPayload)) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus: 'REVOCATION_STATUS_UNKNOWN',
      temporalValid: false,
      reasonCode: 'INVALID_CREDENTIAL_SCHEMA',
      verifiedAt,
      offlineLimits: OFFLINE_LIMITS,
    };
  }

  const qr = input.qrPayload;
  const revocationEval = evaluateIdentityRevocationList({
    qr,
    revocationList: input.revocationList,
    trustedKeysById: input.trustedKeysById,
    crypto: input.crypto,
    verifiedAtMs,
    maxRevocationAgeSeconds: input.maxRevocationAgeSeconds,
  });

  const issuedMs = Date.parse(qr.issuedAt);
  const notExpired =
    qr.isLifetime === true
      ? qr.expiresAt === null
      : qr.expiresAt !== null && verifiedAtMs <= Date.parse(qr.expiresAt);
  const temporalValid = issuedMs <= verifiedAtMs && notExpired;

  const publicKeyPem = input.trustedKeysById[qr.keyId];
  if (!isNonEmptyString(publicKeyPem)) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus: revocationEval.revocationStatus,
      ...(revocationEval.revocationReason !== undefined
        ? { revocationReason: revocationEval.revocationReason }
        : {}),
      temporalValid,
      reasonCode: 'UNKNOWN_TRUSTED_KEY_ID',
      verifiedAt,
      offlineLimits: OFFLINE_LIMITS,
    };
  }

  const qrCore: DigitalIdQrCorePayload = {
    credentialId: qr.credentialId,
    nuiHash: qr.nuiHash,
    credentialVersion: qr.credentialVersion,
    issuedAt: qr.issuedAt,
    expiresAt: qr.expiresAt,
    isLifetime: qr.isLifetime,
    issuerId: qr.issuerId,
    keyId: qr.keyId,
  };

  let digestMatch = false;
  let sigValid = false;
  try {
    const recomputedDigest = input.crypto.hashCanonical(qrCore);
    digestMatch =
      recomputedDigest === qr.canonicalDigest &&
      qr.signature.payloadHashSha256 === qr.canonicalDigest;
    if (digestMatch) {
      sigValid = input.crypto.verifySignature(
        canonicalizeJson(qrCore),
        qr.signature.signatureB64,
        publicKeyPem
      );
    }
  } catch {
    digestMatch = false;
    sigValid = false;
  }

  if (!digestMatch) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus: revocationEval.revocationStatus,
      ...(revocationEval.revocationReason !== undefined
        ? { revocationReason: revocationEval.revocationReason }
        : {}),
      temporalValid,
      reasonCode: 'CANONICAL_DIGEST_MISMATCH',
      verifiedAt,
      offlineLimits: OFFLINE_LIMITS,
    };
  }

  if (!sigValid) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus: revocationEval.revocationStatus,
      ...(revocationEval.revocationReason !== undefined
        ? { revocationReason: revocationEval.revocationReason }
        : {}),
      temporalValid,
      reasonCode: 'INVALID_ED25519_SIGNATURE',
      verifiedAt,
      offlineLimits: OFFLINE_LIMITS,
    };
  }

  if (!temporalValid) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus: revocationEval.revocationStatus,
      ...(revocationEval.revocationReason !== undefined
        ? { revocationReason: revocationEval.revocationReason }
        : {}),
      temporalValid: false,
      reasonCode: issuedMs > verifiedAtMs ? 'ISSUED_IN_FUTURE' : 'CREDENTIAL_EXPIRED',
      verifiedAt,
      offlineLimits: OFFLINE_LIMITS,
    };
  }

  return {
    cryptoStatus: 'CRYPTOGRAPHICALLY_VALID',
    revocationStatus: revocationEval.revocationStatus,
    ...(revocationEval.revocationReason !== undefined
      ? { revocationReason: revocationEval.revocationReason }
      : {}),
    temporalValid: true,
    reasonCode: 'VERIFIED_OFFLINE',
    verifiedAt,
    offlineLimits: OFFLINE_LIMITS,
  };
}
