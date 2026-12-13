import type { Firestore } from 'firebase-admin/firestore';
import type { CitizenIdentityService } from '../../core/application/citizen-identity-service';
import { IdentityDomainError } from '../../core/domain/citizen-identity';
import type { CivilCryptoPort } from '../../core/domain/civil-registry';
import type { DomainEvent } from '../../core/domain/identity';
import { getAdminFirestore } from './firebase-admin';

const OUTBOX_COL = 'outbox_events';
const DEFAULT_MAX_ATTEMPTS = 5;

export type OutboxRelayStatus = 'PENDING' | 'RETRY' | 'PROCESSED' | 'DEAD_LETTER';

export interface OutboxRelaySummary {
  readonly scanned: number;
  readonly processed: number;
  readonly retried: number;
  readonly deadLettered: number;
}

export interface OutboxEventRelayDeps {
  readonly db?: Firestore;
  readonly identityService: Pick<CitizenIdentityService, 'onCivilRegistryEvent'>;
  readonly crypto: Pick<CivilCryptoPort, 'signPayload'>;
  readonly signingKeyId: string;
  readonly actorUid?: string;
  readonly maxAttempts?: number;
}

const NON_TRANSIENT_IDENTITY_CODES: ReadonlySet<string> = new Set<string>([
  'UNSUPPORTED_CIVIL_EVENT',
  'UNKNOWN_EVENT_SIGNING_KEY',
  'EVENT_DIGEST_MISMATCH',
  'EVENT_SIGNATURE_INVALID',
  'CIVIL_DEATH_NOT_CONFIRMED_IN_LEDGER',
  'IDENTITY_NOT_FOUND_FOR_DEATH_EVENT',
  'CIVIL_ACT_HASH_MISMATCH',
  'CIVIL_ACT_INVALID_SIGNATURE',
  'CIVIL_BIRTH_REQUIRED',
  'IDEMPOTENCY_CONFLICT',
]);

function classifyRelayError(err: unknown): {
  readonly transient: boolean;
  readonly errorCode: string;
} {
  if (err instanceof IdentityDomainError) {
    return {
      transient: !NON_TRANSIENT_IDENTITY_CODES.has(err.code),
      errorCode: err.code,
    };
  }
  if (err && typeof err === 'object' && 'code' in err) {
    const rawCode = String((err as { code?: unknown }).code);
    // Firestore gRPC transient error codes: ABORTED(10), UNAVAILABLE(14), DEADLINE_EXCEEDED(4)
    if (
      rawCode === '10' ||
      rawCode === '14' ||
      rawCode === '4' ||
      /ABORTED|UNAVAILABLE|DEADLINE_EXCEEDED|ETIMEDOUT|ECONNRESET/i.test(rawCode)
    ) {
      return { transient: true, errorCode: rawCode };
    }
    if (/INVALID_ARGUMENT|FAILED_PRECONDITION|PERMISSION_DENIED/i.test(rawCode)) {
      return { transient: false, errorCode: rawCode };
    }
  }
  return { transient: true, errorCode: 'TRANSIENT_DELIVERY_FAILURE' };
}

function toDomainEvent(data: FirebaseFirestore.DocumentData): DomainEvent {
  return {
    id: String(data.id),
    aggregateId: String(data.aggregateId),
    aggregateType: data.aggregateType as DomainEvent['aggregateType'],
    eventType: String(data.eventType),
    payload: (data.payload ?? {}) as Record<string, unknown>,
    idempotencyKey: String(data.idempotencyKey),
    occurredAt: String(data.occurredAt),
    status: (data.status ?? 'pending') as DomainEvent['status'],
  };
}

/**
 * At-least-once idempotent consumer for CIVIL_DEATH_RECORDED outbox events.
 * Crash between identity commit and PROCESSED mark is safely recovered on redelivery
 * via CitizenIdentityService.onCivilRegistryEvent deduplication.
 */
export class OutboxEventRelay {
  private readonly db: Firestore;
  private readonly identityService: Pick<CitizenIdentityService, 'onCivilRegistryEvent'>;
  private readonly crypto: Pick<CivilCryptoPort, 'signPayload'>;
  private readonly signingKeyId: string;
  private readonly actorUid: string;
  private readonly maxAttempts: number;

  constructor(deps: OutboxEventRelayDeps) {
    this.db = deps.db ?? getAdminFirestore();
    this.identityService = deps.identityService;
    this.crypto = deps.crypto;
    this.signingKeyId = deps.signingKeyId;
    this.actorUid = deps.actorUid ?? 'SYSTEM_OUTBOX_RELAY';
    this.maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  async processPendingCivilDeathEvents(limit: number = 20): Promise<OutboxRelaySummary> {
    const snap = await this.db
      .collection(OUTBOX_COL)
      .where('eventType', '==', 'CIVIL_DEATH_RECORDED')
      .where('relayStatus', 'in', ['PENDING', 'RETRY'])
      .limit(limit)
      .get();

    let processed = 0;
    let retried = 0;
    let deadLettered = 0;

    for (const docSnap of snap.docs) {
      const event = toDomainEvent(docSnap.data());
      const eventRef = docSnap.ref;

      try {
        const signature = this.crypto.signPayload(event);
        await this.identityService.onCivilRegistryEvent({
          event,
          signature,
          keyId: this.signingKeyId,
          actorUid: this.actorUid,
        });

        // Mark PROCESSED only after persistent confirmation from CitizenIdentityService
        await this.db.runTransaction(async (tx) => {
          const fresh = await tx.get(eventRef);
          if (!fresh.exists) return;
          if (fresh.data()?.relayStatus === 'PROCESSED') return;

          const nowIso = new Date().toISOString();
          tx.update(eventRef, {
            relayStatus: 'PROCESSED',
            status: 'dispatched',
            processedAt: nowIso,
            updatedAt: nowIso,
            lastErrorCode: null,
          });
        });

        processed += 1;
      } catch (err) {
        const classification = classifyRelayError(err);
        let movedToDeadLetter = false;

        await this.db.runTransaction(async (tx) => {
          const fresh = await tx.get(eventRef);
          if (!fresh.exists) return;
          if (fresh.data()?.relayStatus === 'PROCESSED') return;

          const currentAttempts = Number(fresh.data()?.attempts ?? 0);
          const nextAttempts = currentAttempts + 1;
          const nowIso = new Date().toISOString();

          const shouldDeadLetter =
            !classification.transient || nextAttempts >= this.maxAttempts;
          movedToDeadLetter = shouldDeadLetter;

          tx.update(eventRef, {
            relayStatus: shouldDeadLetter ? 'DEAD_LETTER' : 'RETRY',
            status: shouldDeadLetter ? 'failed' : 'pending',
            attempts: nextAttempts,
            lastErrorCode: classification.errorCode,
            updatedAt: nowIso,
            ...(shouldDeadLetter ? { deadLetteredAt: nowIso } : {}),
          });
        });

        if (movedToDeadLetter) {
          deadLettered += 1;
        } else {
          retried += 1;
        }
      }
    }

    return {
      scanned: snap.size,
      processed,
      retried,
      deadLettered,
    };
  }
}
