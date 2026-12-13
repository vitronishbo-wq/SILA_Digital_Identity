import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import {
  evaluateAccess,
  type AccessDecision,
  type AccessSubject,
  type Permission,
  type ResourceScope,
  type SessionState,
  type TokenVerifierPort,
} from '../../core/domain/access-control';
import type { DomainEvent, EventOutboxPort } from '../../core/domain/identity';

export interface SubjectDirectoryPort {
  findSubjectByUid(uid: string): Promise<AccessSubject | null>;
}

export interface VerifiedAccessContext {
  readonly subject: AccessSubject;
  readonly session: SessionState;
  readonly decision: AccessDecision;
}

export interface GuardedRequest extends Request {
  accessContext?: VerifiedAccessContext;
}

export interface AccessGuardDeps {
  readonly tokenVerifier: TokenVerifierPort;
  readonly subjectDirectory: SubjectDirectoryPort;
  readonly outbox: EventOutboxPort;
  readonly maxAuthAgeSec?: number;
}

export interface RoutePolicySpec {
  readonly resource: ResourceScope;
  readonly permission: Permission;
  readonly purpose: string;
  readonly resolveTerritory?: (req: Request) => string | undefined;
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ? match[1].trim() : null;
}

function buildAccessEvent(
  eventType: 'ACCESS_GRANTED' | 'ACCESS_DENIED' | 'AUTH_REJECTED',
  aggregateId: string,
  payload: Record<string, unknown>
): DomainEvent {
  const id = randomUUID();
  return {
    id,
    aggregateId,
    aggregateType: 'IDENTITY',
    eventType,
    payload,
    idempotencyKey: `${eventType}:${aggregateId}:${id}`,
    occurredAt: new Date().toISOString(),
    status: 'pending',
  };
}

async function emitOutboxSafely(outbox: EventOutboxPort, event: DomainEvent): Promise<boolean> {
  try {
    await outbox.enqueue(event);
    return true;
  } catch {
    return false;
  }
}

export function createAccessGuard(deps: AccessGuardDeps) {
  return function requireAccess(spec: RoutePolicySpec) {
    return async (req: GuardedRequest, res: Response, next: NextFunction): Promise<void> => {
      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        await emitOutboxSafely(
          deps.outbox,
          buildAccessEvent('AUTH_REJECTED', 'ANONYMOUS', {
            code: 'MISSING_TOKEN',
            resource: spec.resource,
            permission: spec.permission,
            purpose: spec.purpose,
          })
        );
        res.status(401).json({ error: 'UNAUTHORIZED', code: 'MISSING_TOKEN' });
        return;
      }

      const authResult = await deps.tokenVerifier.verifyBearerToken(token);
      if (authResult.authenticated === false || !('session' in authResult)) {
        const failureCode = 'code' in authResult ? authResult.code : 'INVALID_TOKEN';
        await emitOutboxSafely(
          deps.outbox,
          buildAccessEvent('AUTH_REJECTED', 'ANONYMOUS', {
            code: failureCode,
            resource: spec.resource,
            permission: spec.permission,
            purpose: spec.purpose,
          })
        );
        res.status(401).json({ error: 'UNAUTHORIZED', code: failureCode });
        return;
      }

      const { session } = authResult;

      let subject: AccessSubject | null;
      try {
        subject = await deps.subjectDirectory.findSubjectByUid(session.uid);
      } catch {
        await emitOutboxSafely(
          deps.outbox,
          buildAccessEvent('ACCESS_DENIED', session.uid, {
            uid: session.uid,
            policyCode: 'DENY_DIRECTORY_UNAVAILABLE',
            resource: spec.resource,
            permission: spec.permission,
            purpose: spec.purpose,
          })
        );
        res.status(403).json({ error: 'FORBIDDEN', code: 'DENY_DIRECTORY_UNAVAILABLE' });
        return;
      }

      if (!subject) {
        await emitOutboxSafely(
          deps.outbox,
          buildAccessEvent('ACCESS_DENIED', session.uid, {
            uid: session.uid,
            policyCode: 'DENY_SUBJECT_NOT_FOUND',
            resource: spec.resource,
            permission: spec.permission,
            purpose: spec.purpose,
          })
        );
        res.status(403).json({ error: 'FORBIDDEN', code: 'DENY_SUBJECT_NOT_FOUND' });
        return;
      }

      const targetTerritory = spec.resolveTerritory ? spec.resolveTerritory(req) : undefined;
      const decision = evaluateAccess({
        subject,
        session,
        resource: spec.resource,
        permission: spec.permission,
        purpose: spec.purpose,
        targetTerritory,
        maxAuthAgeSec: deps.maxAuthAgeSec,
      });

      if (!decision.allowed) {
        await emitOutboxSafely(
          deps.outbox,
          buildAccessEvent('ACCESS_DENIED', session.uid, {
            uid: session.uid,
            role: subject.role,
            organization: subject.organization,
            policyCode: decision.policyCode,
            requiresReauth: decision.requiresReauth,
            resource: spec.resource,
            permission: spec.permission,
            purpose: spec.purpose,
          })
        );
        res.status(403).json({
          error: 'FORBIDDEN',
          code: decision.policyCode,
          requiresReauth: decision.requiresReauth,
        });
        return;
      }

      const recorded = await emitOutboxSafely(
        deps.outbox,
        buildAccessEvent('ACCESS_GRANTED', session.uid, {
          uid: session.uid,
          role: subject.role,
          organization: subject.organization,
          policyCode: decision.policyCode,
          resource: spec.resource,
          permission: spec.permission,
          purpose: spec.purpose,
          revocationCheckMode: session.revocationCheckMode,
        })
      );

      if (!recorded) {
        res.status(403).json({ error: 'FORBIDDEN', code: 'DENY_OUTBOX_AUDIT_FAILURE' });
        return;
      }

      req.accessContext = { subject, session, decision };
      next();
    };
  };
}
