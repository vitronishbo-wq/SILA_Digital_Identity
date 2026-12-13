/**
 * SILA GovOS — Fase 05.A: Camada Comercial B2B e-KYC & Recibo de Evidência Contratual
 * Hexagonal Application Service (zero Firebase, HTTP, or node:crypto imports).
 *
 * - Reutiliza Fase 01 (evaluateAccess), Fase 02 (CivilCryptoPort, canonicalizeJson)
 *   e Fase 03.C (verifyDigitalIdCredentialOffline) sem duplicar criptografia nem canonicalização.
 * - Validação integral de consentimento via ConsentLookupPort + allowlist fechada RequestedClaimKey.
 * - Cálculo SHA-256 server-side sobre documentBytes (nunca confia em hash enviado pelo cliente).
 * - Preservação estrita de REVOCATION_STATUS_UNKNOWN (nunca promove para ACTIVE).
 * - Gravação atómica de sessão/recibo + evento outbox via B2bEvidenceRepositoryPort.
 */

import {
  evaluateAccess,
  type AccessSubject,
  type Permission,
  type SessionState,
} from '../domain/access-control';
import {
  B2bDomainError,
  validateRequestedClaimKeys,
  type B2bEvidenceRepositoryPort,
  type ConsentLookupPort,
  type ContractEvidenceReceipt,
  type ContractEvidenceReceiptCore,
  type ContractEvidenceRequest,
  type EkycVerificationSession,
  type EkycVerificationSessionCore,
  type ReceiptIdempotencyBinding,
  type RequestedClaimKey,
  type TrustedConsentRecord,
  type TrustedDocumentResolverPort,
} from '../domain/b2b-verification';
import { canonicalizeJson, type CivilCryptoPort } from '../domain/civil-registry';
import type { DomainEvent } from '../domain/identity';
import {
  verifyDigitalIdCredentialOffline,
  type DigitalIdQrPayload,
  type DigitalIdRevocationStatus,
  type SignedIdentityRevocationList,
} from './identity-credential-issuer';

const DEFAULT_SESSION_TTL_SECONDS = 900;
const HEX_64_REGEX = /^[a-f0-9]{64}$/i;

export interface B2bAuthContext {
  readonly subject: AccessSubject;
  readonly session: SessionState;
  readonly purpose: string;
  readonly targetTerritory?: string;
}

export interface CreateEkycSessionCommand {
  readonly sessionId: string;
  readonly idempotencyKey: string;
  readonly relyingPartyOrgId: string;
  readonly subjectUid: string;
  readonly consentId: string;
  readonly purpose: string;
  readonly requestedClaims: readonly unknown[];
  readonly qrPayload: DigitalIdQrPayload;
  readonly revocationList?: SignedIdentityRevocationList | null;
  readonly maxRevocationAgeSeconds?: number;
  readonly disclosedAttributes?: Readonly<Record<string, unknown>>;
  readonly keyId: string;
  readonly verifiedAt?: string;
  readonly sessionTtlSeconds?: number;
  readonly auth: B2bAuthContext;
}

export interface CreateEkycSessionResult {
  readonly session: EkycVerificationSession;
  readonly idempotentReplay: boolean;
}

export interface SignContractEvidenceCommand {
  readonly request: ContractEvidenceRequest;
  readonly qrPayload?: DigitalIdQrPayload;
  readonly revocationList?: SignedIdentityRevocationList | null;
  readonly maxRevocationAgeSeconds?: number;
  readonly auth: B2bAuthContext;
}

export interface SignContractEvidenceResult {
  readonly receipt: ContractEvidenceReceipt;
  readonly idempotentReplay: boolean;
}

export interface B2bEkycServiceDeps {
  readonly consentLookup: ConsentLookupPort;
  readonly evidenceRepository: B2bEvidenceRepositoryPort;
  readonly crypto: CivilCryptoPort;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly documentResolver?: TrustedDocumentResolverPort;
  readonly hashRawBytes?: (bytes: Uint8Array) => string | Promise<string>;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseValidIsoMs(iso: string, fieldName: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new B2bDomainError('INVALID_ISO_TIMESTAMP', `Data ISO inválida em ${fieldName}.`);
  }
  return ms;
}

function assertAtomicRepository(repo: B2bEvidenceRepositoryPort): void {
  if (
    !repo ||
    typeof repo.findSessionById !== 'function' ||
    typeof repo.findSessionByIdempotencyKey !== 'function' ||
    typeof repo.saveSessionWithOutbox !== 'function' ||
    typeof repo.findReceiptByIdempotency !== 'function' ||
    typeof repo.saveReceiptWithOutbox !== 'function'
  ) {
    throw new B2bDomainError(
      'ATOMIC_PERSISTENCE_UNSUPPORTED',
      'B2bEvidenceRepositoryPort exige persistência atómica real de sessão/recibo e outbox.'
    );
  }
}

function assertAuthorized(
  auth: B2bAuthContext,
  permission: Permission,
  expectedPurpose: string
): void {
  if (!auth || !auth.purpose || auth.purpose.trim() !== expectedPurpose.trim()) {
    throw new B2bDomainError(
      'AUTH_PURPOSE_MISMATCH',
      'Finalidade de autorização divergente da finalidade do pedido B2B.'
    );
  }

  const decision = evaluateAccess({
    subject: auth.subject,
    session: auth.session,
    resource: 'VALIDATION',
    permission,
    purpose: auth.purpose,
    targetTerritory: auth.targetTerritory,
  });

  if (!decision.allowed) {
    throw new B2bDomainError(decision.policyCode, decision.reason);
  }
}

function verifyConsentCryptographicSignature(params: {
  readonly consent: TrustedConsentRecord;
  readonly crypto: CivilCryptoPort;
  readonly trustedKeysById: Readonly<Record<string, string>>;
}): void {
  const { consent, crypto, trustedKeysById } = params;

  if (
    !consent.signature ||
    consent.signature.alg !== 'Ed25519' ||
    !HEX_64_REGEX.test(consent.signature.payloadHashSha256) ||
    !isNonEmptyString(consent.signature.signatureB64)
  ) {
    throw new B2bDomainError(
      'CONSENT_SIGNATURE_INVALID',
      'Envelope de assinatura do consentimento inválido.'
    );
  }

  const consentCore = {
    id: consent.id,
    subjectUid: consent.subjectUid,
    relyingPartyId: consent.relyingPartyId,
    purpose: consent.purpose,
    minimizedScopes: consent.minimizedScopes,
    status: consent.status,
    grantedAt: consent.grantedAt,
    expiresAt: consent.expiresAt,
    ...(consent.revokedAt !== undefined ? { revokedAt: consent.revokedAt } : {}),
  };

  const expectedDigest = crypto.hashCanonical(consentCore);
  if (consent.signature.payloadHashSha256 !== expectedDigest) {
    throw new B2bDomainError(
      'CONSENT_DIGEST_MISMATCH',
      'Digest canónico do consentimento não corresponde à assinatura registada.'
    );
  }

  const canonicalUtf8 = canonicalizeJson(consentCore);
  if (consent.keyId !== undefined) {
    const keyPem = trustedKeysById[consent.keyId];
    if (!isNonEmptyString(keyPem)) {
      throw new B2bDomainError(
        'CONSENT_UNKNOWN_KEY_ID',
        `Chave pública confiável ausente para consentimento (${consent.keyId}).`
      );
    }
    if (!crypto.verifySignature(canonicalUtf8, consent.signature.signatureB64, keyPem)) {
      throw new B2bDomainError(
        'CONSENT_SIGNATURE_INVALID',
        'Assinatura Ed25519 do consentimento inválida.'
      );
    }
    return;
  }

  const trustedPems = Object.values(trustedKeysById).filter((pem) => isNonEmptyString(pem));
  if (
    trustedPems.length === 0 ||
    !trustedPems.some((pem) => crypto.verifySignature(canonicalUtf8, consent.signature.signatureB64, pem))
  ) {
    throw new B2bDomainError(
      'CONSENT_SIGNATURE_INVALID',
      'Assinatura Ed25519 do consentimento não verificada pelas chaves confiáveis.'
    );
  }
}

async function loadAndValidateConsent(params: {
  readonly consentId: string;
  readonly subjectUid: string;
  readonly relyingPartyOrgId: string;
  readonly purpose: string;
  readonly asOfIso: string;
  readonly consentLookup: ConsentLookupPort;
  readonly crypto: CivilCryptoPort;
  readonly trustedKeysById: Readonly<Record<string, string>>;
}): Promise<TrustedConsentRecord> {
  const consent = await params.consentLookup.findConsentById(params.consentId);
  if (!consent) {
    throw new B2bDomainError(
      'CONSENT_NOT_FOUND',
      `Consentimento ${params.consentId} não encontrado na persistência confiável.`
    );
  }

  if (consent.subjectUid !== params.subjectUid) {
    throw new B2bDomainError(
      'CONSENT_SUBJECT_MISMATCH',
      'Consentimento não pertence ao titular indicado.'
    );
  }

  if (consent.relyingPartyId !== params.relyingPartyOrgId) {
    throw new B2bDomainError(
      'CONSENT_RELYING_PARTY_MISMATCH',
      'Consentimento não foi concedido à entidade requerente.'
    );
  }

  if (consent.purpose !== params.purpose) {
    throw new B2bDomainError(
      'CONSENT_PURPOSE_MISMATCH',
      'Finalidade solicitada diverge da finalidade explícita do consentimento.'
    );
  }

  if (consent.status !== 'active' || consent.revokedAt !== undefined) {
    throw new B2bDomainError(
      'CONSENT_REVOKED',
      `Consentimento ${params.consentId} revogado ou inativo.`
    );
  }

  const asOfMs = parseValidIsoMs(params.asOfIso, 'verifiedAt');
  const grantedMs = parseValidIsoMs(consent.grantedAt, 'consent.grantedAt');
  const expiresMs = parseValidIsoMs(consent.expiresAt, 'consent.expiresAt');

  if (asOfMs < grantedMs) {
    throw new B2bDomainError(
      'CONSENT_NOT_YET_EFFECTIVE',
      'Consentimento ainda não iniciou vigência.'
    );
  }

  if (asOfMs > expiresMs) {
    throw new B2bDomainError('CONSENT_EXPIRED', 'Consentimento expirado.');
  }

  verifyConsentCryptographicSignature({
    consent,
    crypto: params.crypto,
    trustedKeysById: params.trustedKeysById,
  });

  return consent;
}

function buildMinimizedVerifiedClaims(params: {
  readonly requestedClaims: readonly RequestedClaimKey[];
  readonly qrPayload: DigitalIdQrPayload;
  readonly disclosedAttributes?: Readonly<Record<string, unknown>>;
}): Readonly<Partial<Record<RequestedClaimKey, string | boolean>>> {
  const claims: Partial<Record<RequestedClaimKey, string | boolean>> = {};
  const attrs = params.disclosedAttributes ?? {};

  for (const key of params.requestedClaims) {
    switch (key) {
      case 'credential_validity':
        claims.credential_validity = true;
        break;
      case 'nui_hash':
        claims.nui_hash = params.qrPayload.nuiHash;
        break;
      case 'age_over_18':
      case 'age_over_21': {
        const val = attrs[key];
        if (typeof val !== 'boolean') {
          throw new B2bDomainError(
            'MISSING_VERIFIED_CLAIM_VALUE',
            `Atributo booleano '${key}' obrigatório para claim solicitada.`
          );
        }
        claims[key] = val;
        break;
      }
      case 'full_name':
      case 'nationality':
      case 'birth_date':
      case 'province_of_residence': {
        const val = attrs[key];
        if (!isNonEmptyString(val)) {
          throw new B2bDomainError(
            'MISSING_VERIFIED_CLAIM_VALUE',
            `Atributo textual '${key}' obrigatório para claim solicitada.`
          );
        }
        claims[key] = val.trim();
        break;
      }
    }
  }

  return claims;
}

async function computeRawDocumentSha256Hex(params: {
  readonly bytes: Uint8Array;
  readonly hashRawBytes?: (bytes: Uint8Array) => string | Promise<string>;
}): Promise<string> {
  if (!(params.bytes instanceof Uint8Array) || params.bytes.byteLength === 0) {
    throw new B2bDomainError(
      'INVALID_DOCUMENT_BYTES',
      'Conteúdo binário do documento deve ser Uint8Array não vazio.'
    );
  }

  if (params.hashRawBytes) {
    const customDigest = (await params.hashRawBytes(params.bytes)).trim().toLowerCase();
    if (!HEX_64_REGEX.test(customDigest)) {
      throw new B2bDomainError(
        'INVALID_DOCUMENT_SHA256',
        'Digest SHA-256 calculado pelo adaptador é inválido.'
      );
    }
    return customDigest;
  }

  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new B2bDomainError(
      'SHA256_SUBTLE_UNAVAILABLE',
      'Web Crypto subtle.digest indisponível para calcular SHA-256 sobre documentBytes.'
    );
  }

  const copy = new Uint8Array(new ArrayBuffer(params.bytes.byteLength));
  copy.set(params.bytes);
  const digestBuf = await subtle.digest('SHA-256', copy);
  const digestBytes = new Uint8Array(digestBuf);
  let hex = '';
  for (let i = 0; i < digestBytes.length; i += 1) {
    hex += digestBytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function createEkycSession(
  cmd: CreateEkycSessionCommand,
  deps: B2bEkycServiceDeps
): Promise<CreateEkycSessionResult> {
  assertAtomicRepository(deps.evidenceRepository);
  assertAuthorized(cmd.auth, 'READ', cmd.purpose);

  if (
    !isNonEmptyString(cmd.sessionId) ||
    !isNonEmptyString(cmd.idempotencyKey) ||
    !isNonEmptyString(cmd.relyingPartyOrgId) ||
    !isNonEmptyString(cmd.subjectUid) ||
    !isNonEmptyString(cmd.consentId) ||
    !isNonEmptyString(cmd.purpose) ||
    !isNonEmptyString(cmd.keyId)
  ) {
    throw new B2bDomainError(
      'INVALID_EKYC_SESSION_REQUEST',
      'Campos obrigatórios da sessão B2B e-KYC ausentes.'
    );
  }

  const signingPubPem = deps.trustedKeysById[cmd.keyId];
  if (!isNonEmptyString(signingPubPem)) {
    throw new B2bDomainError(
      'UNKNOWN_SIGNING_KEY_ID',
      `keyId ${cmd.keyId} ausente de trustedKeysById.`
    );
  }

  const verifiedAt = cmd.verifiedAt ?? new Date().toISOString();
  const verifiedAtMs = parseValidIsoMs(verifiedAt, 'verifiedAt');

  const ttlSeconds = cmd.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 86_400) {
    throw new B2bDomainError('INVALID_SESSION_TTL', 'TTL da sessão B2B inválido.');
  }

  const consent = await loadAndValidateConsent({
    consentId: cmd.consentId,
    subjectUid: cmd.subjectUid,
    relyingPartyOrgId: cmd.relyingPartyOrgId,
    purpose: cmd.purpose,
    asOfIso: verifiedAt,
    consentLookup: deps.consentLookup,
    crypto: deps.crypto,
    trustedKeysById: deps.trustedKeysById,
  });

  const validatedClaims = validateRequestedClaimKeys(
    cmd.requestedClaims,
    consent.minimizedScopes
  );

  const verification = verifyDigitalIdCredentialOffline({
    qrPayload: cmd.qrPayload,
    trustedKeysById: deps.trustedKeysById,
    crypto: deps.crypto,
    revocationList: cmd.revocationList,
    verifiedAt,
    maxRevocationAgeSeconds: cmd.maxRevocationAgeSeconds,
  });

  if (verification.cryptoStatus !== 'CRYPTOGRAPHICALLY_VALID' || !verification.temporalValid) {
    throw new B2bDomainError(
      'CREDENTIAL_VERIFICATION_FAILED',
      `Credencial rejeitada para e-KYC (${verification.reasonCode}).`
    );
  }

  if (
    verification.revocationStatus === 'REVOKED' ||
    verification.revocationStatus === 'SUPERSEDED'
  ) {
    throw new B2bDomainError(
      'CREDENTIAL_REVOKED_OR_SUPERSEDED',
      `Credencial não elegível: estado de revogação ${verification.revocationStatus}.`
    );
  }

  // Preservar estritamente REVOCATION_STATUS_UNKNOWN sem promoção implícita para ACTIVE.
  const preservedRevocationStatus: DigitalIdRevocationStatus = verification.revocationStatus;

  const verifiedClaims = buildMinimizedVerifiedClaims({
    requestedClaims: validatedClaims,
    qrPayload: cmd.qrPayload,
    disclosedAttributes: cmd.disclosedAttributes,
  });

  const canonicalRequestDigest = deps.crypto.hashCanonical({
    relyingPartyOrgId: cmd.relyingPartyOrgId,
    subjectUid: cmd.subjectUid,
    consentId: cmd.consentId,
    purpose: cmd.purpose,
    requestedClaims: validatedClaims,
    credentialId: cmd.qrPayload.credentialId,
    nuiHash: cmd.qrPayload.nuiHash,
    credentialVersion: cmd.qrPayload.credentialVersion,
    keyId: cmd.keyId,
  });

  const existingIdem = await deps.evidenceRepository.findSessionByIdempotencyKey({
    relyingPartyOrgId: cmd.relyingPartyOrgId,
    idempotencyKey: cmd.idempotencyKey,
  });

  if (existingIdem) {
    if (existingIdem.canonicalRequestDigest !== canonicalRequestDigest) {
      throw new B2bDomainError(
        'IDEMPOTENCY_CONFLICT',
        'Chave de idempotência da sessão já utilizada para parâmetros divergentes.'
      );
    }
    return {
      session: existingIdem.session,
      idempotentReplay: true,
    };
  }

  const sessionCore: EkycVerificationSessionCore = {
    schemaVersion: '1.0',
    sessionId: cmd.sessionId,
    relyingPartyOrgId: cmd.relyingPartyOrgId,
    subjectUid: cmd.subjectUid,
    consentId: cmd.consentId,
    purpose: cmd.purpose,
    requestedClaims: validatedClaims,
    verifiedClaims,
    credentialId: cmd.qrPayload.credentialId,
    credentialVersion: cmd.qrPayload.credentialVersion,
    nuiHash: cmd.qrPayload.nuiHash,
    credentialCryptoStatus: verification.cryptoStatus,
    credentialRevocationStatus: preservedRevocationStatus,
    temporalValid: true,
    verificationReasonCode: verification.reasonCode,
    offlineLimits: verification.offlineLimits,
    createdAt: verifiedAt,
    expiresAt: new Date(verifiedAtMs + ttlSeconds * 1000).toISOString(),
    actorUid: cmd.auth.subject.uid,
    keyId: cmd.keyId,
  };

  const canonicalDigest = deps.crypto.hashCanonical(sessionCore);
  const signature = deps.crypto.signPayload(sessionCore);
  if (signature.alg !== 'Ed25519' || signature.payloadHashSha256 !== canonicalDigest) {
    throw new B2bDomainError(
      'SIGNING_DIGEST_MISMATCH',
      'Assinatura Ed25519 da sessão e-KYC divergente do digest canónico.'
    );
  }

  const selfVerified = deps.crypto.verifySignature(
    canonicalizeJson(sessionCore),
    signature.signatureB64,
    signingPubPem
  );
  if (!selfVerified) {
    throw new B2bDomainError(
      'KEY_ID_PUBLIC_MISMATCH',
      `Assinatura Ed25519 não validada pela chave pública ${cmd.keyId}.`
    );
  }

  const session: EkycVerificationSession = {
    ...sessionCore,
    canonicalDigest,
    signature,
  };

  const outboxEvent: DomainEvent = {
    id: `EVT-B2B-SESS-${cmd.sessionId}`,
    aggregateId: cmd.sessionId,
    aggregateType: 'CONSENT',
    eventType: 'B2B_EKYC_SESSION_CREATED',
    payload: {
      sessionId: cmd.sessionId,
      relyingPartyOrgId: cmd.relyingPartyOrgId,
      consentId: cmd.consentId,
      purpose: cmd.purpose,
      credentialCryptoStatus: session.credentialCryptoStatus,
      credentialRevocationStatus: session.credentialRevocationStatus,
      keyId: cmd.keyId,
    },
    idempotencyKey: `B2B_EKYC_SESSION_CREATED:${cmd.relyingPartyOrgId}:${cmd.idempotencyKey}`,
    occurredAt: verifiedAt,
    status: 'pending',
  };

  await deps.evidenceRepository.saveSessionWithOutbox({
    session,
    outboxEvents: [outboxEvent],
    idempotencyKey: cmd.idempotencyKey,
    canonicalRequestDigest,
  });

  return {
    session,
    idempotentReplay: false,
  };
}

export async function signContractEvidence(
  cmd: SignContractEvidenceCommand,
  deps: B2bEkycServiceDeps
): Promise<SignContractEvidenceResult> {
  assertAtomicRepository(deps.evidenceRepository);

  const req = cmd.request;
  assertAuthorized(cmd.auth, 'CREATE', req.purpose);

  // Nunca confiar em hash enviado pelo cliente
  const rawRecord = req as unknown as Record<string, unknown>;
  if (
    rawRecord.documentSha256 !== undefined ||
    rawRecord.clientHash !== undefined ||
    rawRecord.sha256 !== undefined
  ) {
    throw new B2bDomainError(
      'UNTRUSTED_CLIENT_HASH_FORBIDDEN',
      'Hash de documento enviado pelo cliente é rejeitado; o digest SHA-256 é calculado exclusivamente no servidor.'
    );
  }

  if (
    !isNonEmptyString(req.receiptId) ||
    !isNonEmptyString(req.idempotencyKey) ||
    !isNonEmptyString(req.sessionId) ||
    !isNonEmptyString(req.relyingPartyOrgId) ||
    !isNonEmptyString(req.subjectUid) ||
    !isNonEmptyString(req.consentId) ||
    !isNonEmptyString(req.purpose) ||
    !isNonEmptyString(req.keyId)
  ) {
    throw new B2bDomainError(
      'INVALID_CONTRACT_EVIDENCE_REQUEST',
      'Campos obrigatórios do pedido de evidência contratual ausentes.'
    );
  }

  const signingPubPem = deps.trustedKeysById[req.keyId];
  if (!isNonEmptyString(signingPubPem)) {
    throw new B2bDomainError(
      'UNKNOWN_SIGNING_KEY_ID',
      `keyId ${req.keyId} ausente de trustedKeysById.`
    );
  }

  const verifiedAt = req.verifiedAt ?? new Date().toISOString();
  const verifiedAtMs = parseValidIsoMs(verifiedAt, 'verifiedAt');

  let documentBytes: Uint8Array;
  if (req.document?.kind === 'BYTES') {
    documentBytes = req.document.documentBytes;
  } else if (req.document?.kind === 'TRUSTED_REF' && isNonEmptyString(req.document.documentRefId)) {
    if (!deps.documentResolver) {
      throw new B2bDomainError(
        'TRUSTED_DOCUMENT_RESOLVER_UNAVAILABLE',
        'TrustedDocumentResolverPort obrigatório para resolver referência documental server-side.'
      );
    }
    const loaded = await deps.documentResolver.loadDocumentBytes({
      documentRefId: req.document.documentRefId,
      relyingPartyOrgId: req.relyingPartyOrgId,
    });
    if (!loaded) {
      throw new B2bDomainError(
        'DOCUMENT_NOT_FOUND',
        `Documento confiável ${req.document.documentRefId} não encontrado.`
      );
    }
    documentBytes = loaded;
  } else {
    throw new B2bDomainError(
      'INVALID_DOCUMENT_SOURCE',
      'Fonte documental inválida para evidência contratual.'
    );
  }

  const documentSha256 = await computeRawDocumentSha256Hex({
    bytes: documentBytes,
    hashRawBytes: deps.hashRawBytes,
  });

  const session = await deps.evidenceRepository.findSessionById(req.sessionId);
  if (!session) {
    throw new B2bDomainError(
      'EKYC_SESSION_NOT_FOUND',
      `Sessão e-KYC ${req.sessionId} não encontrada.`
    );
  }

  const sessionKeyPem = deps.trustedKeysById[session.keyId];
  if (!isNonEmptyString(sessionKeyPem)) {
    throw new B2bDomainError(
      'UNKNOWN_SESSION_SIGNING_KEY',
      `Chave pública da sessão (${session.keyId}) ausente.`
    );
  }

  const sessionCore: EkycVerificationSessionCore = {
    schemaVersion: session.schemaVersion,
    sessionId: session.sessionId,
    relyingPartyOrgId: session.relyingPartyOrgId,
    subjectUid: session.subjectUid,
    consentId: session.consentId,
    purpose: session.purpose,
    requestedClaims: session.requestedClaims,
    verifiedClaims: session.verifiedClaims,
    credentialId: session.credentialId,
    credentialVersion: session.credentialVersion,
    nuiHash: session.nuiHash,
    credentialCryptoStatus: session.credentialCryptoStatus,
    credentialRevocationStatus: session.credentialRevocationStatus,
    temporalValid: session.temporalValid,
    verificationReasonCode: session.verificationReasonCode,
    offlineLimits: session.offlineLimits,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    actorUid: session.actorUid,
    keyId: session.keyId,
  };

  if (
    deps.crypto.hashCanonical(sessionCore) !== session.canonicalDigest ||
    session.signature.alg !== 'Ed25519' ||
    session.signature.payloadHashSha256 !== session.canonicalDigest ||
    !deps.crypto.verifySignature(
      canonicalizeJson(sessionCore),
      session.signature.signatureB64,
      sessionKeyPem
    )
  ) {
    throw new B2bDomainError(
      'EKYC_SESSION_SIGNATURE_INVALID',
      `Integridade criptográfica da sessão ${session.sessionId} falhou.`
    );
  }

  if (
    session.relyingPartyOrgId !== req.relyingPartyOrgId ||
    session.subjectUid !== req.subjectUid ||
    session.consentId !== req.consentId ||
    session.purpose !== req.purpose
  ) {
    throw new B2bDomainError(
      'SESSION_BINDING_MISMATCH',
      'Sessão e-KYC não corresponde ao titular, organização, consentimento ou finalidade do pedido.'
    );
  }

  const sessionExpiresMs = parseValidIsoMs(session.expiresAt, 'session.expiresAt');
  if (verifiedAtMs > sessionExpiresMs) {
    throw new B2bDomainError('EKYC_SESSION_EXPIRED', 'Sessão e-KYC expirada.');
  }

  if (session.credentialCryptoStatus !== 'CRYPTOGRAPHICALLY_VALID' || !session.temporalValid) {
    throw new B2bDomainError(
      'SESSION_CREDENTIAL_INVALID',
      'Sessão e-KYC não possui credencial criptograficamente válida.'
    );
  }

  const consent = await loadAndValidateConsent({
    consentId: req.consentId,
    subjectUid: req.subjectUid,
    relyingPartyOrgId: req.relyingPartyOrgId,
    purpose: req.purpose,
    asOfIso: verifiedAt,
    consentLookup: deps.consentLookup,
    crypto: deps.crypto,
    trustedKeysById: deps.trustedKeysById,
  });

  validateRequestedClaimKeys(session.requestedClaims, consent.minimizedScopes);

  let effectiveRevocationStatus: DigitalIdRevocationStatus = session.credentialRevocationStatus;

  if (cmd.qrPayload) {
    if (
      cmd.qrPayload.credentialId !== session.credentialId ||
      cmd.qrPayload.nuiHash !== session.nuiHash ||
      cmd.qrPayload.credentialVersion !== session.credentialVersion
    ) {
      throw new B2bDomainError(
        'CREDENTIAL_SESSION_MISMATCH',
        'Credencial apresentada não corresponde à sessão e-KYC verificada.'
      );
    }

    const recheck = verifyDigitalIdCredentialOffline({
      qrPayload: cmd.qrPayload,
      trustedKeysById: deps.trustedKeysById,
      crypto: deps.crypto,
      revocationList: cmd.revocationList,
      verifiedAt,
      maxRevocationAgeSeconds: cmd.maxRevocationAgeSeconds,
    });

    if (recheck.cryptoStatus !== 'CRYPTOGRAPHICALLY_VALID' || !recheck.temporalValid) {
      throw new B2bDomainError(
        'CREDENTIAL_VERIFICATION_FAILED',
        `Reverificação da credencial falhou (${recheck.reasonCode}).`
      );
    }

    effectiveRevocationStatus = recheck.revocationStatus;
  }

  if (
    effectiveRevocationStatus === 'REVOKED' ||
    effectiveRevocationStatus === 'SUPERSEDED'
  ) {
    throw new B2bDomainError(
      'CREDENTIAL_REVOKED_OR_SUPERSEDED',
      `Emissão de recibo bloqueada: credencial ${effectiveRevocationStatus}.`
    );
  }

  const canonicalRequestDigest = deps.crypto.hashCanonical({
    relyingPartyOrgId: req.relyingPartyOrgId,
    sessionId: req.sessionId,
    subjectUid: req.subjectUid,
    consentId: req.consentId,
    purpose: req.purpose,
    documentSha256,
    keyId: req.keyId,
  });

  const binding: ReceiptIdempotencyBinding = {
    idempotencyKey: req.idempotencyKey,
    relyingPartyOrgId: req.relyingPartyOrgId,
    sessionId: req.sessionId,
    documentSha256,
    consentId: req.consentId,
    canonicalRequestDigest,
  };

  const existingReceipt = await deps.evidenceRepository.findReceiptByIdempotency(binding);
  if (existingReceipt) {
    const b = existingReceipt.binding;
    if (
      b.relyingPartyOrgId !== binding.relyingPartyOrgId ||
      b.sessionId !== binding.sessionId ||
      b.documentSha256 !== binding.documentSha256 ||
      b.consentId !== binding.consentId ||
      b.canonicalRequestDigest !== binding.canonicalRequestDigest
    ) {
      throw new B2bDomainError(
        'IDEMPOTENCY_CONFLICT',
        'Chave de idempotência já vinculada a combinação divergente de organização/sessão/documento/consentimento.'
      );
    }
    return {
      receipt: existingReceipt.receipt,
      idempotentReplay: true,
    };
  }

  const receiptCore: ContractEvidenceReceiptCore = {
    schemaVersion: '1.0',
    receiptType: 'CONTRACTUAL_EVIDENCE_RECEIPT',
    receiptId: req.receiptId,
    sessionId: req.sessionId,
    relyingPartyOrgId: req.relyingPartyOrgId,
    subjectUid: req.subjectUid,
    purpose: req.purpose,
    consentId: req.consentId,
    documentSha256,
    credentialCryptoStatus: 'CRYPTOGRAPHICALLY_VALID',
    credentialRevocationStatus: effectiveRevocationStatus,
    verifiedAt,
    keyId: req.keyId,
    legalDisclaimer: 'EVIDENCE_INTEGRITY_ONLY_NOT_LEGAL_CONTRACT_VALIDITY_OR_STATE_QES',
  };

  const canonicalDigest = deps.crypto.hashCanonical(receiptCore);
  const signature = deps.crypto.signPayload(receiptCore);
  if (signature.alg !== 'Ed25519' || signature.payloadHashSha256 !== canonicalDigest) {
    throw new B2bDomainError(
      'SIGNING_DIGEST_MISMATCH',
      'Assinatura Ed25519 do recibo contratual divergente do digest canónico.'
    );
  }

  const selfVerified = deps.crypto.verifySignature(
    canonicalizeJson(receiptCore),
    signature.signatureB64,
    signingPubPem
  );
  if (!selfVerified) {
    throw new B2bDomainError(
      'KEY_ID_PUBLIC_MISMATCH',
      `Assinatura Ed25519 do recibo não validada pela chave pública ${req.keyId}.`
    );
  }

  const receipt: ContractEvidenceReceipt = {
    ...receiptCore,
    canonicalDigest,
    signatureB64: signature.signatureB64,
    signature,
  };

  const outboxEvent: DomainEvent = {
    id: `EVT-B2B-RCPT-${req.receiptId}`,
    aggregateId: req.receiptId,
    aggregateType: 'CONSENT',
    eventType: 'B2B_CONTRACT_EVIDENCE_SIGNED',
    payload: {
      receiptId: req.receiptId,
      sessionId: req.sessionId,
      relyingPartyOrgId: req.relyingPartyOrgId,
      consentId: req.consentId,
      documentSha256,
      credentialCryptoStatus: receipt.credentialCryptoStatus,
      credentialRevocationStatus: receipt.credentialRevocationStatus,
      canonicalDigest,
      keyId: req.keyId,
    },
    idempotencyKey: `B2B_CONTRACT_EVIDENCE_SIGNED:${req.relyingPartyOrgId}:${req.idempotencyKey}`,
    occurredAt: verifiedAt,
    status: 'pending',
  };

  await deps.evidenceRepository.saveReceiptWithOutbox({
    receipt,
    outboxEvents: [outboxEvent],
    binding,
  });

  return {
    receipt,
    idempotentReplay: false,
  };
}
