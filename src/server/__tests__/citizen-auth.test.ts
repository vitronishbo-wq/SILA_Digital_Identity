/**
 * Automated Verification Suite for Citizen PIN, WebAuthn FIDO2, Session Revocation,
 * Provisioning/Recovery, Operator Sessions (AccessGuard), and Legacy Shortcut Removal.
 * Executed strictly with Node + tsx (server-side test; never bundled by Vite).
 */

import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type {
  AccessSubject,
  AuthenticationResult,
  TokenVerifierPort,
} from '../../core/domain/access-control';
import type { DomainEvent, EventOutboxPort } from '../../core/domain/identity';
import { createAccessGuard, type SubjectDirectoryPort } from '../../infrastructure/http/access-guard';
import { createApiApp } from '../api-server';
import {
  CitizenAuthService,
  hashSessionToken,
  type AuthSessionRecord,
  type CitizenAuthRecord,
  type CitizenAuthStorePort,
  type WebAuthnChallengeRecord,
} from '../citizen-auth';
import {
  applyVerifiedOperatorSession,
  getCurrentSession,
  hasVerifiedOperatorSession,
  lockApplication,
} from '../../services/accessControlService';
import {
  LOGIN_TRANSLATIONS,
  translateAuthErrorCode,
  type LoginLocale,
} from '../../i18n/loginTranslations';

class InMemoryCitizenAuthStore implements CitizenAuthStorePort {
  readonly citizens = new Map<string, CitizenAuthRecord>();
  readonly sessions = new Map<string, AuthSessionRecord>();
  readonly challenges = new Map<string, WebAuthnChallengeRecord>();
  private txChain: Promise<unknown> = Promise.resolve();

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.txChain.then(fn, fn);
    this.txChain = next.catch(() => undefined);
    return next;
  }

  async findCitizenByBlindIdHash(blindIdHash: string): Promise<CitizenAuthRecord | null> {
    for (const c of this.citizens.values()) {
      if (c.blindIdHash === blindIdHash || c.blindIdHashList.includes(blindIdHash)) {
        return structuredClone(c);
      }
    }
    return null;
  }

  async findCitizenByUid(citizenUid: string): Promise<CitizenAuthRecord | null> {
    const found = this.citizens.get(citizenUid);
    return found ? structuredClone(found) : null;
  }

  async createCitizen(record: CitizenAuthRecord): Promise<void> {
    return this.runSerialized(async () => {
      const existing = this.citizens.get(record.citizenUid);
      if (existing && existing.status !== 'LEGACY_UNPROVISIONED') {
        throw Object.assign(new Error('CITIZEN_AUTH_ALREADY_EXISTS'), {
          status: 409,
          code: 'CITIZEN_AUTH_ALREADY_EXISTS',
        });
      }
      this.citizens.set(record.citizenUid, structuredClone(record));
    });
  }

  async runCitizenTransaction<T>(
    citizenUid: string,
    fn: (citizen: CitizenAuthRecord | null) => Promise<{ next?: CitizenAuthRecord; result: T }>
  ): Promise<T> {
    return this.runSerialized(async () => {
      const current = this.citizens.get(citizenUid) ?? null;
      const outcome = await fn(current ? structuredClone(current) : null);
      if (outcome.next) {
        this.citizens.set(citizenUid, structuredClone(outcome.next));
      }
      return outcome.result;
    });
  }

  async createSession(session: AuthSessionRecord): Promise<void> {
    this.sessions.set(session.tokenHash, structuredClone(session));
  }

  async findSessionByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null> {
    const found = this.sessions.get(tokenHash);
    return found ? structuredClone(found) : null;
  }

  async revokeSessionByTokenHash(tokenHash: string, revokedAt: string): Promise<boolean> {
    return this.runSerialized(async () => {
      const found = this.sessions.get(tokenHash);
      if (!found) return false;
      this.sessions.set(tokenHash, { ...found, revoked: true, revokedAt });
      return true;
    });
  }

  async revokeAllCitizenSessions(citizenUid: string, revokedAt: string): Promise<number> {
    return this.runSerialized(async () => {
      let count = 0;
      for (const [hash, s] of this.sessions.entries()) {
        if (s.kind === 'CITIZEN' && s.subjectUid === citizenUid && !s.revoked) {
          this.sessions.set(hash, { ...s, revoked: true, revokedAt });
          count++;
        }
      }
      return count;
    });
  }

  async createChallenge(challenge: WebAuthnChallengeRecord): Promise<void> {
    this.challenges.set(challenge.challengeId, structuredClone(challenge));
  }

  async consumeChallengeTransaction<T>(
    challengeId: string,
    fn: (challenge: WebAuthnChallengeRecord | null) => Promise<{
      next?: WebAuthnChallengeRecord;
      result: T;
    }>
  ): Promise<T> {
    return this.runSerialized(async () => {
      const current = this.challenges.get(challengeId) ?? null;
      const outcome = await fn(current ? structuredClone(current) : null);
      if (outcome.next) {
        this.challenges.set(challengeId, structuredClone(outcome.next));
      }
      return outcome.result;
    });
  }
}

class InMemoryOutbox implements EventOutboxPort {
  readonly events: DomainEvent[] = [];
  async enqueue(event: DomainEvent): Promise<void> {
    this.events.push(event);
  }
  async claimPending(): Promise<readonly DomainEvent[]> {
    return [];
  }
  async markDispatched(): Promise<void> {}
  async markFailed(): Promise<void> {}
}

// Minimal deterministic CBOR encoder for creating genuine ES256 WebAuthn test attestations
function encodeCbor(value: unknown): Buffer {
  if (typeof value === 'number') {
    if (value >= 0) {
      return encodeCborHead(0, value);
    }
    return encodeCborHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([encodeCborHead(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return Buffer.concat([encodeCborHead(2, bytes.length), bytes]);
  }
  if (value instanceof Map) {
    const entries = Array.from(value.entries());
    const parts: Buffer[] = [encodeCborHead(5, entries.length)];
    for (const [k, v] of entries) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return Buffer.concat(parts);
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const parts: Buffer[] = [encodeCborHead(5, entries.length)];
    for (const [k, v] of entries) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return Buffer.concat(parts);
  }
  throw new Error(`Unsupported CBOR type: ${typeof value}`);
}

function encodeCborHead(major: number, len: number): Buffer {
  const m = major << 5;
  if (len < 24) return Buffer.from([m | len]);
  if (len < 256) return Buffer.from([m | 24, len]);
  if (len < 65536) {
    const buf = Buffer.alloc(3);
    buf[0] = m | 25;
    buf.writeUInt16BE(len, 1);
    return buf;
  }
  const buf = Buffer.alloc(5);
  buf[0] = m | 26;
  buf.writeUInt32BE(len, 1);
  return buf;
}

class SoftwareWebAuthnAuthenticator {
  readonly credentialIdBuf = nodeCrypto.randomBytes(32);
  readonly credentialIdB64Url = this.credentialIdBuf.toString('base64url');
  readonly keyPair = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  signCount = 0;

  private getCosePublicKey(): Buffer {
    const jwk = this.keyPair.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const x = Buffer.from(jwk.x, 'base64url');
    const y = Buffer.from(jwk.y, 'base64url');
    const map = new Map<number, unknown>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, x],
      [-3, y],
    ]);
    return encodeCbor(map);
  }

  createRegistrationResponse(challenge: string, rpId: string, origin: string) {
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge,
        origin,
        crossOrigin: false,
      }),
      'utf8'
    );

    const rpIdHash = nodeCrypto.createHash('sha256').update(rpId, 'utf8').digest();
    const flags = Buffer.from([0x45]); // UP (0x01) + UV (0x04) + AT (0x40)
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(this.signCount, 0);
    const aaguid = Buffer.alloc(16, 0);
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(this.credentialIdBuf.length, 0);
    const cosePub = this.getCosePublicKey();

    const authData = Buffer.concat([
      rpIdHash,
      flags,
      counterBuf,
      aaguid,
      credIdLen,
      this.credentialIdBuf,
      cosePub,
    ]);

    const attestationObject = encodeCbor({
      fmt: 'none',
      attStmt: {},
      authData,
    });

    return {
      id: this.credentialIdB64Url,
      rawId: this.credentialIdB64Url,
      type: 'public-key' as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal'],
      },
    };
  }

  createAuthenticationResponse(
    challenge: string,
    rpId: string,
    origin: string,
    options?: { userVerified?: boolean; tamperSignature?: boolean }
  ) {
    this.signCount += 1;
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin,
        crossOrigin: false,
      }),
      'utf8'
    );
    const rpIdHash = nodeCrypto.createHash('sha256').update(rpId, 'utf8').digest();
    const uvBit = options?.userVerified === false ? 0x00 : 0x04;
    const flags = Buffer.from([0x01 | uvBit]); // UP + optional UV
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(this.signCount, 0);
    const authenticatorData = Buffer.concat([rpIdHash, flags, counterBuf]);

    const clientDataHash = nodeCrypto.createHash('sha256').update(clientDataJSON).digest();
    const signedPayload = Buffer.concat([authenticatorData, clientDataHash]);
    const signature = nodeCrypto.sign('sha256', signedPayload, this.keyPair.privateKey);
    if (options?.tamperSignature) {
      signature[signature.length - 1] ^= 0xff;
    }

    return {
      id: this.credentialIdB64Url,
      rawId: this.credentialIdB64Url,
      type: 'public-key' as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    };
  }
}

async function httpJson(
  baseUrl: string,
  route: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; token?: string; origin?: string } = {}
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (init.method !== 'GET') headers['Content-Type'] = 'application/json';
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  if (init.origin) headers.Origin = init.origin;

  const res = await fetch(`${baseUrl}${route}`, {
    method: init.method ?? 'POST',
    headers,
    ...(init.method === 'GET' ? {} : { body: JSON.stringify(init.body ?? {}) }),
  });
  const text = await res.text();
  const data = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  return { status: res.status, data };
}

async function runTests() {
  let currentNowMs = Date.now();
  const store = new InMemoryCitizenAuthStore();
  const outbox = new InMemoryOutbox();
  const pepperB64 = nodeCrypto.randomBytes(32).toString('base64');
  let activePepper: string | undefined = pepperB64;

  const subjects = new Map<string, AccessSubject>([
    [
      'op-service-agent',
      {
        uid: 'op-service-agent',
        role: 'SERVICE_AGENT',
        organization: 'POSTO_ATENDIMENTO_LUANDA',
        territories: ['Luanda'],
        mfaVerified: true,
        active: true,
      },
    ],
    [
      'op-supervisor',
      {
        uid: 'op-supervisor',
        role: 'SUPERVISOR',
        organization: 'POSTO_ATENDIMENTO_LUANDA',
        territories: ['Luanda'],
        mfaVerified: true,
        active: true,
      },
    ],
    [
      'op-auditor',
      {
        uid: 'op-auditor',
        role: 'AUDITOR',
        organization: 'MJDH_CENTRAL',
        territories: ['NACIONAL'],
        mfaVerified: true,
        active: true,
      },
    ],
    [
      'op-no-mfa',
      {
        uid: 'op-no-mfa',
        role: 'SUPERVISOR',
        organization: 'MJDH_CENTRAL',
        territories: ['NACIONAL'],
        mfaVerified: false,
        active: true,
      },
    ],
  ]);

  const tokenVerifier: TokenVerifierPort = {
    async verifyBearerToken(token: string): Promise<AuthenticationResult> {
      const uid = token.replace(/^fb-/, '');
      if (!subjects.has(uid)) {
        return { authenticated: false, code: 'INVALID_TOKEN', reason: 'Token inválido.' };
      }
      const nowSec = Math.floor(Date.now() / 1000);
      return {
        authenticated: true,
        session: {
          uid,
          issuer: 'https://securetoken.google.com/test',
          audience: 'test',
          issuedAtSec: nowSec - 10,
          expiresAtSec: nowSec + 3600,
          authTimeSec: nowSec - 10,
          revocationCheckMode: 'stateless_exp_only',
        },
      };
    },
  };

  const subjectDirectory: SubjectDirectoryPort = {
    async findSubjectByUid(uid: string) {
      return subjects.get(uid) ?? null;
    },
  };

  const accessGuard = createAccessGuard({
    tokenVerifier,
    subjectDirectory,
    outbox,
  });

  const rpId = 'localhost';
  const rpOrigin = 'http://localhost:3000';

  const authService = new CitizenAuthService({
    store,
    getBlindPepperB64: () => activePepper,
    getWebAuthnConfig: () => ({
      rpId,
      rpName: 'SILA Identidade Digital',
      expectedOrigins: [rpOrigin],
    }),
    now: () => currentNowMs,
    maxRequestsPerIp: 200,
    maxRequestsPerIdentifier: 200,
  });

  const app = createApiApp({
    citizenAuthService: authService,
    accessGuard,
    outbox,
  });

  const server = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // ------------------------------------------------------------------------
    // TEST A: Fail-closed checks for removed legacy shortcuts & GOVERNANCE_ADMIN fallback
    // ------------------------------------------------------------------------
    lockApplication();
    assert.equal(hasVerifiedOperatorSession(), false, 'Operator session must start unverified');
    assert.throws(
      () => getCurrentSession(),
      /OPERATOR_SESSION_REQUIRED/,
      'getCurrentSession() must throw OPERATOR_SESSION_REQUIRED instead of falling back to GOVERNANCE_ADMIN'
    );

    const legacyTargets = [
      'src/services/accessControlService.ts',
      'src/components/common/AppPinLock.tsx',
      'src/App.tsx',
      'src/components/citizen/CitizenProfile.tsx',
    ];
    for (const relPath of legacyTargets) {
      const content = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
      assert.equal(content.includes('12345'), false, `${relPath} must not contain 12345`);
      assert.equal(content.includes('BIOMETRIC_OK'), false, `${relPath} must not contain BIOMETRIC_OK`);
      assert.equal(content.includes('*#7668#'), false, `${relPath} must not contain *#7668#`);
      assert.equal(content.includes('unlockCitizen'), false, `${relPath} must not contain unlockCitizen`);
      assert.equal(
        content.includes('requestAdminAuthentication'),
        false,
        `${relPath} must not contain requestAdminAuthentication`
      );
    }

    // ------------------------------------------------------------------------
    // TEST B: Provisioning authorization (AccessGuard) + outbox audit + pepper fail-closed
    // ------------------------------------------------------------------------
    const noAuthProv = await httpJson(baseUrl, '/api/auth/citizen/provision', {
      body: {
        purpose: 'ENSAIO_PROVISIONAMENTO',
        citizenUid: 'CIT-TEST-001',
        identifiers: [{ namespace: 'BI', value: '009988776LA045' }],
        pin: '482910',
      },
    });
    assert.equal(noAuthProv.status, 401);
    assert.equal(noAuthProv.data.code, 'MISSING_TOKEN');

    const auditorProv = await httpJson(baseUrl, '/api/auth/citizen/provision', {
      token: 'fb-op-auditor',
      body: {
        purpose: 'ENSAIO_PROVISIONAMENTO',
        citizenUid: 'CIT-TEST-001',
        identifiers: [{ namespace: 'BI', value: '009988776LA045' }],
        pin: '482910',
      },
    });
    assert.equal(auditorProv.status, 403);
    assert.equal(auditorProv.data.code, 'DENY_RBAC_POLICY');

    // Missing pepper fails closed with 503 AUTH_PEPPER_NOT_CONFIGURED
    activePepper = undefined;
    const missingPepperRes = await httpJson(baseUrl, '/api/auth/citizen/provision', {
      token: 'fb-op-service-agent',
      body: {
        purpose: 'ENSAIO_PROVISIONAMENTO',
        targetTerritory: 'Luanda',
        citizenUid: 'CIT-TEST-001',
        identifiers: [{ namespace: 'BI', value: '009988776LA045' }],
        pin: '482910',
      },
    });
    assert.equal(missingPepperRes.status, 503);
    assert.equal(missingPepperRes.data.code, 'AUTH_PEPPER_NOT_CONFIGURED');
    activePepper = pepperB64;

    const validProv = await httpJson(baseUrl, '/api/auth/citizen/provision', {
      token: 'fb-op-service-agent',
      body: {
        purpose: 'ATIVACAO_CONTA_CIDADA',
        targetTerritory: 'Luanda',
        citizenUid: 'CIT-TEST-001',
        displayName: 'Domingos Kiala (Ensaio)',
        identifiers: [
          { namespace: 'BI', value: '009988776LA045' },
          { namespace: 'NIF', value: '5001122334' },
        ],
        pin: '482910',
      },
    });
    assert.equal(validProv.status, 201);
    assert.equal(validProv.data.status, 'PROVISIONED');
    assert.ok(
      outbox.events.some((e) => e.eventType === 'CITIZEN_AUTH_PROVISIONED' && e.aggregateId === 'CIT-TEST-001'),
      'Provisioning must emit CITIZEN_AUTH_PROVISIONED audit event'
    );

    // ------------------------------------------------------------------------
    // TEST C: LEGACY_UNPROVISIONED fails closed (never auto-provisioned)
    // ------------------------------------------------------------------------
    const legacyHash = authService.computeBlindIdHash('BI', '000000001LA000');
    store.citizens.set('CIT-LEGACY-001', {
      citizenUid: 'CIT-LEGACY-001',
      primaryNamespace: 'BI',
      blindIdHash: legacyHash,
      identifierHashes: [{ namespace: 'BI', blindIdHash: legacyHash }],
      blindIdHashList: [legacyHash],
      maskedIdentifier: '00***000',
      displayName: 'Conta Legada',
      status: 'LEGACY_UNPROVISIONED',
      pinHashB64: '',
      pinSaltB64: '',
      scryptParams: { N: 32768, r: 8, p: 1, keylen: 64 },
      failedAttempts: 0,
      lockedUntil: null,
      sessionGeneration: 1,
      webauthnCredentials: [],
      recoveryHashB64: null,
      recoverySaltB64: null,
      recoveryExpiresAt: null,
      createdAt: new Date(currentNowMs).toISOString(),
      updatedAt: new Date(currentNowMs).toISOString(),
      lastLoginAt: null,
    });

    const legacyLogin = await httpJson(baseUrl, '/api/auth/citizen/login', {
      body: { namespace: 'BI', identifierValue: '000000001LA000', pin: '123456' },
    });
    assert.equal(legacyLogin.status, 401);
    assert.equal(legacyLogin.data.code, 'CITIZEN_AUTH_NOT_PROVISIONED');

    // ------------------------------------------------------------------------
    // TEST D: Invalid/missing PIN -> 401; Brute-force lockout after 5 failures -> 429
    // ------------------------------------------------------------------------
    for (let attempt = 1; attempt <= 4; attempt++) {
      const badLogin = await httpJson(baseUrl, '/api/auth/citizen/login', {
        body: { namespace: 'BI', identifierValue: '009988776LA045', pin: '000000' },
      });
      assert.equal(badLogin.status, 401);
      assert.equal(badLogin.data.code, 'INVALID_CREDENTIALS');
    }

    const fifthFailure = await httpJson(baseUrl, '/api/auth/citizen/login', {
      body: { namespace: 'BI', identifierValue: '009988776LA045', pin: '000000' },
    });
    assert.equal(fifthFailure.status, 429);
    assert.equal(fifthFailure.data.code, 'AUTH_ACCOUNT_LOCKED');

    // Even valid PIN must fail while locked!
    const lockedGoodPin = await httpJson(baseUrl, '/api/auth/citizen/login', {
      body: { namespace: 'BI', identifierValue: '009988776LA045', pin: '482910' },
    });
    assert.equal(lockedGoodPin.status, 429);
    assert.equal(lockedGoodPin.data.code, 'AUTH_ACCOUNT_LOCKED');

    // Advance clock 16 minutes past lockout window -> valid login succeeds via NIF alias too
    currentNowMs += 16 * 60 * 1000;
    const goodLogin = await httpJson(baseUrl, '/api/auth/citizen/login', {
      body: { namespace: 'NIF', identifierValue: '5001122334', pin: '482910' },
    });
    assert.equal(goodLogin.status, 200);
    const citizenToken = goodLogin.data.sessionToken as string;
    assert.ok(citizenToken && citizenToken.length >= 32);

    // Verify stored session stores ONLY SHA-256 hash, never raw Bearer token
    const expectedHash = hashSessionToken(citizenToken);
    assert.ok(store.sessions.has(expectedHash), 'Session must be keyed by SHA-256 tokenHash');
    assert.equal(store.sessions.has(citizenToken), false, 'Raw Bearer token must never be stored');

    // GET /api/auth/session succeeds while active
    const sessCheck = await httpJson(baseUrl, '/api/auth/session', {
      method: 'GET',
      token: citizenToken,
    });
    assert.equal(sessCheck.status, 200);
    assert.equal(sessCheck.data.authenticated, true);
    assert.equal(sessCheck.data.kind, 'CITIZEN');

    // ------------------------------------------------------------------------
    // TEST E: Real FIDO2/WebAuthn Registration + Authentication + Negative Cases
    // ------------------------------------------------------------------------
    const authenticator = new SoftwareWebAuthnAuthenticator();

    const regOptsRes = await httpJson(baseUrl, '/api/auth/biometric/register/options', {
      token: citizenToken,
      body: {},
    });
    assert.equal(regOptsRes.status, 200);
    const regChallengeId = regOptsRes.data.challengeId as string;
    const regOptions = regOptsRes.data.options as { challenge: string };

    const regAttestation = authenticator.createRegistrationResponse(
      regOptions.challenge,
      rpId,
      rpOrigin
    );

    const regVerifyRes = await httpJson(baseUrl, '/api/auth/biometric/register/verify', {
      token: citizenToken,
      body: {
        challengeId: regChallengeId,
        response: regAttestation,
      },
    });
    assert.equal(regVerifyRes.status, 200);
    assert.equal(regVerifyRes.data.verified, true);
    assert.equal(regVerifyRes.data.credentialId, authenticator.credentialIdB64Url);

    // Replay same registration challenge -> MUST fail with WEBAUTHN_CHALLENGE_ALREADY_USED
    const regReplay = await httpJson(baseUrl, '/api/auth/biometric/register/verify', {
      token: citizenToken,
      body: {
        challengeId: regChallengeId,
        response: regAttestation,
      },
    });
    assert.equal(regReplay.status, 401);
    assert.equal(regReplay.data.code, 'WEBAUTHN_CHALLENGE_ALREADY_USED');

    // Valid WebAuthn authentication
    const authOptsRes = await httpJson(baseUrl, '/api/auth/biometric/authenticate/options', {
      body: { namespace: 'BI', identifierValue: '009988776LA045' },
    });
    assert.equal(authOptsRes.status, 200);
    const authChallengeId = authOptsRes.data.challengeId as string;
    const authOptions = authOptsRes.data.options as { challenge: string };

    const validAssertion = authenticator.createAuthenticationResponse(
      authOptions.challenge,
      rpId,
      rpOrigin
    );

    const authVerifyOk = await httpJson(baseUrl, '/api/auth/biometric/authenticate/verify', {
      body: {
        challengeId: authChallengeId,
        response: validAssertion,
      },
    });
    assert.equal(authVerifyOk.status, 200);
    const bioToken = authVerifyOk.data.sessionToken as string;
    assert.ok(bioToken);

    // Replay same authentication challenge -> MUST fail with 401 WEBAUTHN_CHALLENGE_ALREADY_USED
    const authReplay = await httpJson(baseUrl, '/api/auth/biometric/authenticate/verify', {
      body: {
        challengeId: authChallengeId,
        response: validAssertion,
      },
    });
    assert.equal(authReplay.status, 401);
    assert.equal(authReplay.data.code, 'WEBAUTHN_CHALLENGE_ALREADY_USED');

    // Expired WebAuthn challenge -> MUST fail with 401 WEBAUTHN_CHALLENGE_EXPIRED
    const expOptsRes = await httpJson(baseUrl, '/api/auth/biometric/authenticate/options', {
      body: { namespace: 'BI', identifierValue: '009988776LA045' },
    });
    assert.equal(expOptsRes.status, 200);
    const expChallengeId = expOptsRes.data.challengeId as string;
    const expChallenge = (expOptsRes.data.options as { challenge: string }).challenge;
    currentNowMs += 130_000; // > 120s TTL
    const expAssertion = authenticator.createAuthenticationResponse(expChallenge, rpId, rpOrigin);
    const expVerifyRes = await httpJson(baseUrl, '/api/auth/biometric/authenticate/verify', {
      body: { challengeId: expChallengeId, response: expAssertion },
    });
    assert.equal(expVerifyRes.status, 401);
    assert.equal(expVerifyRes.data.code, 'WEBAUTHN_CHALLENGE_EXPIRED');

    // Invalid WebAuthn signature -> MUST fail with 401 WEBAUTHN_VERIFICATION_FAILED
    const badSigOpts = await httpJson(baseUrl, '/api/auth/biometric/authenticate/options', {
      body: { namespace: 'BI', identifierValue: '009988776LA045' },
    });
    assert.equal(badSigOpts.status, 200);
    const badSigChallengeId = badSigOpts.data.challengeId as string;
    const badSigChallenge = (badSigOpts.data.options as { challenge: string }).challenge;
    const tamperedAssertion = authenticator.createAuthenticationResponse(
      badSigChallenge,
      rpId,
      rpOrigin,
      { tamperSignature: true }
    );
    const badSigVerify = await httpJson(baseUrl, '/api/auth/biometric/authenticate/verify', {
      body: { challengeId: badSigChallengeId, response: tamperedAssertion },
    });
    assert.equal(badSigVerify.status, 401);
    assert.equal(badSigVerify.data.code, 'WEBAUTHN_VERIFICATION_FAILED');

    // ------------------------------------------------------------------------
    // TEST F: Immediate Session Revocation via POST /api/auth/logout
    // ------------------------------------------------------------------------
    const logoutRes = await httpJson(baseUrl, '/api/auth/logout', {
      token: bioToken,
      body: {},
    });
    assert.equal(logoutRes.status, 200);
    assert.equal(logoutRes.data.revoked, true);

    const postLogoutSession = await httpJson(baseUrl, '/api/auth/session', {
      method: 'GET',
      token: bioToken,
    });
    assert.equal(postLogoutSession.status, 401);
    assert.equal(postLogoutSession.data.code, 'SESSION_REVOKED');

    // ------------------------------------------------------------------------
    // TEST G: Recovery invalidates all prior citizen sessions + resets PIN
    // ------------------------------------------------------------------------
    const recInit = await httpJson(baseUrl, '/api/auth/citizen/recovery', {
      token: 'fb-op-supervisor',
      body: {
        purpose: 'RECUPERACAO_CREDENCIAIS_PRESENCIAL',
        targetTerritory: 'Luanda',
        citizenUid: 'CIT-TEST-001',
      },
    });
    assert.equal(recInit.status, 200);
    const recoveryCode = recInit.data.recoveryCode as string;
    assert.ok(recoveryCode && (recInit.data.invalidatedSessionsCount as number) >= 1);

    // Prior citizenToken must immediately fail with 401 SESSION_REVOKED
    const oldSessionAfterRecovery = await httpJson(baseUrl, '/api/auth/session', {
      method: 'GET',
      token: citizenToken,
    });
    assert.equal(oldSessionAfterRecovery.status, 401);
    assert.equal(oldSessionAfterRecovery.data.code, 'SESSION_REVOKED');

    const recConfirm = await httpJson(baseUrl, '/api/auth/citizen/recovery/confirm', {
      body: {
        namespace: 'BI',
        identifierValue: '009988776LA045',
        recoveryCode,
        newPin: '739104',
      },
    });
    assert.equal(recConfirm.status, 200);
    assert.equal(recConfirm.data.status, 'RECOVERED');

    // Old PIN rejected, New PIN accepted
    const oldPinAttempt = await httpJson(baseUrl, '/api/auth/citizen/login', {
      body: { namespace: 'BI', identifierValue: '009988776LA045', pin: '482910' },
    });
    assert.equal(oldPinAttempt.status, 401);

    const newPinAttempt = await httpJson(baseUrl, '/api/auth/citizen/login', {
      body: { namespace: 'BI', identifierValue: '009988776LA045', pin: '739104' },
    });
    assert.equal(newPinAttempt.status, 200);

    // ------------------------------------------------------------------------
    // TEST H: Operator session via POST /api/auth/operator/session + AccessGuard
    // ------------------------------------------------------------------------
    const noMfaOp = await httpJson(baseUrl, '/api/auth/operator/session', {
      token: 'fb-op-no-mfa',
      body: { purpose: 'ABERTURA_SESSAO_OPERADOR_MJDH' },
    });
    assert.equal(noMfaOp.status, 403);
    assert.equal(noMfaOp.data.code, 'DENY_MISSING_MFA');

    const validOp = await httpJson(baseUrl, '/api/auth/operator/session', {
      token: 'fb-op-supervisor',
      body: { purpose: 'ABERTURA_SESSAO_OPERADOR_MJDH', targetTerritory: 'Luanda' },
    });
    assert.equal(validOp.status, 201);
    assert.equal(validOp.data.kind, 'OPERATOR');
    const opPayload = validOp.data.operator as {
      uid: string;
      role: 'SUPERVISOR';
      organization: 'POSTO_ATENDIMENTO_LUANDA';
      territories: string[];
      mfaVerified: boolean;
      authTimeSec: number;
    };
    const opSessionToken = validOp.data.sessionToken as string;

    const opSessCheck = await httpJson(baseUrl, '/api/auth/session', {
      method: 'GET',
      token: opSessionToken,
    });
    assert.equal(opSessCheck.status, 200);
    assert.equal(opSessCheck.data.kind, 'OPERATOR');

    const hydrated = applyVerifiedOperatorSession({
      ...opPayload,
      expiresAt: validOp.data.expiresAt as string,
    });
    assert.equal(hasVerifiedOperatorSession(), true);
    assert.equal(getCurrentSession().operator.role, hydrated.operator.role);

    // Logout operator session & lockApplication
    await httpJson(baseUrl, '/api/auth/logout', { token: opSessionToken, body: {} });
    lockApplication();
    assert.equal(hasVerifiedOperatorSession(), false);

    // ------------------------------------------------------------------------
    // TEST I: Shared-Store Session Survival Across Restart / Multiple Instances + Strict Expiry
    // ------------------------------------------------------------------------
    const loginForRestart = await httpJson(baseUrl, '/api/auth/citizen/login', {
      body: { namespace: 'BI', identifierValue: '009988776LA045', pin: '739104' },
    });
    assert.equal(loginForRestart.status, 200);
    const sharedSessionToken = loginForRestart.data.sessionToken as string;

    // Spin up a fresh second API instance over the exact same persistent store
    const authServiceB = new CitizenAuthService({
      store,
      getBlindPepperB64: () => activePepper,
      getWebAuthnConfig: () => ({
        rpId,
        rpName: 'SILA Identidade Digital',
        expectedOrigins: [rpOrigin],
      }),
      now: () => currentNowMs,
      maxRequestsPerIp: 200,
      maxRequestsPerIdentifier: 200,
    });
    const appB = createApiApp({
      citizenAuthService: authServiceB,
      accessGuard,
      outbox,
    });
    const serverB = await new Promise<http.Server>((resolve) => {
      const srv = appB.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const baseUrlB = `http://127.0.0.1:${(serverB.address() as { port: number }).port}`;

    try {
      const checkOnB = await httpJson(baseUrlB, '/api/auth/session', {
        method: 'GET',
        token: sharedSessionToken,
      });
      assert.equal(checkOnB.status, 200);
      assert.equal(checkOnB.data.authenticated, true);

      // Revoking on Instance A immediately revokes visibility on Instance B
      const revokeOnA = await httpJson(baseUrl, '/api/auth/logout', {
        token: sharedSessionToken,
        body: {},
      });
      assert.equal(revokeOnA.status, 200);

      const checkOnBAfterRevoke = await httpJson(baseUrlB, '/api/auth/session', {
        method: 'GET',
        token: sharedSessionToken,
      });
      assert.equal(checkOnBAfterRevoke.status, 401);
      assert.equal(checkOnBAfterRevoke.data.code, 'SESSION_REVOKED');

      // Issue another session and advance clock past expiresAt -> strict 401 SESSION_EXPIRED on Instance B
      const loginForExpiry = await httpJson(baseUrl, '/api/auth/citizen/login', {
        body: { namespace: 'BI', identifierValue: '009988776LA045', pin: '739104' },
      });
      assert.equal(loginForExpiry.status, 200);
      const expiringToken = loginForExpiry.data.sessionToken as string;

      currentNowMs += 16 * 60 * 1000;
      const expiredOnB = await httpJson(baseUrlB, '/api/auth/session', {
        method: 'GET',
        token: expiringToken,
      });
      assert.equal(expiredOnB.status, 401);
      assert.equal(expiredOnB.data.code, 'SESSION_EXPIRED');
    } finally {
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
    }

    // ------------------------------------------------------------------------
    // TEST J: Login Screen Redesign + Complete PT/EN/FR i18n Dictionary Verification
    // ------------------------------------------------------------------------
    const locales: LoginLocale[] = ['PT', 'EN', 'FR'];
    for (const loc of locales) {
      const dict = LOGIN_TRANSLATIONS[loc];
      assert.ok(dict.headerPlatformTitle.length > 0);
      assert.ok(dict.citizenCardTitle.length > 0);
      assert.ok(dict.pillarSecurity.length > 0);
      assert.ok(dict.pillarStateServices.length > 0);
      assert.ok(dict.pillarDigitalCitizenship.length > 0);
      for (const [k, v] of Object.entries(dict.apiErrors)) {
        assert.equal(typeof v, 'string', `${loc}.apiErrors.${k} must be a string`);
        assert.ok(v.trim().length > 0, `${loc}.apiErrors.${k} must be non-empty`);
      }
      assert.ok(
        translateAuthErrorCode(dict, 'SESSION_REVOKED').length > 0 &&
          !translateAuthErrorCode(dict, 'SESSION_REVOKED').includes('SESSION_REVOKED')
      );
    }

    const appPinLockSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/common/AppPinLock.tsx'),
      'utf8'
    );
    assert.ok(appPinLockSrc.includes('angola_login_backdrop_1797633015219.jpg'));
    assert.ok(appPinLockSrc.includes('<header'));
    assert.ok(appPinLockSrc.includes('<main'));
    assert.ok(appPinLockSrc.includes('<footer'));
    assert.ok(appPinLockSrc.includes('aria-pressed'));
    assert.ok(appPinLockSrc.includes('aria-invalid'));
    assert.ok(appPinLockSrc.includes('aria-live="polite"'));

    const indexCssSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
    assert.ok(indexCssSrc.includes('prefers-reduced-motion: reduce'));

    console.log('ALL_CITIZEN_OPERATOR_WEBAUTHN_TESTS_PASSED (10/10 groups)');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('CITIZEN_AUTH_TEST_FAILED', err);
  process.exit(1);
});
