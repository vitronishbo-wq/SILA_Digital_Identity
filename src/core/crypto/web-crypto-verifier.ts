/**
 * SILA GovOS — Fase 04.C: Verificação Offline Browser via Web Crypto (Ed25519 + SHA-256)
 *
 * - Zero imports de node:crypto, node:*, Express ou firebase-admin.
 * - Paridade byte a byte com src/infrastructure/crypto/envelope.ts e civil-crypto-adapter.ts
 *   reutilizando canonicalizeJson de src/core/domain/civil-registry.ts.
 * - Falha fechada caso Web Crypto ou suporte nativo a Ed25519 SPKI esteja ausente.
 * - Separação estrita entre cryptoStatus, temporalidade/janela QR e revocationStatus.
 */

import type {
  CertificateQrCorePayload,
  CertificateQrPayload,
  OfflineCertificateVerificationResult,
  OfflineCryptoStatus,
  OfflineRevocationStatus,
  QrWindowStatus,
  SignedRevocationList,
} from '../application/certificate-issuer';
import type {
  DigitalIdCryptoStatus,
  DigitalIdQrCorePayload,
  DigitalIdQrPayload,
  DigitalIdRevocationStatus,
  OfflineVerificationLimits,
  SignedIdentityRevocationList,
  VerifyDigitalIdOfflineResult,
} from '../application/identity-credential-issuer';
import type {
  CredentialInvalidationReason,
  RevocationReason,
} from '../domain/citizen-identity';
import { canonicalizeJson } from '../domain/civil-registry';

const HEX_64_REGEX = /^[a-f0-9]{64}$/i;
const UTF8_ENCODER = new TextEncoder();

export const BROWSER_OFFLINE_LIMITS: OfflineVerificationLimits = {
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

export function buildTrustedKeysMap(params: {
  readonly trustedKeysJson?: string;
  readonly defaultKeyId?: string;
  readonly defaultPublicKeyPem?: string;
  readonly manualKeyId?: string;
  readonly manualPublicKeyPem?: string;
}): Record<string, string> {
  const keys: Record<string, string> = {};

  if (params.trustedKeysJson && params.trustedKeysJson.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(params.trustedKeysJson) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (k.trim() && typeof v === 'string' && v.trim()) {
          keys[k.trim()] = v.trim();
        }
      }
    } catch {
      // Malformed trustedKeysJson ignored -> fail-closed via missing keyId
    }
  }

  if (params.defaultPublicKeyPem && params.defaultPublicKeyPem.trim()) {
    const keyId = params.defaultKeyId?.trim() || 'sila-ed25519-k1';
    keys[keyId] = params.defaultPublicKeyPem.trim();
  }

  if (params.manualKeyId?.trim() && params.manualPublicKeyPem?.trim()) {
    keys[params.manualKeyId.trim()] = params.manualPublicKeyPem.trim();
  }

  return keys;
}

export interface BrowserOfflineIdentityVerifyInput {
  readonly qrPayload: DigitalIdQrPayload;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly revocationList?: SignedIdentityRevocationList | null;
  readonly verifiedAt?: string;
  readonly maxRevocationAgeSeconds?: number;
}

export interface BrowserOfflineCertificateVerifyInput {
  readonly qrPayload: CertificateQrPayload;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly revocationList?: SignedRevocationList | null;
  readonly verifiedAt?: string;
  readonly maxRevocationAgeSeconds?: number;
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function getWebCryptoSubtle(): SubtleCrypto | null {
  const subtle = globalThis.crypto?.subtle;
  if (
    !subtle ||
    typeof subtle.digest !== 'function' ||
    typeof subtle.importKey !== 'function' ||
    typeof subtle.verify !== 'function'
  ) {
    return null;
  }
  return subtle;
}

function decodeBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> | null {
  const cleaned = b64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return null;
  }
  try {
    const binary = globalThis.atob(cleaned);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function parseSpkiPemToDer(pem: string): Uint8Array<ArrayBuffer> | null {
  const normalized = pem.replace(/\\n/g, '\n').trim();
  const match = normalized.match(
    /^-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----$/
  );
  if (!match) return null;
  return decodeBase64ToBytes(match[1]);
}

function toUtf8Bytes(text: string): Uint8Array<ArrayBuffer> {
  const encoded = UTF8_ENCODER.encode(text);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

async function sha256HexCanonical(
  subtle: SubtleCrypto,
  payload: unknown
): Promise<string> {
  const canonicalUtf8 = canonicalizeJson(payload);
  const digestBuf = await subtle.digest('SHA-256', toUtf8Bytes(canonicalUtf8));
  const bytes = new Uint8Array(digestBuf);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function verifyEd25519WithWebCrypto(
  subtle: SubtleCrypto,
  canonicalUtf8: string,
  signatureB64: string,
  publicKeyPem: string
): Promise<{ readonly supported: boolean; readonly valid: boolean }> {
  const spkiDer = parseSpkiPemToDer(publicKeyPem);
  const sigBytes = decodeBase64ToBytes(signatureB64.trim());
  if (!spkiDer || !sigBytes || sigBytes.byteLength !== 64) {
    return { supported: true, valid: false };
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await subtle.importKey(
      'spki',
      spkiDer,
      { name: 'Ed25519' },
      false,
      ['verify']
    );
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotSupportedError') {
      return { supported: false, valid: false };
    }
    return { supported: true, valid: false };
  }

  try {
    const valid = await subtle.verify(
      { name: 'Ed25519' },
      cryptoKey,
      sigBytes,
      toUtf8Bytes(canonicalUtf8)
    );
    return { supported: true, valid };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotSupportedError') {
      return { supported: false, valid: false };
    }
    return { supported: true, valid: false };
  }
}

function isValidDigitalIdQrSchema(qr: DigitalIdQrPayload): boolean {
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

function isValidCertificateQrSchema(qr: CertificateQrPayload): boolean {
  if (!qr || typeof qr !== 'object') return false;
  if (
    !isNonEmptyString(qr.certificateId) ||
    !isNonEmptyString(qr.subjectUid) ||
    !isNonEmptyString(qr.issuer) ||
    !isNonEmptyString(qr.keyId) ||
    !isNonEmptyString(qr.purpose)
  ) {
    return false;
  }
  if (!['BIRTH', 'MARRIAGE', 'DEATH', 'NARRATIVE'].includes(qr.certificateType)) {
    return false;
  }
  if (!Number.isInteger(qr.asOfSequence) || qr.asOfSequence < 1) {
    return false;
  }
  if (
    !HEX_64_REGEX.test(qr.asOfEntryHash) ||
    !HEX_64_REGEX.test(qr.stateHash) ||
    !HEX_64_REGEX.test(qr.canonicalDigest)
  ) {
    return false;
  }
  if (
    !qr.signature ||
    qr.signature.alg !== 'Ed25519' ||
    !isNonEmptyString(qr.signature.signatureB64) ||
    !HEX_64_REGEX.test(qr.signature.payloadHashSha256)
  ) {
    return false;
  }
  return (
    Number.isFinite(Date.parse(qr.approvalDate)) &&
    Number.isFinite(Date.parse(qr.issuedAt)) &&
    Number.isFinite(Date.parse(qr.qrNotBefore)) &&
    Number.isFinite(Date.parse(qr.qrValidUntil))
  );
}

async function evaluateIdentityRevocationListBrowser(params: {
  readonly subtle: SubtleCrypto;
  readonly qr: DigitalIdQrPayload;
  readonly revocationList?: SignedIdentityRevocationList | null;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly verifiedAtMs: number;
  readonly maxRevocationAgeSeconds?: number;
}): Promise<{
  readonly revocationStatus: DigitalIdRevocationStatus;
  readonly revocationReason?: RevocationReason | CredentialInvalidationReason;
}> {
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
    const recomputedDigest = await sha256HexCanonical(params.subtle, rlCore);
    if (
      recomputedDigest !== rl.canonicalDigest.toLowerCase() ||
      rl.signature.payloadHashSha256.toLowerCase() !== rl.canonicalDigest.toLowerCase()
    ) {
      return { revocationStatus: 'REVOCATION_STATUS_UNKNOWN' };
    }

    const sigCheck = await verifyEd25519WithWebCrypto(
      params.subtle,
      canonicalizeJson(rlCore),
      rl.signature.signatureB64,
      rlPubKey
    );
    if (!sigCheck.supported || !sigCheck.valid) {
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

async function evaluateCertificateRevocationListBrowser(params: {
  readonly subtle: SubtleCrypto;
  readonly certificateId: string;
  readonly revocationList?: SignedRevocationList | null;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly verifiedAtMs: number;
  readonly maxRevocationAgeSeconds?: number;
}): Promise<OfflineRevocationStatus> {
  const rl = params.revocationList;
  if (!rl || typeof rl !== 'object') {
    return 'REVOCATION_STATUS_UNKNOWN';
  }
  if (
    !Number.isInteger(rl.version) ||
    rl.version < 1 ||
    !isNonEmptyString(rl.issuer) ||
    !isNonEmptyString(rl.keyId) ||
    !Number.isFinite(rl.maxFreshnessSeconds) ||
    rl.maxFreshnessSeconds <= 0 ||
    !Array.isArray(rl.entries) ||
    !HEX_64_REGEX.test(rl.canonicalDigest) ||
    !rl.signature ||
    rl.signature.alg !== 'Ed25519' ||
    !isNonEmptyString(rl.signature.signatureB64)
  ) {
    return 'REVOCATION_STATUS_UNKNOWN';
  }

  const updatedAtMs = Date.parse(rl.updatedAt);
  if (!Number.isFinite(updatedAtMs) || updatedAtMs > params.verifiedAtMs) {
    return 'REVOCATION_STATUS_UNKNOWN';
  }

  const effectiveFreshnessSec =
    params.maxRevocationAgeSeconds && params.maxRevocationAgeSeconds > 0
      ? Math.min(rl.maxFreshnessSeconds, params.maxRevocationAgeSeconds)
      : rl.maxFreshnessSeconds;

  if (params.verifiedAtMs - updatedAtMs > effectiveFreshnessSec * 1000) {
    return 'REVOCATION_STATUS_UNKNOWN';
  }

  const publicKeyPem = params.trustedKeysById[rl.keyId];
  if (!isNonEmptyString(publicKeyPem)) {
    return 'REVOCATION_STATUS_UNKNOWN';
  }

  const rlCore = {
    version: rl.version,
    issuer: rl.issuer,
    keyId: rl.keyId,
    updatedAt: rl.updatedAt,
    maxFreshnessSeconds: rl.maxFreshnessSeconds,
    entries: rl.entries,
  };

  try {
    const recomputedDigest = await sha256HexCanonical(params.subtle, rlCore);
    if (
      recomputedDigest !== rl.canonicalDigest.toLowerCase() ||
      rl.signature.payloadHashSha256.toLowerCase() !== rl.canonicalDigest.toLowerCase()
    ) {
      return 'REVOCATION_STATUS_UNKNOWN';
    }

    const sigCheck = await verifyEd25519WithWebCrypto(
      params.subtle,
      canonicalizeJson(rlCore),
      rl.signature.signatureB64,
      publicKeyPem
    );
    if (!sigCheck.supported || !sigCheck.valid) {
      return 'REVOCATION_STATUS_UNKNOWN';
    }

    const isRevoked = rl.entries.some(
      (entry) => entry && entry.certificateId === params.certificateId
    );
    return isRevoked ? 'REVOKED' : 'ACTIVE';
  } catch {
    return 'REVOCATION_STATUS_UNKNOWN';
  }
}

export async function verifyDigitalIdCredentialBrowserOffline(
  input: BrowserOfflineIdentityVerifyInput
): Promise<VerifyDigitalIdOfflineResult> {
  const verifiedAt = input.verifiedAt ?? new Date().toISOString();
  const verifiedAtMs = Date.parse(verifiedAt);

  if (!Number.isFinite(verifiedAtMs) || !isValidDigitalIdQrSchema(input.qrPayload)) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus: 'REVOCATION_STATUS_UNKNOWN',
      temporalValid: false,
      reasonCode: 'INVALID_CREDENTIAL_SCHEMA',
      verifiedAt,
      offlineLimits: BROWSER_OFFLINE_LIMITS,
    };
  }

  const subtle = getWebCryptoSubtle();
  if (!subtle) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus: 'REVOCATION_STATUS_UNKNOWN',
      temporalValid: false,
      reasonCode: 'WEB_CRYPTO_UNAVAILABLE',
      verifiedAt,
      offlineLimits: BROWSER_OFFLINE_LIMITS,
    };
  }

  const qr = input.qrPayload;
  const revocationEval = await evaluateIdentityRevocationListBrowser({
    subtle,
    qr,
    revocationList: input.revocationList,
    trustedKeysById: input.trustedKeysById,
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
      offlineLimits: BROWSER_OFFLINE_LIMITS,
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
  let ed25519Supported = true;
  let sigValid = false;

  try {
    const recomputedDigest = await sha256HexCanonical(subtle, qrCore);
    digestMatch =
      recomputedDigest === qr.canonicalDigest.toLowerCase() &&
      qr.signature.payloadHashSha256.toLowerCase() === qr.canonicalDigest.toLowerCase();

    if (digestMatch) {
      const sigResult = await verifyEd25519WithWebCrypto(
        subtle,
        canonicalizeJson(qrCore),
        qr.signature.signatureB64,
        publicKeyPem
      );
      ed25519Supported = sigResult.supported;
      sigValid = sigResult.valid;
    }
  } catch {
    digestMatch = false;
    sigValid = false;
  }

  if (!ed25519Supported) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus: revocationEval.revocationStatus,
      ...(revocationEval.revocationReason !== undefined
        ? { revocationReason: revocationEval.revocationReason }
        : {}),
      temporalValid,
      reasonCode: 'WEB_CRYPTO_ED25519_UNSUPPORTED',
      verifiedAt,
      offlineLimits: BROWSER_OFFLINE_LIMITS,
    };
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
      offlineLimits: BROWSER_OFFLINE_LIMITS,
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
      offlineLimits: BROWSER_OFFLINE_LIMITS,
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
      offlineLimits: BROWSER_OFFLINE_LIMITS,
    };
  }

  const cryptoStatus: DigitalIdCryptoStatus = 'CRYPTOGRAPHICALLY_VALID';
  return {
    cryptoStatus,
    revocationStatus: revocationEval.revocationStatus,
    ...(revocationEval.revocationReason !== undefined
      ? { revocationReason: revocationEval.revocationReason }
      : {}),
    temporalValid: true,
    reasonCode: 'VERIFIED_OFFLINE_WEB_CRYPTO',
    verifiedAt,
    offlineLimits: BROWSER_OFFLINE_LIMITS,
  };
}

export async function verifyCertificateBrowserOffline(
  input: BrowserOfflineCertificateVerifyInput
): Promise<OfflineCertificateVerificationResult> {
  const verifiedAt = input.verifiedAt ?? new Date().toISOString();
  const verifiedAtMs = Date.parse(verifiedAt);
  const replayMitigationNote = 'QR_OPERATIONAL_WINDOW_ONLY_NO_OFFLINE_REPLAY_GUARANTEE' as const;

  if (!Number.isFinite(verifiedAtMs) || !isValidCertificateQrSchema(input.qrPayload)) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus: 'REVOCATION_STATUS_UNKNOWN',
      temporalCoherenceValid: false,
      qrWindowStatus: 'INVALID',
      replayMitigationNote,
      reasonCode: 'INVALID_CERTIFICATE_SCHEMA',
      verifiedAt,
    };
  }

  const subtle = getWebCryptoSubtle();
  if (!subtle) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus: 'REVOCATION_STATUS_UNKNOWN',
      temporalCoherenceValid: false,
      qrWindowStatus: 'INVALID',
      replayMitigationNote,
      reasonCode: 'WEB_CRYPTO_UNAVAILABLE',
      verifiedAt,
    };
  }

  const qr = input.qrPayload;
  const revocationStatus: OfflineRevocationStatus =
    await evaluateCertificateRevocationListBrowser({
      subtle,
      certificateId: qr.certificateId,
      revocationList: input.revocationList,
      trustedKeysById: input.trustedKeysById,
      verifiedAtMs,
      maxRevocationAgeSeconds: input.maxRevocationAgeSeconds,
    });

  const approvalMs = Date.parse(qr.approvalDate);
  const issuedMs = Date.parse(qr.issuedAt);
  const qrNotBeforeMs = Date.parse(qr.qrNotBefore);
  const qrValidUntilMs = Date.parse(qr.qrValidUntil);

  const temporalCoherenceValid = approvalMs <= issuedMs && issuedMs <= verifiedAtMs;

  let qrWindowStatus: QrWindowStatus;
  if (qrNotBeforeMs > qrValidUntilMs) {
    qrWindowStatus = 'INVALID';
  } else if (verifiedAtMs < qrNotBeforeMs) {
    qrWindowStatus = 'NOT_YET_VALID';
  } else if (verifiedAtMs > qrValidUntilMs) {
    qrWindowStatus = 'EXPIRED';
  } else {
    qrWindowStatus = 'WITHIN_WINDOW';
  }

  const publicKeyPem = input.trustedKeysById[qr.keyId];
  if (!isNonEmptyString(publicKeyPem)) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus,
      temporalCoherenceValid,
      qrWindowStatus,
      replayMitigationNote,
      reasonCode: 'UNKNOWN_TRUSTED_KEY_ID',
      verifiedAt,
    };
  }

  const qrCore: CertificateQrCorePayload = {
    certificateId: qr.certificateId,
    subjectUid: qr.subjectUid,
    certificateType: qr.certificateType,
    asOfSequence: qr.asOfSequence,
    asOfEntryHash: qr.asOfEntryHash,
    stateHash: qr.stateHash,
    approvalDate: qr.approvalDate,
    issuedAt: qr.issuedAt,
    qrNotBefore: qr.qrNotBefore,
    qrValidUntil: qr.qrValidUntil,
    issuer: qr.issuer,
    keyId: qr.keyId,
    purpose: qr.purpose,
  };

  let digestMatches = false;
  let ed25519Supported = true;
  let signatureValid = false;

  try {
    const recomputedDigest = await sha256HexCanonical(subtle, qrCore);
    digestMatches =
      recomputedDigest === qr.canonicalDigest.toLowerCase() &&
      qr.signature.payloadHashSha256.toLowerCase() === qr.canonicalDigest.toLowerCase();

    if (digestMatches) {
      const sigResult = await verifyEd25519WithWebCrypto(
        subtle,
        canonicalizeJson(qrCore),
        qr.signature.signatureB64,
        publicKeyPem
      );
      ed25519Supported = sigResult.supported;
      signatureValid = sigResult.valid;
    }
  } catch {
    digestMatches = false;
    signatureValid = false;
  }

  if (!ed25519Supported) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus,
      temporalCoherenceValid,
      qrWindowStatus,
      replayMitigationNote,
      reasonCode: 'WEB_CRYPTO_ED25519_UNSUPPORTED',
      verifiedAt,
    };
  }

  if (!digestMatches) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus,
      temporalCoherenceValid,
      qrWindowStatus,
      replayMitigationNote,
      reasonCode: 'CANONICAL_DIGEST_MISMATCH',
      verifiedAt,
    };
  }

  if (!signatureValid) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus,
      temporalCoherenceValid,
      qrWindowStatus,
      replayMitigationNote,
      reasonCode: 'INVALID_ED25519_SIGNATURE',
      verifiedAt,
    };
  }

  if (!temporalCoherenceValid) {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus,
      temporalCoherenceValid: false,
      qrWindowStatus,
      replayMitigationNote,
      reasonCode: 'TEMPORAL_COHERENCE_FAILED',
      verifiedAt,
    };
  }

  if (qrWindowStatus !== 'WITHIN_WINDOW') {
    return {
      cryptoStatus: 'INVALID',
      revocationStatus,
      temporalCoherenceValid: true,
      qrWindowStatus,
      replayMitigationNote,
      reasonCode: `QR_WINDOW_${qrWindowStatus}`,
      verifiedAt,
    };
  }

  const cryptoStatus: OfflineCryptoStatus = 'CRYPTOGRAPHICALLY_VALID';
  return {
    cryptoStatus,
    revocationStatus,
    temporalCoherenceValid: true,
    qrWindowStatus: 'WITHIN_WINDOW',
    replayMitigationNote,
    reasonCode: 'VERIFIED_OFFLINE_WEB_CRYPTO',
    verifiedAt,
  };
}
