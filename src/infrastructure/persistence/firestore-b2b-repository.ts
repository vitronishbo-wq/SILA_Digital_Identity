import { createHash } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import {
  B2bDomainError,
  type B2bEvidenceRepositoryPort,
  type ConsentLookupPort,
  type ContractEvidenceReceipt,
  type EkycVerificationSession,
  type ReceiptIdempotencyBinding,
  type TrustedConsentRecord,
  type TrustedDocumentResolverPort,
} from '../../core/domain/b2b-verification';
import { canonicalizeJson, type CivilCryptoPort } from '../../core/domain/civil-registry';
import type { DomainEvent } from '../../core/domain/identity';
import { getAdminFirestore } from './firebase-admin';

const CONSENTS_COL = 'consents';
const B2B_SESSIONS_COL = 'b2b_ekyc_sessions';
const B2B_SESSION_IDEM_COL = 'b2b_ekyc_session_idempotency';
const B2B_RECEIPTS_COL = 'b2b_contract_receipts';
const B2B_RECEIPT_IDEM_COL = 'b2b_contract_receipt_idempotency';
const B2B_TRUSTED_DOCS_COL = 'b2b_trusted_documents';
const OUTBOX_COL = 'outbox_events';
const MAX_B2B_DOCUMENT_BYTES = 128 * 1024;
const HEX_64_REGEX = /^[a-f0-9]{64}$/i;

function safeDocId(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

function digestCanonical(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseConsentData(
  id: string,
  data: FirebaseFirestore.DocumentData
): TrustedConsentRecord | null {
  if (
    !data ||
    !isNonEmptyString(data.subjectUid) ||
    !isNonEmptyString(data.relyingPartyId) ||
    !isNonEmptyString(data.purpose) ||
    !Array.isArray(data.minimizedScopes) ||
    (data.status !== 'active' && data.status !== 'revoked') ||
    !isNonEmptyString(data.grantedAt) ||
    !isNonEmptyString(data.expiresAt) ||
    !data.signature ||
    data.signature.alg !== 'Ed25519'
  ) {
    return null;
  }

  return {
    id: isNonEmptyString(data.id) ? data.id : id,
    subjectUid: data.subjectUid,
    relyingPartyId: data.relyingPartyId,
    purpose: data.purpose,
    minimizedScopes: data.minimizedScopes.filter((s: unknown): s is string => typeof s === 'string'),
    status: data.status,
    grantedAt: data.grantedAt,
    expiresAt: data.expiresAt,
    ...(isNonEmptyString(data.revokedAt) ? { revokedAt: data.revokedAt } : {}),
    ...(isNonEmptyString(data.keyId) ? { keyId: data.keyId } : {}),
    signature: data.signature,
  };
}

function assertConsentValidInTransaction(params: {
  readonly consentSnap: FirebaseFirestore.DocumentSnapshot;
  readonly consentId: string;
  readonly subjectUid: string;
  readonly relyingPartyOrgId: string;
  readonly purpose: string;
  readonly asOfIso: string;
  readonly crypto?: CivilCryptoPort;
  readonly trustedKeysById?: Readonly<Record<string, string>>;
}): TrustedConsentRecord {
  if (!params.consentSnap.exists) {
    throw new B2bDomainError(
      'CONSENT_NOT_FOUND',
      `Consentimento ${params.consentId} não encontrado na transação.`
    );
  }

  const raw = params.consentSnap.data();
  const consent = raw ? parseConsentData(params.consentSnap.id, raw) : null;
  if (!consent) {
    throw new B2bDomainError(
      'CONSENT_CORRUPTED',
      `Registo de consentimento ${params.consentId} inválido.`
    );
  }

  if (consent.subjectUid !== params.subjectUid) {
    throw new B2bDomainError(
      'CONSENT_SUBJECT_MISMATCH',
      'Consentimento divergente do titular na transação.'
    );
  }

  if (consent.relyingPartyId !== params.relyingPartyOrgId) {
    throw new B2bDomainError(
      'CONSENT_RELYING_PARTY_MISMATCH',
      'Consentimento não pertence à entidade autenticada.'
    );
  }

  if (consent.purpose !== params.purpose) {
    throw new B2bDomainError(
      'CONSENT_PURPOSE_MISMATCH',
      'Finalidade divergente do consentimento na transação.'
    );
  }

  if (consent.status !== 'active' || consent.revokedAt !== undefined) {
    throw new B2bDomainError(
      'CONSENT_REVOKED',
      `Consentimento ${params.consentId} encontra-se revogado ou inativo.`
    );
  }

  const asOfMs = Date.parse(params.asOfIso);
  const grantedMs = Date.parse(consent.grantedAt);
  const expiresMs = Date.parse(consent.expiresAt);
  if (!Number.isFinite(asOfMs) || !Number.isFinite(grantedMs) || !Number.isFinite(expiresMs)) {
    throw new B2bDomainError('INVALID_ISO_TIMESTAMP', 'Datas de consentimento inválidas.');
  }
  if (asOfMs < grantedMs) {
    throw new B2bDomainError('CONSENT_NOT_YET_EFFECTIVE', 'Consentimento ainda não vigente.');
  }
  if (asOfMs > expiresMs) {
    throw new B2bDomainError('CONSENT_EXPIRED', 'Consentimento expirado.');
  }

  if (params.crypto && params.trustedKeysById) {
    if (
      !HEX_64_REGEX.test(consent.signature.payloadHashSha256) ||
      !isNonEmptyString(consent.signature.signatureB64)
    ) {
      throw new B2bDomainError('CONSENT_SIGNATURE_INVALID', 'Assinatura de consentimento inválida.');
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
    if (consent.signature.payloadHashSha256 !== params.crypto.hashCanonical(consentCore)) {
      throw new B2bDomainError('CONSENT_DIGEST_MISMATCH', 'Digest do consentimento divergente.');
    }
    const canonicalUtf8 = canonicalizeJson(consentCore);
    if (consent.keyId !== undefined) {
      const pem = params.trustedKeysById[consent.keyId];
      if (!isNonEmptyString(pem) || !params.crypto.verifySignature(canonicalUtf8, consent.signature.signatureB64, pem)) {
        throw new B2bDomainError('CONSENT_SIGNATURE_INVALID', 'Assinatura Ed25519 do consentimento inválida.');
      }
    } else {
      const pems = Object.values(params.trustedKeysById).filter(isNonEmptyString);
      if (
        pems.length === 0 ||
        !pems.some((pem) => params.crypto!.verifySignature(canonicalUtf8, consent.signature.signatureB64, pem))
      ) {
        throw new B2bDomainError('CONSENT_SIGNATURE_INVALID', 'Assinatura Ed25519 do consentimento inválida.');
      }
    }
  }

  return consent;
}

export interface FirestoreB2bRepositoryDeps {
  readonly db?: Firestore;
  readonly crypto?: CivilCryptoPort;
  readonly trustedKeysById?: Readonly<Record<string, string>>;
}

export class FirestoreB2bRepository
  implements ConsentLookupPort, B2bEvidenceRepositoryPort, TrustedDocumentResolverPort
{
  private readonly db: Firestore;
  private readonly crypto?: CivilCryptoPort;
  private readonly trustedKeysById?: Readonly<Record<string, string>>;

  constructor(deps: FirestoreB2bRepositoryDeps = {}) {
    this.db = deps.db ?? getAdminFirestore();
    this.crypto = deps.crypto;
    this.trustedKeysById = deps.trustedKeysById;
  }

  async findConsentById(consentId: string): Promise<TrustedConsentRecord | null> {
    const cleanId = consentId.trim();
    if (!cleanId || cleanId.length > 256) return null;

    const snap = await this.db.collection(CONSENTS_COL).doc(cleanId).get();
    if (!snap.exists) return null;
    const data = snap.data();
    return data ? parseConsentData(snap.id, data) : null;
  }

  async loadDocumentBytes(params: {
    readonly documentRefId: string;
    readonly relyingPartyOrgId: string;
  }): Promise<Uint8Array | null> {
    const cleanId = params.documentRefId.trim();
    if (!cleanId || cleanId.length > 256) return null;

    const snap = await this.db.collection(B2B_TRUSTED_DOCS_COL).doc(cleanId).get();
    if (!snap.exists) return null;

    const data = snap.data();
    if (!data || data.relyingPartyOrgId !== params.relyingPartyOrgId) {
      return null;
    }

    if (typeof data.contentBase64 === 'string' && data.contentBase64.trim()) {
      const cleaned = data.contentBase64.replace(/\s+/g, '');
      const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
      if (estimatedBytes > MAX_B2B_DOCUMENT_BYTES) {
        throw new B2bDomainError(
          'DOCUMENT_TOO_LARGE',
          'Documento referenciado excede o limite estrito de 128 KB.'
        );
      }
      const buf = Buffer.from(cleaned, 'base64');
      if (buf.byteLength === 0 || buf.byteLength > MAX_B2B_DOCUMENT_BYTES) {
        throw new B2bDomainError(
          'DOCUMENT_TOO_LARGE',
          'Documento referenciado inválido ou acima de 128 KB.'
        );
      }
      return new Uint8Array(buf);
    }

    if (data.contentBytes instanceof Uint8Array) {
      if (data.contentBytes.byteLength === 0 || data.contentBytes.byteLength > MAX_B2B_DOCUMENT_BYTES) {
        throw new B2bDomainError(
          'DOCUMENT_TOO_LARGE',
          'Documento referenciado inválido ou acima de 128 KB.'
        );
      }
      return new Uint8Array(data.contentBytes);
    }

    return null;
  }

  async findSessionById(sessionId: string): Promise<EkycVerificationSession | null> {
    const cleanId = sessionId.trim();
    if (!cleanId || cleanId.length > 256) return null;
    const snap = await this.db.collection(B2B_SESSIONS_COL).doc(cleanId).get();
    return snap.exists ? (snap.data() as EkycVerificationSession) : null;
  }

  async findSessionByIdempotencyKey(params: {
    readonly relyingPartyOrgId: string;
    readonly idempotencyKey: string;
  }): Promise<{
    readonly session: EkycVerificationSession;
    readonly canonicalRequestDigest: string;
  } | null> {
    const docId = safeDocId(`${params.relyingPartyOrgId}:${params.idempotencyKey}`);
    const idemSnap = await this.db.collection(B2B_SESSION_IDEM_COL).doc(docId).get();
    if (!idemSnap.exists) return null;

    const data = idemSnap.data();
    const sessionId = data?.sessionId;
    const canonicalRequestDigest = data?.canonicalRequestDigest;
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(canonicalRequestDigest)) {
      return null;
    }

    const session = await this.findSessionById(sessionId);
    if (!session) return null;

    return {
      session,
      canonicalRequestDigest,
    };
  }

  async saveSessionWithOutbox(params: {
    readonly session: EkycVerificationSession;
    readonly outboxEvents: readonly DomainEvent[];
    readonly idempotencyKey: string;
    readonly canonicalRequestDigest: string;
  }): Promise<void> {
    const { session, outboxEvents, idempotencyKey, canonicalRequestDigest } = params;
    const payloadDigest = digestCanonical({ session, outboxEvents });

    const sessionRef = this.db.collection(B2B_SESSIONS_COL).doc(session.sessionId);
    const idemRef = this.db
      .collection(B2B_SESSION_IDEM_COL)
      .doc(safeDocId(`${session.relyingPartyOrgId}:${idempotencyKey}`));
    const consentRef = this.db.collection(CONSENTS_COL).doc(session.consentId);
    const outboxRefs = outboxEvents.map((evt) => this.db.collection(OUTBOX_COL).doc(evt.id));

    await this.db.runTransaction(async (tx) => {
      // Todas as leituras estritamente antes de quaisquer escritas
      const [sessionSnap, idemSnap, consentSnap, ...outboxSnaps] = await Promise.all([
        tx.get(sessionRef),
        tx.get(idemRef),
        tx.get(consentRef),
        ...outboxRefs.map((ref) => tx.get(ref)),
      ]);

      if (idemSnap.exists) {
        const stored = idemSnap.data();
        if (
          stored?.canonicalRequestDigest === canonicalRequestDigest &&
          stored?.payloadDigest === payloadDigest
        ) {
          return;
        }
        throw new B2bDomainError(
          'IDEMPOTENCY_CONFLICT',
          'Chave de idempotência da sessão já utilizada para parâmetros divergentes.'
        );
      }

      if (sessionSnap.exists) {
        throw new B2bDomainError(
          'APPEND_ONLY_OVERWRITE_FORBIDDEN',
          `Sessão e-KYC ${session.sessionId} já registada.`
        );
      }

      for (const outSnap of outboxSnaps) {
        if (outSnap.exists) {
          throw new B2bDomainError(
            'OUTBOX_EVENT_ALREADY_EXISTS',
            `Evento de outbox duplicado (${outSnap.id}).`
          );
        }
      }

      assertConsentValidInTransaction({
        consentSnap,
        consentId: session.consentId,
        subjectUid: session.subjectUid,
        relyingPartyOrgId: session.relyingPartyOrgId,
        purpose: session.purpose,
        asOfIso: session.createdAt,
        crypto: this.crypto,
        trustedKeysById: this.trustedKeysById,
      });

      // Escritas após todas as leituras
      tx.create(sessionRef, session);
      tx.create(idemRef, {
        idempotencyKey,
        relyingPartyOrgId: session.relyingPartyOrgId,
        sessionId: session.sessionId,
        canonicalRequestDigest,
        payloadDigest,
        createdAt: session.createdAt,
      });

      outboxEvents.forEach((evt, index) => {
        tx.create(outboxRefs[index], {
          ...evt,
          relayStatus: 'PENDING',
          attempts: 0,
          createdAt: evt.occurredAt,
          updatedAt: evt.occurredAt,
        });
      });
    });
  }

  async findReceiptByIdempotency(binding: ReceiptIdempotencyBinding): Promise<{
    readonly receipt: ContractEvidenceReceipt;
    readonly binding: ReceiptIdempotencyBinding;
  } | null> {
    const docId = safeDocId(`${binding.relyingPartyOrgId}:${binding.idempotencyKey}`);
    const idemSnap = await this.db.collection(B2B_RECEIPT_IDEM_COL).doc(docId).get();
    if (!idemSnap.exists) return null;

    const data = idemSnap.data();
    const receiptId = data?.receiptId;
    if (!isNonEmptyString(receiptId)) return null;

    const receiptSnap = await this.db.collection(B2B_RECEIPTS_COL).doc(receiptId).get();
    if (!receiptSnap.exists) return null;

    return {
      receipt: receiptSnap.data() as ContractEvidenceReceipt,
      binding: {
        idempotencyKey: String(data?.idempotencyKey ?? ''),
        relyingPartyOrgId: String(data?.relyingPartyOrgId ?? ''),
        sessionId: String(data?.sessionId ?? ''),
        documentSha256: String(data?.documentSha256 ?? ''),
        consentId: String(data?.consentId ?? ''),
        canonicalRequestDigest: String(data?.canonicalRequestDigest ?? ''),
      },
    };
  }

  async saveReceiptWithOutbox(params: {
    readonly receipt: ContractEvidenceReceipt;
    readonly outboxEvents: readonly DomainEvent[];
    readonly binding: ReceiptIdempotencyBinding;
  }): Promise<void> {
    const { receipt, outboxEvents, binding } = params;
    const payloadDigest = digestCanonical({ receipt, outboxEvents });

    const receiptRef = this.db.collection(B2B_RECEIPTS_COL).doc(receipt.receiptId);
    const idemRef = this.db
      .collection(B2B_RECEIPT_IDEM_COL)
      .doc(safeDocId(`${binding.relyingPartyOrgId}:${binding.idempotencyKey}`));
    const consentRef = this.db.collection(CONSENTS_COL).doc(receipt.consentId);
    const sessionRef = this.db.collection(B2B_SESSIONS_COL).doc(receipt.sessionId);
    const outboxRefs = outboxEvents.map((evt) => this.db.collection(OUTBOX_COL).doc(evt.id));

    await this.db.runTransaction(async (tx) => {
      // Todas as leituras estritamente antes de quaisquer escritas (inclui releitura transacional do consentimento)
      const [receiptSnap, idemSnap, consentSnap, sessionSnap, ...outboxSnaps] = await Promise.all([
        tx.get(receiptRef),
        tx.get(idemRef),
        tx.get(consentRef),
        tx.get(sessionRef),
        ...outboxRefs.map((ref) => tx.get(ref)),
      ]);

      if (idemSnap.exists) {
        const stored = idemSnap.data();
        if (
          stored?.relyingPartyOrgId === binding.relyingPartyOrgId &&
          stored?.sessionId === binding.sessionId &&
          stored?.documentSha256 === binding.documentSha256 &&
          stored?.consentId === binding.consentId &&
          stored?.canonicalRequestDigest === binding.canonicalRequestDigest &&
          stored?.payloadDigest === payloadDigest
        ) {
          return;
        }
        throw new B2bDomainError(
          'IDEMPOTENCY_CONFLICT',
          'Chave de idempotência de recibo já vinculada a combinação divergente.'
        );
      }

      if (receiptSnap.exists) {
        throw new B2bDomainError(
          'APPEND_ONLY_OVERWRITE_FORBIDDEN',
          `Recibo contratual ${receipt.receiptId} já emitido e imutável.`
        );
      }

      for (const outSnap of outboxSnaps) {
        if (outSnap.exists) {
          throw new B2bDomainError(
            'OUTBOX_EVENT_ALREADY_EXISTS',
            `Evento de outbox duplicado (${outSnap.id}).`
          );
        }
      }

      if (!sessionSnap.exists) {
        throw new B2bDomainError(
          'EKYC_SESSION_NOT_FOUND',
          `Sessão e-KYC ${receipt.sessionId} não encontrada na transação.`
        );
      }
      const sessionData = sessionSnap.data();
      if (
        !sessionData ||
        sessionData.relyingPartyOrgId !== receipt.relyingPartyOrgId ||
        sessionData.subjectUid !== receipt.subjectUid ||
        sessionData.consentId !== receipt.consentId
      ) {
        throw new B2bDomainError(
          'SESSION_BINDING_MISMATCH',
          'Sessão e-KYC divergente dos parâmetros do recibo na transação.'
        );
      }

      assertConsentValidInTransaction({
        consentSnap,
        consentId: receipt.consentId,
        subjectUid: receipt.subjectUid,
        relyingPartyOrgId: receipt.relyingPartyOrgId,
        purpose: receipt.purpose,
        asOfIso: receipt.verifiedAt,
        crypto: this.crypto,
        trustedKeysById: this.trustedKeysById,
      });

      // Escritas após todas as leituras
      tx.create(receiptRef, receipt);
      tx.create(idemRef, {
        idempotencyKey: binding.idempotencyKey,
        relyingPartyOrgId: binding.relyingPartyOrgId,
        sessionId: binding.sessionId,
        documentSha256: binding.documentSha256,
        consentId: binding.consentId,
        canonicalRequestDigest: binding.canonicalRequestDigest,
        receiptId: receipt.receiptId,
        payloadDigest,
        createdAt: receipt.verifiedAt,
      });

      outboxEvents.forEach((evt, index) => {
        tx.create(outboxRefs[index], {
          ...evt,
          relayStatus: 'PENDING',
          attempts: 0,
          createdAt: evt.occurredAt,
          updatedAt: evt.occurredAt,
        });
      });
    });
  }
}
