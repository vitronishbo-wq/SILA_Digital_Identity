/**
 * SILA GovOS — Citizen & Operator Authentication Engine (Server-Only)
 *
 * Security Invariants:
 * - Asynchronous crypto.scrypt (N: 32768, r: 8, p: 1, keylen: 64) with 16-byte random salt
 *   and crypto.timingSafeEqual (never scryptSync, never blocks Node event loop).
 * - Blind identifier lookup via HMAC-SHA256 strictly using IDENTITY_BLIND_PEPPER_B64
 *   (fail-closed if absent or < 16 bytes; never hardcoded in source).
 * - Persistent transactional brute-force lockout (failedAttempts >= 5 -> 15 min lockedUntil)
 *   plus in-memory IP/identifier sliding-window burst limiter.
 * - Explicit citizen auth provisioning only; LEGACY_UNPROVISIONED fails closed with
 *   CITIZEN_AUTH_NOT_PROVISIONED (zero auto-provisioning on login).
 * - Opaque server-side Bearer sessions (32 random bytes base64url; only SHA-256 hash
 *   stored in auth_sessions/{tokenHash}) with immediate revocation and sessionGeneration check.
 * - Real FIDO2/WebAuthn via @simplewebauthn/server with atomic single-use challenges
 *   in auth_webauthn_challenges/{challengeId} (TTL 120s, consumed inside runTransaction)
 *   and userVerification: 'required' (UP + UV flags) + counter updates.
 */

import * as nodeCrypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { InstitutionalRole, OrganizationalScope } from '../core/domain/access-control';
import type { BlindIdentifierNamespace } from '../core/domain/identity';

const SCRYPT_PARAMS = {
  N: 32768,
  r: 8,
  p: 1,
  keylen: 64,
  maxmem: 64 * 1024 * 1024,
} as const;

const SALT_BYTES = 16;
const SESSION_TOKEN_BYTES = 32;
const CHALLENGE_ID_BYTES = 24;
const RECOVERY_CODE_BYTES = 6;

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
export const CITIZEN_SESSION_TTL_MS = 15 * 60 * 1000;
export const OPERATOR_SESSION_TTL_MS = 60 * 60 * 1000;
export const WEBAUTHN_CHALLENGE_TTL_MS = 120 * 1000;
export const RECOVERY_TOKEN_TTL_MS = 10 * 60 * 1000;

export type CitizenAuthStatus =
  | 'PROVISIONED'
  | 'SUSPENDED'
  | 'REVOKED'
  | 'LEGACY_UNPROVISIONED';

export interface StoredWebAuthnCredential {
  readonly credentialId: string;
  readonly publicKeyB64: string;
  readonly counter: number;
  readonly transports?: readonly string[];
  readonly deviceType: 'singleDevice' | 'multiDevice';
  readonly backedUp: boolean;
  readonly createdAt: string;
}

export interface CitizenIdentifierHash {
  readonly namespace: BlindIdentifierNamespace;
  readonly blindIdHash: string;
}

/**
 * Firestore document schema: `citizen_auth/{citizenUid}`
 */
export interface CitizenAuthRecord {
  readonly citizenUid: string;
  readonly primaryNamespace: BlindIdentifierNamespace;
  readonly blindIdHash: string;
  readonly identifierHashes: readonly CitizenIdentifierHash[];
  readonly blindIdHashList: readonly string[];
  readonly maskedIdentifier: string;
  readonly displayName: string | null;
  readonly status: CitizenAuthStatus;
  readonly pinHashB64: string;
  readonly pinSaltB64: string;
  readonly scryptParams: {
    readonly N: number;
    readonly r: number;
    readonly p: number;
    readonly keylen: number;
  };
  readonly failedAttempts: number;
  readonly lockedUntil: string | null;
  readonly sessionGeneration: number;
  readonly webauthnCredentials: readonly StoredWebAuthnCredential[];
  readonly recoveryHashB64: string | null;
  readonly recoverySaltB64: string | null;
  readonly recoveryExpiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastLoginAt: string | null;
}

/**
 * Firestore document schema: `auth_sessions/{tokenHash}`
 */
export interface AuthSessionRecord {
  readonly tokenHash: string;
  readonly kind: 'CITIZEN' | 'OPERATOR';
  readonly subjectUid: string;
  readonly authMethod: 'PIN' | 'BIOMETRIC' | 'FIREBASE_OPERATOR';
  readonly sessionGeneration: number;
  readonly citizenMetadata?: {
    readonly citizenUid: string;
    readonly identifierNamespace: BlindIdentifierNamespace;
    readonly maskedIdentifier: string;
    readonly displayName: string | null;
  };
  readonly operatorContext?: {
    readonly uid: string;
    readonly role: InstitutionalRole;
    readonly organization: OrganizationalScope;
    readonly territories: readonly string[];
    readonly mfaVerified: boolean;
    readonly authTimeSec: number;
  };
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly revokedAt: string | null;
}

/**
 * Firestore document schema: `auth_webauthn_challenges/{challengeId}`
 */
export interface WebAuthnChallengeRecord {
  readonly challengeId: string;
  readonly challenge: string;
  readonly flow: 'REGISTRATION' | 'AUTHENTICATION';
  readonly citizenUid: string;
  readonly rpId: string;
  readonly origin: string;
  readonly used: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly usedAt: string | null;
}

export class CitizenAuthError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'CitizenAuthError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface CitizenAuthStorePort {
  findCitizenByBlindIdHash(blindIdHash: string): Promise<CitizenAuthRecord | null>;
  findCitizenByUid(citizenUid: string): Promise<CitizenAuthRecord | null>;
  createCitizen(record: CitizenAuthRecord): Promise<void>;
  runCitizenTransaction<T>(
    citizenUid: string,
    fn: (citizen: CitizenAuthRecord | null) => Promise<{ next?: CitizenAuthRecord; result: T }>
  ): Promise<T>;
  createSession(session: AuthSessionRecord): Promise<void>;
  findSessionByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null>;
  revokeSessionByTokenHash(tokenHash: string, revokedAt: string): Promise<boolean>;
  revokeAllCitizenSessions(citizenUid: string, revokedAt: string): Promise<number>;
  createChallenge(challenge: WebAuthnChallengeRecord): Promise<void>;
  consumeChallengeTransaction<T>(
    challengeId: string,
    fn: (challenge: WebAuthnChallengeRecord | null) => Promise<{
      next?: WebAuthnChallengeRecord;
      result: T;
    }>
  ): Promise<T>;
}

export class FirestoreCitizenAuthStore implements CitizenAuthStorePort {
  constructor(private readonly db: Firestore) {}

  async findCitizenByBlindIdHash(blindIdHash: string): Promise<CitizenAuthRecord | null> {
    const col = this.db.collection('citizen_auth');
    const arraySnap = await col
      .where('blindIdHashList', 'array-contains', blindIdHash)
      .limit(1)
      .get();
    if (!arraySnap.empty) {
      return arraySnap.docs[0].data() as CitizenAuthRecord;
    }

    const legacySnap = await col.where('blindIdHash', '==', blindIdHash).limit(1).get();
    if (!legacySnap.empty) {
      return legacySnap.docs[0].data() as CitizenAuthRecord;
    }
    return null;
  }

  async findCitizenByUid(citizenUid: string): Promise<CitizenAuthRecord | null> {
    const snap = await this.db.collection('citizen_auth').doc(citizenUid).get();
    return snap.exists ? (snap.data() as CitizenAuthRecord) : null;
  }

  async createCitizen(record: CitizenAuthRecord): Promise<void> {
    const docRef = this.db.collection('citizen_auth').doc(record.citizenUid);
    await this.db.runTransaction(async (tx) => {
      const existing = await tx.get(docRef);
      if (existing.exists) {
        const data = existing.data() as CitizenAuthRecord | undefined;
        if (data && data.status !== 'LEGACY_UNPROVISIONED') {
          throw new CitizenAuthError(
            409,
            'CITIZEN_AUTH_ALREADY_EXISTS',
            'Credencial de autenticação cidadã já provisionada.'
          );
        }
      }

      for (const h of record.blindIdHashList) {
        const conflictQuery = this.db
          .collection('citizen_auth')
          .where('blindIdHashList', 'array-contains', h)
          .limit(2);
        const conflictSnap = await tx.get(conflictQuery);
        for (const doc of conflictSnap.docs) {
          if (doc.id !== record.citizenUid) {
            throw new CitizenAuthError(
              409,
              'IDENTIFIER_ALREADY_BOUND',
              'Identificador civil já associado a outra credencial.'
            );
          }
        }
      }

      tx.set(docRef, record);
    });
  }

  async runCitizenTransaction<T>(
    citizenUid: string,
    fn: (citizen: CitizenAuthRecord | null) => Promise<{ next?: CitizenAuthRecord; result: T }>
  ): Promise<T> {
    const docRef = this.db.collection('citizen_auth').doc(citizenUid);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const current = snap.exists ? (snap.data() as CitizenAuthRecord) : null;
      const outcome = await fn(current);
      if (outcome.next) {
        tx.set(docRef, outcome.next);
      }
      return outcome.result;
    });
  }

  async createSession(session: AuthSessionRecord): Promise<void> {
    await this.db.collection('auth_sessions').doc(session.tokenHash).create(session);
  }

  async findSessionByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null> {
    const snap = await this.db.collection('auth_sessions').doc(tokenHash).get();
    return snap.exists ? (snap.data() as AuthSessionRecord) : null;
  }

  async revokeSessionByTokenHash(tokenHash: string, revokedAt: string): Promise<boolean> {
    const docRef = this.db.collection('auth_sessions').doc(tokenHash);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) return false;
      const data = snap.data() as AuthSessionRecord;
      if (data.revoked) return true;
      tx.update(docRef, {
        revoked: true,
        revokedAt,
      });
      return true;
    });
  }

  async revokeAllCitizenSessions(citizenUid: string, revokedAt: string): Promise<number> {
    const snap = await this.db
      .collection('auth_sessions')
      .where('subjectUid', '==', citizenUid)
      .where('kind', '==', 'CITIZEN')
      .where('revoked', '==', false)
      .get();

    if (snap.empty) return 0;
    let count = 0;
    const CHUNK_SIZE = 450;
    for (let i = 0; i < snap.docs.length; i += CHUNK_SIZE) {
      const batch = this.db.batch();
      const slice = snap.docs.slice(i, i + CHUNK_SIZE);
      for (const doc of slice) {
        batch.update(doc.ref, { revoked: true, revokedAt });
        count++;
      }
      await batch.commit();
    }
    return count;
  }

  async createChallenge(challenge: WebAuthnChallengeRecord): Promise<void> {
    await this.db.collection('auth_webauthn_challenges').doc(challenge.challengeId).create(challenge);
  }

  async consumeChallengeTransaction<T>(
    challengeId: string,
    fn: (challenge: WebAuthnChallengeRecord | null) => Promise<{
      next?: WebAuthnChallengeRecord;
      result: T;
    }>
  ): Promise<T> {
    const docRef = this.db.collection('auth_webauthn_challenges').doc(challengeId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const current = snap.exists ? (snap.data() as WebAuthnChallengeRecord) : null;
      const outcome = await fn(current);
      if (outcome.next) {
        tx.set(docRef, outcome.next);
      }
      return outcome.result;
    });
  }
}

class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly windowMs: number,
    private readonly maxAttempts: number
  ) {}

  consume(key: string, nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length >= this.maxAttempts) {
      const oldest = active[0] ?? nowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
      throw new CitizenAuthError(
        429,
        'RATE_LIMITED',
        'Demasiadas tentativas num curto intervalo. Aguarde antes de tentar novamente.',
        retryAfterSeconds
      );
    }
    active.push(nowMs);
    this.buckets.set(key, active);

    if (this.buckets.size > 5000) {
      for (const [bucketKey, timestamps] of this.buckets.entries()) {
        if (timestamps.every((ts) => ts <= cutoff)) {
          this.buckets.delete(bucketKey);
        }
      }
    }
  }
}

export interface WebAuthnRelyingPartyConfig {
  readonly rpId: string;
  readonly rpName: string;
  readonly expectedOrigins: readonly string[];
}

export interface CitizenAuthServiceConfig {
  readonly store: CitizenAuthStorePort;
  readonly getBlindPepperB64?: () => string | undefined;
  readonly getWebAuthnConfig?: () => WebAuthnRelyingPartyConfig;
  readonly now?: () => number;
  readonly rateLimitWindowMs?: number;
  readonly maxRequestsPerIp?: number;
  readonly maxRequestsPerIdentifier?: number;
}

function normalizeIdentifierValue(value: string): string {
  return value.trim().replace(/\s+/g, '').toUpperCase();
}

export function maskIdentifierValue(value: string): string {
  const clean = normalizeIdentifierValue(value);
  if (clean.length <= 4) return '****';
  return `${clean.slice(0, 2)}***${clean.slice(-3)}`;
}

export function hashSessionToken(token: string): string {
  return nodeCrypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function parseAllowedOriginsFromEnv(): string[] {
  const raw = [
    process.env.WEBAUTHN_ORIGIN,
    process.env.ALLOWED_ORIGINS,
    process.env.CORS_ALLOWED_ORIGINS,
    process.env.VITE_APP_URL,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(',');

  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed === '*') continue;
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !seen.has(parsed.origin)) {
        seen.add(parsed.origin);
        out.push(parsed.origin);
      }
    } catch {
      // Ignore invalid origin entries
    }
  }
  return out;
}

export function resolveEnvWebAuthnConfig(): WebAuthnRelyingPartyConfig {
  const expectedOrigins = parseAllowedOriginsFromEnv();
  const explicitRpId = process.env.WEBAUTHN_RP_ID?.trim() || '';
  const rpName = process.env.WEBAUTHN_RP_NAME?.trim() || 'SILA Identidade Digital';

  let rpId = explicitRpId;
  if (!rpId && expectedOrigins.length === 1) {
    rpId = new URL(expectedOrigins[0]).hostname;
  }

  if (!rpId || expectedOrigins.length === 0) {
    throw new CitizenAuthError(
      503,
      'WEBAUTHN_CONFIG_ERROR',
      'Configuração WebAuthn (WEBAUTHN_RP_ID / WEBAUTHN_ORIGIN) ausente.'
    );
  }

  return {
    rpId,
    rpName,
    expectedOrigins,
  };
}

function scryptAsync(secret: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    nodeCrypto.scrypt(
      secret,
      salt,
      SCRYPT_PARAMS.keylen,
      {
        N: SCRYPT_PARAMS.N,
        r: SCRYPT_PARAMS.r,
        p: SCRYPT_PARAMS.p,
        maxmem: SCRYPT_PARAMS.maxmem,
      },
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      }
    );
  });
}

async function verifyScryptSecret(
  candidate: string,
  expectedHashB64: string,
  saltB64: string
): Promise<boolean> {
  if (!expectedHashB64 || !saltB64) return false;
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(expectedHashB64, 'base64');
  if (salt.byteLength < 8 || expected.byteLength !== SCRYPT_PARAMS.keylen) {
    return false;
  }
  const actual = await scryptAsync(candidate, salt);
  if (actual.byteLength !== expected.byteLength) return false;
  return nodeCrypto.timingSafeEqual(actual, expected);
}

function validateCitizenPinFormat(pin: string): string {
  const clean = pin.trim();
  if (!/^\d{4,8}$/.test(clean)) {
    throw new CitizenAuthError(
      400,
      'INVALID_PIN_FORMAT',
      'O PIN do cidadão deve conter entre 4 e 8 dígitos numéricos.'
    );
  }
  return clean;
}

export interface CitizenSessionResponse {
  readonly sessionToken: string;
  readonly expiresAt: string;
  readonly kind: 'CITIZEN';
  readonly citizen: {
    readonly citizenUid: string;
    readonly identifierNamespace: BlindIdentifierNamespace;
    readonly maskedIdentifier: string;
    readonly displayName: string | null;
    readonly authMethod: 'PIN' | 'BIOMETRIC';
    readonly biometricEnrolled: boolean;
  };
}

export interface OperatorSessionResponse {
  readonly sessionToken: string;
  readonly expiresAt: string;
  readonly kind: 'OPERATOR';
  readonly operator: {
    readonly uid: string;
    readonly role: InstitutionalRole;
    readonly organization: OrganizationalScope;
    readonly territories: readonly string[];
    readonly mfaVerified: boolean;
    readonly authTimeSec: number;
  };
}

export type VerifiedSessionInfo =
  | {
      readonly kind: 'CITIZEN';
      readonly subjectUid: string;
      readonly authMethod: 'PIN' | 'BIOMETRIC';
      readonly issuedAt: string;
      readonly expiresAt: string;
      readonly citizen: {
        readonly citizenUid: string;
        readonly identifierNamespace: BlindIdentifierNamespace;
        readonly maskedIdentifier: string;
        readonly displayName: string | null;
        readonly biometricEnrolled: boolean;
      };
    }
  | {
      readonly kind: 'OPERATOR';
      readonly subjectUid: string;
      readonly authMethod: 'FIREBASE_OPERATOR';
      readonly issuedAt: string;
      readonly expiresAt: string;
      readonly operator: {
        readonly uid: string;
        readonly role: InstitutionalRole;
        readonly organization: OrganizationalScope;
        readonly territories: readonly string[];
        readonly mfaVerified: boolean;
        readonly authTimeSec: number;
      };
    };

export class CitizenAuthService {
  private readonly store: CitizenAuthStorePort;
  private readonly getBlindPepperB64: () => string | undefined;
  private readonly getWebAuthnConfig: () => WebAuthnRelyingPartyConfig;
  private readonly now: () => number;
  private readonly ipLimiter: SlidingWindowRateLimiter;
  private readonly idLimiter: SlidingWindowRateLimiter;

  constructor(config: CitizenAuthServiceConfig) {
    this.store = config.store;
    this.getBlindPepperB64 =
      config.getBlindPepperB64 ?? (() => process.env.IDENTITY_BLIND_PEPPER_B64);
    this.getWebAuthnConfig = config.getWebAuthnConfig ?? resolveEnvWebAuthnConfig;
    this.now = config.now ?? (() => Date.now());
    const windowMs = config.rateLimitWindowMs ?? 60_000;
    this.ipLimiter = new SlidingWindowRateLimiter(windowMs, config.maxRequestsPerIp ?? 25);
    this.idLimiter = new SlidingWindowRateLimiter(windowMs, config.maxRequestsPerIdentifier ?? 12);
  }

  private getPepperKey(): Buffer {
    const rawB64 = this.getBlindPepperB64()?.trim() ?? '';
    if (!rawB64) {
      throw new CitizenAuthError(
        503,
        'AUTH_PEPPER_NOT_CONFIGURED',
        'Segredo criptográfico IDENTITY_BLIND_PEPPER_B64 não configurado.'
      );
    }
    const key = Buffer.from(rawB64, 'base64');
    if (key.byteLength < 16) {
      throw new CitizenAuthError(
        503,
        'AUTH_PEPPER_NOT_CONFIGURED',
        'IDENTITY_BLIND_PEPPER_B64 inválido (mínimo 16 bytes).'
      );
    }
    return key;
  }

  computeBlindIdHash(namespace: BlindIdentifierNamespace, value: string): string {
    const normalized = normalizeIdentifierValue(value);
    if (!normalized || normalized.length > 128) {
      throw new CitizenAuthError(400, 'INVALID_IDENTIFIER', 'Identificador civil inválido.');
    }
    const pepper = this.getPepperKey();
    return nodeCrypto
      .createHmac('sha256', pepper)
      .update(`${namespace}:${normalized}`, 'utf8')
      .digest('hex');
  }

  private assertCitizenActiveAndUnlocked(citizen: CitizenAuthRecord | null, nowMs: number): CitizenAuthRecord {
    if (!citizen) {
      throw new CitizenAuthError(401, 'INVALID_CREDENTIALS', 'Credenciais inválidas.');
    }
    if (citizen.status === 'LEGACY_UNPROVISIONED') {
      throw new CitizenAuthError(
        401,
        'CITIZEN_AUTH_NOT_PROVISIONED',
        'Conta cidadã legada sem credencial provisionada.'
      );
    }
    if (citizen.status === 'SUSPENDED' || citizen.status === 'REVOKED') {
      throw new CitizenAuthError(
        403,
        'CITIZEN_AUTH_DISABLED',
        'Credencial cidadã suspensa ou revogada.'
      );
    }
    if (citizen.lockedUntil) {
      const lockedUntilMs = Date.parse(citizen.lockedUntil);
      if (Number.isFinite(lockedUntilMs) && nowMs < lockedUntilMs) {
        const retryAfter = Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000));
        throw new CitizenAuthError(
          429,
          'AUTH_ACCOUNT_LOCKED',
          'Credencial temporariamente bloqueada após tentativas falhadas.',
          retryAfter
        );
      }
    }
    return citizen;
  }

  private async issueCitizenSession(params: {
    readonly citizen: CitizenAuthRecord;
    readonly namespace: BlindIdentifierNamespace;
    readonly authMethod: 'PIN' | 'BIOMETRIC';
    readonly nowMs: number;
  }): Promise<CitizenSessionResponse> {
    const rawToken = nodeCrypto.randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
    const tokenHash = hashSessionToken(rawToken);
    const issuedAt = new Date(params.nowMs).toISOString();
    const expiresAt = new Date(params.nowMs + CITIZEN_SESSION_TTL_MS).toISOString();

    const record: AuthSessionRecord = {
      tokenHash,
      kind: 'CITIZEN',
      subjectUid: params.citizen.citizenUid,
      authMethod: params.authMethod,
      sessionGeneration: params.citizen.sessionGeneration,
      citizenMetadata: {
        citizenUid: params.citizen.citizenUid,
        identifierNamespace: params.namespace,
        maskedIdentifier: params.citizen.maskedIdentifier,
        displayName: params.citizen.displayName,
      },
      issuedAt,
      expiresAt,
      revoked: false,
      revokedAt: null,
    };

    await this.store.createSession(record);

    return {
      sessionToken: rawToken,
      expiresAt,
      kind: 'CITIZEN',
      citizen: {
        citizenUid: params.citizen.citizenUid,
        identifierNamespace: params.namespace,
        maskedIdentifier: params.citizen.maskedIdentifier,
        displayName: params.citizen.displayName,
        authMethod: params.authMethod,
        biometricEnrolled: params.citizen.webauthnCredentials.length > 0,
      },
    };
  }

  async provisionCitizenAuth(params: {
    readonly citizenUid: string;
    readonly identifiers: ReadonlyArray<{
      readonly namespace: BlindIdentifierNamespace;
      readonly value: string;
    }>;
    readonly pin: string;
    readonly displayName?: string;
  }): Promise<{
    readonly citizenUid: string;
    readonly blindIdHash: string;
    readonly status: 'PROVISIONED';
    readonly maskedIdentifier: string;
    readonly createdAt: string;
  }> {
    const citizenUid = params.citizenUid.trim();
    if (!citizenUid || citizenUid.length > 128) {
      throw new CitizenAuthError(400, 'INVALID_SCHEMA', 'citizenUid inválido.');
    }
    if (!params.identifiers || params.identifiers.length === 0) {
      throw new CitizenAuthError(400, 'INVALID_SCHEMA', 'Pelo menos um identificador civil é obrigatório.');
    }
    const cleanPin = validateCitizenPinFormat(params.pin);

    const identifierHashes: CitizenIdentifierHash[] = [];
    const seenHashes = new Set<string>();
    for (const item of params.identifiers) {
      const h = this.computeBlindIdHash(item.namespace, item.value);
      if (!seenHashes.has(h)) {
        seenHashes.add(h);
        identifierHashes.push({ namespace: item.namespace, blindIdHash: h });
      }
    }

    const salt = nodeCrypto.randomBytes(SALT_BYTES);
    const derived = await scryptAsync(cleanPin, salt);
    const nowIso = new Date(this.now()).toISOString();

    const record: CitizenAuthRecord = {
      citizenUid,
      primaryNamespace: params.identifiers[0].namespace,
      blindIdHash: identifierHashes[0].blindIdHash,
      identifierHashes,
      blindIdHashList: identifierHashes.map((x) => x.blindIdHash),
      maskedIdentifier: maskIdentifierValue(params.identifiers[0].value),
      displayName: params.displayName?.trim() || null,
      status: 'PROVISIONED',
      pinHashB64: derived.toString('base64'),
      pinSaltB64: salt.toString('base64'),
      scryptParams: {
        N: SCRYPT_PARAMS.N,
        r: SCRYPT_PARAMS.r,
        p: SCRYPT_PARAMS.p,
        keylen: SCRYPT_PARAMS.keylen,
      },
      failedAttempts: 0,
      lockedUntil: null,
      sessionGeneration: 1,
      webauthnCredentials: [],
      recoveryHashB64: null,
      recoverySaltB64: null,
      recoveryExpiresAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastLoginAt: null,
    };

    await this.store.createCitizen(record);

    return {
      citizenUid: record.citizenUid,
      blindIdHash: record.blindIdHash,
      status: 'PROVISIONED',
      maskedIdentifier: record.maskedIdentifier,
      createdAt: record.createdAt,
    };
  }

  async loginWithPin(params: {
    readonly namespace: BlindIdentifierNamespace;
    readonly identifierValue: string;
    readonly pin: string;
    readonly clientIp: string;
  }): Promise<CitizenSessionResponse> {
    const nowMs = this.now();
    this.ipLimiter.consume(`ip:pin:${params.clientIp}`, nowMs);
    const blindIdHash = this.computeBlindIdHash(params.namespace, params.identifierValue);
    this.idLimiter.consume(`id:pin:${blindIdHash}`, nowMs);

    const lookup = await this.store.findCitizenByBlindIdHash(blindIdHash);
    const candidateRecord = this.assertCitizenActiveAndUnlocked(lookup, nowMs);

    if (!/^\d{4,8}$/.test(params.pin.trim())) {
      await this.recordFailedAttempt(candidateRecord.citizenUid, nowMs);
      throw new CitizenAuthError(401, 'INVALID_CREDENTIALS', 'Credenciais inválidas.');
    }

    const pinValid = await verifyScryptSecret(
      params.pin.trim(),
      candidateRecord.pinHashB64,
      candidateRecord.pinSaltB64
    );

    if (!pinValid) {
      const lockState = await this.recordFailedAttempt(candidateRecord.citizenUid, nowMs);
      if (lockState.lockedUntil) {
        const retryAfter = Math.max(1, Math.ceil((Date.parse(lockState.lockedUntil) - nowMs) / 1000));
        throw new CitizenAuthError(
          429,
          'AUTH_ACCOUNT_LOCKED',
          'Credencial temporariamente bloqueada após tentativas falhadas.',
          retryAfter
        );
      }
      throw new CitizenAuthError(401, 'INVALID_CREDENTIALS', 'Credenciais inválidas.');
    }

    const refreshed = await this.store.runCitizenTransaction(candidateRecord.citizenUid, async (current) => {
      const verified = this.assertCitizenActiveAndUnlocked(current, nowMs);
      const next: CitizenAuthRecord = {
        ...verified,
        failedAttempts: 0,
        lockedUntil: null,
        lastLoginAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      };
      return { next, result: next };
    });

    return this.issueCitizenSession({
      citizen: refreshed,
      namespace: params.namespace,
      authMethod: 'PIN',
      nowMs,
    });
  }

  private async recordFailedAttempt(
    citizenUid: string,
    nowMs: number
  ): Promise<{ readonly failedAttempts: number; readonly lockedUntil: string | null }> {
    return this.store.runCitizenTransaction(citizenUid, async (current) => {
      if (!current) {
        return { result: { failedAttempts: 0, lockedUntil: null } };
      }

      const currentlyLocked =
        current.lockedUntil !== null &&
        Number.isFinite(Date.parse(current.lockedUntil)) &&
        nowMs < Date.parse(current.lockedUntil);

      if (currentlyLocked) {
        return {
          result: {
            failedAttempts: current.failedAttempts,
            lockedUntil: current.lockedUntil,
          },
        };
      }

      const previousCount =
        current.lockedUntil && Date.parse(current.lockedUntil) <= nowMs ? 0 : current.failedAttempts;
      const nextCount = previousCount + 1;
      const lockedUntil =
        nextCount >= MAX_FAILED_ATTEMPTS
          ? new Date(nowMs + LOCKOUT_DURATION_MS).toISOString()
          : null;

      const next: CitizenAuthRecord = {
        ...current,
        failedAttempts: nextCount,
        lockedUntil,
        updatedAt: new Date(nowMs).toISOString(),
      };

      return {
        next,
        result: { failedAttempts: nextCount, lockedUntil },
      };
    });
  }

  async initiateRecovery(params: {
    readonly citizenUid: string;
  }): Promise<{
    readonly citizenUid: string;
    readonly recoveryCode: string;
    readonly expiresAt: string;
    readonly invalidatedSessionsCount: number;
  }> {
    const citizenUid = params.citizenUid.trim();
    if (!citizenUid) {
      throw new CitizenAuthError(400, 'INVALID_SCHEMA', 'citizenUid inválido.');
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const recoveryCode = nodeCrypto.randomBytes(RECOVERY_CODE_BYTES).toString('hex').toUpperCase();
    const salt = nodeCrypto.randomBytes(SALT_BYTES);
    const derived = await scryptAsync(recoveryCode, salt);
    const expiresAt = new Date(nowMs + RECOVERY_TOKEN_TTL_MS).toISOString();

    await this.store.runCitizenTransaction(citizenUid, async (current) => {
      if (!current) {
        throw new CitizenAuthError(404, 'CITIZEN_AUTH_NOT_FOUND', 'Registo de autenticação não encontrado.');
      }
      if (current.status === 'LEGACY_UNPROVISIONED') {
        throw new CitizenAuthError(
          401,
          'CITIZEN_AUTH_NOT_PROVISIONED',
          'Conta cidadã legada sem credencial provisionada.'
        );
      }
      if (current.status === 'REVOKED') {
        throw new CitizenAuthError(403, 'CITIZEN_AUTH_DISABLED', 'Credencial revogada.');
      }

      const next: CitizenAuthRecord = {
        ...current,
        failedAttempts: 0,
        lockedUntil: null,
        sessionGeneration: current.sessionGeneration + 1,
        recoveryHashB64: derived.toString('base64'),
        recoverySaltB64: salt.toString('base64'),
        recoveryExpiresAt: expiresAt,
        updatedAt: nowIso,
      };
      return { next, result: next };
    });

    const invalidatedSessionsCount = await this.store.revokeAllCitizenSessions(citizenUid, nowIso);

    return {
      citizenUid,
      recoveryCode,
      expiresAt,
      invalidatedSessionsCount,
    };
  }

  async confirmRecovery(params: {
    readonly namespace: BlindIdentifierNamespace;
    readonly identifierValue: string;
    readonly recoveryCode: string;
    readonly newPin: string;
    readonly clientIp: string;
  }): Promise<{
    readonly citizenUid: string;
    readonly status: 'RECOVERED';
    readonly invalidatedSessionsCount: number;
  }> {
    const nowMs = this.now();
    this.ipLimiter.consume(`ip:rec:${params.clientIp}`, nowMs);
    const blindIdHash = this.computeBlindIdHash(params.namespace, params.identifierValue);
    this.idLimiter.consume(`id:rec:${blindIdHash}`, nowMs);

    const cleanNewPin = validateCitizenPinFormat(params.newPin);
    const cleanCode = params.recoveryCode.trim().toUpperCase();
    if (!cleanCode || cleanCode.length > 64) {
      throw new CitizenAuthError(400, 'INVALID_RECOVERY_CODE', 'Código de recuperação inválido.');
    }

    const found = await this.store.findCitizenByBlindIdHash(blindIdHash);
    if (!found) {
      throw new CitizenAuthError(401, 'INVALID_RECOVERY_CODE', 'Código de recuperação inválido.');
    }
    if (found.status === 'LEGACY_UNPROVISIONED') {
      throw new CitizenAuthError(
        401,
        'CITIZEN_AUTH_NOT_PROVISIONED',
        'Conta cidadã legada sem credencial provisionada.'
      );
    }
    if (!found.recoveryHashB64 || !found.recoverySaltB64 || !found.recoveryExpiresAt) {
      throw new CitizenAuthError(401, 'INVALID_RECOVERY_CODE', 'Nenhuma recuperação ativa.');
    }
    if (nowMs > Date.parse(found.recoveryExpiresAt)) {
      throw new CitizenAuthError(401, 'RECOVERY_CODE_EXPIRED', 'Código de recuperação expirado.');
    }

    const codeValid = await verifyScryptSecret(cleanCode, found.recoveryHashB64, found.recoverySaltB64);
    if (!codeValid) {
      throw new CitizenAuthError(401, 'INVALID_RECOVERY_CODE', 'Código de recuperação inválido.');
    }

    const newSalt = nodeCrypto.randomBytes(SALT_BYTES);
    const newPinHash = await scryptAsync(cleanNewPin, newSalt);
    const nowIso = new Date(nowMs).toISOString();

    await this.store.runCitizenTransaction(found.citizenUid, async (current) => {
      if (!current) {
        throw new CitizenAuthError(401, 'INVALID_RECOVERY_CODE', 'Conta inexistente.');
      }
      if (!current.recoveryHashB64 || !current.recoveryExpiresAt || nowMs > Date.parse(current.recoveryExpiresAt)) {
        throw new CitizenAuthError(401, 'RECOVERY_CODE_EXPIRED', 'Código de recuperação expirado ou utilizado.');
      }
      const next: CitizenAuthRecord = {
        ...current,
        pinHashB64: newPinHash.toString('base64'),
        pinSaltB64: newSalt.toString('base64'),
        failedAttempts: 0,
        lockedUntil: null,
        sessionGeneration: current.sessionGeneration + 1,
        recoveryHashB64: null,
        recoverySaltB64: null,
        recoveryExpiresAt: null,
        updatedAt: nowIso,
      };
      return { next, result: next };
    });

    const invalidatedSessionsCount = await this.store.revokeAllCitizenSessions(found.citizenUid, nowIso);

    return {
      citizenUid: found.citizenUid,
      status: 'RECOVERED',
      invalidatedSessionsCount,
    };
  }

  async generateBiometricRegistrationOptions(params: {
    readonly citizenUid: string;
    readonly requestOrigin?: string;
  }): Promise<{
    readonly challengeId: string;
    readonly options: PublicKeyCredentialCreationOptionsJSON;
  }> {
    const rp = this.getWebAuthnConfig();
    const selectedOrigin = this.pickExpectedOrigin(rp, params.requestOrigin);
    const nowMs = this.now();
    const citizen = this.assertCitizenActiveAndUnlocked(
      await this.store.findCitizenByUid(params.citizenUid),
      nowMs
    );

    const options = await generateRegistrationOptions({
      rpName: rp.rpName,
      rpID: rp.rpId,
      userName: citizen.maskedIdentifier,
      userID: Buffer.from(citizen.citizenUid, 'utf8'),
      userDisplayName: citizen.displayName ?? citizen.maskedIdentifier,
      timeout: WEBAUTHN_CHALLENGE_TTL_MS,
      attestationType: 'none',
      excludeCredentials: citizen.webauthnCredentials.map((cred) => ({
        id: cred.credentialId,
        transports: cred.transports ? [...cred.transports] : undefined,
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
    });

    const challengeId = `WREG-${nodeCrypto.randomBytes(CHALLENGE_ID_BYTES).toString('base64url')}`;
    await this.store.createChallenge({
      challengeId,
      challenge: options.challenge,
      flow: 'REGISTRATION',
      citizenUid: citizen.citizenUid,
      rpId: rp.rpId,
      origin: selectedOrigin,
      used: false,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + WEBAUTHN_CHALLENGE_TTL_MS).toISOString(),
      usedAt: null,
    });

    return { challengeId, options };
  }

  async verifyBiometricRegistration(params: {
    readonly citizenUid: string;
    readonly challengeId: string;
    readonly response: RegistrationResponseJSON;
  }): Promise<{
    readonly verified: true;
    readonly credentialId: string;
    readonly deviceType: 'singleDevice' | 'multiDevice';
  }> {
    const rp = this.getWebAuthnConfig();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const challengeRecord = await this.store.consumeChallengeTransaction(
      params.challengeId,
      async (current) => {
        if (!current || current.flow !== 'REGISTRATION') {
          throw new CitizenAuthError(
            401,
            'WEBAUTHN_CHALLENGE_INVALID',
            'Desafio WebAuthn inválido ou inexistente.'
          );
        }
        if (current.citizenUid !== params.citizenUid) {
          throw new CitizenAuthError(
            403,
            'WEBAUTHN_SUBJECT_MISMATCH',
            'Desafio WebAuthn pertence a outro titular.'
          );
        }
        if (current.used) {
          throw new CitizenAuthError(
            401,
            'WEBAUTHN_CHALLENGE_ALREADY_USED',
            'Desafio WebAuthn já utilizado.'
          );
        }
        if (nowMs > Date.parse(current.expiresAt)) {
          throw new CitizenAuthError(
            401,
            'WEBAUTHN_CHALLENGE_EXPIRED',
            'Desafio WebAuthn expirado.'
          );
        }
        return {
          next: {
            ...current,
            used: true,
            usedAt: nowIso,
          },
          result: current,
        };
      }
    );

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: params.response,
        expectedChallenge: challengeRecord.challenge,
        expectedOrigin: [...rp.expectedOrigins],
        expectedRPID: rp.rpId,
        requireUserPresence: true,
        requireUserVerification: true,
      });
    } catch {
      throw new CitizenAuthError(
        401,
        'WEBAUTHN_VERIFICATION_FAILED',
        'Falha na verificação criptográfica do registo biométrico WebAuthn.'
      );
    }

    if (!verification.verified || !verification.registrationInfo.userVerified) {
      throw new CitizenAuthError(
        401,
        'WEBAUTHN_VERIFICATION_FAILED',
        'Registo biométrico não atingiu verificação do utilizador (UP/UV).'
      );
    }

    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    const newCred: StoredWebAuthnCredential = {
      credentialId: credential.id,
      publicKeyB64: Buffer.from(credential.publicKey).toString('base64'),
      counter: credential.counter,
      ...(credential.transports ? { transports: [...credential.transports] } : {}),
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      createdAt: nowIso,
    };

    await this.store.runCitizenTransaction(params.citizenUid, async (current) => {
      const citizen = this.assertCitizenActiveAndUnlocked(current, nowMs);
      const duplicate = citizen.webauthnCredentials.some(
        (existing) => existing.credentialId === newCred.credentialId
      );
      if (duplicate) {
        throw new CitizenAuthError(
          409,
          'WEBAUTHN_CREDENTIAL_EXISTS',
          'Credencial biométrica já registada.'
        );
      }
      const next: CitizenAuthRecord = {
        ...citizen,
        webauthnCredentials: [...citizen.webauthnCredentials, newCred],
        updatedAt: nowIso,
      };
      return { next, result: next };
    });

    return {
      verified: true,
      credentialId: newCred.credentialId,
      deviceType: newCred.deviceType,
    };
  }

  async generateBiometricAuthenticationOptions(params: {
    readonly namespace: BlindIdentifierNamespace;
    readonly identifierValue: string;
    readonly clientIp: string;
    readonly requestOrigin?: string;
  }): Promise<{
    readonly challengeId: string;
    readonly options: PublicKeyCredentialRequestOptionsJSON;
  }> {
    const rp = this.getWebAuthnConfig();
    const selectedOrigin = this.pickExpectedOrigin(rp, params.requestOrigin);
    const nowMs = this.now();

    this.ipLimiter.consume(`ip:bio-opt:${params.clientIp}`, nowMs);
    const blindIdHash = this.computeBlindIdHash(params.namespace, params.identifierValue);
    this.idLimiter.consume(`id:bio-opt:${blindIdHash}`, nowMs);

    const citizen = this.assertCitizenActiveAndUnlocked(
      await this.store.findCitizenByBlindIdHash(blindIdHash),
      nowMs
    );

    if (citizen.webauthnCredentials.length === 0) {
      throw new CitizenAuthError(
        401,
        'BIOMETRIC_NOT_ENROLLED',
        'Nenhuma credencial biométrica WebAuthn registada para este titular.'
      );
    }

    const options = await generateAuthenticationOptions({
      rpID: rp.rpId,
      timeout: WEBAUTHN_CHALLENGE_TTL_MS,
      userVerification: 'required',
      allowCredentials: citizen.webauthnCredentials.map((cred) => ({
        id: cred.credentialId,
        transports: cred.transports ? [...cred.transports] : undefined,
      })),
    });

    const challengeId = `WAUTH-${nodeCrypto.randomBytes(CHALLENGE_ID_BYTES).toString('base64url')}`;
    await this.store.createChallenge({
      challengeId,
      challenge: options.challenge,
      flow: 'AUTHENTICATION',
      citizenUid: citizen.citizenUid,
      rpId: rp.rpId,
      origin: selectedOrigin,
      used: false,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + WEBAUTHN_CHALLENGE_TTL_MS).toISOString(),
      usedAt: null,
    });

    return { challengeId, options };
  }

  async verifyBiometricAuthentication(params: {
    readonly challengeId: string;
    readonly response: AuthenticationResponseJSON;
    readonly clientIp: string;
  }): Promise<CitizenSessionResponse> {
    const rp = this.getWebAuthnConfig();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    this.ipLimiter.consume(`ip:bio-ver:${params.clientIp}`, nowMs);

    const challengeRecord = await this.store.consumeChallengeTransaction(
      params.challengeId,
      async (current) => {
        if (!current || current.flow !== 'AUTHENTICATION') {
          throw new CitizenAuthError(
            401,
            'WEBAUTHN_CHALLENGE_INVALID',
            'Desafio WebAuthn inválido ou inexistente.'
          );
        }
        if (current.used) {
          throw new CitizenAuthError(
            401,
            'WEBAUTHN_CHALLENGE_ALREADY_USED',
            'Desafio WebAuthn já utilizado.'
          );
        }
        if (nowMs > Date.parse(current.expiresAt)) {
          throw new CitizenAuthError(
            401,
            'WEBAUTHN_CHALLENGE_EXPIRED',
            'Desafio WebAuthn expirado.'
          );
        }
        return {
          next: {
            ...current,
            used: true,
            usedAt: nowIso,
          },
          result: current,
        };
      }
    );

    const citizen = this.assertCitizenActiveAndUnlocked(
      await this.store.findCitizenByUid(challengeRecord.citizenUid),
      nowMs
    );

    const matchedCred = citizen.webauthnCredentials.find(
      (c) => c.credentialId === params.response.id
    );
    if (!matchedCred) {
      await this.recordFailedAttempt(citizen.citizenUid, nowMs);
      throw new CitizenAuthError(
        401,
        'WEBAUTHN_CREDENTIAL_NOT_FOUND',
        'Credencial biométrica não corresponde ao titular.'
      );
    }

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: params.response,
        expectedChallenge: challengeRecord.challenge,
        expectedOrigin: [...rp.expectedOrigins],
        expectedRPID: rp.rpId,
        requireUserVerification: true,
        credential: {
          id: matchedCred.credentialId,
          publicKey: Uint8Array.from(Buffer.from(matchedCred.publicKeyB64, 'base64')),
          counter: matchedCred.counter,
          ...(matchedCred.transports ? { transports: [...matchedCred.transports] } : {}),
        },
      });
    } catch {
      await this.recordFailedAttempt(citizen.citizenUid, nowMs);
      throw new CitizenAuthError(
        401,
        'WEBAUTHN_VERIFICATION_FAILED',
        'Assinatura WebAuthn inválida.'
      );
    }

    if (!verification.verified || !verification.authenticationInfo.userVerified) {
      await this.recordFailedAttempt(citizen.citizenUid, nowMs);
      throw new CitizenAuthError(
        401,
        'WEBAUTHN_VERIFICATION_FAILED',
        'Verificação biométrica do utilizador (UP/UV) falhou.'
      );
    }

    const updatedCitizen = await this.store.runCitizenTransaction(citizen.citizenUid, async (current) => {
      const active = this.assertCitizenActiveAndUnlocked(current, nowMs);
      const nextCreds = active.webauthnCredentials.map((cred) =>
        cred.credentialId === matchedCred.credentialId
          ? { ...cred, counter: verification.authenticationInfo.newCounter }
          : cred
      );
      const next: CitizenAuthRecord = {
        ...active,
        webauthnCredentials: nextCreds,
        failedAttempts: 0,
        lockedUntil: null,
        lastLoginAt: nowIso,
        updatedAt: nowIso,
      };
      return { next, result: next };
    });

    return this.issueCitizenSession({
      citizen: updatedCitizen,
      namespace: updatedCitizen.primaryNamespace,
      authMethod: 'BIOMETRIC',
      nowMs,
    });
  }

  async createOperatorSession(params: {
    readonly uid: string;
    readonly role: InstitutionalRole;
    readonly organization: OrganizationalScope;
    readonly territories: readonly string[];
    readonly mfaVerified: boolean;
    readonly authTimeSec: number;
  }): Promise<OperatorSessionResponse> {
    const nowMs = this.now();
    const rawToken = nodeCrypto.randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
    const tokenHash = hashSessionToken(rawToken);
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + OPERATOR_SESSION_TTL_MS).toISOString();

    const record: AuthSessionRecord = {
      tokenHash,
      kind: 'OPERATOR',
      subjectUid: params.uid,
      authMethod: 'FIREBASE_OPERATOR',
      sessionGeneration: 1,
      operatorContext: {
        uid: params.uid,
        role: params.role,
        organization: params.organization,
        territories: [...params.territories],
        mfaVerified: params.mfaVerified,
        authTimeSec: params.authTimeSec,
      },
      issuedAt,
      expiresAt,
      revoked: false,
      revokedAt: null,
    };

    await this.store.createSession(record);

    return {
      sessionToken: rawToken,
      expiresAt,
      kind: 'OPERATOR',
      operator: {
        uid: params.uid,
        role: params.role,
        organization: params.organization,
        territories: [...params.territories],
        mfaVerified: params.mfaVerified,
        authTimeSec: params.authTimeSec,
      },
    };
  }

  async verifyBearerSession(rawToken: string): Promise<VerifiedSessionInfo> {
    const cleanToken = rawToken.trim();
    if (!cleanToken) {
      throw new CitizenAuthError(401, 'MISSING_TOKEN', 'Token de sessão em falta.');
    }

    const tokenHash = hashSessionToken(cleanToken);
    const session = await this.store.findSessionByTokenHash(tokenHash);
    if (!session) {
      throw new CitizenAuthError(401, 'AUTH_SESSION_INVALID', 'Sessão inexistente ou inválida.');
    }
    if (session.revoked) {
      throw new CitizenAuthError(401, 'SESSION_REVOKED', 'Sessão encerrada ou revogada.');
    }

    const nowMs = this.now();
    const expiresAtMs = Date.parse(session.expiresAt);
    if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
      throw new CitizenAuthError(401, 'SESSION_EXPIRED', 'Sessão expirada.');
    }

    if (session.kind === 'CITIZEN') {
      const citizen = await this.store.findCitizenByUid(session.subjectUid);
      if (
        !citizen ||
        citizen.status !== 'PROVISIONED' ||
        citizen.sessionGeneration !== session.sessionGeneration ||
        !session.citizenMetadata
      ) {
        throw new CitizenAuthError(401, 'SESSION_REVOKED', 'Sessão cidadã invalidada.');
      }
      return {
        kind: 'CITIZEN',
        subjectUid: session.subjectUid,
        authMethod: session.authMethod === 'BIOMETRIC' ? 'BIOMETRIC' : 'PIN',
        issuedAt: session.issuedAt,
        expiresAt: session.expiresAt,
        citizen: {
          citizenUid: session.citizenMetadata.citizenUid,
          identifierNamespace: session.citizenMetadata.identifierNamespace,
          maskedIdentifier: session.citizenMetadata.maskedIdentifier,
          displayName: session.citizenMetadata.displayName,
          biometricEnrolled: citizen.webauthnCredentials.length > 0,
        },
      };
    }

    if (!session.operatorContext) {
      throw new CitizenAuthError(401, 'AUTH_SESSION_INVALID', 'Contexto de operador inválido.');
    }

    return {
      kind: 'OPERATOR',
      subjectUid: session.subjectUid,
      authMethod: 'FIREBASE_OPERATOR',
      issuedAt: session.issuedAt,
      expiresAt: session.expiresAt,
      operator: session.operatorContext,
    };
  }

  async revokeBearerSession(rawToken: string): Promise<{ readonly revoked: boolean }> {
    const cleanToken = rawToken.trim();
    if (!cleanToken) {
      throw new CitizenAuthError(401, 'MISSING_TOKEN', 'Token de sessão em falta.');
    }
    const tokenHash = hashSessionToken(cleanToken);
    const nowIso = new Date(this.now()).toISOString();
    const revoked = await this.store.revokeSessionByTokenHash(tokenHash, nowIso);
    if (!revoked) {
      throw new CitizenAuthError(401, 'AUTH_SESSION_INVALID', 'Sessão não encontrada.');
    }
    return { revoked: true };
  }

  private pickExpectedOrigin(
    rp: WebAuthnRelyingPartyConfig,
    requestOrigin?: string
  ): string {
    if (requestOrigin && rp.expectedOrigins.includes(requestOrigin)) {
      return requestOrigin;
    }
    return rp.expectedOrigins[0];
  }
}
