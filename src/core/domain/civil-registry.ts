/**
 * SILA GovOS — Hexagonal Domain Core: Civil Registry (Fase 02)
 * Append-only bitemporal civil ledger + deterministic projection + statutory invariants.
 * Zero imports of Firebase, HTTP, or node:crypto.
 *
 * Statutory & Legal Baseline:
 * - Lei n.º 6/15, art. 4.º: 72h hospital/health-unit birth filing window
 * - Lei n.º 6/15, art. 9.º: 10 business days max for birth certificate issuance counted from approvalDate
 * - Código do Registo Civil, art. 237.º: 48h death declaration; 72h conditional fee review threshold
 * - Código da Família, art. 38.º: marriage legal effects retroactive to factDate
 * - Lei n.º 22/11: encrypted PII, HMAC-SHA256 blind indexes, Ed25519 signatures, SHA-256 chain, zero physical DELETE
 */

import type {
  BlindIdentifierNamespace,
  DomainEvent,
  EncryptedEnvelope,
  KeyManagementPort,
  SignedEnvelope,
} from './identity';

export const HEALTH_UNIT_BIRTH_FILING_HOURS = 72;
export const BIRTH_CERT_ISSUANCE_MAX_BUSINESS_DAYS = 10;
export const DEATH_DECLARATION_HOURS = 48;
export const DEATH_LATE_FEE_THRESHOLD_HOURS = 72;
export const MARRIAGE_RETROACTIVE_TO_FACT_DATE = true;
export const GENESIS_ACT_HASH = '0'.repeat(64);

export type CivilActType =
  | 'BIRTH'
  | 'FILIATION'
  | 'MARRIAGE'
  | 'DEATH'
  | 'ANNOTATION'
  | 'CERTIFICATE';

export type VitalStatus = 'ALIVE' | 'DECEASED';

export type MaritalStatus = 'UNREGISTERED' | 'SINGLE' | 'MARRIED' | 'WIDOWED' | 'DIVORCED';

export type FeeEligibility = 'WITHIN_WINDOW' | 'REVIEW_REQUIRED' | 'EXEMPT';

export type FiliationKind = 'MATERNAL' | 'PATERNAL' | 'ADOPTIVE' | 'RECOGNITION';

export type AnnotationKind = 'RECTIFICATION' | 'DISSOLUTION' | 'OBSERVATION';

export interface StatutoryTimelinessInput {
  readonly actType: CivilActType;
  readonly factDate: string;
  readonly recordedAt: string;
  readonly approvalDate?: string;
  readonly subjectAgeYears?: number;
  readonly isExempt?: boolean;
}

export interface StatutoryTimelinessResult {
  readonly withinStatutoryWindow: boolean;
  readonly feeEligibility: FeeEligibility;
  readonly legalBasis: string;
  readonly dueAtIso: string | null;
}

export interface CivilActCanonicalBody {
  readonly id: string;
  readonly actType: CivilActType;
  readonly subjectUid: string;
  readonly relatedSubjectUids: readonly string[];
  readonly filiationKind?: FiliationKind;
  readonly annotationKind?: AnnotationKind;
  readonly targetActId?: string;
  readonly factDate: string;
  readonly recordedAt: string;
  readonly approvalDate?: string;
  readonly timeliness: StatutoryTimelinessResult;
  readonly encryptedPayload: EncryptedEnvelope;
  readonly blindIndexHashes: readonly string[];
  readonly sequence: number;
  readonly prevHash: string;
}

export interface CivilActRecord extends CivilActCanonicalBody {
  readonly entryHash: string;
  readonly signature: SignedEnvelope;
}

export interface FiliationLink {
  readonly parentUid: string;
  readonly childUid: string;
  readonly kind: FiliationKind;
  readonly effectiveFrom: string;
  readonly actId: string;
}

export interface MarriageBond {
  readonly actId: string;
  readonly spouseAUid: string;
  readonly spouseBUid: string;
  readonly effectiveFrom: string;
  readonly recordedAt: string;
  readonly active: boolean;
  readonly dissolvedAt?: string;
  readonly dissolutionReason?: 'WIDOWHOOD' | 'DIVORCE' | 'ANNULMENT';
}

export interface SubjectCivilState {
  readonly uid: string;
  readonly registeredBirth: boolean;
  readonly vitalStatus: VitalStatus;
  readonly maritalStatus: MaritalStatus;
  readonly birthFactDate?: string;
  readonly deathFactDate?: string;
  readonly activeMarriageActId?: string;
  readonly parentUids: readonly string[];
  readonly childUids: readonly string[];
  readonly annotationActIds: readonly string[];
}

export interface ProjectedCivilState {
  readonly lastSequence: number;
  readonly lastHash: string;
  readonly actCount: number;
  readonly subjects: Readonly<Record<string, SubjectCivilState>>;
  readonly filiations: readonly FiliationLink[];
  readonly marriages: readonly MarriageBond[];
}

export interface CertificateIssuanceRecord {
  readonly id: string;
  readonly subjectUid: string;
  readonly certificateType: 'BIRTH' | 'MARRIAGE' | 'DEATH' | 'NARRATIVE';
  readonly asOfSequence: number;
  readonly stateHash: string;
  readonly encryptedPayload: EncryptedEnvelope;
  readonly blindIndexHashes: readonly string[];
  readonly approvalDate: string;
  readonly issuedAt: string;
  readonly timeliness: StatutoryTimelinessResult;
  readonly status: 'active' | 'revoked';
  readonly signature: SignedEnvelope;
}

export interface CivilCryptoPort extends KeyManagementPort {
  hashCanonical(payload: unknown): string;
  verifySignature(payload: string | Uint8Array, signatureB64: string, publicKeyPem?: string): boolean;
}

export interface CivilActRepositoryPort {
  listBySubjectUid(subjectUid: string): Promise<readonly CivilActRecord[]>;
  listChainForSubjects(subjectUids: readonly string[]): Promise<readonly CivilActRecord[]>;
  findByBlindHash(blindHash: string): Promise<readonly CivilActRecord[]>;
  appendActWithOutbox(params: {
    readonly act: CivilActRecord;
    readonly outboxEvents: readonly DomainEvent[];
    readonly expectedSequence: number;
  }): Promise<void>;
}

export interface CertificateRegistryPort {
  issueCertificate(record: CertificateIssuanceRecord): Promise<void>;
  findById(certificateId: string): Promise<CertificateIssuanceRecord | null>;
  revoke(certificateId: string, revokedAt: string, reason: string): Promise<void>;
}

export class CivilDomainError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CivilDomainError';
    this.code = code;
  }
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`).join(',')}}`;
}

export function extractActCanonicalBody(act: CivilActRecord): CivilActCanonicalBody {
  return {
    id: act.id,
    actType: act.actType,
    subjectUid: act.subjectUid,
    relatedSubjectUids: act.relatedSubjectUids,
    ...(act.filiationKind !== undefined ? { filiationKind: act.filiationKind } : {}),
    ...(act.annotationKind !== undefined ? { annotationKind: act.annotationKind } : {}),
    ...(act.targetActId !== undefined ? { targetActId: act.targetActId } : {}),
    factDate: act.factDate,
    recordedAt: act.recordedAt,
    ...(act.approvalDate !== undefined ? { approvalDate: act.approvalDate } : {}),
    timeliness: act.timeliness,
    encryptedPayload: act.encryptedPayload,
    blindIndexHashes: act.blindIndexHashes,
    sequence: act.sequence,
    prevHash: act.prevHash,
  };
}

export function extractSignedPayloadBody(act: CivilActRecord) {
  return {
    entryHash: act.entryHash,
    prevHash: act.prevHash,
    sequence: act.sequence,
    subjectUid: act.subjectUid,
    actType: act.actType,
    factDate: act.factDate,
    recordedAt: act.recordedAt,
  };
}

function parseIsoMs(iso: string, fieldName: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new CivilDomainError('INVALID_DATE', `Data ISO inválida em ${fieldName}.`);
  }
  return ms;
}

function addBusinessDaysUtc(startMs: number, businessDays: number): number {
  const cursor = new Date(startMs);
  let remaining = businessDays;
  while (remaining > 0) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      remaining -= 1;
    }
  }
  return cursor.getTime();
}

export function evaluateStatutoryTimeliness(
  input: StatutoryTimelinessInput
): StatutoryTimelinessResult {
  const factMs = parseIsoMs(input.factDate, 'factDate');
  const recordedMs = parseIsoMs(input.recordedAt, 'recordedAt');
  const elapsedHours = (recordedMs - factMs) / (1000 * 60 * 60);

  switch (input.actType) {
    case 'BIRTH': {
      const dueMs = factMs + HEALTH_UNIT_BIRTH_FILING_HOURS * 60 * 60 * 1000;
      const withinStatutoryWindow =
        elapsedHours >= 0 && elapsedHours <= HEALTH_UNIT_BIRTH_FILING_HOURS;
      const feeEligibility: FeeEligibility = input.isExempt
        ? 'EXEMPT'
        : withinStatutoryWindow
        ? 'WITHIN_WINDOW'
        : 'REVIEW_REQUIRED';

      return {
        withinStatutoryWindow,
        feeEligibility,
        legalBasis: 'Lei n.º 6/15, art. 4.º (72h unidade sanitária)',
        dueAtIso: new Date(dueMs).toISOString(),
      };
    }

    case 'CERTIFICATE': {
      if (!input.approvalDate) {
        return {
          withinStatutoryWindow: false,
          feeEligibility: input.isExempt ? 'EXEMPT' : 'REVIEW_REQUIRED',
          legalBasis: 'Lei n.º 6/15, art. 9.º (prazo iniciado exclusivamente em approvalDate)',
          dueAtIso: null,
        };
      }
      const approvalMs = parseIsoMs(input.approvalDate, 'approvalDate');
      const dueMs = addBusinessDaysUtc(approvalMs, BIRTH_CERT_ISSUANCE_MAX_BUSINESS_DAYS);
      const withinStatutoryWindow = recordedMs >= approvalMs && recordedMs <= dueMs;
      const feeEligibility: FeeEligibility = input.isExempt
        ? 'EXEMPT'
        : withinStatutoryWindow
        ? 'WITHIN_WINDOW'
        : 'REVIEW_REQUIRED';

      return {
        withinStatutoryWindow,
        feeEligibility,
        legalBasis: 'Lei n.º 6/15, art. 9.º (10 dias úteis a partir de approvalDate)',
        dueAtIso: new Date(dueMs).toISOString(),
      };
    }

    case 'DEATH': {
      const dueMs = factMs + DEATH_DECLARATION_HOURS * 60 * 60 * 1000;
      const withinStatutoryWindow = elapsedHours >= 0 && elapsedHours <= DEATH_DECLARATION_HOURS;
      let feeEligibility: FeeEligibility;

      if (input.isExempt === true) {
        feeEligibility = 'EXEMPT';
      } else if (elapsedHours >= 0 && elapsedHours <= DEATH_LATE_FEE_THRESHOLD_HOURS) {
        feeEligibility = 'WITHIN_WINDOW';
      } else if (input.subjectAgeYears !== undefined && input.subjectAgeYears < 18) {
        feeEligibility = 'EXEMPT';
      } else {
        feeEligibility = 'REVIEW_REQUIRED';
      }

      return {
        withinStatutoryWindow,
        feeEligibility,
        legalBasis:
          'Código do Registo Civil, art. 237.º (48h declaração; 72h limiar condicional)',
        dueAtIso: new Date(dueMs).toISOString(),
      };
    }

    case 'MARRIAGE': {
      const validTiming = MARRIAGE_RETROACTIVE_TO_FACT_DATE ? recordedMs >= factMs : false;
      return {
        withinStatutoryWindow: validTiming,
        feeEligibility: input.isExempt ? 'EXEMPT' : validTiming ? 'WITHIN_WINDOW' : 'REVIEW_REQUIRED',
        legalBasis: 'Código da Família, art. 38.º (efeitos retroativos a factDate)',
        dueAtIso: null,
      };
    }

    case 'FILIATION':
    case 'ANNOTATION': {
      const validTiming = recordedMs >= factMs;
      return {
        withinStatutoryWindow: validTiming,
        feeEligibility: input.isExempt ? 'EXEMPT' : validTiming ? 'WITHIN_WINDOW' : 'REVIEW_REQUIRED',
        legalBasis: 'Código do Registo Civil / Lei n.º 22/11 (conservação histórica)',
        dueAtIso: null,
      };
    }
  }
}

function getOrInitSubject(
  subjects: Record<string, SubjectCivilState>,
  uid: string
): SubjectCivilState {
  const existing = subjects[uid];
  if (existing) return existing;
  const created: SubjectCivilState = {
    uid,
    registeredBirth: false,
    vitalStatus: 'ALIVE',
    maritalStatus: 'UNREGISTERED',
    parentUids: [],
    childUids: [],
    annotationActIds: [],
  };
  subjects[uid] = created;
  return created;
}

function createsAncestorCycle(
  filiations: readonly FiliationLink[],
  parentUid: string,
  childUid: string
): boolean {
  if (parentUid === childUid) return true;
  const visited = new Set<string>();
  const queue: string[] = [parentUid];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === childUid) return true;
    if (visited.has(current)) continue;
    visited.add(current);

    for (const link of filiations) {
      if (link.childUid === current && !visited.has(link.parentUid)) {
        queue.push(link.parentUid);
      }
    }
  }
  return false;
}

export function projectCivilState(acts: readonly CivilActRecord[]): ProjectedCivilState {
  const subjects: Record<string, SubjectCivilState> = {};
  const filiations: FiliationLink[] = [];
  const marriages: MarriageBond[] = [];
  const actIds = new Set<string>();

  let expectedSeq = 1;
  let expectedPrevHash = GENESIS_ACT_HASH;

  for (const act of acts) {
    if (act.sequence !== expectedSeq) {
      throw new CivilDomainError(
        'CHAIN_SEQUENCE_MISMATCH',
        `Sequência esperada ${expectedSeq}, encontrada ${act.sequence}.`
      );
    }
    if (act.prevHash !== expectedPrevHash) {
      throw new CivilDomainError(
        'CHAIN_HASH_BROKEN',
        `Quebra na cadeia SHA-256 no ato ${act.id} (sequência ${act.sequence}).`
      );
    }
    if (actIds.has(act.id)) {
      throw new CivilDomainError('DUPLICATE_ACT_ID', `ID de ato duplicado: ${act.id}.`);
    }

    parseIsoMs(act.factDate, 'factDate');
    parseIsoMs(act.recordedAt, 'recordedAt');

    const subject = getOrInitSubject(subjects, act.subjectUid);

    if (
      subject.vitalStatus === 'DECEASED' &&
      act.actType !== 'ANNOTATION' &&
      act.actType !== 'CERTIFICATE'
    ) {
      throw new CivilDomainError(
        'DECEASED_TERMINAL_STATE',
        `Sujeito ${act.subjectUid} encontra-se em estado terminal DECEASED; apenas averbações ou certidões póstumas são permitidas.`
      );
    }

    switch (act.actType) {
      case 'BIRTH': {
        if (subject.registeredBirth) {
          throw new CivilDomainError(
            'BIRTH_ALREADY_REGISTERED',
            `Assento de nascimento já registado para ${act.subjectUid}.`
          );
        }
        subjects[act.subjectUid] = {
          ...subject,
          registeredBirth: true,
          vitalStatus: 'ALIVE',
          maritalStatus: subject.maritalStatus === 'UNREGISTERED' ? 'SINGLE' : subject.maritalStatus,
          birthFactDate: act.factDate,
        };
        break;
      }

      case 'FILIATION': {
        const parentUid = act.relatedSubjectUids[0];
        if (!parentUid) {
          throw new CivilDomainError(
            'INVALID_FILIATION',
            'Ato de filiação exige parentUid em relatedSubjectUids[0].'
          );
        }
        const parent = getOrInitSubject(subjects, parentUid);
        if (parent.vitalStatus === 'DECEASED' && !subject.registeredBirth) {
          throw new CivilDomainError(
            'FILIATION_INVALID_PARENT_STATE',
            'Progenitor falecido exige assento prévio válido para averbamento/perfilhação.'
          );
        }
        if (createsAncestorCycle(filiations, parentUid, act.subjectUid)) {
          throw new CivilDomainError(
            'FILIATION_CYCLE_DETECTED',
            `Ciclo genealógico detetado entre ${parentUid} e ${act.subjectUid}.`
          );
        }

        const kind: FiliationKind = act.filiationKind ?? 'RECOGNITION';
        filiations.push({
          parentUid,
          childUid: act.subjectUid,
          kind,
          effectiveFrom: act.factDate,
          actId: act.id,
        });

        subjects[act.subjectUid] = {
          ...subject,
          parentUids: subject.parentUids.includes(parentUid)
            ? subject.parentUids
            : [...subject.parentUids, parentUid],
        };
        subjects[parentUid] = {
          ...parent,
          childUids: parent.childUids.includes(act.subjectUid)
            ? parent.childUids
            : [...parent.childUids, act.subjectUid],
        };
        break;
      }

      case 'MARRIAGE': {
        const spouseBUid = act.relatedSubjectUids[0];
        if (!spouseBUid || spouseBUid === act.subjectUid) {
          throw new CivilDomainError(
            'INVALID_MARRIAGE_PARTIES',
            'Casamento exige dois sujeitos distintos.'
          );
        }
        const spouseB = getOrInitSubject(subjects, spouseBUid);

        if (subject.vitalStatus !== 'ALIVE' || spouseB.vitalStatus !== 'ALIVE') {
          throw new CivilDomainError(
            'MARRIAGE_REQUIRES_ALIVE',
            'Casamento exige ambos os nubentes com estado vital ALIVE.'
          );
        }
        if (subject.maritalStatus === 'MARRIED' || spouseB.maritalStatus === 'MARRIED') {
          throw new CivilDomainError(
            'MARRIAGE_ACTIVE_BOND_EXISTS',
            'Um dos nubentes já possui vínculo matrimonial ativo.'
          );
        }

        const effectiveFrom = MARRIAGE_RETROACTIVE_TO_FACT_DATE ? act.factDate : act.recordedAt;
        marriages.push({
          actId: act.id,
          spouseAUid: act.subjectUid,
          spouseBUid,
          effectiveFrom,
          recordedAt: act.recordedAt,
          active: true,
        });

        subjects[act.subjectUid] = {
          ...subject,
          maritalStatus: 'MARRIED',
          activeMarriageActId: act.id,
        };
        subjects[spouseBUid] = {
          ...spouseB,
          maritalStatus: 'MARRIED',
          activeMarriageActId: act.id,
        };
        break;
      }

      case 'DEATH': {
        subjects[act.subjectUid] = {
          ...subject,
          vitalStatus: 'DECEASED',
          deathFactDate: act.factDate,
          activeMarriageActId: undefined,
        };

        for (let i = 0; i < marriages.length; i += 1) {
          const bond = marriages[i];
          if (
            bond.active &&
            (bond.spouseAUid === act.subjectUid || bond.spouseBUid === act.subjectUid)
          ) {
            marriages[i] = {
              ...bond,
              active: false,
              dissolvedAt: act.factDate,
              dissolutionReason: 'WIDOWHOOD',
            };
            const survivingUid =
              bond.spouseAUid === act.subjectUid ? bond.spouseBUid : bond.spouseAUid;
            const survivor = getOrInitSubject(subjects, survivingUid);
            if (survivor.vitalStatus === 'ALIVE') {
              subjects[survivingUid] = {
                ...survivor,
                maritalStatus: 'WIDOWED',
                activeMarriageActId: undefined,
              };
            }
          }
        }
        break;
      }

      case 'ANNOTATION': {
        if (!act.targetActId || !actIds.has(act.targetActId)) {
          throw new CivilDomainError(
            'ANNOTATION_TARGET_NOT_FOUND',
            `Averbação exige targetActId existente na cadeia (${act.targetActId ?? 'ausente'}).`
          );
        }

        if (act.annotationKind === 'DISSOLUTION') {
          const idx = marriages.findIndex((m) => m.actId === act.targetActId && m.active);
          if (idx === -1) {
            throw new CivilDomainError(
              'DISSOLUTION_TARGET_NOT_ACTIVE',
              `Casamento ${act.targetActId} não está ativo para dissolução.`
            );
          }
          const bond = marriages[idx];
          marriages[idx] = {
            ...bond,
            active: false,
            dissolvedAt: act.factDate,
            dissolutionReason: 'DIVORCE',
          };
          const spouseA = getOrInitSubject(subjects, bond.spouseAUid);
          const spouseB = getOrInitSubject(subjects, bond.spouseBUid);
          if (spouseA.vitalStatus === 'ALIVE') {
            subjects[bond.spouseAUid] = {
              ...spouseA,
              maritalStatus: 'DIVORCED',
              activeMarriageActId: undefined,
            };
          }
          if (spouseB.vitalStatus === 'ALIVE') {
            subjects[bond.spouseBUid] = {
              ...spouseB,
              maritalStatus: 'DIVORCED',
              activeMarriageActId: undefined,
            };
          }
        }

        const updatedSubject = getOrInitSubject(subjects, act.subjectUid);
        subjects[act.subjectUid] = {
          ...updatedSubject,
          annotationActIds: [...updatedSubject.annotationActIds, act.id],
        };
        break;
      }

      case 'CERTIFICATE': {
        break;
      }
    }

    actIds.add(act.id);
    expectedSeq += 1;
    expectedPrevHash = act.entryHash;
  }

  return {
    lastSequence: acts.length > 0 ? acts[acts.length - 1].sequence : 0,
    lastHash: expectedPrevHash,
    actCount: acts.length,
    subjects,
    filiations,
    marriages,
  };
}

export type BlindNamespaceTag = BlindIdentifierNamespace;
