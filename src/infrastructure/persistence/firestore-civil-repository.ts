import { createHash } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import type {
  AtomicCertificateRegistryPort,
} from '../../core/application/certificate-issuer';
import {
  canonicalizeJson,
  CivilDomainError,
  GENESIS_ACT_HASH,
  type CertificateIssuanceRecord,
  type CivilActRecord,
  type CivilActRepositoryPort,
} from '../../core/domain/civil-registry';
import type { DomainEvent } from '../../core/domain/identity';
import { getAdminFirestore } from './firebase-admin';

const CIVIL_ACTS_COL = 'civil_acts';
const CIVIL_LEDGER_META_COL = 'civil_ledger_meta';
const CIVIL_LEDGER_HEAD_DOC = 'head';
const CIVIL_IDEMPOTENCY_COL = 'civil_idempotency';
const CERTIFICATES_COL = 'civil_certificates';
const CERT_IDEMPOTENCY_COL = 'civil_certificate_idempotency';
const OUTBOX_COL = 'outbox_events';

function digestCanonical(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
}

function safeIdempotencyDocId(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

function stripPersistenceFields(data: FirebaseFirestore.DocumentData): CivilActRecord {
  const { participants: _participants, ...rest } = data;
  return rest as CivilActRecord;
}

export class FirestoreCivilRepository
  implements CivilActRepositoryPort, AtomicCertificateRegistryPort
{
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getAdminFirestore();
  }

  async listBySubjectUid(subjectUid: string): Promise<readonly CivilActRecord[]> {
    const snap = await this.db
      .collection(CIVIL_ACTS_COL)
      .where('participants', 'array-contains', subjectUid)
      .orderBy('sequence', 'asc')
      .get();

    return snap.docs.map((doc) => stripPersistenceFields(doc.data()));
  }

  async listChainForSubjects(_subjectUids: readonly string[]): Promise<readonly CivilActRecord[]> {
    const snap = await this.db
      .collection(CIVIL_ACTS_COL)
      .orderBy('sequence', 'asc')
      .get();

    return snap.docs.map((doc) => stripPersistenceFields(doc.data()));
  }

  async findByBlindHash(blindHash: string): Promise<readonly CivilActRecord[]> {
    const snap = await this.db
      .collection(CIVIL_ACTS_COL)
      .where('blindIndexHashes', 'array-contains', blindHash)
      .orderBy('sequence', 'asc')
      .get();

    return snap.docs.map((doc) => stripPersistenceFields(doc.data()));
  }

  async appendActWithOutbox(params: {
    readonly act: CivilActRecord;
    readonly outboxEvents: readonly DomainEvent[];
    readonly expectedSequence: number;
  }): Promise<void> {
    const { act, outboxEvents, expectedSequence } = params;
    const idempotencyKey = outboxEvents[0]?.idempotencyKey ?? `CIVIL_ACT:${act.id}`;
    const payloadDigest = digestCanonical({ act, outboxEvents });

    const headRef = this.db.collection(CIVIL_LEDGER_META_COL).doc(CIVIL_LEDGER_HEAD_DOC);
    const actRef = this.db.collection(CIVIL_ACTS_COL).doc(act.id);
    const idemRef = this.db
      .collection(CIVIL_IDEMPOTENCY_COL)
      .doc(safeIdempotencyDocId(idempotencyKey));
    const outboxRefs = outboxEvents.map((evt) => this.db.collection(OUTBOX_COL).doc(evt.id));

    await this.db.runTransaction(async (tx) => {
      // All reads strictly before any writes
      const [headSnap, actSnap, idemSnap, ...outboxSnaps] = await Promise.all([
        tx.get(headRef),
        tx.get(actRef),
        tx.get(idemRef),
        ...outboxRefs.map((ref) => tx.get(ref)),
      ]);

      if (idemSnap.exists) {
        const storedDigest = idemSnap.data()?.payloadDigest;
        if (storedDigest === payloadDigest) {
          return;
        }
        throw new CivilDomainError(
          'IDEMPOTENCY_CONFLICT',
          'Chave de idempotência já utilizada para payload civil divergente.'
        );
      }

      if (actSnap.exists) {
        const existingHash = actSnap.data()?.entryHash;
        if (existingHash === act.entryHash) {
          return;
        }
        throw new CivilDomainError(
          'APPEND_ONLY_OVERWRITE_FORBIDDEN',
          `Sobrescrita proibida no assento imutável ${act.id}.`
        );
      }

      for (const outSnap of outboxSnaps) {
        if (outSnap.exists) {
          throw new CivilDomainError(
            'OUTBOX_EVENT_ALREADY_EXISTS',
            `Evento de outbox duplicado (${outSnap.id}).`
          );
        }
      }

      const currentSequence = headSnap.exists ? Number(headSnap.data()?.lastSequence ?? 0) : 0;
      const currentLastHash = headSnap.exists
        ? String(headSnap.data()?.lastHash ?? GENESIS_ACT_HASH)
        : GENESIS_ACT_HASH;

      if (currentSequence !== expectedSequence) {
        throw new CivilDomainError(
          'OPTIMISTIC_CONCURRENCY_CONFLICT',
          `Sequência esperada ${expectedSequence}, atual ${currentSequence}.`
        );
      }

      if (act.sequence !== currentSequence + 1 || act.prevHash !== currentLastHash) {
        throw new CivilDomainError(
          'CHAIN_CONTINUITY_CONFLICT',
          'Desalinhamento de sequência ou prevHash na transação civil.'
        );
      }

      const participants = Array.from(new Set([act.subjectUid, ...act.relatedSubjectUids]));

      // Writes after all reads
      tx.set(headRef, {
        lastSequence: act.sequence,
        lastHash: act.entryHash,
        updatedAt: act.recordedAt,
      });

      tx.create(actRef, {
        ...act,
        participants,
      });

      tx.create(idemRef, {
        idempotencyKey,
        actId: act.id,
        payloadDigest,
        createdAt: act.recordedAt,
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

  async findById(certificateId: string): Promise<CertificateIssuanceRecord | null> {
    const snap = await this.db.collection(CERTIFICATES_COL).doc(certificateId).get();
    return snap.exists ? (snap.data() as CertificateIssuanceRecord) : null;
  }

  async findByIdempotencyKey(
    idempotencyKey: string
  ): Promise<CertificateIssuanceRecord | null> {
    const snap = await this.db
      .collection(CERT_IDEMPOTENCY_COL)
      .doc(safeIdempotencyDocId(idempotencyKey))
      .get();

    if (!snap.exists) return null;
    const certId = snap.data()?.certificateId;
    if (typeof certId !== 'string' || !certId) return null;
    return this.findById(certId);
  }

  async issueCertificate(record: CertificateIssuanceRecord): Promise<void> {
    const certRef = this.db.collection(CERTIFICATES_COL).doc(record.id);
    const payloadDigest = digestCanonical(record);

    await this.db.runTransaction(async (tx) => {
      const certSnap = await tx.get(certRef);
      if (certSnap.exists) {
        const existingDigest = digestCanonical(certSnap.data());
        if (existingDigest === payloadDigest) return;
        throw new CivilDomainError(
          'APPEND_ONLY_OVERWRITE_FORBIDDEN',
          `Certidão ${record.id} já existe e não pode ser sobrescrita.`
        );
      }
      tx.create(certRef, record);
    });
  }

  async issueCertificateWithOutbox(params: {
    readonly record: CertificateIssuanceRecord;
    readonly outboxEvents: readonly DomainEvent[];
    readonly idempotencyKey: string;
  }): Promise<void> {
    const { record, outboxEvents, idempotencyKey } = params;
    const payloadDigest = digestCanonical({ record, outboxEvents });

    const certRef = this.db.collection(CERTIFICATES_COL).doc(record.id);
    const idemRef = this.db
      .collection(CERT_IDEMPOTENCY_COL)
      .doc(safeIdempotencyDocId(idempotencyKey));
    const outboxRefs = outboxEvents.map((evt) => this.db.collection(OUTBOX_COL).doc(evt.id));

    await this.db.runTransaction(async (tx) => {
      // All reads strictly before any writes
      const [certSnap, idemSnap, ...outboxSnaps] = await Promise.all([
        tx.get(certRef),
        tx.get(idemRef),
        ...outboxRefs.map((ref) => tx.get(ref)),
      ]);

      if (idemSnap.exists) {
        if (idemSnap.data()?.payloadDigest === payloadDigest) {
          return;
        }
        throw new CivilDomainError(
          'IDEMPOTENCY_CONFLICT',
          'Chave de idempotência já utilizada para certidão divergente.'
        );
      }

      if (certSnap.exists) {
        throw new CivilDomainError(
          'APPEND_ONLY_OVERWRITE_FORBIDDEN',
          `Certidão ${record.id} já emitida.`
        );
      }

      for (const outSnap of outboxSnaps) {
        if (outSnap.exists) {
          throw new CivilDomainError(
            'OUTBOX_EVENT_ALREADY_EXISTS',
            `Evento de outbox duplicado (${outSnap.id}).`
          );
        }
      }

      // Writes after all reads
      tx.create(certRef, record);
      tx.create(idemRef, {
        idempotencyKey,
        certificateId: record.id,
        payloadDigest,
        createdAt: record.issuedAt,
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

  async revoke(certificateId: string, revokedAt: string, reason: string): Promise<void> {
    const certRef = this.db.collection(CERTIFICATES_COL).doc(certificateId);
    const outboxRef = this.db
      .collection(OUTBOX_COL)
      .doc(`EVT-CERT-REV-${safeIdempotencyDocId(`${certificateId}:${revokedAt}`)}`);

    await this.db.runTransaction(async (tx) => {
      const [certSnap, outboxSnap] = await Promise.all([
        tx.get(certRef),
        tx.get(outboxRef),
      ]);

      if (!certSnap.exists) {
        throw new CivilDomainError(
          'CERTIFICATE_NOT_FOUND',
          `Certidão ${certificateId} não encontrada para revogação.`
        );
      }

      const current = certSnap.data() as CertificateIssuanceRecord & {
        revokedAt?: string;
        revocationReason?: string;
      };

      if (current.status === 'revoked') {
        if (current.revokedAt === revokedAt && current.revocationReason === reason) {
          return;
        }
        throw new CivilDomainError(
          'CERTIFICATE_ALREADY_REVOKED',
          `Certidão ${certificateId} já foi revogada.`
        );
      }

      tx.update(certRef, {
        status: 'revoked',
        revokedAt,
        revocationReason: reason,
      });

      if (!outboxSnap.exists) {
        const evt: DomainEvent = {
          id: outboxRef.id,
          aggregateId: current.subjectUid,
          aggregateType: 'IDENTITY',
          eventType: 'CIVIL_CERTIFICATE_REVOKED',
          payload: {
            certificateId,
            subjectUid: current.subjectUid,
            revokedAt,
            reason,
          },
          idempotencyKey: `CIVIL_CERTIFICATE_REVOKED:${certificateId}`,
          occurredAt: revokedAt,
          status: 'pending',
        };

        tx.create(outboxRef, {
          ...evt,
          relayStatus: 'PENDING',
          attempts: 0,
          createdAt: revokedAt,
          updatedAt: revokedAt,
        });
      }
    });
  }
}
