import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
} from 'node:crypto';
import type { Server } from 'node:http';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import {
  issueCertificate,
  verifyCertificateOffline,
  type CertificateQrPayload,
  type InstitutionalCalendarPort,
  type InstitutionalCalendarSnapshot,
} from '../core/application/certificate-issuer';
import { CitizenIdentityService } from '../core/application/citizen-identity-service';
import { CivilRegistryService } from '../core/application/civil-registry-service';
import {
  issueDigitalIdCredential,
  verifyDigitalIdCredentialOffline,
  type DigitalIdQrPayload,
  type DigitalIdRevocationStatus,
  type SignedIdentityRevocationList,
} from '../core/application/identity-credential-issuer';
import {
  createEkycSession,
  signContractEvidence,
} from '../core/application/b2b-ekyc-service';
import {
  B2bDomainError,
  type ContractEvidenceSource,
} from '../core/domain/b2b-verification';
import type {
  AccessSubject,
  InstitutionalRole,
  OrganizationalScope,
  Permission,
  ResourceScope,
} from '../core/domain/access-control';
import type {
  CredentialInvalidationReason,
  IdentityValidityPolicy,
  ProjectedIdentityState,
  RevocationReason,
} from '../core/domain/citizen-identity';
import {
  CivilDomainError,
  type AnnotationKind,
  type CertificateIssuanceRecord,
  type CivilActType,
  type FiliationKind,
} from '../core/domain/civil-registry';
import { IdentityDomainError } from '../core/domain/citizen-identity';
import type {
  BlindIdentifierNamespace,
  DomainEvent,
  EventOutboxPort,
  LoALevel,
} from '../core/domain/identity';
import { FirebaseRs256TokenVerifier } from '../infrastructure/auth/firebase-token-verifier';
import { CivilCryptoAdapter } from '../infrastructure/crypto/civil-crypto-adapter';
import {
  createAccessGuard,
  type GuardedRequest,
  type SubjectDirectoryPort,
} from '../infrastructure/http/access-guard';
import { getAdminFirestore } from '../infrastructure/persistence/firebase-admin';
import { FirestoreB2bRepository } from '../infrastructure/persistence/firestore-b2b-repository';
import { FirestoreCivilRepository } from '../infrastructure/persistence/firestore-civil-repository';
import {
  FirestoreDigitalIdCredentialRepository,
  FirestoreIdentityRepository,
} from '../infrastructure/persistence/firestore-identity-repository';
import { OutboxEventRelay } from '../infrastructure/persistence/outbox-event-relay';
import {
  CitizenAuthError,
  CitizenAuthService,
  FirestoreCitizenAuthStore,
} from './citizen-auth';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';

const DEFAULT_PORT = 3000;
const DEFAULT_MAX_BODY_LIMIT = '128kb';
const MAX_B2B_DOCUMENT_BYTES = 128 * 1024;
const PRIVATE_PILOT_ATTESTATION_SCOPE = 'PRIVATE_PILOT_ATTESTATION' as const;
const PRIVATE_PILOT_ATTESTATION_NOTICE =
  'Atestação privada de piloto B2B; não constitui emissão, certificação nem validação estatal.';
const DEFAULT_OUTBOX_INTERVAL_MS = 30_000;
const MIN_OUTBOX_INTERVAL_MS = 5_000;
const MAX_STRING_LEN = 512;
const MAX_ARRAY_LEN = 20;

const VALID_ROLES: ReadonlySet<InstitutionalRole> = new Set<InstitutionalRole>([
  'SERVICE_AGENT',
  'IDENTITY_ANALYST',
  'BIOMETRIC_OPERATOR',
  'SUPERVISOR',
  'ISSUANCE_OPERATOR',
  'AUDITOR',
  'REPORTING_OFFICER',
  'SYSTEM_ADMIN',
  'GOVERNANCE_ADMIN',
]);

const VALID_ORGANIZATIONS: ReadonlySet<OrganizationalScope> = new Set<OrganizationalScope>([
  'MJDH_CENTRAL',
  'DNIC_LUANDA',
  'POSTO_ATENDIMENTO_LUANDA',
  'POSTO_ATENDIMENTO_BENGUELA',
  'POSTO_ATENDIMENTO_HUAMBO',
  'POSTO_ATENDIMENTO_CABINDA',
  'BALCAO_DIGITAL_NACIONAL',
]);

const DEFAULT_IDENTITY_POLICY: IdentityValidityPolicy = {
  policyVersion: 'LEI_4_09_ALT_3_21_V1',
  legalBasis: 'Lei n.º 4/09 (alterada pela Lei n.º 3/21), arts. 18.º e 21.º',
  effectiveFrom: '2021-01-01T00:00:00.000Z',
  effectiveUntil: null,
  approvalStatus: 'IN_FORCE',
  renewalWindowMonthsBeforeExpiry: 6,
  ageBrackets: [
    {
      bracketId: 'UNDER_20_FIVE_YEARS',
      minAgeYearsInclusive: 0,
      maxAgeYearsExclusive: 20,
      validityYears: 5,
      lifetimeDocumentValidity: false,
    },
    {
      bracketId: 'ADULT_20_TO_54_TEN_YEARS',
      minAgeYearsInclusive: 20,
      maxAgeYearsExclusive: 55,
      validityYears: 10,
      lifetimeDocumentValidity: false,
    },
    {
      bracketId: 'SENIOR_55_PLUS_LIFETIME',
      minAgeYearsInclusive: 55,
      maxAgeYearsExclusive: null,
      validityYears: null,
      lifetimeDocumentValidity: true,
    },
  ],
  pending2026Regime: {
    regimeCode: 'LEI_IDENTIFICACAO_CIVIL_CRIMINAL_2026_11',
    approvalStatus: 'PENDING_PUBLICATION',
    officialGazetteRef: null,
    effectiveFrom: null,
    allowExpiredBiExceptions: false,
    allowFeeExemptions: false,
  },
};

class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readRequiredString(
  obj: Record<string, unknown>,
  field: string,
  maxLen = MAX_STRING_LEN
): string {
  const val = obj[field];
  if (typeof val !== 'string') {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' inválido.`);
  }
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' inválido.`);
  }
  return trimmed;
}

function readOptionalString(
  obj: Record<string, unknown>,
  field: string,
  maxLen = MAX_STRING_LEN
): string | undefined {
  const val = obj[field];
  if (val === undefined) return undefined;
  if (typeof val !== 'string') {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' inválido.`);
  }
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' inválido.`);
  }
  return trimmed;
}

function readOptionalBoolean(obj: Record<string, unknown>, field: string): boolean | undefined {
  const val = obj[field];
  if (val === undefined) return undefined;
  if (typeof val !== 'boolean') {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' deve ser booleano.`);
  }
  return val;
}

function readRequiredNonNegInt(obj: Record<string, unknown>, field: string): number {
  const val = obj[field];
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' deve ser inteiro >= 0.`);
  }
  return val;
}

function readRequiredNumber(obj: Record<string, unknown>, field: string): number {
  const val = obj[field];
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' deve ser numérico.`);
  }
  return val;
}

function readOptionalNumber(obj: Record<string, unknown>, field: string): number | undefined {
  const val = obj[field];
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' deve ser numérico.`);
  }
  return val;
}

function readLoALevel(obj: Record<string, unknown>, field: string): LoALevel {
  const val = obj[field];
  if (val !== 1 && val !== 2 && val !== 3) {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' deve ser LoALevel (1|2|3).`);
  }
  return val;
}

function readPlainObjectField(
  obj: Record<string, unknown>,
  field: string
): Record<string, unknown> {
  const val = obj[field];
  if (!isPlainObject(val)) {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' deve ser objeto.`);
  }
  return val;
}

function readIdentifiers(
  obj: Record<string, unknown>,
  field = 'identifiers'
): Array<{ namespace: BlindIdentifierNamespace; value: string }> {
  const raw = obj[field];
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ARRAY_LEN) {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' inválido.`);
  }
  return raw.map((item) => {
    if (!isPlainObject(item)) {
      throw new ApiRequestError(400, 'INVALID_SCHEMA', 'Identificador inválido.');
    }
    const ns = item.namespace;
    if (ns !== 'BI' && ns !== 'NIF' && ns !== 'PASSPORT') {
      throw new ApiRequestError(400, 'INVALID_SCHEMA', 'Namespace de identificador inválido.');
    }
    return {
      namespace: ns,
      value: readRequiredString(item, 'value', 128),
    };
  });
}

function assertNoClientContextOverride(body: Record<string, unknown>): void {
  const forbiddenKeys = [
    'relyingPartyOrgId',
    'organization',
    'role',
    'territories',
    'actorUid',
    'subject',
  ];
  for (const key of forbiddenKeys) {
    if (body[key] !== undefined) {
      throw new ApiRequestError(
        403,
        'CLIENT_CONTEXT_OVERRIDE_FORBIDDEN',
        'Perfil, organização e território são derivados exclusivamente do AccessGuard.'
      );
    }
  }
}

function decodeB2bDocumentBase64Strict(rawB64: string): Uint8Array {
  const cleaned = rawB64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', 'documentBase64 inválido.');
  }

  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const exactByteLen = (cleaned.length * 3) / 4 - padding;
  if (exactByteLen <= 0 || exactByteLen > MAX_B2B_DOCUMENT_BYTES) {
    throw new ApiRequestError(
      413,
      'DOCUMENT_TOO_LARGE',
      'Documento excede o limite estrito de 128 KB.'
    );
  }

  const decoded = Buffer.from(cleaned, 'base64');
  if (decoded.byteLength === 0 || decoded.byteLength > MAX_B2B_DOCUMENT_BYTES) {
    throw new ApiRequestError(
      413,
      'DOCUMENT_TOO_LARGE',
      'Documento excede o limite estrito de 128 KB.'
    );
  }
  return new Uint8Array(decoded);
}

function resolveAllowedOrigins(): ReadonlySet<string> {
  const raw = [
    process.env.ALLOWED_ORIGINS,
    process.env.CORS_ALLOWED_ORIGINS,
    process.env.VITE_APP_URL,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(',');

  const origins = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed === '*') continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin values cleanly
    }
  }
  return origins;
}

function resolveSigningKeys(): {
  readonly signingKeyId: string;
  readonly publicKeyPem: string;
  readonly trustedKeysById: Readonly<Record<string, string>>;
} {
  const signingKeyId = process.env.SIGNING_KEY_ID?.trim() || 'sila-ed25519-k1';
  let publicKeyPem = process.env.SIGNING_PUBLIC_KEY_PEM?.trim().replace(/\\n/g, '\n') ?? '';

  if (!publicKeyPem) {
    const privPem = process.env.SIGNING_PRIVATE_KEY_PEM?.trim().replace(/\\n/g, '\n');
    if (privPem) {
      const privKey = createPrivateKey({ key: privPem, format: 'pem' });
      if (privKey.asymmetricKeyType !== 'ed25519') {
        throw new ApiRequestError(503, 'CRYPTO_CONFIG_ERROR', 'Chave de assinatura inválida.');
      }
      publicKeyPem = createPublicKey(privKey)
        .export({ type: 'spki', format: 'pem' })
        .toString();
    }
  }

  const trusted: Record<string, string> = {};
  const trustedJson = process.env.TRUSTED_PUBLIC_KEYS_JSON?.trim();
  if (trustedJson) {
    try {
      const parsed = JSON.parse(trustedJson) as unknown;
      if (isPlainObject(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) {
            trusted[k] = v.trim().replace(/\\n/g, '\n');
          }
        }
      }
    } catch {
      throw new ApiRequestError(503, 'CRYPTO_CONFIG_ERROR', 'Configuração de chaves públicas inválida.');
    }
  }

  if (publicKeyPem) {
    trusted[signingKeyId] = publicKeyPem;
  }

  if (!trusted[signingKeyId] || Object.keys(trusted).length === 0) {
    throw new ApiRequestError(503, 'CRYPTO_CONFIG_ERROR', 'Chave pública Ed25519 não configurada.');
  }

  return {
    signingKeyId,
    publicKeyPem: trusted[signingKeyId],
    trustedKeysById: trusted,
  };
}

function parseSubjectDoc(uid: string, data: FirebaseFirestore.DocumentData): AccessSubject | null {
  const role = data.role as InstitutionalRole;
  const organization = data.organization as OrganizationalScope;
  const territoriesRaw = data.territories;
  const mfaVerified = data.mfaVerified;
  const active = data.active;

  if (!VALID_ROLES.has(role) || !VALID_ORGANIZATIONS.has(organization)) {
    return null;
  }
  if (!Array.isArray(territoriesRaw)) return null;
  const territories = territoriesRaw
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .map((t) => t.trim());
  if (territories.length === 0) return null;
  if (typeof mfaVerified !== 'boolean' || typeof active !== 'boolean') return null;

  return {
    uid,
    role,
    organization,
    territories,
    mfaVerified,
    active,
  };
}

class FirestoreSubjectDirectory implements SubjectDirectoryPort {
  constructor(private readonly db: Firestore) {}

  async findSubjectByUid(uid: string): Promise<AccessSubject | null> {
    const cleanUid = uid.trim();
    if (!cleanUid || cleanUid.length > 128) return null;

    const collections = ['access_subjects', 'system_users', 'operators'];
    for (const col of collections) {
      const snap = await this.db.collection(col).doc(cleanUid).get();
      if (snap.exists) {
        const data = snap.data();
        if (!data) return null;
        return parseSubjectDoc(cleanUid, data);
      }
    }
    return null;
  }
}

class FirestoreEventOutbox implements EventOutboxPort {
  constructor(private readonly db: Firestore) {}

  async enqueue(event: DomainEvent): Promise<void> {
    await this.db
      .collection('outbox_events')
      .doc(event.id)
      .create({
        ...event,
        relayStatus: 'PENDING',
        attempts: 0,
        createdAt: event.occurredAt,
        updatedAt: event.occurredAt,
      });
  }

  async claimPending(limit: number): Promise<readonly DomainEvent[]> {
    const snap = await this.db
      .collection('outbox_events')
      .where('status', '==', 'pending')
      .limit(limit)
      .get();
    return snap.docs.map((d) => d.data() as DomainEvent);
  }

  async markDispatched(eventId: string, dispatchedAt: string): Promise<void> {
    await this.db.collection('outbox_events').doc(eventId).update({
      status: 'dispatched',
      relayStatus: 'PROCESSED',
      processedAt: dispatchedAt,
      updatedAt: dispatchedAt,
    });
  }

  async markFailed(eventId: string, reason: string): Promise<void> {
    await this.db.collection('outbox_events').doc(eventId).update({
      status: 'failed',
      relayStatus: 'DEAD_LETTER',
      lastErrorCode: reason.slice(0, 128),
      updatedAt: new Date().toISOString(),
    });
  }
}

class FirestoreInstitutionalCalendar implements InstitutionalCalendarPort {
  constructor(private readonly db: Firestore) {}

  async getCalendarForDate(params: {
    readonly approvalDateLuanda: string;
    readonly jurisdiction?: string;
  }): Promise<InstitutionalCalendarSnapshot | null> {
    const jurisdiction = params.jurisdiction?.trim() || 'AO-NATIONAL';
    const year = params.approvalDateLuanda.slice(0, 4);

    const candidateIds = [
      `${jurisdiction}:${year}`,
      `AO-NATIONAL:${year}`,
      jurisdiction,
      'AO-NATIONAL',
    ];

    for (const docId of candidateIds) {
      const snap = await this.db.collection('institutional_calendars').doc(docId).get();
      if (!snap.exists) continue;
      const data = snap.data();
      if (!data) continue;
      if (
        typeof data.calendarVersion === 'string' &&
        data.timezone === 'Africa/Luanda' &&
        typeof data.coverageStartDate === 'string' &&
        typeof data.coverageEndDate === 'string' &&
        Array.isArray(data.nationalHolidays)
      ) {
        return {
          calendarVersion: data.calendarVersion,
          timezone: 'Africa/Luanda',
          coverageStartDate: data.coverageStartDate,
          coverageEndDate: data.coverageEndDate,
          nationalHolidays: data.nationalHolidays.filter((x: unknown): x is string => typeof x === 'string'),
          ...(Array.isArray(data.localHolidays)
            ? {
                localHolidays: data.localHolidays.filter(
                  (x: unknown): x is string => typeof x === 'string'
                ),
              }
            : {}),
        };
      }
    }

    const envCalendarRaw = process.env.INSTITUTIONAL_CALENDAR_JSON?.trim();
    if (envCalendarRaw) {
      try {
        const parsed = JSON.parse(envCalendarRaw) as unknown;
        if (
          isPlainObject(parsed) &&
          typeof parsed.calendarVersion === 'string' &&
          parsed.timezone === 'Africa/Luanda' &&
          typeof parsed.coverageStartDate === 'string' &&
          typeof parsed.coverageEndDate === 'string' &&
          Array.isArray(parsed.nationalHolidays)
        ) {
          return {
            calendarVersion: parsed.calendarVersion,
            timezone: 'Africa/Luanda',
            coverageStartDate: parsed.coverageStartDate,
            coverageEndDate: parsed.coverageEndDate,
            nationalHolidays: parsed.nationalHolidays.filter(
              (x: unknown): x is string => typeof x === 'string'
            ),
            ...(Array.isArray(parsed.localHolidays)
              ? {
                  localHolidays: parsed.localHolidays.filter(
                    (x: unknown): x is string => typeof x === 'string'
                  ),
                }
              : {}),
          };
        }
      } catch {
        return null;
      }
    }

    return null;
  }
}

interface ApiContainer {
  readonly db: Firestore;
  readonly crypto: CivilCryptoAdapter;
  readonly civilRepo: FirestoreCivilRepository;
  readonly identityRepo: FirestoreIdentityRepository;
  readonly credentialRepo: FirestoreDigitalIdCredentialRepository;
  readonly b2bRepo: FirestoreB2bRepository;
  readonly calendarPort: InstitutionalCalendarPort;
  readonly outbox: EventOutboxPort;
  readonly accessGuard: ReturnType<typeof createAccessGuard>;
  readonly civilService: CivilRegistryService;
  readonly identityService: CitizenIdentityService;
  readonly outboxRelay: OutboxEventRelay;
  readonly citizenAuthService: CitizenAuthService;
  readonly signingKeyId: string;
  readonly trustedKeysById: Readonly<Record<string, string>>;
}

let cachedContainer: ApiContainer | null = null;

function getApiContainer(): ApiContainer {
  if (cachedContainer) return cachedContainer;

  const db = getAdminFirestore();
  const keys = resolveSigningKeys();
  const crypto = new CivilCryptoAdapter();
  const civilRepo = new FirestoreCivilRepository(db);
  const identityRepo = new FirestoreIdentityRepository(db);
  const credentialRepo = new FirestoreDigitalIdCredentialRepository(db);
  const b2bRepo = new FirestoreB2bRepository({
    db,
    crypto,
    trustedKeysById: keys.trustedKeysById,
  });
  const calendarPort = new FirestoreInstitutionalCalendar(db);
  const outbox = new FirestoreEventOutbox(db);
  const subjectDirectory = new FirestoreSubjectDirectory(db);
  const tokenVerifier = new FirebaseRs256TokenVerifier();
  const accessGuard = createAccessGuard({
    tokenVerifier,
    subjectDirectory,
    outbox,
  });

  const civilService = new CivilRegistryService({
    repository: civilRepo,
    crypto,
    publicKeyPem: keys.publicKeyPem,
  });

  const identityService = new CitizenIdentityService({
    identityRepository: identityRepo,
    civilActRepository: civilRepo,
    crypto,
    trustedKeysById: keys.trustedKeysById,
    policy: DEFAULT_IDENTITY_POLICY,
  });

  const outboxRelay = new OutboxEventRelay({
    db,
    identityService,
    crypto,
    signingKeyId: keys.signingKeyId,
  });

  const citizenAuthService = new CitizenAuthService({
    store: new FirestoreCitizenAuthStore(db),
  });

  cachedContainer = {
    db,
    crypto,
    civilRepo,
    identityRepo,
    credentialRepo,
    b2bRepo,
    calendarPort,
    outbox,
    accessGuard,
    civilService,
    identityService,
    outboxRelay,
    citizenAuthService,
    signingKeyId: keys.signingKeyId,
    trustedKeysById: keys.trustedKeysById,
  };

  return cachedContainer;
}

let relayInFlight = false;

function triggerOutboxRelaySweep(): void {
  if (relayInFlight) return;
  relayInFlight = true;
  Promise.resolve()
    .then(async () => {
      const container = getApiContainer();
      await container.outboxRelay.processPendingCivilDeathEvents(20);
    })
    .catch(() => {
      // At-least-once relay failure is persisted per event in Firestore; never crash API process or log secrets/PII.
    })
    .finally(() => {
      relayInFlight = false;
    });
}

function extractAuthBearerToken(req: Request): string {
  const rawHeader = req.headers.authorization;
  if (!rawHeader || typeof rawHeader !== 'string') {
    throw new CitizenAuthError(401, 'MISSING_TOKEN', 'Cabeçalho Authorization Bearer obrigatório.');
  }
  const match = rawHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim() ?? '';
  if (!token || token.length > 2048) {
    throw new CitizenAuthError(401, 'MISSING_TOKEN', 'Token Bearer inválido ou ausente.');
  }
  return token;
}

function readBlindNamespace(obj: Record<string, unknown>, field = 'namespace'): BlindIdentifierNamespace {
  const val = readRequiredString(obj, field, 16);
  if (val !== 'BI' && val !== 'NIF' && val !== 'PASSPORT') {
    throw new ApiRequestError(400, 'INVALID_SCHEMA', `Campo '${field}' deve ser BI | NIF | PASSPORT.`);
  }
  return val;
}

function resolveClientIp(req: Request): string {
  const raw = req.ip || req.socket?.remoteAddress || 'unknown';
  return String(raw).slice(0, 64);
}

function runGuarded(
  req: GuardedRequest,
  res: Response,
  spec: {
    readonly resource: ResourceScope;
    readonly permission: Permission;
    readonly purpose: string;
    readonly targetTerritory?: string;
  },
  guardOverride?: ReturnType<typeof createAccessGuard>
): Promise<void> {
  const guard = guardOverride ?? getApiContainer().accessGuard;
  const middleware = guard({
    resource: spec.resource,
    permission: spec.permission,
    purpose: spec.purpose,
    resolveTerritory: () => spec.targetTerritory,
  });

  return new Promise((resolve, reject) => {
    let nextCalled = false;
    middleware(req, res, (err?: unknown) => {
      nextCalled = true;
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
    res.once('finish', () => {
      if (!nextCalled) resolve();
    });
  });
}

function mapDomainErrorStatus(code: string): number {
  if (code.startsWith('DENY_') || code === 'CLIENT_CONTEXT_OVERRIDE_FORBIDDEN') return 403;
  if (code === 'PAYLOAD_TOO_LARGE' || code === 'DOCUMENT_TOO_LARGE') return 413;
  if (
    code === 'OPTIMISTIC_CONCURRENCY_CONFLICT' ||
    code === 'CHAIN_CONTINUITY_CONFLICT' ||
    code === 'IDEMPOTENCY_CONFLICT' ||
    code === 'APPEND_ONLY_OVERWRITE_FORBIDDEN' ||
    code === 'OUTBOX_EVENT_ALREADY_EXISTS' ||
    code === 'IDENTITY_ALREADY_EXISTS' ||
    code === 'NUI_ALREADY_BOUND' ||
    code === 'BIRTH_ALREADY_REGISTERED' ||
    code === 'MARRIAGE_ACTIVE_BOND_EXISTS'
  ) {
    return 409;
  }
  if (
    code === 'CIVIL_SUBJECT_NOT_FOUND' ||
    code === 'IDENTITY_NOT_FOUND' ||
    code === 'CERTIFICATE_NOT_FOUND' ||
    code === 'CIVIL_LEDGER_EMPTY' ||
    code === 'CIVIL_LEDGER_MISSING' ||
    code === 'CONSENT_NOT_FOUND' ||
    code === 'EKYC_SESSION_NOT_FOUND' ||
    code === 'DOCUMENT_NOT_FOUND'
  ) {
    return 404;
  }
  if (
    code === 'CRYPTO_CONFIG_ERROR' ||
    code === 'UNKNOWN_SIGNING_KEY_ID' ||
    code === 'UNKNOWN_SESSION_SIGNING_KEY' ||
    code === 'ATOMIC_OUTBOX_UNSUPPORTED' ||
    code === 'ATOMIC_COMMIT_UNSUPPORTED' ||
    code === 'ATOMIC_PERSISTENCE_UNSUPPORTED' ||
    code === 'TRUSTED_DOCUMENT_RESOLVER_UNAVAILABLE' ||
    code === 'SHA256_SUBTLE_UNAVAILABLE' ||
    code === 'CIVIL_LEDGER_HEAD_MISSING' ||
    code === 'CIVIL_LEDGER_HEAD_CORRUPTED'
  ) {
    return 503;
  }
  return 422;
}

function sendSanitizedError(res: Response, err: unknown): void {
  if (res.headersSent) return;

  if (err instanceof CitizenAuthError) {
    if (err.retryAfterSeconds !== undefined) {
      res.setHeader('Retry-After', String(err.retryAfterSeconds));
    }
    res.status(err.status).json({ error: 'AUTH_ERROR', code: err.code });
    return;
  }

  if (err instanceof ApiRequestError) {
    res.status(err.status).json({ error: 'REQUEST_ERROR', code: err.code });
    return;
  }

  if (
    err instanceof CivilDomainError ||
    err instanceof IdentityDomainError ||
    err instanceof B2bDomainError
  ) {
    res.status(mapDomainErrorStatus(err.code)).json({
      error: 'DOMAIN_REJECTED',
      code: err.code,
    });
    return;
  }

  if (err && typeof err === 'object' && 'type' in err) {
    const bodyParserType = String((err as { type?: unknown }).type);
    if (bodyParserType === 'entity.too.large') {
      res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', code: 'PAYLOAD_TOO_LARGE' });
      return;
    }
    if (bodyParserType === 'entity.parse.failed') {
      res.status(400).json({ error: 'BAD_REQUEST', code: 'INVALID_JSON' });
      return;
    }
  }

  res.status(500).json({ error: 'INTERNAL_ERROR', code: 'INTERNAL_SERVER_ERROR' });
}

function requireJsonPost(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'POST') {
    next();
    return;
  }
  if (!req.is('application/json')) {
    res.status(415).json({ error: 'UNSUPPORTED_MEDIA_TYPE', code: 'REQUIRE_APPLICATION_JSON' });
    return;
  }
  if (!isPlainObject(req.body)) {
    res.status(400).json({ error: 'BAD_REQUEST', code: 'JSON_OBJECT_REQUIRED' });
    return;
  }
  next();
}

export interface CreateApiAppOptions {
  readonly citizenAuthService?: CitizenAuthService;
  readonly accessGuard?: ReturnType<typeof createAccessGuard>;
  readonly outbox?: EventOutboxPort;
}

export function createApiApp(options?: CreateApiAppOptions) {
  const getAuthService = (): CitizenAuthService =>
    options?.citizenAuthService ?? getApiContainer().citizenAuthService;
  const getOutbox = (): EventOutboxPort =>
    options?.outbox ?? getApiContainer().outbox;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Strict security headers on all API responses
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  // Strict environment-configured CORS (zero wildcard on authenticated endpoints)
  app.use((req, res, next) => {
    const originHeader = req.headers.origin;
    if (originHeader) {
      const allowedOrigins = resolveAllowedOrigins();
      if (!allowedOrigins.has(originHeader)) {
        res.status(403).json({ error: 'FORBIDDEN', code: 'CORS_ORIGIN_DENIED' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  });

  app.use(express.json({ limit: DEFAULT_MAX_BODY_LIMIT, strict: true }));

  // Public process liveness endpoint (explicitly NOT Firestore readiness)
  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'sila-api',
      uptimeSec: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  // 0. GET /api/civil/head (consulta apenas sequência e hash persistidos em civil_ledger_meta/head)
  app.get('/api/civil/head', async (req: GuardedRequest, res: Response) => {
    try {
      const rawPurpose = req.query.purpose;
      if (rawPurpose !== undefined && typeof rawPurpose !== 'string') {
        throw new ApiRequestError(400, 'INVALID_SCHEMA', 'Parâmetro purpose inválido.');
      }
      if (typeof rawPurpose === 'string' && rawPurpose.length > 256) {
        throw new ApiRequestError(400, 'INVALID_SCHEMA', 'Parâmetro purpose excede limite.');
      }
      const purpose =
        typeof rawPurpose === 'string' ? rawPurpose.trim() : 'CONSULTA_HEAD_LIVRO_CIVIL';

      const rawTerritory = req.query.targetTerritory;
      if (rawTerritory !== undefined && typeof rawTerritory !== 'string') {
        throw new ApiRequestError(400, 'INVALID_SCHEMA', 'Parâmetro targetTerritory inválido.');
      }
      const trimmedTerritory = typeof rawTerritory === 'string' ? rawTerritory.trim() : undefined;
      if (trimmedTerritory !== undefined && (!trimmedTerritory || trimmedTerritory.length > 128)) {
        throw new ApiRequestError(400, 'INVALID_SCHEMA', 'Parâmetro targetTerritory inválido.');
      }

      await runGuarded(req, res, {
        resource: 'CITIZEN',
        permission: 'READ',
        purpose,
        targetTerritory: trimmedTerritory,
      });
      if (res.headersSent || !req.accessContext) return;

      const container = getApiContainer();
      const headSnap = await container.db.collection('civil_ledger_meta').doc('head').get();

      if (!headSnap.exists) {
        const actsProbe = await container.db.collection('civil_acts').limit(1).get();
        if (!actsProbe.empty) {
          throw new ApiRequestError(
            503,
            'CIVIL_LEDGER_HEAD_MISSING',
            'Cabeçalho civil_ledger_meta/head ausente apesar de existirem assentos registados.'
          );
        }
        res.status(200).json({
          lastSequence: 0,
          lastEntryHash: null,
        });
        return;
      }

      const data = headSnap.data();
      if (
        !data ||
        typeof data.lastSequence !== 'number' ||
        !Number.isInteger(data.lastSequence) ||
        data.lastSequence < 0
      ) {
        throw new ApiRequestError(
          503,
          'CIVIL_LEDGER_HEAD_CORRUPTED',
          'Cabeçalho civil_ledger_meta/head inválido ou corrompido.'
        );
      }

      const rawHash = data.lastHash !== undefined ? data.lastHash : data.lastEntryHash;
      if (data.lastSequence === 0) {
        if (
          rawHash !== undefined &&
          rawHash !== null &&
          (typeof rawHash !== 'string' || !/^[a-f0-9]{64}$/i.test(rawHash))
        ) {
          throw new ApiRequestError(
            503,
            'CIVIL_LEDGER_HEAD_CORRUPTED',
            'Hash em civil_ledger_meta/head inválido.'
          );
        }
        res.status(200).json({
          lastSequence: 0,
          lastEntryHash: typeof rawHash === 'string' ? rawHash : null,
        });
        return;
      }

      if (typeof rawHash !== 'string' || !/^[a-f0-9]{64}$/i.test(rawHash)) {
        throw new ApiRequestError(
          503,
          'CIVIL_LEDGER_HEAD_CORRUPTED',
          'lastHash ausente ou inválido em civil_ledger_meta/head.'
        );
      }

      res.status(200).json({
        lastSequence: data.lastSequence,
        lastEntryHash: rawHash,
      });
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 0.B GET /api/auth/session (consulta estado de sessão opaca server-side)
  app.get('/api/auth/session', async (req: Request, res: Response) => {
    try {
      const token = extractAuthBearerToken(req);
      const verified = await getAuthService().verifyBearerSession(token);
      res.status(200).json({
        authenticated: true,
        ...verified,
      });
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // Strict Content-Type & plain-object validation for all authenticated POST routes
  app.use('/api', requireJsonPost);

  // 1. POST /api/civil/acts
  app.post('/api/civil/acts', async (req: GuardedRequest, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const actType = readRequiredString(body, 'actType', 32) as CivilActType;
      const purpose = readRequiredString(body, 'purpose', 256);
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      let permission: Permission;
      if (actType === 'BIRTH' || actType === 'MARRIAGE') {
        permission = 'CREATE';
      } else if (actType === 'FILIATION' || actType === 'ANNOTATION') {
        permission = 'UPDATE';
      } else if (actType === 'DEATH') {
        permission = 'APPROVE';
      } else {
        throw new ApiRequestError(400, 'INVALID_ACT_TYPE', 'actType civil inválido.');
      }

      await runGuarded(req, res, {
        resource: 'CITIZEN',
        permission,
        purpose,
        targetTerritory,
      });
      if (res.headersSent || !req.accessContext) return;

      const container = getApiContainer();
      const auth = {
        subject: req.accessContext.subject,
        session: req.accessContext.session,
        purpose,
        targetTerritory,
      };

      const actId = readOptionalString(body, 'actId', 128) ?? `ACT-${randomUUID()}`;
      const factDate = readRequiredString(body, 'factDate', 64);
      const recordedAt = readOptionalString(body, 'recordedAt', 64);
      const isExempt = readOptionalBoolean(body, 'isExempt');
      const piiPayload = readPlainObjectField(body, 'piiPayload');
      const identifiers = readIdentifiers(body);
      const expectedSequence = readRequiredNonNegInt(body, 'expectedSequence');

      let result;
      switch (actType) {
        case 'BIRTH':
          result = await container.civilService.registerBirth({
            actId,
            subjectUid: readRequiredString(body, 'subjectUid', 128),
            factDate,
            recordedAt,
            approvalDate: readOptionalString(body, 'approvalDate', 64),
            isExempt,
            piiPayload,
            identifiers,
            expectedSequence,
            auth,
          });
          break;
        case 'FILIATION': {
          const filiationKind = readRequiredString(body, 'filiationKind', 32) as FiliationKind;
          if (!['MATERNAL', 'PATERNAL', 'ADOPTIVE', 'RECOGNITION'].includes(filiationKind)) {
            throw new ApiRequestError(400, 'INVALID_SCHEMA', 'filiationKind inválido.');
          }
          result = await container.civilService.recordFiliation({
            actId,
            subjectUid: readRequiredString(body, 'subjectUid', 128),
            parentUid: readRequiredString(body, 'parentUid', 128),
            filiationKind,
            factDate,
            recordedAt,
            isExempt,
            piiPayload,
            identifiers,
            expectedSequence,
            auth,
          });
          break;
        }
        case 'MARRIAGE':
          result = await container.civilService.registerMarriage({
            actId,
            spouseAUid: readRequiredString(body, 'spouseAUid', 128),
            spouseBUid: readRequiredString(body, 'spouseBUid', 128),
            factDate,
            recordedAt,
            isExempt,
            piiPayload,
            identifiers,
            expectedSequence,
            auth,
          });
          break;
        case 'DEATH':
          result = await container.civilService.registerDeath({
            actId,
            subjectUid: readRequiredString(body, 'subjectUid', 128),
            factDate,
            recordedAt,
            subjectAgeYears: readOptionalNumber(body, 'subjectAgeYears'),
            isExempt,
            piiPayload,
            identifiers,
            expectedSequence,
            auth,
          });
          // Non-blocking best-effort immediate outbox drain after death registration
          triggerOutboxRelaySweep();
          break;
        case 'ANNOTATION': {
          const annotationKind = readRequiredString(body, 'annotationKind', 32) as AnnotationKind;
          if (!['RECTIFICATION', 'DISSOLUTION', 'OBSERVATION'].includes(annotationKind)) {
            throw new ApiRequestError(400, 'INVALID_SCHEMA', 'annotationKind inválido.');
          }
          result = await container.civilService.appendAnnotation({
            actId,
            subjectUid: readRequiredString(body, 'subjectUid', 128),
            targetActId: readRequiredString(body, 'targetActId', 128),
            annotationKind,
            factDate,
            recordedAt,
            isExempt,
            piiPayload,
            identifiers,
            expectedSequence,
            auth,
          });
          break;
        }
      }

      res.status(201).json({
        act: {
          id: result.act.id,
          actType: result.act.actType,
          subjectUid: result.act.subjectUid,
          sequence: result.act.sequence,
          entryHash: result.act.entryHash,
          prevHash: result.act.prevHash,
          factDate: result.act.factDate,
          recordedAt: result.act.recordedAt,
          signatureAlg: result.act.signature.alg,
        },
        timeliness: result.timeliness,
        ledgerHead: {
          lastSequence: result.state.lastSequence,
          lastHash: result.state.lastHash,
          actCount: result.state.actCount,
        },
      });
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 2. POST /api/civil/certificates
  app.post('/api/civil/certificates', async (req: GuardedRequest, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const purpose = readRequiredString(body, 'purpose', 256);
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      await runGuarded(req, res, {
        resource: 'ISSUANCE',
        permission: 'CREATE',
        purpose,
        targetTerritory,
      });
      if (res.headersSent || !req.accessContext) return;

      const certType = readRequiredString(body, 'certificateType', 32);
      if (!['BIRTH', 'MARRIAGE', 'DEATH', 'NARRATIVE'].includes(certType)) {
        throw new ApiRequestError(400, 'INVALID_SCHEMA', 'certificateType inválido.');
      }

      const container = getApiContainer();
      const certificateId = readOptionalString(body, 'certificateId', 128) ?? `CERT-${randomUUID()}`;
      const idempotencyKey = readRequiredString(body, 'idempotencyKey', 256);

      const issued = await issueCertificate(
        {
          certificateId,
          idempotencyKey,
          subjectUid: readRequiredString(body, 'subjectUid', 128),
          certificateType: certType as 'BIRTH' | 'MARRIAGE' | 'DEATH' | 'NARRATIVE',
          approvalDate: readRequiredString(body, 'approvalDate', 64),
          issuedAt: readOptionalString(body, 'issuedAt', 64),
          qrValidForHours: readOptionalNumber(body, 'qrValidForHours'),
          issuer: readOptionalString(body, 'issuer', 128) ?? req.accessContext.subject.organization,
          keyId: container.signingKeyId,
          jurisdiction: readOptionalString(body, 'jurisdiction', 128),
          isExempt: readOptionalBoolean(body, 'isExempt'),
          minimizedCertificateData: readPlainObjectField(body, 'minimizedCertificateData'),
          identifiers: readIdentifiers(body),
          auth: {
            subject: req.accessContext.subject,
            session: req.accessContext.session,
            purpose,
            targetTerritory,
          },
        },
        {
          actRepository: container.civilRepo,
          certificateRegistry: container.civilRepo,
          calendarPort: container.calendarPort,
          crypto: container.crypto,
          trustedKeysById: container.trustedKeysById,
        }
      );

      res.status(issued.idempotentReplay ? 200 : 201).json({
        idempotentReplay: issued.idempotentReplay,
        deadline: issued.deadline,
        certificate: {
          id: issued.record.id,
          subjectUid: issued.record.subjectUid,
          certificateType: issued.record.certificateType,
          asOfSequence: issued.record.asOfSequence,
          stateHash: issued.record.stateHash,
          approvalDate: issued.record.approvalDate,
          issuedAt: issued.record.issuedAt,
          timeliness: issued.record.timeliness,
          status: issued.record.status,
        },
        qrPayload: issued.qrPayload,
      });
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 3. POST /api/civil/certificates/verify
  app.post('/api/civil/certificates/verify', async (req: GuardedRequest, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const purpose = readRequiredString(body, 'purpose', 256);
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      await runGuarded(req, res, {
        resource: 'VALIDATION',
        permission: 'READ',
        purpose,
        targetTerritory,
      });
      if (res.headersSent || !req.accessContext) return;

      const qrPayloadRaw = body.qrPayload;
      if (!isPlainObject(qrPayloadRaw)) {
        throw new ApiRequestError(400, 'INVALID_SCHEMA', 'qrPayload obrigatório.');
      }

      const qrPayload = qrPayloadRaw as unknown as CertificateQrPayload;
      const container = getApiContainer();

      const offlineCheck = verifyCertificateOffline({
        qrPayload,
        trustedKeysById: container.trustedKeysById,
        crypto: container.crypto,
      });

      let liveRevocationStatus = offlineCheck.revocationStatus;
      if (typeof qrPayload.certificateId === 'string' && qrPayload.certificateId.trim()) {
        const stored: CertificateIssuanceRecord | null = await container.civilRepo.findById(
          qrPayload.certificateId.trim()
        );
        if (stored) {
          liveRevocationStatus = stored.status === 'revoked' ? 'REVOKED' : 'ACTIVE';
        }
      }

      res.status(200).json({
        cryptoStatus: offlineCheck.cryptoStatus,
        revocationStatus: liveRevocationStatus,
        temporalCoherenceValid: offlineCheck.temporalCoherenceValid,
        qrWindowStatus: offlineCheck.qrWindowStatus,
        reasonCode: offlineCheck.reasonCode,
        verifiedAt: offlineCheck.verifiedAt,
        certificateId: typeof qrPayload.certificateId === 'string' ? qrPayload.certificateId : null,
        certificateType:
          typeof qrPayload.certificateType === 'string' ? qrPayload.certificateType : null,
        asOfSequence:
          typeof qrPayload.asOfSequence === 'number' ? qrPayload.asOfSequence : null,
        keyId: typeof qrPayload.keyId === 'string' ? qrPayload.keyId : null,
        algorithm: 'Ed25519',
      });
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 4. POST /api/identity/lifecycle
  app.post('/api/identity/lifecycle', async (req: GuardedRequest, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const action = readRequiredString(body, 'action', 32);
      const purpose = readRequiredString(body, 'purpose', 256);
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      let resource: ResourceScope = 'CITIZEN';
      let permission: Permission;
      if (action === 'PROVISION') {
        permission = 'CREATE';
      } else if (
        action === 'ACTIVATE' ||
        action === 'SUSPEND' ||
        action === 'LIFT_SUSPENSION' ||
        action === 'REVOKE'
      ) {
        permission = 'APPROVE';
      } else if (action === 'RENEW') {
        resource = 'ISSUANCE';
        permission = 'CREATE';
      } else {
        throw new ApiRequestError(400, 'INVALID_ACTION', 'action de ciclo de vida inválida.');
      }

      await runGuarded(req, res, {
        resource,
        permission,
        purpose,
        targetTerritory,
      });
      if (res.headersSent || !req.accessContext) return;

      const container = getApiContainer();
      const auth = {
        subject: req.accessContext.subject,
        session: req.accessContext.session,
        purpose,
        targetTerritory,
      };
      const eventId = readOptionalString(body, 'eventId', 128) ?? `IDEVT-${randomUUID()}`;
      const idempotencyKey = readRequiredString(body, 'idempotencyKey', 256);
      const citizenUid = readRequiredString(body, 'citizenUid', 128);
      const piiPayload = readPlainObjectField(body, 'piiPayload');
      const occurredAt = readOptionalString(body, 'occurredAt', 64);

      let result;
      switch (action) {
        case 'PROVISION':
          result = await container.identityService.provisionIdentity({
            eventId,
            idempotencyKey,
            citizenUid,
            nuiRaw: readRequiredString(body, 'nuiRaw', 128),
            loaLevel: readLoALevel(body, 'loaLevel'),
            piiPayload,
            occurredAt,
            auth,
          });
          break;
        case 'ACTIVATE':
          result = await container.identityService.activateIdentity({
            eventId,
            idempotencyKey,
            citizenUid,
            subjectAgeYears: readRequiredNumber(body, 'subjectAgeYears'),
            loaLevel: readLoALevel(body, 'loaLevel'),
            piiPayload,
            expectedSequence: readRequiredNonNegInt(body, 'expectedSequence'),
            occurredAt,
            auth,
          });
          break;
        case 'RENEW': {
          const replacementReason = readOptionalString(
            body,
            'replacementReason',
            64
          ) as CredentialInvalidationReason | undefined;
          if (
            replacementReason !== undefined &&
            !['SUPERSEDED_BY_RENEWAL', 'LOST_OR_STOLEN', 'COMPROMISED'].includes(replacementReason)
          ) {
            throw new ApiRequestError(400, 'INVALID_SCHEMA', 'replacementReason inválido.');
          }
          result = await container.identityService.renewIdentity({
            eventId,
            idempotencyKey,
            citizenUid,
            subjectAgeYears: readRequiredNumber(body, 'subjectAgeYears'),
            loaLevel: readLoALevel(body, 'loaLevel'),
            replacementReason,
            piiPayload,
            expectedSequence: readRequiredNonNegInt(body, 'expectedSequence'),
            occurredAt,
            auth,
          });
          break;
        }
        case 'SUSPEND':
          result = await container.identityService.suspendIdentity({
            eventId,
            idempotencyKey,
            citizenUid,
            reason: readRequiredString(body, 'reason', 256),
            piiPayload,
            expectedSequence: readRequiredNonNegInt(body, 'expectedSequence'),
            occurredAt,
            auth,
          });
          break;
        case 'LIFT_SUSPENSION':
          result = await container.identityService.liftSuspension({
            eventId,
            idempotencyKey,
            citizenUid,
            justification: readRequiredString(body, 'justification', 256),
            piiPayload,
            expectedSequence: readRequiredNonNegInt(body, 'expectedSequence'),
            occurredAt,
            auth,
          });
          break;
        case 'REVOKE': {
          const reason = readRequiredString(body, 'reason', 64) as RevocationReason;
          if (!['CIVIL_DEATH', 'CONFIRMED_FRAUD', 'JUDICIAL_ORDER'].includes(reason)) {
            throw new ApiRequestError(400, 'INVALID_SCHEMA', 'reason de revogação inválido.');
          }
          result = await container.identityService.revokeIdentity({
            eventId,
            idempotencyKey,
            citizenUid,
            reason,
            piiPayload,
            expectedSequence: readRequiredNonNegInt(body, 'expectedSequence'),
            occurredAt,
            auth,
          });
          break;
        }
      }

      res.status(result.idempotentReplay ? 200 : 201).json({
        idempotentReplay: result.idempotentReplay,
        state: result.state,
        transition: result.transitionEvent
          ? {
              id: result.transitionEvent.id,
              transitionType: result.transitionEvent.transitionType,
              sequence: result.transitionEvent.sequence,
              entryHash: result.transitionEvent.entryHash,
              occurredAt: result.transitionEvent.occurredAt,
            }
          : null,
      });
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 5. POST /api/credentials/issue
  app.post('/api/credentials/issue', async (req: GuardedRequest, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const purpose = readRequiredString(body, 'purpose', 256);
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      await runGuarded(req, res, {
        resource: 'ISSUANCE',
        permission: 'ISSUE_CARD',
        purpose,
        targetTerritory,
      });
      if (res.headersSent || !req.accessContext) return;

      const container = getApiContainer();
      const credentialId = readOptionalString(body, 'credentialId', 128) ?? `CRED-${randomUUID()}`;
      const idempotencyKey = readRequiredString(body, 'idempotencyKey', 256);

      const issued = await issueDigitalIdCredential(
        {
          credentialId,
          idempotencyKey,
          citizenUid: readRequiredString(body, 'citizenUid', 128),
          subjectAgeYears: readRequiredNumber(body, 'subjectAgeYears'),
          issuedAt: readOptionalString(body, 'issuedAt', 64),
          issuerId: readOptionalString(body, 'issuerId', 128) ?? req.accessContext.subject.organization,
          keyId: container.signingKeyId,
          fullAttributes: readPlainObjectField(body, 'fullAttributes'),
          auth: {
            subject: req.accessContext.subject,
            session: req.accessContext.session,
            purpose,
            targetTerritory,
          },
        },
        {
          identityRepository: container.identityRepo,
          civilActRepository: container.civilRepo,
          credentialRepository: container.credentialRepo,
          crypto: container.crypto,
          trustedKeysById: container.trustedKeysById,
          policy: DEFAULT_IDENTITY_POLICY,
        }
      );

      res.status(issued.idempotentReplay ? 200 : 201).json({
        idempotentReplay: issued.idempotentReplay,
        credential: {
          id: issued.record.id,
          citizenUid: issued.record.citizenUid,
          nuiHash: issued.record.nuiHash,
          credentialVersion: issued.record.credentialVersion,
          identityAsOfSequence: issued.record.identityAsOfSequence,
          birthActSequence: issued.record.birthActSequence,
          policyVersion: issued.record.policyVersion,
          issuedAt: issued.record.issuedAt,
          expiresAt: issued.record.expiresAt,
          isLifetime: issued.record.isLifetime,
          issuerId: issued.record.issuerId,
          keyId: issued.record.keyId,
          status: issued.record.status,
          algorithm: 'Ed25519',
        },
        qrPayload: issued.qrPayload,
      });
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 6. POST /api/credentials/verify (purpose-minimized response)
  app.post('/api/credentials/verify', async (req: GuardedRequest, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const purpose = readRequiredString(body, 'purpose', 256);
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      await runGuarded(req, res, {
        resource: 'VALIDATION',
        permission: 'READ',
        purpose,
        targetTerritory,
      });
      if (res.headersSent || !req.accessContext) return;

      const qrPayloadRaw = body.qrPayload;
      if (!isPlainObject(qrPayloadRaw)) {
        throw new ApiRequestError(400, 'INVALID_SCHEMA', 'qrPayload obrigatório.');
      }

      const qrPayload = qrPayloadRaw as unknown as DigitalIdQrPayload;
      const container = getApiContainer();

      const offlineCheck = verifyDigitalIdCredentialOffline({
        qrPayload,
        trustedKeysById: container.trustedKeysById,
        crypto: container.crypto,
      });

      let revocationStatus: DigitalIdRevocationStatus = offlineCheck.revocationStatus;
      let revocationReason = offlineCheck.revocationReason;

      if (typeof qrPayload.nuiHash === 'string' && /^[a-f0-9]{64}$/i.test(qrPayload.nuiHash)) {
        const state: ProjectedIdentityState | null = await container.identityRepo.findByNuiHash(
          qrPayload.nuiHash
        );
        if (state) {
          if (state.status === 'REVOKED') {
            revocationStatus = 'REVOKED';
            revocationReason = state.revocationReason;
          } else if (
            typeof qrPayload.credentialVersion === 'number' &&
            state.credentialVersion > qrPayload.credentialVersion
          ) {
            revocationStatus = 'SUPERSEDED';
            revocationReason = 'SUPERSEDED_BY_RENEWAL';
          } else if (state.status === 'ACTIVE') {
            const matched = state.credentials.find(
              (c) => c.credentialVersion === qrPayload.credentialVersion
            );
            if (matched?.status === 'INVALIDATED') {
              revocationStatus = 'SUPERSEDED';
              revocationReason = matched.invalidationReason;
            } else if (matched?.status === 'ACTIVE') {
              revocationStatus = 'ACTIVE';
            }
          }
        }
      }

      res.status(200).json({
        cryptoStatus: offlineCheck.cryptoStatus,
        revocationStatus,
        ...(revocationReason ? { revocationReason } : {}),
        temporalValid: offlineCheck.temporalValid,
        reasonCode: offlineCheck.reasonCode,
        verifiedAt: offlineCheck.verifiedAt,
        credentialId: typeof qrPayload.credentialId === 'string' ? qrPayload.credentialId : null,
        credentialVersion:
          typeof qrPayload.credentialVersion === 'number' ? qrPayload.credentialVersion : null,
        isLifetime: typeof qrPayload.isLifetime === 'boolean' ? qrPayload.isLifetime : null,
        expiresAt:
          qrPayload.isLifetime === true
            ? null
            : typeof qrPayload.expiresAt === 'string'
            ? qrPayload.expiresAt
            : null,
        issuedAt: typeof qrPayload.issuedAt === 'string' ? qrPayload.issuedAt : null,
        issuerId: typeof qrPayload.issuerId === 'string' ? qrPayload.issuerId : null,
        keyId: typeof qrPayload.keyId === 'string' ? qrPayload.keyId : null,
        algorithm: 'Ed25519',
        offlineLimits: offlineCheck.offlineLimits,
      });
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 7. POST /api/b2b/ekyc/sessions (Microcrédito / Onboarding B2B e-KYC)
  app.post('/api/b2b/ekyc/sessions', async (req: GuardedRequest, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const purpose = readRequiredString(body, 'purpose', 256);
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      await runGuarded(req, res, {
        resource: 'VALIDATION',
        permission: 'READ',
        purpose,
        targetTerritory,
      });
      if (res.headersSent || !req.accessContext) return;

      assertNoClientContextOverride(body);

      const requestedClaimsRaw = body.requestedClaims;
      if (!Array.isArray(requestedClaimsRaw) || requestedClaimsRaw.length > MAX_ARRAY_LEN) {
        throw new ApiRequestError(400, 'INVALID_SCHEMA', 'requestedClaims inválido.');
      }

      if (!isPlainObject(body.qrPayload)) {
        throw new ApiRequestError(400, 'INVALID_SCHEMA', 'qrPayload obrigatório.');
      }

      const disclosedAttributes =
        body.disclosedAttributes === undefined
          ? undefined
          : readPlainObjectField(body, 'disclosedAttributes');

      const revocationList =
        body.revocationList === undefined || body.revocationList === null
          ? null
          : (readPlainObjectField(body, 'revocationList') as unknown as SignedIdentityRevocationList);

      const container = getApiContainer();
      const sessionId = readOptionalString(body, 'sessionId', 128) ?? `B2B-SESS-${randomUUID()}`;
      const idempotencyKey = readRequiredString(body, 'idempotencyKey', 256);
      const subjectUid = readRequiredString(body, 'subjectUid', 128);
      const consentId = readRequiredString(body, 'consentId', 128);
      const verifiedAt = readOptionalString(body, 'verifiedAt', 64);
      const sessionTtlSeconds = readOptionalNumber(body, 'sessionTtlSeconds');
      const maxRevocationAgeSeconds = readOptionalNumber(body, 'maxRevocationAgeSeconds');

      const result = await createEkycSession(
        {
          sessionId,
          idempotencyKey,
          relyingPartyOrgId: req.accessContext.subject.organization,
          subjectUid,
          consentId,
          purpose,
          requestedClaims: requestedClaimsRaw,
          qrPayload: body.qrPayload as unknown as DigitalIdQrPayload,
          revocationList,
          maxRevocationAgeSeconds,
          disclosedAttributes,
          keyId: container.signingKeyId,
          verifiedAt,
          sessionTtlSeconds,
          auth: {
            subject: req.accessContext.subject,
            session: req.accessContext.session,
            purpose,
            targetTerritory,
          },
        },
        {
          consentLookup: container.b2bRepo,
          evidenceRepository: container.b2bRepo,
          crypto: container.crypto,
          trustedKeysById: container.trustedKeysById,
          documentResolver: container.b2bRepo,
        }
      );

      res.status(result.idempotentReplay ? 200 : 201).json({
        attestationScope: PRIVATE_PILOT_ATTESTATION_SCOPE,
        attestationNotice: PRIVATE_PILOT_ATTESTATION_NOTICE,
        idempotentReplay: result.idempotentReplay,
        session: result.session,
      });
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 8. POST /api/b2b/contracts/evidence (Recibo de Evidência Contratual B2B)
  app.post('/api/b2b/contracts/evidence', async (req: GuardedRequest, res: Response) => {
    try {
      const contentLengthRaw = req.headers['content-length'];
      if (typeof contentLengthRaw === 'string') {
        const len = Number.parseInt(contentLengthRaw, 10);
        if (Number.isFinite(len) && len > MAX_B2B_DOCUMENT_BYTES) {
          throw new ApiRequestError(413, 'PAYLOAD_TOO_LARGE', 'Pedido excede o limite de 128 KB.');
        }
      }

      const body = req.body as Record<string, unknown>;
      const purpose = readRequiredString(body, 'purpose', 256);
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      await runGuarded(req, res, {
        resource: 'VALIDATION',
        permission: 'CREATE',
        purpose,
        targetTerritory,
      });
      if (res.headersSent || !req.accessContext) return;

      assertNoClientContextOverride(body);

      if (
        body.documentSha256 !== undefined ||
        body.clientHash !== undefined ||
        body.sha256 !== undefined ||
        body.hash !== undefined
      ) {
        throw new ApiRequestError(
          400,
          'UNTRUSTED_CLIENT_HASH_FORBIDDEN',
          'Hash de documento enviado pelo cliente não é aceite; enviar bytes em base64 ou documentRefId confiável.'
        );
      }

      let documentSource: ContractEvidenceSource;
      if (body.documentBase64 !== undefined) {
        if (typeof body.documentBase64 !== 'string') {
          throw new ApiRequestError(400, 'INVALID_SCHEMA', 'documentBase64 inválido.');
        }
        if (body.documentRefId !== undefined) {
          throw new ApiRequestError(
            400,
            'INVALID_SCHEMA',
            'Informar apenas documentBase64 ou documentRefId, não ambos.'
          );
        }
        const documentBytes = decodeB2bDocumentBase64Strict(body.documentBase64);
        documentSource = { kind: 'BYTES', documentBytes };
      } else {
        const documentRefId = readRequiredString(body, 'documentRefId', 256);
        documentSource = { kind: 'TRUSTED_REF', documentRefId };
      }

      const revocationList =
        body.revocationList === undefined || body.revocationList === null
          ? null
          : (readPlainObjectField(body, 'revocationList') as unknown as SignedIdentityRevocationList);

      const qrPayload =
        body.qrPayload === undefined
          ? undefined
          : (readPlainObjectField(body, 'qrPayload') as unknown as DigitalIdQrPayload);

      const container = getApiContainer();
      const receiptId = readOptionalString(body, 'receiptId', 128) ?? `B2B-RCPT-${randomUUID()}`;
      const idempotencyKey = readRequiredString(body, 'idempotencyKey', 256);
      const sessionId = readRequiredString(body, 'sessionId', 128);
      const subjectUid = readRequiredString(body, 'subjectUid', 128);
      const consentId = readRequiredString(body, 'consentId', 128);
      const verifiedAt = readOptionalString(body, 'verifiedAt', 64);
      const maxRevocationAgeSeconds = readOptionalNumber(body, 'maxRevocationAgeSeconds');

      const result = await signContractEvidence(
        {
          request: {
            receiptId,
            idempotencyKey,
            sessionId,
            relyingPartyOrgId: req.accessContext.subject.organization,
            subjectUid,
            consentId,
            purpose,
            keyId: container.signingKeyId,
            verifiedAt,
            document: documentSource,
          },
          qrPayload,
          revocationList,
          maxRevocationAgeSeconds,
          auth: {
            subject: req.accessContext.subject,
            session: req.accessContext.session,
            purpose,
            targetTerritory,
          },
        },
        {
          consentLookup: container.b2bRepo,
          evidenceRepository: container.b2bRepo,
          crypto: container.crypto,
          trustedKeysById: container.trustedKeysById,
          documentResolver: container.b2bRepo,
          hashRawBytes: (bytes) => createHash('sha256').update(bytes).digest('hex'),
        }
      );

      res.status(result.idempotentReplay ? 200 : 201).json({
        attestationScope: PRIVATE_PILOT_ATTESTATION_SCOPE,
        attestationNotice: PRIVATE_PILOT_ATTESTATION_NOTICE,
        idempotentReplay: result.idempotentReplay,
        receipt: result.receipt,
      });
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // ============================================================================
  // 9. AUTHENTICATION ROUTES (CITIZEN PIN, WEBAUTHN, RECOVERY & OPERATOR IAM)
  // ============================================================================

  // 9.1 POST /api/auth/citizen/provision (Explicit provisioning by guarded operator)
  app.post('/api/auth/citizen/provision', async (req: GuardedRequest, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const purpose = readRequiredString(body, 'purpose', 256);
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      await runGuarded(
        req,
        res,
        {
          resource: 'CITIZEN',
          permission: 'CREATE',
          purpose,
          targetTerritory,
        },
        options?.accessGuard
      );
      if (res.headersSent || !req.accessContext) return;

      const citizenUid = readRequiredString(body, 'citizenUid', 128);
      const pin = readRequiredString(body, 'pin', 16);
      const displayName = readOptionalString(body, 'displayName', 256);
      const identifiers = readIdentifiers(body);
      if (identifiers.length === 0) {
        throw new ApiRequestError(400, 'INVALID_SCHEMA', 'identifiers obrigatório.');
      }

      const result = await getAuthService().provisionCitizenAuth({
        citizenUid,
        identifiers,
        pin,
        displayName,
      });

      const evtId = `AUTH-PROV-${randomUUID()}`;
      await getOutbox().enqueue({
        id: evtId,
        aggregateId: result.citizenUid,
        aggregateType: 'IDENTITY',
        eventType: 'CITIZEN_AUTH_PROVISIONED',
        payload: {
          actorUid: req.accessContext.subject.uid,
          actorRole: req.accessContext.subject.role,
          purpose,
          blindIdHash: result.blindIdHash,
        },
        idempotencyKey: evtId,
        occurredAt: new Date().toISOString(),
        status: 'pending',
      });

      res.status(201).json(result);
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 9.2 POST /api/auth/citizen/recovery (Guarded operator initiates recovery + invalidates old sessions)
  app.post('/api/auth/citizen/recovery', async (req: GuardedRequest, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const purpose = readRequiredString(body, 'purpose', 256);
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      await runGuarded(
        req,
        res,
        {
          resource: 'CITIZEN',
          permission: 'APPROVE',
          purpose,
          targetTerritory,
        },
        options?.accessGuard
      );
      if (res.headersSent || !req.accessContext) return;

      const citizenUid = readRequiredString(body, 'citizenUid', 128);
      const result = await getAuthService().initiateRecovery({ citizenUid });

      const evtId = `AUTH-REC-${randomUUID()}`;
      await getOutbox().enqueue({
        id: evtId,
        aggregateId: citizenUid,
        aggregateType: 'IDENTITY',
        eventType: 'CITIZEN_AUTH_RECOVERY_INITIATED',
        payload: {
          actorUid: req.accessContext.subject.uid,
          actorRole: req.accessContext.subject.role,
          purpose,
          invalidatedSessionsCount: result.invalidatedSessionsCount,
        },
        idempotencyKey: evtId,
        occurredAt: new Date().toISOString(),
        status: 'pending',
      });

      res.status(200).json(result);
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 9.3 POST /api/auth/citizen/recovery/confirm (Citizen completes recovery with code + new PIN)
  app.post('/api/auth/citizen/recovery/confirm', async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const namespace = readBlindNamespace(body);
      const identifierValue = readRequiredString(body, 'identifierValue', 128);
      const recoveryCode = readRequiredString(body, 'recoveryCode', 64);
      const newPin = readRequiredString(body, 'newPin', 16);

      const result = await getAuthService().confirmRecovery({
        namespace,
        identifierValue,
        recoveryCode,
        newPin,
        clientIp: resolveClientIp(req),
      });

      res.status(200).json(result);
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 9.4 POST /api/auth/citizen/login (Async scrypt PIN verification -> opaque 15m Bearer token)
  app.post('/api/auth/citizen/login', async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const namespace = readBlindNamespace(body);
      const identifierValue = readRequiredString(body, 'identifierValue', 128);
      const pin = readRequiredString(body, 'pin', 16);

      const session = await getAuthService().loginWithPin({
        namespace,
        identifierValue,
        pin,
        clientIp: resolveClientIp(req),
      });

      res.status(200).json(session);
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 9.5 POST /api/auth/biometric/register/options (Requires active Citizen Bearer session)
  app.post('/api/auth/biometric/register/options', async (req: Request, res: Response) => {
    try {
      const token = extractAuthBearerToken(req);
      const session = await getAuthService().verifyBearerSession(token);
      if (session.kind !== 'CITIZEN') {
        throw new CitizenAuthError(
          403,
          'CITIZEN_SESSION_REQUIRED',
          'Sessão cidadã ativa obrigatória para registo biométrico.'
        );
      }

      const result = await getAuthService().generateBiometricRegistrationOptions({
        citizenUid: session.subjectUid,
        requestOrigin: req.headers.origin,
      });

      res.status(200).json(result);
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 9.6 POST /api/auth/biometric/register/verify (Requires active Citizen Bearer session)
  app.post('/api/auth/biometric/register/verify', async (req: Request, res: Response) => {
    try {
      const token = extractAuthBearerToken(req);
      const session = await getAuthService().verifyBearerSession(token);
      if (session.kind !== 'CITIZEN') {
        throw new CitizenAuthError(
          403,
          'CITIZEN_SESSION_REQUIRED',
          'Sessão cidadã ativa obrigatória para verificação biométrica.'
        );
      }

      const body = req.body as Record<string, unknown>;
      const challengeId = readRequiredString(body, 'challengeId', 128);
      const responseObj = readPlainObjectField(body, 'response') as unknown as RegistrationResponseJSON;

      const result = await getAuthService().verifyBiometricRegistration({
        citizenUid: session.subjectUid,
        challengeId,
        response: responseObj,
      });

      res.status(200).json(result);
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 9.7 POST /api/auth/biometric/authenticate/options
  app.post('/api/auth/biometric/authenticate/options', async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const namespace = readBlindNamespace(body);
      const identifierValue = readRequiredString(body, 'identifierValue', 128);

      const result = await getAuthService().generateBiometricAuthenticationOptions({
        namespace,
        identifierValue,
        clientIp: resolveClientIp(req),
        requestOrigin: req.headers.origin,
      });

      res.status(200).json(result);
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 9.8 POST /api/auth/biometric/authenticate/verify
  app.post('/api/auth/biometric/authenticate/verify', async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const challengeId = readRequiredString(body, 'challengeId', 128);
      const responseObj = readPlainObjectField(body, 'response') as unknown as AuthenticationResponseJSON;

      const session = await getAuthService().verifyBiometricAuthentication({
        challengeId,
        response: responseObj,
        clientIp: resolveClientIp(req),
      });

      res.status(200).json(session);
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 9.9 POST /api/auth/operator/session (Firebase RS256 + AccessGuard -> 60m Operator Session)
  app.post('/api/auth/operator/session', async (req: GuardedRequest, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const purpose =
        readOptionalString(body, 'purpose', 256) ?? 'ABERTURA_SESSAO_OPERADOR_MJDH';
      const targetTerritory = readOptionalString(body, 'targetTerritory', 128);

      await runGuarded(
        req,
        res,
        {
          resource: 'PROCESS',
          permission: 'READ',
          purpose,
          targetTerritory,
        },
        options?.accessGuard
      );
      if (res.headersSent || !req.accessContext) return;

      const session = await getAuthService().createOperatorSession({
        uid: req.accessContext.subject.uid,
        role: req.accessContext.subject.role,
        organization: req.accessContext.subject.organization,
        territories: req.accessContext.subject.territories,
        mfaVerified: req.accessContext.subject.mfaVerified,
        authTimeSec: req.accessContext.session.authTimeSec,
      });

      res.status(201).json(session);
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // 9.10 POST /api/auth/logout (Immediate revocation of Citizen or Operator opaque Bearer session)
  app.post('/api/auth/logout', async (req: Request, res: Response) => {
    try {
      const token = extractAuthBearerToken(req);
      const result = await getAuthService().revokeBearerSession(token);
      res.status(200).json(result);
    } catch (err) {
      sendSanitizedError(res, err);
    }
  });

  // Catch-all 404 for unknown API routes
  app.use((_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', code: 'ROUTE_NOT_FOUND' });
  });

  // Express error middleware (body-parser errors / unexpected rejections)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    sendSanitizedError(res, err);
  });

  return app;
}

export function startApiServer(): {
  readonly server: Server;
  readonly stop: () => Promise<void>;
} {
  const portRaw = Number.parseInt(process.env.PORT ?? String(DEFAULT_PORT), 10);
  const port = Number.isFinite(portRaw) && portRaw > 0 ? portRaw : DEFAULT_PORT;
  const host = process.env.HOST?.trim() || '0.0.0.0';

  const intervalRaw = Number.parseInt(
    process.env.OUTBOX_RELAY_INTERVAL_MS ?? String(DEFAULT_OUTBOX_INTERVAL_MS),
    10
  );
  const relayIntervalMs =
    Number.isFinite(intervalRaw) && intervalRaw >= MIN_OUTBOX_INTERVAL_MS
      ? intervalRaw
      : DEFAULT_OUTBOX_INTERVAL_MS;

  const app = createApiApp();
  const server = app.listen(port, host, () => {
    // Startup persistent outbox recovery sweep (non-blocking)
    triggerOutboxRelaySweep();
  });

  const relayTimer = setInterval(() => {
    triggerOutboxRelaySweep();
  }, relayIntervalMs);
  relayTimer.unref();

  const stop = async (): Promise<void> => {
    clearInterval(relayTimer);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return { server, stop };
}

const isDirectExecution = (() => {
  const entry = process.argv[1] ?? '';
  return /api-server\.(ts|js|mjs|cjs)$/i.test(entry);
})();

if (isDirectExecution) {
  const instance = startApiServer();
  const shutdown = () => {
    void instance.stop().finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
