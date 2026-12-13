import { createHash } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import type {
  DigitalIdCredentialRecord,
  DigitalIdCredentialRepositoryPort,
} from '../../core/application/identity-credential-issuer';
import {
  IdentityDomainError,
  type CitizenIdentityRepositoryPort,
  type IdentityTransitionEvent,
  type ProjectedIdentityState,
} from '../../core/domain/citizen-identity';
import { canonicalizeJson } from '../../core/domain/civil-registry';
import type { DomainEvent } from '../../core/domain/identity';
import { getAdminFirestore } from './firebase-admin';

const IDENTITIES_COL = 'identities';
const IDENTITY_EVENTS_SUBCOL = 'events';
const IDENTITY_IDEMPOTENCY_COL = 'identity_idempotency';
const IDENTITY_NUI_INDEX_COL = 'identity_nui_index';
const CREDENTIALS_COL = 'identity_credentials';
const CREDENTIAL_IDEMPOTENCY_COL = 'identity_credential_idempotency';
const OUTBOX_COL = 'outbox_events';

function digestCanonical(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
}

function safeIdempotencyDocId(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export class FirestoreIdentityRepository implements CitizenIdentityRepositoryPort {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getAdminFirestore();
  }

  async loadIdentityStream(citizenUid: string): Promise<{
    readonly baseState?: ProjectedIdentityState;
    readonly events: readonly IdentityTransitionEvent[];
  } | null> {
    const identityRef = this.db.collection(IDENTITIES_COL).doc(citizenUid);
    const [identitySnap, eventsSnap] = await Promise.all([
      identityRef.get(),
      identityRef.collection(IDENTITY_EVENTS_SUBCOL).orderBy('sequence', 'asc').get(),
    ]);

    if (!identitySnap.exists && eventsSnap.empty) {
      return null;
    }

    return {
      events: eventsSnap.docs.map((doc) => doc.data() as IdentityTransitionEvent),
    };
  }

  async findByNuiHash(nuiHash: string): Promise<ProjectedIdentityState | null> {
    const indexSnap = await this.db.collection(IDENTITY_NUI_INDEX_COL).doc(nuiHash).get();
    if (!indexSnap.exists) return null;

    const citizenUid = indexSnap.data()?.citizenUid;
    if (typeof citizenUid !== 'string' || !citizenUid) return null;

    const identitySnap = await this.db.collection(IDENTITIES_COL).doc(citizenUid).get();
    return identitySnap.exists ? (identitySnap.data() as ProjectedIdentityState) : null;
  }

  async findByIdempotencyKey(
    idempotencyKey: string
  ): Promise<ProjectedIdentityState | null> {
    const snap = await this.db
      .collection(IDENTITY_IDEMPOTENCY_COL)
      .doc(safeIdempotencyDocId(idempotencyKey))
      .get();

    if (!snap.exists) return null;
    return (snap.data()?.nextState as ProjectedIdentityState | undefined) ?? null;
  }

  async commitTransitionWithOutbox(params: {
    readonly event: IdentityTransitionEvent;
    readonly nextState: ProjectedIdentityState;
    readonly outboxEvents: readonly DomainEvent[];
    readonly expectedSequence: number;
    readonly idempotencyKey: string;
  }): Promise<void> {
    const { event, nextState, outboxEvents, expectedSequence, idempotencyKey } = params;
    const payloadDigest = digestCanonical({ event, nextState, outboxEvents });

    const identityRef = this.db.collection(IDENTITIES_COL).doc(event.citizenUid);
    const eventRef = identityRef.collection(IDENTITY_EVENTS_SUBCOL).doc(event.id);
    const idemRef = this.db
      .collection(IDENTITY_IDEMPOTENCY_COL)
      .doc(safeIdempotencyDocId(idempotencyKey));
    const nuiRef = this.db.collection(IDENTITY_NUI_INDEX_COL).doc(event.nuiHash);
    const outboxRefs = outboxEvents.map((evt) => this.db.collection(OUTBOX_COL).doc(evt.id));

    await this.db.runTransaction(async (tx) => {
      // All reads strictly before any writes
      const [identitySnap, eventSnap, idemSnap, nuiSnap, ...outboxSnaps] = await Promise.all([
        tx.get(identityRef),
        tx.get(eventRef),
        tx.get(idemRef),
        tx.get(nuiRef),
        ...outboxRefs.map((ref) => tx.get(ref)),
      ]);

      if (idemSnap.exists) {
        if (idemSnap.data()?.payloadDigest === payloadDigest) {
          return;
        }
        throw new IdentityDomainError(
          'IDEMPOTENCY_CONFLICT',
          'Chave de idempotência já utilizada para transição de identidade divergente.'
        );
      }

      if (eventSnap.exists) {
        throw new IdentityDomainError(
          'APPEND_ONLY_OVERWRITE_FORBIDDEN',
          `Evento de identidade imutável ${event.id} já registado.`
        );
      }

      for (const outSnap of outboxSnaps) {
        if (outSnap.exists) {
          throw new IdentityDomainError(
            'OUTBOX_EVENT_ALREADY_EXISTS',
            `Evento de outbox duplicado (${outSnap.id}).`
          );
        }
      }

      const currentSequence = identitySnap.exists
        ? Number(identitySnap.data()?.lastSequence ?? 0)
        : 0;

      if (currentSequence !== expectedSequence) {
        throw new IdentityDomainError(
          'OPTIMISTIC_CONCURRENCY_CONFLICT',
          `Sequência esperada ${expectedSequence}, atual ${currentSequence}.`
        );
      }

      if (nuiSnap.exists && nuiSnap.data()?.citizenUid !== event.citizenUid) {
        throw new IdentityDomainError(
          'NUI_ALREADY_BOUND',
          'nuiHash já associado a outro titular.'
        );
      }

      // Writes after all reads
      tx.set(identityRef, nextState);
      tx.create(eventRef, event);

      if (!nuiSnap.exists) {
        tx.create(nuiRef, {
          nuiHash: event.nuiHash,
          citizenUid: event.citizenUid,
          createdAt: event.occurredAt,
        });
      }

      tx.create(idemRef, {
        idempotencyKey,
        citizenUid: event.citizenUid,
        eventId: event.id,
        payloadDigest,
        nextState,
        createdAt: event.occurredAt,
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

export class FirestoreDigitalIdCredentialRepository
  implements DigitalIdCredentialRepositoryPort
{
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getAdminFirestore();
  }

  async findByIdempotencyKey(
    idempotencyKey: string
  ): Promise<DigitalIdCredentialRecord | null> {
    const idemSnap = await this.db
      .collection(CREDENTIAL_IDEMPOTENCY_COL)
      .doc(safeIdempotencyDocId(idempotencyKey))
      .get();

    if (!idemSnap.exists) return null;
    const credentialId = idemSnap.data()?.credentialId;
    if (typeof credentialId !== 'string' || !credentialId) return null;

    const credSnap = await this.db.collection(CREDENTIALS_COL).doc(credentialId).get();
    return credSnap.exists ? (credSnap.data() as DigitalIdCredentialRecord) : null;
  }

  async issueCredentialWithOutbox(params: {
    readonly record: DigitalIdCredentialRecord;
    readonly outboxEvents: readonly DomainEvent[];
    readonly idempotencyKey: string;
  }): Promise<void> {
    const { record, outboxEvents, idempotencyKey } = params;
    const payloadDigest = digestCanonical({ record, outboxEvents });

    const credRef = this.db.collection(CREDENTIALS_COL).doc(record.id);
    const idemRef = this.db
      .collection(CREDENTIAL_IDEMPOTENCY_COL)
      .doc(safeIdempotencyDocId(idempotencyKey));
    const outboxRefs = outboxEvents.map((evt) => this.db.collection(OUTBOX_COL).doc(evt.id));

    await this.db.runTransaction(async (tx) => {
      // All reads strictly before any writes
      const [credSnap, idemSnap, ...outboxSnaps] = await Promise.all([
        tx.get(credRef),
        tx.get(idemRef),
        ...outboxRefs.map((ref) => tx.get(ref)),
      ]);

      if (idemSnap.exists) {
        if (idemSnap.data()?.payloadDigest === payloadDigest) {
          return;
        }
        throw new IdentityDomainError(
          'IDEMPOTENCY_CONFLICT',
          'Chave de idempotência já utilizada para credencial divergente.'
        );
      }

      if (credSnap.exists) {
        throw new IdentityDomainError(
          'APPEND_ONLY_OVERWRITE_FORBIDDEN',
          `Credencial ${record.id} já emitida e imutável.`
        );
      }

      for (const outSnap of outboxSnaps) {
        if (outSnap.exists) {
          throw new IdentityDomainError(
            'OUTBOX_EVENT_ALREADY_EXISTS',
            `Evento de outbox duplicado (${outSnap.id}).`
          );
        }
      }

      // Writes after all reads
      tx.create(credRef, record);
      tx.create(idemRef, {
        idempotencyKey,
        credentialId: record.id,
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
}
