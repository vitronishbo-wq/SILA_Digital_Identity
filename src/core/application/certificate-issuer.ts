/**
 * SILA GovOS — Fase 02.C: Emissão e Verificação Offline de Certidões (Hexagonal Application Core)
 *
 * Regras aplicadas:
 * - Lei n.º 6/15, art. 9.º: 10 dias úteis após approvalDate em Africa/Luanda via InstitutionalCalendarPort versionado.
 * - Lei n.º 22/11: minimização estrita de PII no payload/QR e cifragem AES-256-GCM no registo persistido.
 * - Ed25519 + canonicalização determinística idêntica a civil-crypto-adapter.ts; falha fechada offline.
 * - Separação explícita entre estado criptográfico, coerência temporal/janela QR e estado de revogação.
 */

import {
  evaluateAccess,
  type AccessSubject,
  type SessionState,
} from '../domain/access-control';
import {
  BIRTH_CERT_ISSUANCE_MAX_BUSINESS_DAYS,
  canonicalizeJson,
  CivilDomainError,
  extractActCanonicalBody,
  extractSignedPayloadBody,
  projectCivilState,
  type CertificateIssuanceRecord,
  type CertificateRegistryPort,
  type CivilActRecord,
  type CivilActRepositoryPort,
  type CivilCryptoPort,
  type ProjectedCivilState,
  type StatutoryTimelinessResult,
} from '../domain/civil-registry';
import type {
  BlindIdentifierNamespace,
  DomainEvent,
  SignedEnvelope,
} from '../domain/identity';

export type CertificateType = CertificateIssuanceRecord['certificateType'];

export interface InstitutionalCalendarSnapshot {
  readonly calendarVersion: string;
  readonly timezone: 'Africa/Luanda';
  readonly coverageStartDate: string; // YYYY-MM-DD
  readonly coverageEndDate: string; // YYYY-MM-DD
  readonly nationalHolidays: readonly string[]; // YYYY-MM-DD
  readonly localHolidays?: readonly string[]; // YYYY-MM-DD
}

export interface InstitutionalCalendarPort {
  getCalendarForDate(params: {
    readonly approvalDateLuanda: string;
    readonly jurisdiction?: string;
  }): Promise<InstitutionalCalendarSnapshot | null>;
}

export type CertificateDeadlineStatus =
  | 'WITHIN_DEADLINE'
  | 'DEADLINE_EXCEEDED'
  | 'CALENDAR_UNAVAILABLE';

export interface CertificateBusinessDeadlineResult {
  readonly deadlineStatus: CertificateDeadlineStatus;
  readonly dueAtIso: string | null;
  readonly withinStatutoryWindow: boolean;
  readonly calendarVersion: string | null;
  readonly approvalDateLuanda: string | null;
  readonly legalBasis: string;
}

export interface AtomicCertificateRegistryPort extends CertificateRegistryPort {
  findByIdempotencyKey?(idempotencyKey: string): Promise<CertificateIssuanceRecord | null>;
  issueCertificateWithOutbox(params: {
    readonly record: CertificateIssuanceRecord;
    readonly outboxEvents: readonly DomainEvent[];
    readonly idempotencyKey: string;
  }): Promise<void>;
}

export interface CertificateQrCorePayload {
  readonly certificateId: string;
  readonly subjectUid: string;
  readonly certificateType: CertificateType;
  readonly asOfSequence: number;
  readonly asOfEntryHash: string;
  readonly stateHash: string;
  readonly approvalDate: string;
  readonly issuedAt: string;
  readonly qrNotBefore: string;
  readonly qrValidUntil: string;
  readonly issuer: string;
  readonly keyId: string;
  readonly purpose: string;
}

export interface CertificateQrPayload extends CertificateQrCorePayload {
  readonly canonicalDigest: string;
  readonly signature: SignedEnvelope;
}

export interface RevocationListEntry {
  readonly certificateId: string;
  readonly revokedAt: string;
  readonly reasonCode: string;
}

export interface SignedRevocationList {
  readonly version: number;
  readonly issuer: string;
  readonly keyId: string;
  readonly updatedAt: string;
  readonly maxFreshnessSeconds: number;
  readonly entries: readonly RevocationListEntry[];
  readonly canonicalDigest: string;
  readonly signature: SignedEnvelope;
}

export interface IssueCertificateCommand {
  readonly certificateId: string;
  readonly idempotencyKey: string;
  readonly subjectUid: string;
  readonly certificateType: CertificateType;
  readonly approvalDate: string;
  readonly issuedAt?: string;
  readonly qrValidForHours?: number;
  readonly issuer: string;
  readonly keyId: string;
  readonly jurisdiction?: string;
  readonly isExempt?: boolean;
  readonly minimizedCertificateData: Record<string, unknown>;
  readonly identifiers: readonly {
    readonly namespace: BlindIdentifierNamespace;
    readonly value: string;
  }[];
  readonly auth: {
    readonly subject: AccessSubject;
    readonly session: SessionState;
    readonly purpose: string;
    readonly targetTerritory?: string;
  };
}

export interface IssueCertificateResult {
  readonly record: CertificateIssuanceRecord;
  readonly qrPayload: CertificateQrPayload;
  readonly deadline: CertificateBusinessDeadlineResult;
  readonly idempotentReplay: boolean;
}

export interface IssueCertificateDeps {
  readonly actRepository: CivilActRepositoryPort;
  readonly certificateRegistry: CertificateRegistryPort | AtomicCertificateRegistryPort;
  readonly calendarPort: InstitutionalCalendarPort;
  readonly crypto: CivilCryptoPort;
  readonly trustedKeysById: Readonly<Record<string, string>>;
}

export type OfflineCryptoStatus = 'CRYPTOGRAPHICALLY_VALID' | 'INVALID';
export type OfflineRevocationStatus = 'REVOCATION_STATUS_UNKNOWN' | 'ACTIVE' | 'REVOKED';
export type QrWindowStatus = 'WITHIN_WINDOW' | 'NOT_YET_VALID' | 'EXPIRED' | 'INVALID';

export interface OfflineCertificateVerificationInput {
  readonly qrPayload: CertificateQrPayload;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly crypto: Pick<CivilCryptoPort, 'hashCanonical' | 'verifySignature'>;
  readonly revocationList?: SignedRevocationList | null;
  readonly verifiedAt?: string;
  readonly maxRevocationAgeSeconds?: number;
}

export interface OfflineCertificateVerificationResult {
  readonly cryptoStatus: OfflineCryptoStatus;
  readonly revocationStatus: OfflineRevocationStatus;
  readonly temporalCoherenceValid: boolean;
  readonly qrWindowStatus: QrWindowStatus;
  readonly replayMitigationNote: 'QR_OPERATIONAL_WINDOW_ONLY_NO_OFFLINE_REPLAY_GUARANTEE';
  readonly reasonCode: string;
  readonly verifiedAt: string;
}

const DEFAULT_QR_VALIDITY_HOURS = 24 * 30;
const HEX_64_REGEX = /^[a-f0-9]{64}$/i;
const ISO_DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const LUANDA_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Luanda',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function parseValidIsoMs(iso: string, fieldName: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new CivilDomainError('INVALID_ISO_DATE', `Data ISO inválida em ${fieldName}.`);
  }
  return ms;
}

function toLuandaDateString(ms: number): string {
  return LUANDA_DATE_FORMATTER.format(new Date(ms));
}

function addDaysToYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map((part) => Number.parseInt(part, 10));
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const year = dt.getUTCFullYear();
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const day = String(dt.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getWeekdayFromYmd(ymd: string): number {
  const [y, m, d] = ymd.split('-').map((part) => Number.parseInt(part, 10));
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function endOfLuandaDayIso(ymd: string): string {
  return new Date(`${ymd}T23:59:59.999+01:00`).toISOString();
}

function isValidCalendar(cal: InstitutionalCalendarSnapshot | null): cal is InstitutionalCalendarSnapshot {
  if (!cal) return false;
  if (!cal.calendarVersion || !cal.calendarVersion.trim()) return false;
  if (cal.timezone !== 'Africa/Luanda') return false;
  if (!ISO_DATE_ONLY_REGEX.test(cal.coverageStartDate)) return false;
  if (!ISO_DATE_ONLY_REGEX.test(cal.coverageEndDate)) return false;
  return cal.coverageStartDate <= cal.coverageEndDate;
}

async function computeTenBusinessDayDeadline(params: {
  readonly approvalDate: string;
  readonly issuedAt: string;
  readonly jurisdiction?: string;
  readonly calendarPort: InstitutionalCalendarPort;
}): Promise<CertificateBusinessDeadlineResult> {
  const approvalMs = parseValidIsoMs(params.approvalDate, 'approvalDate');
  const issuedMs = parseValidIsoMs(params.issuedAt, 'issuedAt');
  const approvalDateLuanda = toLuandaDateString(approvalMs);
  const legalBasis = 'Lei n.º 6/15, art. 9.º (10 dias úteis em Africa/Luanda após approvalDate)';

  const calendar = await params.calendarPort.getCalendarForDate({
    approvalDateLuanda,
    jurisdiction: params.jurisdiction,
  });

  if (
    !isValidCalendar(calendar) ||
    approvalDateLuanda < calendar.coverageStartDate ||
    approvalDateLuanda > calendar.coverageEndDate
  ) {
    return {
      deadlineStatus: 'CALENDAR_UNAVAILABLE',
      dueAtIso: null,
      withinStatutoryWindow: false,
      calendarVersion: calendar?.calendarVersion ?? null,
      approvalDateLuanda,
      legalBasis,
    };
  }

  const holidaySet = new Set<string>([
    ...calendar.nationalHolidays,
    ...(calendar.localHolidays ?? []),
  ]);

  let cursor = approvalDateLuanda;
  let businessDaysCounted = 0;

  while (businessDaysCounted < BIRTH_CERT_ISSUANCE_MAX_BUSINESS_DAYS) {
    cursor = addDaysToYmd(cursor, 1);
    if (cursor > calendar.coverageEndDate) {
      return {
        deadlineStatus: 'CALENDAR_UNAVAILABLE',
        dueAtIso: null,
        withinStatutoryWindow: false,
        calendarVersion: calendar.calendarVersion,
        approvalDateLuanda,
        legalBasis,
      };
    }

    const weekday = getWeekdayFromYmd(cursor);
    const isWeekend = weekday === 0 || weekday === 6;
    const isHoliday = holidaySet.has(cursor);
    if (!isWeekend && !isHoliday) {
      businessDaysCounted += 1;
    }
  }

  const dueAtIso = endOfLuandaDayIso(cursor);
  const dueMs = Date.parse(dueAtIso);
  const withinStatutoryWindow = issuedMs >= approvalMs && issuedMs <= dueMs;

  return {
    deadlineStatus: withinStatutoryWindow ? 'WITHIN_DEADLINE' : 'DEADLINE_EXCEEDED',
    dueAtIso,
    withinStatutoryWindow,
    calendarVersion: calendar.calendarVersion,
    approvalDateLuanda,
    legalBasis,
  };
}

function verifyActsAndProjectWithTrustedKeys(params: {
  readonly acts: readonly CivilActRecord[];
  readonly crypto: CivilCryptoPort;
  readonly trustedKeysById: Readonly<Record<string, string>>;
}): ProjectedCivilState {
  for (const act of params.acts) {
    const canonicalBody = extractActCanonicalBody(act);
    const recomputedHash = params.crypto.hashCanonical(canonicalBody);
    if (recomputedHash !== act.entryHash) {
      throw new CivilDomainError(
        'INTEGRITY_HASH_MISMATCH',
        `Hash canónico divergente no ato ${act.id} (sequência ${act.sequence}).`
      );
    }

    if (act.signature.alg !== 'Ed25519') {
      throw new CivilDomainError(
        'INVALID_SIGNATURE_ALG',
        `Algoritmo de assinatura inválido no ato ${act.id}.`
      );
    }

    const signedBody = extractSignedPayloadBody(act);
    if (act.signature.payloadHashSha256 !== params.crypto.hashCanonical(signedBody)) {
      throw new CivilDomainError(
        'SIGNATURE_PAYLOAD_MISMATCH',
        `Digest assinado divergente no ato ${act.id}.`
      );
    }

    const trustedKeys = Object.values(params.trustedKeysById).filter(
      (pem) => typeof pem === 'string' && pem.trim().length > 0
    );
    const verifiedAnyKey = trustedKeys.some((pem) =>
      params.crypto.verifySignature(canonicalizeJson(signedBody), act.signature.signatureB64, pem)
    );

    if (trustedKeys.length === 0 || !verifiedAnyKey) {
      throw new CivilDomainError(
        'INVALID_ED25519_SIGNATURE',
        `Assinatura Ed25519 do ato ${act.id} não validada pelas chaves confiáveis.`
      );
    }
  }

  return projectCivilState(params.acts);
}

function assertCivilStateCompatibleWithCertificate(params: {
  readonly projected: ProjectedCivilState;
  readonly subjectUid: string;
  readonly certificateType: CertificateType;
}): void {
  const subject = params.projected.subjects[params.subjectUid];
  if (!subject) {
    throw new CivilDomainError(
      'CIVIL_SUBJECT_NOT_FOUND',
      `Sem assento registado para o sujeito ${params.subjectUid}.`
    );
  }

  switch (params.certificateType) {
    case 'BIRTH': {
      if (!subject.registeredBirth) {
        throw new CivilDomainError(
          'BIRTH_NOT_REGISTERED',
          'Certidão de nascimento exige assento de nascimento registado.'
        );
      }
      if (subject.vitalStatus === 'DECEASED') {
        throw new CivilDomainError(
          'INCOHERENT_DECEASED_FOR_BIRTH_CERT',
          'Sujeito em estado DECEASED não é compatível com certidão de nascimento simples; emitir certidão de óbito ou narrativa.'
        );
      }
      break;
    }

    case 'MARRIAGE': {
      if (subject.vitalStatus === 'DECEASED') {
        throw new CivilDomainError(
          'INCOHERENT_DECEASED_FOR_MARRIAGE_CERT',
          'Sujeito em estado DECEASED não é compatível com certidão de casamento ativo; emitir narrativa ou óbito.'
        );
      }
      const hasActiveMarriage = params.projected.marriages.some(
        (m) =>
          m.active &&
          (m.spouseAUid === params.subjectUid || m.spouseBUid === params.subjectUid)
      );
      if (subject.maritalStatus !== 'MARRIED' || !hasActiveMarriage) {
        throw new CivilDomainError(
          'INCOHERENT_MARITAL_STATE',
          `Estado civil projetado (${subject.maritalStatus}) incompatível com certidão de casamento ativo.`
        );
      }
      break;
    }

    case 'DEATH': {
      if (subject.vitalStatus !== 'DECEASED' || !subject.deathFactDate) {
        throw new CivilDomainError(
          'INCOHERENT_ALIVE_FOR_DEATH_CERT',
          'Certidão de óbito exige estado vital projetado DECEASED.'
        );
      }
      break;
    }

    case 'NARRATIVE': {
      if (!subject.registeredBirth && params.projected.actCount === 0) {
        throw new CivilDomainError(
          'NARRATIVE_EMPTY_LEDGER',
          'Certidão narrativa exige pelo menos um assento registado.'
        );
      }
      break;
    }
  }
}

function isAtomicCertificateRegistry(
  registry: CertificateRegistryPort | AtomicCertificateRegistryPort
): registry is AtomicCertificateRegistryPort {
  return (
    typeof (registry as AtomicCertificateRegistryPort).issueCertificateWithOutbox === 'function'
  );
}

export async function issueCertificate(
  cmd: IssueCertificateCommand,
  deps: IssueCertificateDeps
): Promise<IssueCertificateResult> {
  const decision = evaluateAccess({
    subject: cmd.auth.subject,
    session: cmd.auth.session,
    resource: 'ISSUANCE',
    permission: 'CREATE',
    purpose: cmd.auth.purpose,
    targetTerritory: cmd.auth.targetTerritory,
  });

  if (!decision.allowed) {
    throw new CivilDomainError(decision.policyCode, decision.reason);
  }

  if (!cmd.idempotencyKey || !cmd.idempotencyKey.trim()) {
    throw new CivilDomainError(
      'MISSING_IDEMPOTENCY_KEY',
      'Chave de idempotência obrigatória para emissão de certidão.'
    );
  }

  if (!cmd.keyId || !deps.trustedKeysById[cmd.keyId]) {
    throw new CivilDomainError(
      'UNKNOWN_SIGNING_KEY_ID',
      `keyId ${cmd.keyId} ausente de trustedKeysById.`
    );
  }

  if (!isAtomicCertificateRegistry(deps.certificateRegistry)) {
    throw new CivilDomainError(
      'ATOMIC_OUTBOX_UNSUPPORTED',
      'Adaptador CertificateRegistryPort não suporta transação atómica certidão + outbox.'
    );
  }

  const issuedAt = cmd.issuedAt ?? new Date().toISOString();
  const approvalMs = parseValidIsoMs(cmd.approvalDate, 'approvalDate');
  const issuedMs = parseValidIsoMs(issuedAt, 'issuedAt');
  if (issuedMs < approvalMs) {
    throw new CivilDomainError(
      'TEMPORAL_INCOHERENCE',
      'issuedAt não pode ser anterior a approvalDate.'
    );
  }

  const existingByIdem = deps.certificateRegistry.findByIdempotencyKey
    ? await deps.certificateRegistry.findByIdempotencyKey(cmd.idempotencyKey)
    : null;

  const acts = await deps.actRepository.listChainForSubjects([cmd.subjectUid]);
  if (acts.length === 0) {
    throw new CivilDomainError(
      'CIVIL_LEDGER_EMPTY',
      `Nenhum ato registado para o sujeito ${cmd.subjectUid}.`
    );
  }

  const projected = verifyActsAndProjectWithTrustedKeys({
    acts,
    crypto: deps.crypto,
    trustedKeysById: deps.trustedKeysById,
  });

  const lastAct = acts[acts.length - 1];
  if (
    projected.lastSequence !== lastAct.sequence ||
    projected.lastHash !== lastAct.entryHash
  ) {
    throw new CivilDomainError(
      'PROJECTION_ANCHOR_MISMATCH',
      'Projeção civil divergente do último ato verificado na cadeia.'
    );
  }

  assertCivilStateCompatibleWithCertificate({
    projected,
    subjectUid: cmd.subjectUid,
    certificateType: cmd.certificateType,
  });

  const deadline = await computeTenBusinessDayDeadline({
    approvalDate: cmd.approvalDate,
    issuedAt,
    jurisdiction: cmd.jurisdiction,
    calendarPort: deps.calendarPort,
  });

  const timeliness: StatutoryTimelinessResult = {
    withinStatutoryWindow: deadline.withinStatutoryWindow,
    feeEligibility: cmd.isExempt
      ? 'EXEMPT'
      : deadline.deadlineStatus === 'WITHIN_DEADLINE'
      ? 'WITHIN_WINDOW'
      : 'REVIEW_REQUIRED',
    legalBasis: deadline.legalBasis,
    dueAtIso: deadline.dueAtIso,
  };

  const stateHash = deps.crypto.hashCanonical(projected);

  if (existingByIdem) {
    if (
      existingByIdem.subjectUid !== cmd.subjectUid ||
      existingByIdem.certificateType !== cmd.certificateType ||
      existingByIdem.approvalDate !== cmd.approvalDate ||
      existingByIdem.asOfSequence !== lastAct.sequence
    ) {
      throw new CivilDomainError(
        'IDEMPOTENCY_CONFLICT',
        'Chave de idempotência já utilizada para parâmetros divergentes.'
      );
    }

    const qrValidUntil = new Date(
      Date.parse(existingByIdem.issuedAt) +
        (cmd.qrValidForHours ?? DEFAULT_QR_VALIDITY_HOURS) * 3600 * 1000
    ).toISOString();

    const replayCore: CertificateQrCorePayload = {
      certificateId: existingByIdem.id,
      subjectUid: existingByIdem.subjectUid,
      certificateType: existingByIdem.certificateType,
      asOfSequence: existingByIdem.asOfSequence,
      asOfEntryHash: lastAct.entryHash,
      stateHash: existingByIdem.stateHash,
      approvalDate: existingByIdem.approvalDate,
      issuedAt: existingByIdem.issuedAt,
      qrNotBefore: existingByIdem.issuedAt,
      qrValidUntil,
      issuer: cmd.issuer,
      keyId: cmd.keyId,
      purpose: cmd.auth.purpose,
    };

    return {
      record: existingByIdem,
      qrPayload: {
        ...replayCore,
        canonicalDigest: existingByIdem.signature.payloadHashSha256,
        signature: existingByIdem.signature,
      },
      deadline,
      idempotentReplay: true,
    };
  }

  const qrValidForHours = cmd.qrValidForHours ?? DEFAULT_QR_VALIDITY_HOURS;
  if (!Number.isFinite(qrValidForHours) || qrValidForHours <= 0) {
    throw new CivilDomainError('INVALID_QR_WINDOW', 'Janela operacional do QR inválida.');
  }

  const qrCore: CertificateQrCorePayload = {
    certificateId: cmd.certificateId,
    subjectUid: cmd.subjectUid,
    certificateType: cmd.certificateType,
    asOfSequence: lastAct.sequence,
    asOfEntryHash: lastAct.entryHash,
    stateHash,
    approvalDate: cmd.approvalDate,
    issuedAt,
    qrNotBefore: issuedAt,
    qrValidUntil: new Date(issuedMs + qrValidForHours * 3600 * 1000).toISOString(),
    issuer: cmd.issuer,
    keyId: cmd.keyId,
    purpose: cmd.auth.purpose,
  };

  const canonicalDigest = deps.crypto.hashCanonical(qrCore);
  const signature = deps.crypto.signPayload(qrCore);
  if (signature.alg !== 'Ed25519' || signature.payloadHashSha256 !== canonicalDigest) {
    throw new CivilDomainError(
      'SIGNING_DIGEST_MISMATCH',
      'Assinatura Ed25519 divergente do digest canónico da certidão.'
    );
  }

  const publicKeyPem = deps.trustedKeysById[cmd.keyId];
  const selfVerified = deps.crypto.verifySignature(
    canonicalizeJson(qrCore),
    signature.signatureB64,
    publicKeyPem
  );
  if (!selfVerified) {
    throw new CivilDomainError(
      'KEY_ID_PUBLIC_MISMATCH',
      `Assinatura gerada não corresponde à chave pública registada para keyId=${cmd.keyId}.`
    );
  }

  const aad = `SILA_CERT:${cmd.certificateId}:${cmd.subjectUid}:${lastAct.sequence}`;
  const encryptedPayload = deps.crypto.encryptPayload(cmd.minimizedCertificateData, aad);
  const blindIndexHashes = cmd.identifiers.map((item) =>
    deps.crypto.hashBlindIdentifier(item.value, item.namespace)
  );

  const record: CertificateIssuanceRecord = {
    id: cmd.certificateId,
    subjectUid: cmd.subjectUid,
    certificateType: cmd.certificateType,
    asOfSequence: lastAct.sequence,
    stateHash,
    encryptedPayload,
    blindIndexHashes,
    approvalDate: cmd.approvalDate,
    issuedAt,
    timeliness,
    status: 'active',
    signature,
  };

  const outboxEvent: DomainEvent = {
    id: `EVT-CERT-${cmd.certificateId}`,
    aggregateId: cmd.subjectUid,
    aggregateType: 'IDENTITY',
    eventType: 'CIVIL_CERTIFICATE_ISSUED',
    payload: {
      certificateId: cmd.certificateId,
      subjectUid: cmd.subjectUid,
      certificateType: cmd.certificateType,
      asOfSequence: lastAct.sequence,
      asOfEntryHash: lastAct.entryHash,
      stateHash,
      keyId: cmd.keyId,
      deadlineStatus: deadline.deadlineStatus,
      calendarVersion: deadline.calendarVersion,
    },
    idempotencyKey: `CIVIL_CERTIFICATE_ISSUED:${cmd.idempotencyKey}`,
    occurredAt: issuedAt,
    status: 'pending',
  };

  await deps.certificateRegistry.issueCertificateWithOutbox({
    record,
    outboxEvents: [outboxEvent],
    idempotencyKey: cmd.idempotencyKey,
  });

  return {
    record,
    qrPayload: {
      ...qrCore,
      canonicalDigest,
      signature,
    },
    deadline,
    idempotentReplay: false,
  };
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function isValidQrSchema(qr: CertificateQrPayload): boolean {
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

function evaluateSignedRevocationList(params: {
  readonly certificateId: string;
  readonly revocationList?: SignedRevocationList | null;
  readonly trustedKeysById: Readonly<Record<string, string>>;
  readonly crypto: Pick<CivilCryptoPort, 'hashCanonical' | 'verifySignature'>;
  readonly verifiedAtMs: number;
  readonly maxRevocationAgeSeconds?: number;
}): OfflineRevocationStatus {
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
    const recomputedDigest = params.crypto.hashCanonical(rlCore);
    if (
      recomputedDigest !== rl.canonicalDigest ||
      rl.signature.payloadHashSha256 !== rl.canonicalDigest
    ) {
      return 'REVOCATION_STATUS_UNKNOWN';
    }

    const sigValid = params.crypto.verifySignature(
      canonicalizeJson(rlCore),
      rl.signature.signatureB64,
      publicKeyPem
    );
    if (!sigValid) {
      return 'REVOCATION_STATUS_UNKNOWN';
    }

    const isRevoked = rl.entries.some((entry) => entry.certificateId === params.certificateId);
    return isRevoked ? 'REVOKED' : 'ACTIVE';
  } catch {
    return 'REVOCATION_STATUS_UNKNOWN';
  }
}

export function verifyCertificateOffline(
  input: OfflineCertificateVerificationInput
): OfflineCertificateVerificationResult {
  const verifiedAt = input.verifiedAt ?? new Date().toISOString();
  const verifiedAtMs = Date.parse(verifiedAt);
  const replayMitigationNote = 'QR_OPERATIONAL_WINDOW_ONLY_NO_OFFLINE_REPLAY_GUARANTEE' as const;

  if (!Number.isFinite(verifiedAtMs) || !isValidQrSchema(input.qrPayload)) {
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

  const qr = input.qrPayload;
  const revocationStatus = evaluateSignedRevocationList({
    certificateId: qr.certificateId,
    revocationList: input.revocationList,
    trustedKeysById: input.trustedKeysById,
    crypto: input.crypto,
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
  let signatureValid = false;
  try {
    const recomputedDigest = input.crypto.hashCanonical(qrCore);
    digestMatches =
      recomputedDigest === qr.canonicalDigest &&
      qr.signature.payloadHashSha256 === qr.canonicalDigest;
    if (digestMatches) {
      signatureValid = input.crypto.verifySignature(
        canonicalizeJson(qrCore),
        qr.signature.signatureB64,
        publicKeyPem
      );
    }
  } catch {
    digestMatches = false;
    signatureValid = false;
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

  return {
    cryptoStatus: 'CRYPTOGRAPHICALLY_VALID',
    revocationStatus,
    temporalCoherenceValid: true,
    qrWindowStatus: 'WITHIN_WINDOW',
    replayMitigationNote,
    reasonCode: 'VERIFIED_OFFLINE',
    verifiedAt,
  };
}
