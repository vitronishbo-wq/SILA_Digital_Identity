import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  FileCode,
  FileUp,
  KeyRound,
  Lock,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  clearApiAuthToken,
  getApiBaseUrl,
  hasApiAuthToken,
  isApiConfigured,
  setApiAuthToken,
  silaApiClient,
  SilaApiError,
  type CivilLedgerHeadResponse,
  type CreateB2bEkycSessionResponse,
  type SignB2bContractEvidenceResponse,
} from '../../../../lib/sila-api-client';
import type {
  DigitalIdQrPayload,
  SignedIdentityRevocationList,
  VerifyDigitalIdOfflineResult,
} from '../../../../core/application/identity-credential-issuer';
import {
  buildTrustedKeysMap,
  verifyDigitalIdCredentialBrowserOffline,
} from '../../../../core/crypto/web-crypto-verifier';

const MAX_DOCUMENT_BYTES = 128 * 1024;
const PROBE_TIMEOUT_MS = 65_000;

const REDACTED_KEYS = new Set<string>([
  'token',
  'idtoken',
  'authorization',
  'bearer',
  'password',
  'secret',
  'privatekey',
  'privatekeypem',
  'nuiraw',
  'fullattributes',
  'piipayload',
  'encryptedattributes',
  'ciphertextb64',
  'ivb64',
  'authtagb64',
]);

interface ProbeResult {
  readonly executedAt: string;
  readonly httpStatus: number | null;
  readonly expectedLabel: string;
  readonly passed: boolean;
  readonly errorCode: string | null;
  readonly sanitizedJson: unknown;
  readonly blockerMessage?: string;
}

interface B2bPositiveOutcome<T> {
  readonly executedAt: string;
  readonly httpStatus: number;
  readonly errorCode: string | null;
  readonly data: T | null;
  readonly sanitizedJson: unknown;
}

interface B2bTrialsZoneProps {
  readonly tokenInMemory: string;
  readonly onTokenInMemoryChange: (nextToken: string) => void;
  readonly latestIssuedQrPayload?: DigitalIdQrPayload | null;
}

type ChainStepId =
  | 'HEAD'
  | 'BIRTH'
  | 'CERTIFICATE'
  | 'PROVISION'
  | 'ACTIVATE'
  | 'ISSUE_CREDENTIAL'
  | 'VERIFY_OFFLINE';

type ChainStepStatus = 'PENDING' | 'RUNNING' | 'OK' | 'FAILED' | 'HALTED';

interface ChainStepResult {
  readonly stepId: ChainStepId;
  readonly label: string;
  readonly status: ChainStepStatus;
  readonly httpStatus: number | null;
  readonly errorCode: string | null;
  readonly warningNotice?: string | null;
  readonly sanitizedJson: unknown;
}

const CHAIN_STEPS_TEMPLATE: ReadonlyArray<{ readonly stepId: ChainStepId; readonly label: string }> = [
  { stepId: 'HEAD', label: '5.1 HEAD (GET /api/civil/head)' },
  { stepId: 'BIRTH', label: '5.2 BIRTH (POST /api/civil/acts)' },
  { stepId: 'CERTIFICATE', label: '5.3 CERTIFICATE (POST /api/civil/certificates)' },
  { stepId: 'PROVISION', label: '5.4 PROVISION (POST /api/identity/lifecycle)' },
  { stepId: 'ACTIVATE', label: '5.5 ACTIVATE (POST /api/identity/lifecycle)' },
  { stepId: 'ISSUE_CREDENTIAL', label: '5.6 ISSUE CREDENTIAL (POST /api/credentials/issue)' },
  { stepId: 'VERIFY_OFFLINE', label: '5.7 VERIFY OFFLINE (Web Crypto)' },
];

function buildInitialChainSteps(): ChainStepResult[] {
  return CHAIN_STEPS_TEMPLATE.map((item) => ({
    stepId: item.stepId,
    label: item.label,
    status: 'PENDING',
    httpStatus: null,
    errorCode: null,
    sanitizedJson: null,
  }));
}

function makeUniqueSyntheticTag(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${stamp}-${rand}`;
}

function sanitizeJsonForDisplay(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[DEPTH_LIMIT]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonForDisplay(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeJsonForDisplay(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function makeSyntheticKey(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `${prefix}-${rand}`;
}

async function runRawHttpProbe(params: {
  readonly path: string;
  readonly method: 'GET' | 'POST';
  readonly body?: unknown;
  readonly bearerToken?: string;
}): Promise<{
  readonly httpStatus: number | null;
  readonly errorCode: string | null;
  readonly sanitizedJson: unknown;
}> {
  const baseUrl = getApiBaseUrl();
  if (!baseUrl) {
    return {
      httpStatus: null,
      errorCode: 'API_BASE_URL_NOT_CONFIGURED',
      sanitizedJson: {
        error: 'CLIENT_BLOCKED',
        code: 'API_BASE_URL_NOT_CONFIGURED',
      },
    };
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (params.method === 'POST') {
    headers['Content-Type'] = 'application/json';
  }
  if (params.bearerToken) {
    headers.Authorization = `Bearer ${params.bearerToken}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  try {
    const response = await fetch(`${baseUrl}${params.path}`, {
      method: params.method,
      headers,
      ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsed: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { rawNonJsonStatus: response.status };
      }
    }

    const parsedObj =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const errorCode =
      !response.ok && parsedObj && typeof parsedObj.code === 'string'
        ? parsedObj.code
        : !response.ok
        ? `HTTP_${response.status}`
        : null;

    return {
      httpStatus: response.status,
      errorCode,
      sanitizedJson: sanitizeJsonForDisplay(parsed),
    };
  } catch (err) {
    const isAbort = err instanceof DOMException && err.name === 'AbortError';
    const code = isAbort ? 'API_TIMEOUT' : 'NETWORK_ERROR';
    return {
      httpStatus: 0,
      errorCode: code,
      sanitizedJson: {
        error: 'NETWORK_FAILURE',
        code,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export const B2bTrialsZone: React.FC<B2bTrialsZoneProps> = ({
  tokenInMemory,
  onTokenInMemoryChange,
  latestIssuedQrPayload,
}) => {
  const apiConfigured = isApiConfigured();
  const tokenPresent = tokenInMemory.trim().length > 0 || hasApiAuthToken();

  // Estados dos 3 ensaios HTTP diretos
  const [healthProbe, setHealthProbe] = useState<ProbeResult | null>(null);
  const [noAuthProbe, setNoAuthProbe] = useState<ProbeResult | null>(null);
  const [forgedCtxProbe, setForgedCtxProbe] = useState<ProbeResult | null>(null);
  const [runningProbe, setRunningProbe] = useState<'HEALTH' | 'NO_AUTH' | 'FORGED' | null>(null);

  // Estado do formulário compacto positivo B2B (dados 100% sintéticos TEST-SILA-2026-*)
  const [consentId, setConsentId] = useState('TEST-SILA-2026-CONSENT-001');
  const [subjectUid, setSubjectUid] = useState('TEST-SILA-2026-CITIZEN-001');
  const [purpose, setPurpose] = useState('MICROCREDITO_ENSAIO');
  const [targetTerritory, setTargetTerritory] = useState('');
  const [sessionIdempotencyKey, setSessionIdempotencyKey] = useState('TEST-SILA-2026-IDEM-SESS-001');
  const [qrPayloadText, setQrPayloadText] = useState('');

  const [receiptSessionId, setReceiptSessionId] = useState('');
  const [receiptIdempotencyKey, setReceiptIdempotencyKey] = useState('TEST-SILA-2026-IDEM-RCPT-001');
  const [docSourceMode, setDocSourceMode] = useState<'TEXT' | 'FILE'>('TEXT');
  const [syntheticDocText, setSyntheticDocText] = useState(
    'CONTRATO SINTETICO MICROCREDITO SILA B2B — TEST-SILA-2026-DOC-001 (SEM PII REAL)'
  );
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [uploadedFileBytes, setUploadedFileBytes] = useState<Uint8Array | null>(null);
  const [docEncodeError, setDocEncodeError] = useState<string | null>(null);

  const [isSubmittingSession, setIsSubmittingSession] = useState(false);
  const [isSubmittingReceipt, setIsSubmittingReceipt] = useState(false);
  const [formBlocker, setFormBlocker] = useState<string | null>(null);

  const [sessionOutcome, setSessionOutcome] =
    useState<B2bPositiveOutcome<CreateB2bEkycSessionResponse> | null>(null);
  const [receiptOutcome, setReceiptOutcome] =
    useState<B2bPositiveOutcome<SignB2bContractEvidenceResponse> | null>(null);

  // Estado da Cadeia E2E (Zona 10_ENSAIOS_B2B)
  const [chainBirthTiming, setChainBirthTiming] = useState<'WITHIN_72H' | 'OVER_72H_REVIEW'>(
    'WITHIN_72H'
  );
  const [chainPurpose, setChainPurpose] = useState('ENSAIO_E2E_REGISTO_CIVIL_CREDENCIAL');
  const [chainTerritory, setChainTerritory] = useState('');
  const [chainSubjectAgeYears, setChainSubjectAgeYears] = useState(28);
  const [trustedPublicKeyPem, setTrustedPublicKeyPem] = useState('');
  const [revocationListJson, setRevocationListJson] = useState('');
  const [isRunningChain, setIsRunningChain] = useState(false);
  const [chainRunTag, setChainRunTag] = useState<string | null>(null);
  const [chainBlocker, setChainBlocker] = useState<string | null>(null);
  const [chainReviewWarning, setChainReviewWarning] = useState<string | null>(null);
  const [chainSteps, setChainSteps] = useState<ChainStepResult[]>(() => buildInitialChainSteps());
  const [chainOfflineResult, setChainOfflineResult] = useState<VerifyDigitalIdOfflineResult | null>(
    null
  );

  const documentPrepared = useMemo<{
    readonly ok: boolean;
    readonly byteLength: number;
    readonly base64: string | null;
    readonly error: string | null;
  }>(() => {
    if (docSourceMode === 'FILE') {
      if (!uploadedFileBytes) {
        return {
          ok: false,
          byteLength: 0,
          base64: null,
          error: 'Selecione um ficheiro sintético (< 128 KB).',
        };
      }
      if (uploadedFileBytes.byteLength === 0 || uploadedFileBytes.byteLength > MAX_DOCUMENT_BYTES) {
        return {
          ok: false,
          byteLength: uploadedFileBytes.byteLength,
          base64: null,
          error: `Documento excede o limite estrito de 128 KB (${uploadedFileBytes.byteLength} bytes).`,
        };
      }
      return {
        ok: true,
        byteLength: uploadedFileBytes.byteLength,
        base64: uint8ArrayToBase64(uploadedFileBytes),
        error: null,
      };
    }

    const encoded = new TextEncoder().encode(syntheticDocText);
    if (encoded.byteLength === 0) {
      return {
        ok: false,
        byteLength: 0,
        base64: null,
        error: 'Conteúdo documental sintético obrigatório.',
      };
    }
    if (encoded.byteLength > MAX_DOCUMENT_BYTES) {
      return {
        ok: false,
        byteLength: encoded.byteLength,
        base64: null,
        error: `Documento excede o limite estrito de 128 KB (${encoded.byteLength} bytes).`,
      };
    }
    return {
      ok: true,
      byteLength: encoded.byteLength,
      base64: uint8ArrayToBase64(encoded),
      error: null,
    };
  }, [docSourceMode, syntheticDocText, uploadedFileBytes]);

  const handleFilePick = async (event: React.ChangeEvent<HTMLInputElement>) => {
    setDocEncodeError(null);
    const file = event.target.files?.[0];
    if (!file) {
      setUploadedFileName(null);
      setUploadedFileBytes(null);
      return;
    }
    if (file.size === 0 || file.size > MAX_DOCUMENT_BYTES) {
      setUploadedFileName(file.name);
      setUploadedFileBytes(null);
      setDocEncodeError(`Ficheiro rejeitado antes de Base64: ${file.size} bytes (máximo 128 KB).`);
      return;
    }
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_DOCUMENT_BYTES) {
      setUploadedFileName(file.name);
      setUploadedFileBytes(null);
      setDocEncodeError(`Ficheiro rejeitado: ${bytes.byteLength} bytes (máximo 128 KB).`);
      return;
    }
    setUploadedFileName(file.name);
    setUploadedFileBytes(bytes);
  };

  // Ensaio 1: GET /api/health
  const handleRunHealthProbe = async () => {
    if (!apiConfigured) {
      setHealthProbe({
        executedAt: new Date().toISOString(),
        httpStatus: null,
        expectedLabel: 'HTTP 200',
        passed: false,
        errorCode: 'API_BASE_URL_NOT_CONFIGURED',
        sanitizedJson: { error: 'CLIENT_BLOCKED', code: 'API_BASE_URL_NOT_CONFIGURED' },
        blockerMessage: 'VITE_API_BASE_URL não configurado no cliente.',
      });
      return;
    }

    setRunningProbe('HEALTH');
    try {
      const res = await runRawHttpProbe({ path: '/api/health', method: 'GET' });
      setHealthProbe({
        executedAt: new Date().toISOString(),
        httpStatus: res.httpStatus,
        expectedLabel: 'HTTP 200',
        passed: res.httpStatus === 200,
        errorCode: res.errorCode,
        sanitizedJson: res.sanitizedJson,
      });
    } finally {
      setRunningProbe(null);
    }
  };

  // Ensaio 2: POST /api/b2b/ekyc/sessions omitindo explicitamente Authorization
  const handleRunNoAuthProbe = async () => {
    if (!apiConfigured) {
      setNoAuthProbe({
        executedAt: new Date().toISOString(),
        httpStatus: null,
        expectedLabel: 'HTTP 401 • MISSING_TOKEN',
        passed: false,
        errorCode: 'API_BASE_URL_NOT_CONFIGURED',
        sanitizedJson: { error: 'CLIENT_BLOCKED', code: 'API_BASE_URL_NOT_CONFIGURED' },
        blockerMessage: 'VITE_API_BASE_URL não configurado no cliente.',
      });
      return;
    }

    setRunningProbe('NO_AUTH');
    try {
      // Omite explicitamente Authorization mantendo intacto o token em memória
      const res = await runRawHttpProbe({
        path: '/api/b2b/ekyc/sessions',
        method: 'POST',
        body: { purpose: 'MICROCREDITO_ENSAIO' },
      });
      setNoAuthProbe({
        executedAt: new Date().toISOString(),
        httpStatus: res.httpStatus,
        expectedLabel: 'HTTP 401 • MISSING_TOKEN',
        passed: res.httpStatus === 401 && res.errorCode === 'MISSING_TOKEN',
        errorCode: res.errorCode,
        sanitizedJson: res.sanitizedJson,
      });
    } finally {
      setRunningProbe(null);
    }
  };

  // Ensaio 3: POST /api/b2b/ekyc/sessions com token em memória e contexto forjado
  const handleRunForgedContextProbe = async () => {
    if (!apiConfigured) {
      setForgedCtxProbe({
        executedAt: new Date().toISOString(),
        httpStatus: null,
        expectedLabel: 'HTTP 403',
        passed: false,
        errorCode: 'API_BASE_URL_NOT_CONFIGURED',
        sanitizedJson: { error: 'CLIENT_BLOCKED', code: 'API_BASE_URL_NOT_CONFIGURED' },
        blockerMessage: 'VITE_API_BASE_URL não configurado no cliente.',
      });
      return;
    }

    const token = tokenInMemory.trim();
    if (!token) {
      setForgedCtxProbe({
        executedAt: new Date().toISOString(),
        httpStatus: null,
        expectedLabel: 'HTTP 403',
        passed: false,
        errorCode: 'MISSING_CLIENT_BEARER_TOKEN',
        sanitizedJson: { error: 'CLIENT_BLOCKED', code: 'MISSING_CLIENT_BEARER_TOKEN' },
        blockerMessage: 'Token Firebase Bearer ausente na memória React.',
      });
      return;
    }

    setRunningProbe('FORGED');
    try {
      const res = await runRawHttpProbe({
        path: '/api/b2b/ekyc/sessions',
        method: 'POST',
        bearerToken: token,
        body: {
          relyingPartyOrgId: 'ORG-FORJADA',
          targetTerritory: 'AO-HUA',
          purpose: 'MICROCREDITO_ENSAIO',
          consentId: 'TEST-SILA-2026-CONSENT-001',
          requestedClaims: ['nui_hash'],
        },
      });
      setForgedCtxProbe({
        executedAt: new Date().toISOString(),
        httpStatus: res.httpStatus,
        expectedLabel: 'HTTP 403',
        passed: res.httpStatus === 403,
        errorCode: res.errorCode,
        sanitizedJson: res.sanitizedJson,
      });
    } finally {
      setRunningProbe(null);
    }
  };

  const syncTokenToApiClient = (): boolean => {
    const trimmed = tokenInMemory.trim();
    if (trimmed) {
      setApiAuthToken(trimmed);
      return true;
    }
    return hasApiAuthToken();
  };

  const parseQrJsonStrict = (raw: string): DigitalIdQrPayload | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.credentialId !== 'string' ||
      typeof parsed.nuiHash !== 'string' ||
      typeof parsed.keyId !== 'string'
    ) {
      throw new Error('INVALID_QR_PAYLOAD_JSON');
    }
    return parsed as unknown as DigitalIdQrPayload;
  };

  // Ensaio 4A: Sessão B2B positiva (reutilizando silaApiClient.createB2bEkycSession)
  const handleCreatePositiveSession = async () => {
    setFormBlocker(null);

    if (!apiConfigured) {
      setFormBlocker('Bloqueio: VITE_API_BASE_URL não configurado no ambiente do cliente.');
      return;
    }
    if (!syncTokenToApiClient()) {
      setFormBlocker('Bloqueio: Introduza o token Firebase Bearer em memória React.');
      return;
    }
    if (!consentId.trim()) {
      setFormBlocker('Bloqueio: consentId sintético obrigatório (ex.: TEST-SILA-2026-CONSENT-001).');
      return;
    }
    if (!subjectUid.trim()) {
      setFormBlocker('Bloqueio: subjectUid sintético obrigatório (TEST-SILA-2026-CITIZEN-001).');
      return;
    }

    let parsedQr: DigitalIdQrPayload | null = null;
    try {
      parsedQr = parseQrJsonStrict(qrPayloadText);
    } catch {
      setFormBlocker('Bloqueio: qrPayload JSON Ed25519 inválido.');
      return;
    }
    if (!parsedQr) {
      setFormBlocker('Bloqueio: qrPayload JSON Ed25519 obrigatório para criar sessão e-KYC.');
      return;
    }

    setIsSubmittingSession(true);
    try {
      const res = await silaApiClient.createB2bEkycSession({
        idempotencyKey: sessionIdempotencyKey.trim(),
        subjectUid: subjectUid.trim(),
        consentId: consentId.trim(),
        purpose: purpose.trim(),
        ...(targetTerritory.trim() ? { targetTerritory: targetTerritory.trim() } : {}),
        requestedClaims: ['nui_hash'],
        qrPayload: parsedQr,
      });

      const realStatus = res.idempotentReplay ? 200 : 201;
      setReceiptSessionId(res.session.sessionId);
      setSessionOutcome({
        executedAt: new Date().toISOString(),
        httpStatus: realStatus,
        errorCode: null,
        data: res,
        sanitizedJson: sanitizeJsonForDisplay(res),
      });
    } catch (err) {
      const status = err instanceof SilaApiError ? err.status : 0;
      const code = err instanceof SilaApiError ? err.code : 'UNKNOWN_CLIENT_ERROR';
      setSessionOutcome({
        executedAt: new Date().toISOString(),
        httpStatus: status,
        errorCode: code,
        data: null,
        sanitizedJson: sanitizeJsonForDisplay({
          error: 'API_ERROR',
          status,
          code,
        }),
      });
    } finally {
      setIsSubmittingSession(false);
    }
  };

  // Ensaio 4B: Recibo de Evidência Contratual B2B (reutilizando silaApiClient.signB2bContractEvidence)
  const handleSignContractEvidence = async () => {
    setFormBlocker(null);

    if (!apiConfigured) {
      setFormBlocker('Bloqueio: VITE_API_BASE_URL não configurado no ambiente do cliente.');
      return;
    }
    if (!syncTokenToApiClient()) {
      setFormBlocker('Bloqueio: Introduza o token Firebase Bearer em memória React.');
      return;
    }
    if (!consentId.trim()) {
      setFormBlocker('Bloqueio: consentId sintético obrigatório.');
      return;
    }
    if (!receiptSessionId.trim()) {
      setFormBlocker('Bloqueio: sessionId obrigatório (crie primeiro a sessão e-KYC acima ou informe um sessionId válido).');
      return;
    }
    if (!documentPrepared.ok || !documentPrepared.base64) {
      setFormBlocker(`Bloqueio: ${documentPrepared.error ?? 'Documento sintético inválido.'}`);
      return;
    }

    let optionalQr: DigitalIdQrPayload | undefined;
    if (qrPayloadText.trim()) {
      try {
        optionalQr = parseQrJsonStrict(qrPayloadText) ?? undefined;
      } catch {
        setFormBlocker('Bloqueio: qrPayload JSON inválido.');
        return;
      }
    }

    setIsSubmittingReceipt(true);
    try {
      const res = await silaApiClient.signB2bContractEvidence({
        idempotencyKey: receiptIdempotencyKey.trim(),
        sessionId: receiptSessionId.trim(),
        subjectUid: subjectUid.trim(),
        consentId: consentId.trim(),
        purpose: purpose.trim(),
        ...(targetTerritory.trim() ? { targetTerritory: targetTerritory.trim() } : {}),
        documentBase64: documentPrepared.base64,
        ...(optionalQr ? { qrPayload: optionalQr } : {}),
      });

      const realStatus = res.idempotentReplay ? 200 : 201;
      setReceiptOutcome({
        executedAt: new Date().toISOString(),
        httpStatus: realStatus,
        errorCode: null,
        data: res,
        sanitizedJson: sanitizeJsonForDisplay(res),
      });
    } catch (err) {
      const status = err instanceof SilaApiError ? err.status : 0;
      const code = err instanceof SilaApiError ? err.code : 'UNKNOWN_CLIENT_ERROR';
      setReceiptOutcome({
        executedAt: new Date().toISOString(),
        httpStatus: status,
        errorCode: code,
        data: null,
        sanitizedJson: sanitizeJsonForDisplay({
          error: 'API_ERROR',
          status,
          code,
        }),
      });
    } finally {
      setIsSubmittingReceipt(false);
    }
  };

  // Ensaio 5: Cadeia E2E (HEAD -> BIRTH -> CERTIFICATE -> PROVISION -> ACTIVATE -> ISSUE CREDENTIAL -> VERIFY OFFLINE)
  const updateChainStep = (
    stepId: ChainStepId,
    patch: Partial<Omit<ChainStepResult, 'stepId' | 'label'>>
  ) => {
    setChainSteps((prev) =>
      prev.map((step) => (step.stepId === stepId ? { ...step, ...patch } : step))
    );
  };

  const haltRemainingChainSteps = (afterStepId: ChainStepId) => {
    setChainSteps((prev) => {
      let seenTarget = false;
      return prev.map((step) => {
        if (step.stepId === afterStepId) {
          seenTarget = true;
          return step;
        }
        if (seenTarget && step.status === 'PENDING') {
          return {
            ...step,
            status: 'HALTED',
            errorCode: 'CHAIN_HALTED_PREVIOUS_ERROR',
          };
        }
        return step;
      });
    });
  };

  const handleRunE2eChain = async () => {
    setChainBlocker(null);
    setChainReviewWarning(null);
    setChainOfflineResult(null);

    if (!apiConfigured) {
      setChainBlocker('Bloqueio: VITE_API_BASE_URL não configurado no ambiente do cliente.');
      return;
    }
    if (!syncTokenToApiClient()) {
      setChainBlocker('Bloqueio: Introduza o token Firebase Bearer em memória React.');
      return;
    }
    const cleanPurpose = chainPurpose.trim();
    if (cleanPurpose.length < 3) {
      setChainBlocker('Bloqueio: purpose institucional obrigatório (>= 3 caracteres).');
      return;
    }
    if (/BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY/i.test(trustedPublicKeyPem)) {
      setChainBlocker(
        'Bloqueio de segurança (PRIVATE_KEY_FORBIDDEN_IN_BROWSER): nunca cole chave privada no navegador; forneça apenas chave pública SPKI PEM.'
      );
      return;
    }

    let parsedRevocationList: SignedIdentityRevocationList | null = null;
    if (revocationListJson.trim()) {
      try {
        const rawRl = JSON.parse(revocationListJson.trim()) as unknown;
        if (!rawRl || typeof rawRl !== 'object' || Array.isArray(rawRl)) {
          setChainBlocker('Bloqueio: Lista de revogação assinada JSON inválida.');
          return;
        }
        parsedRevocationList = rawRl as SignedIdentityRevocationList;
      } catch {
        setChainBlocker('Bloqueio: JSON da lista de revogação assinada malformado.');
        return;
      }
    }

    const runTag = makeUniqueSyntheticTag();
    const synthSubjectUid = `TEST-SILA-2026-CITIZEN-${runTag}`;
    const synthNuiRaw = `TEST-SILA-2026-NUI-${runTag}`;
    const synthActId = `TEST-SILA-2026-ACT-${runTag}`;
    const synthCertId = `TEST-SILA-2026-CERT-${runTag}`;
    const synthCertIdem = `TEST-SILA-2026-IDEM-CERT-${runTag}`;
    const synthProvEvtId = `TEST-SILA-2026-IDEVT-PROV-${runTag}`;
    const synthProvIdem = `TEST-SILA-2026-IDEM-PROV-${runTag}`;
    const synthActvEvtId = `TEST-SILA-2026-IDEVT-ACTV-${runTag}`;
    const synthActvIdem = `TEST-SILA-2026-IDEM-ACTV-${runTag}`;
    const synthCredId = `TEST-SILA-2026-CRED-${runTag}`;
    const synthCredIdem = `TEST-SILA-2026-IDEM-CRED-${runTag}`;
    const cleanTerritory = chainTerritory.trim() || undefined;

    setChainRunTag(runTag);
    setChainSteps(buildInitialChainSteps());
    setIsRunningChain(true);

    let currentStep: ChainStepId = 'HEAD';
    try {
      // 5.1 HEAD
      currentStep = 'HEAD';
      updateChainStep('HEAD', { status: 'RUNNING' });
      const head: CivilLedgerHeadResponse = await silaApiClient.getCivilLedgerHead({
        purpose: cleanPurpose,
        ...(cleanTerritory ? { targetTerritory: cleanTerritory } : {}),
      });
      if (typeof head.lastSequence !== 'number' || !Number.isInteger(head.lastSequence) || head.lastSequence < 0) {
        throw new SilaApiError({
          status: 502,
          code: 'INVALID_CIVIL_HEAD_RESPONSE',
          message: 'Resposta inválida de GET /api/civil/head.',
        });
      }
      updateChainStep('HEAD', {
        status: 'OK',
        httpStatus: 200,
        errorCode: null,
        sanitizedJson: sanitizeJsonForDisplay(head),
      });

      // 5.2 BIRTH (consome head.lastSequence; isExempt: false)
      currentStep = 'BIRTH';
      updateChainStep('BIRTH', { status: 'RUNNING' });
      const hoursAgo = chainBirthTiming === 'OVER_72H_REVIEW' ? 96 : 24;
      const factDateIso = new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString();
      const birthRes = await silaApiClient.submitCivilAct({
        actId: synthActId,
        actType: 'BIRTH',
        subjectUid: synthSubjectUid,
        factDate: factDateIso,
        isExempt: false,
        expectedSequence: head.lastSequence,
        purpose: cleanPurpose,
        ...(cleanTerritory ? { targetTerritory: cleanTerritory } : {}),
        identifiers: [{ namespace: 'BI', value: synthNuiRaw }],
        piiPayload: {
          syntheticRun: runTag,
          provinceCode: 'AO-LUA',
          facilityType: 'UNIDADE_SANITARIA_ENSAIO',
        },
      });

      const birthAct = birthRes.act as Record<string, unknown> | undefined;
      const birthTimeliness = birthRes.timeliness as Record<string, unknown> | undefined;
      const birthSubjectOut = typeof birthAct?.subjectUid === 'string' ? birthAct.subjectUid : null;
      const birthActIdOut = typeof birthAct?.id === 'string' ? birthAct.id : null;
      const birthSeqOut = typeof birthAct?.sequence === 'number' ? birthAct.sequence : null;
      const birthEntryHashOut = typeof birthAct?.entryHash === 'string' ? birthAct.entryHash : null;
      const birthRecordedAtOut =
        typeof birthAct?.recordedAt === 'string' ? birthAct.recordedAt : null;
      const feeEligibility =
        typeof birthTimeliness?.feeEligibility === 'string'
          ? birthTimeliness.feeEligibility
          : null;

      if (
        !birthSubjectOut ||
        !birthActIdOut ||
        birthSeqOut === null ||
        !birthEntryHashOut ||
        !birthRecordedAtOut
      ) {
        throw new SilaApiError({
          status: 502,
          code: 'INVALID_BIRTH_RESPONSE',
          message: 'Resposta de BIRTH incompleta para encadeamento.',
        });
      }

      const reviewNotice =
        feeEligibility === 'REVIEW_REQUIRED'
          ? 'REVIEW_REQUIRED (NÃO APROVADO — REVISÃO OBRIGATÓRIA LEI N.º 6/15 ART. 4.º; SEM AUTORIZAÇÃO AUTOMÁTICA)'
          : null;
      if (reviewNotice) {
        setChainReviewWarning(reviewNotice);
      }

      updateChainStep('BIRTH', {
        status: 'OK',
        httpStatus: 201,
        errorCode: null,
        warningNotice: reviewNotice,
        sanitizedJson: sanitizeJsonForDisplay(birthRes),
      });

      // 5.3 CERTIFICATE (consome subjectUid, recordedAt -> approvalDate, sequence, actId; isExempt: false; SEM fullName)
      currentStep = 'CERTIFICATE';
      updateChainStep('CERTIFICATE', { status: 'RUNNING' });
      const certRes = await silaApiClient.issueCertificate({
        certificateId: synthCertId,
        idempotencyKey: synthCertIdem,
        subjectUid: birthSubjectOut,
        certificateType: 'BIRTH',
        approvalDate: birthRecordedAtOut,
        isExempt: false,
        purpose: cleanPurpose,
        ...(cleanTerritory ? { targetTerritory: cleanTerritory } : {}),
        identifiers: [{ namespace: 'BI', value: synthNuiRaw }],
        minimizedCertificateData: {
          actRef: birthActIdOut,
          civilSequence: birthSeqOut,
          provinceCode: 'AO-LUA',
          issuanceChannel: 'STAGING_E2E_TRIAL',
          synthetic: true,
        },
      });
      const certStatus = certRes.idempotentReplay === true ? 200 : 201;
      updateChainStep('CERTIFICATE', {
        status: 'OK',
        httpStatus: certStatus,
        errorCode: null,
        sanitizedJson: sanitizeJsonForDisplay(certRes),
      });

      // 5.4 PROVISION (consome birthSubjectOut)
      currentStep = 'PROVISION';
      updateChainStep('PROVISION', { status: 'RUNNING' });
      const provRes = await silaApiClient.executeIdentityLifecycle({
        action: 'PROVISION',
        eventId: synthProvEvtId,
        idempotencyKey: synthProvIdem,
        citizenUid: birthSubjectOut,
        nuiRaw: synthNuiRaw,
        loaLevel: 2,
        purpose: cleanPurpose,
        ...(cleanTerritory ? { targetTerritory: cleanTerritory } : {}),
        piiPayload: {
          syntheticRun: runTag,
          provinceCode: 'AO-LUA',
        },
      });
      const provState = provRes.state as Record<string, unknown> | undefined;
      const provLastSeq =
        typeof provState?.lastSequence === 'number' ? provState.lastSequence : null;
      if (provLastSeq === null || !Number.isInteger(provLastSeq) || provLastSeq < 1) {
        throw new SilaApiError({
          status: 502,
          code: 'INVALID_PROVISION_STATE',
          message: 'lastSequence ausente após PROVISION.',
        });
      }
      updateChainStep('PROVISION', {
        status: 'OK',
        httpStatus: provRes.idempotentReplay === true ? 200 : 201,
        errorCode: null,
        sanitizedJson: sanitizeJsonForDisplay(provRes),
      });

      // 5.5 ACTIVATE (consome birthSubjectOut e provState.lastSequence)
      currentStep = 'ACTIVATE';
      updateChainStep('ACTIVATE', { status: 'RUNNING' });
      const actvRes = await silaApiClient.executeIdentityLifecycle({
        action: 'ACTIVATE',
        eventId: synthActvEvtId,
        idempotencyKey: synthActvIdem,
        citizenUid: birthSubjectOut,
        subjectAgeYears: chainSubjectAgeYears,
        loaLevel: 3,
        expectedSequence: provLastSeq,
        purpose: cleanPurpose,
        ...(cleanTerritory ? { targetTerritory: cleanTerritory } : {}),
        piiPayload: {
          syntheticRun: runTag,
          loaVerified: true,
        },
      });
      const actvState = actvRes.state as Record<string, unknown> | undefined;
      if (actvState?.status !== 'ACTIVE') {
        throw new SilaApiError({
          status: 422,
          code: 'IDENTITY_NOT_ACTIVE_AFTER_ACTIVATE',
          message: 'Estado da identidade após ACTIVATE não é ACTIVE.',
        });
      }
      updateChainStep('ACTIVATE', {
        status: 'OK',
        httpStatus: actvRes.idempotentReplay === true ? 200 : 201,
        errorCode: null,
        sanitizedJson: sanitizeJsonForDisplay(actvRes),
      });

      // 5.6 ISSUE CREDENTIAL (consome birthSubjectOut, birthSeqOut, birthEntryHashOut)
      currentStep = 'ISSUE_CREDENTIAL';
      updateChainStep('ISSUE_CREDENTIAL', { status: 'RUNNING' });
      const credRes = await silaApiClient.issueDigitalCredential({
        credentialId: synthCredId,
        idempotencyKey: synthCredIdem,
        citizenUid: birthSubjectOut,
        subjectAgeYears: chainSubjectAgeYears,
        purpose: cleanPurpose,
        ...(cleanTerritory ? { targetTerritory: cleanTerritory } : {}),
        fullAttributes: {
          syntheticRun: runTag,
          birthActSequence: birthSeqOut,
          birthActEntryHash: birthEntryHashOut,
          provinceCode: 'AO-LUA',
        },
      });
      updateChainStep('ISSUE_CREDENTIAL', {
        status: 'OK',
        httpStatus: credRes.idempotentReplay ? 200 : 201,
        errorCode: null,
        sanitizedJson: sanitizeJsonForDisplay(credRes),
      });

      // 5.7 VERIFY OFFLINE (Web Crypto Ed25519 exclusivamente com trustedKeysById e CRL em memória)
      currentStep = 'VERIFY_OFFLINE';
      updateChainStep('VERIFY_OFFLINE', { status: 'RUNNING' });
      const trustedKeysById = buildTrustedKeysMap({
        defaultKeyId: credRes.qrPayload.keyId,
        defaultPublicKeyPem: trustedPublicKeyPem.trim() || undefined,
      });

      const offlineRes = await verifyDigitalIdCredentialBrowserOffline({
        qrPayload: credRes.qrPayload,
        trustedKeysById,
        revocationList: parsedRevocationList,
      });
      setChainOfflineResult(offlineRes);

      const offlineStatusOk = offlineRes.cryptoStatus === 'CRYPTOGRAPHICALLY_VALID';
      updateChainStep('VERIFY_OFFLINE', {
        status: offlineStatusOk ? 'OK' : 'FAILED',
        httpStatus: null,
        errorCode: offlineStatusOk ? null : offlineRes.reasonCode,
        warningNotice:
          offlineRes.revocationStatus === 'REVOCATION_STATUS_UNKNOWN'
            ? 'REVOCATION_STATUS_UNKNOWN (INCONCLUSIVO SEM LISTA ASSINADA FRESCA — NÃO PROMOVIDO A ACTIVE)'
            : null,
        sanitizedJson: sanitizeJsonForDisplay(offlineRes),
      });
    } catch (err) {
      const httpStatus = err instanceof SilaApiError ? err.status : 0;
      const errorCode = err instanceof SilaApiError ? err.code : 'UNKNOWN_CHAIN_ERROR';
      updateChainStep(currentStep, {
        status: 'FAILED',
        httpStatus,
        errorCode,
        sanitizedJson: sanitizeJsonForDisplay({
          error: 'CHAIN_STEP_FAILED',
          step: currentStep,
          httpStatus,
          code: errorCode,
        }),
      });
      haltRemainingChainSteps(currentStep);
    } finally {
      setIsRunningChain(false);
    }
  };

  return (
    <div className="bg-[#0b0d11] border border-neutral-800 rounded-xl p-3 space-y-3 font-mono text-[9px]">
      {/* Cabeçalho e Estado de Pré-requisitos */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-2 border-b border-neutral-800 pb-2">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-3.5 h-3.5 text-cyan-400" />
            <span className="text-neutral-200 font-bold text-[9.5px]">
              PAINEL DE ENSAIOS B2B • e-KYC & EVIDÊNCIA CONTRATUAL (DADOS SINTÉTICOS TEST-SILA-2026-*)
            </span>
          </div>
          <div className="text-neutral-500 text-[7.5px] mt-0.5">
            Lei n.º 22/11 • Token exclusivamente em memória React • Zero persistência localStorage/sessionStorage
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`px-2 py-0.5 rounded border text-[7.5px] font-bold ${
              apiConfigured
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
            }`}
          >
            {apiConfigured ? 'API STAGING CONFIGURADA' : 'BLOQUEIO: VITE_API_BASE_URL AUSENTE'}
          </span>
          <span
            className={`px-2 py-0.5 rounded border text-[7.5px] font-bold ${
              tokenPresent
                ? 'bg-cyan-500/10 border-cyan-500/30 text-cyan-300'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
            }`}
          >
            {tokenPresent ? 'TOKEN EM MEMÓRIA: ATIVO' : 'TOKEN EM MEMÓRIA: AUSENTE'}
          </span>
        </div>
      </div>

      {!apiConfigured && (
        <div className="p-2.5 rounded-lg bg-rose-950/40 border border-rose-500/40 text-rose-200 flex items-center gap-2 text-[8px]">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>
            BLOQUEIO: `VITE_API_BASE_URL` não está configurado. Defina o URL de staging para executar ensaios reais (respostas não são simuladas).
          </span>
        </div>
      )}

      {/* Controlo de Token Firebase apenas em Memória React */}
      <div className="p-2.5 rounded-lg bg-neutral-950 border border-neutral-800 space-y-1.5">
        <div className="flex items-center justify-between">
          <label className="text-neutral-300 font-bold flex items-center gap-1.5 text-[8px]">
            <KeyRound className="w-3.5 h-3.5 text-cyan-400" />
            <span>TOKEN FIREBASE BEARER (APENAS MEMÓRIA REACT — NUNCA EXIBIDO OU GUARDADO EM DISCO):</span>
          </label>
          {tokenPresent && (
            <button
              type="button"
              onClick={() => {
                onTokenInMemoryChange('');
                clearApiAuthToken();
              }}
              className="px-2 py-0.5 rounded bg-neutral-900 hover:bg-rose-950/50 border border-neutral-700 text-neutral-300 hover:text-rose-300 flex items-center gap-1 text-[7.5px]"
            >
              <Trash2 className="w-3 h-3" />
              <span>LIMPAR MEMÓRIA</span>
            </button>
          )}
        </div>
        <input
          type="password"
          autoComplete="off"
          value={tokenInMemory}
          onChange={(e) => {
            const val = e.target.value;
            onTokenInMemoryChange(val);
            if (val.trim()) {
              setApiAuthToken(val.trim());
            } else {
              clearApiAuthToken();
            }
          }}
          placeholder="Cole o Firebase ID Token de staging (mantido exclusivamente em memória React)..."
          className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white font-mono text-[8px]"
        />
      </div>

      {/* ENSAIOS 1, 2 e 3: Saúde, Omissão de Auth (401 MISSING_TOKEN) e Contexto Forjado (403) */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-2.5">
        {/* Ensaio 1 */}
        <div className="p-2.5 rounded-lg bg-neutral-950 border border-neutral-800 space-y-2 flex flex-col justify-between">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-cyan-300 font-bold text-[8px] flex items-center gap-1">
                <Activity className="w-3.5 h-3.5" />
                1. GET /api/health
              </span>
              <span className="text-neutral-500 text-[7px]">Esperado: HTTP 200</span>
            </div>
            <p className="text-neutral-400 text-[7.5px]">
              Verifica disponibilidade da API stateless e exibe código HTTP real e JSON sanitizado.
            </p>
          </div>

          <div className="space-y-2">
            <button
              type="button"
              onClick={() => void handleRunHealthProbe()}
              disabled={runningProbe !== null}
              className="w-full py-1.5 px-2 rounded bg-cyan-600 hover:bg-cyan-500 text-neutral-950 font-black uppercase flex items-center justify-center gap-1 disabled:opacity-50"
            >
              <Play className="w-3 h-3" />
              <span>{runningProbe === 'HEALTH' ? 'A EXECUTAR...' : 'TESTAR HEALTH'}</span>
            </button>

            {healthProbe && <ProbeOutputBox result={healthProbe} />}
          </div>
        </div>

        {/* Ensaio 2 */}
        <div className="p-2.5 rounded-lg bg-neutral-950 border border-neutral-800 space-y-2 flex flex-col justify-between">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-amber-300 font-bold text-[8px] flex items-center gap-1">
                <Lock className="w-3.5 h-3.5" />
                2. SEM AUTHORIZATION
              </span>
              <span className="text-neutral-500 text-[7px]">Esperado: 401 • MISSING_TOKEN</span>
            </div>
            <p className="text-neutral-400 text-[7.5px]">
              Envia `POST /api/b2b/ekyc/sessions` com `purpose: &quot;MICROCREDITO_ENSAIO&quot;` omitindo `Authorization` mesmo com sessão ativa.
            </p>
          </div>

          <div className="space-y-2">
            <button
              type="button"
              onClick={() => void handleRunNoAuthProbe()}
              disabled={runningProbe !== null}
              className="w-full py-1.5 px-2 rounded bg-amber-500 hover:bg-amber-400 text-neutral-950 font-black uppercase flex items-center justify-center gap-1 disabled:opacity-50"
            >
              <Play className="w-3 h-3" />
              <span>{runningProbe === 'NO_AUTH' ? 'A EXECUTAR...' : 'TESTAR 401 SEM AUTH'}</span>
            </button>

            {noAuthProbe && <ProbeOutputBox result={noAuthProbe} />}
          </div>
        </div>

        {/* Ensaio 3 */}
        <div className="p-2.5 rounded-lg bg-neutral-950 border border-neutral-800 space-y-2 flex flex-col justify-between">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-rose-300 font-bold text-[8px] flex items-center gap-1">
                <ShieldAlert className="w-3.5 h-3.5" />
                3. CONTEXTO FORJADO
              </span>
              <span className="text-neutral-500 text-[7px]">Esperado: HTTP 403</span>
            </div>
            <p className="text-neutral-400 text-[7.5px]">
              Envia `relyingPartyOrgId: &quot;ORG-FORJADA&quot;` e `targetTerritory: &quot;AO-HUA&quot;` com token em memória, preservando o contexto autenticado.
            </p>
          </div>

          <div className="space-y-2">
            <button
              type="button"
              onClick={() => void handleRunForgedContextProbe()}
              disabled={runningProbe !== null}
              className="w-full py-1.5 px-2 rounded bg-rose-600 hover:bg-rose-500 text-white font-black uppercase flex items-center justify-center gap-1 disabled:opacity-50"
            >
              <Play className="w-3 h-3" />
              <span>{runningProbe === 'FORGED' ? 'A EXECUTAR...' : 'TESTAR 403 FORJADO'}</span>
            </button>

            {forgedCtxProbe && <ProbeOutputBox result={forgedCtxProbe} />}
          </div>
        </div>
      </div>

      {/* ENSAIO 4: Formulário Compacto Sessão & Recibo B2B Positivo */}
      <div className="p-3 rounded-lg bg-neutral-950 border border-neutral-800 space-y-3">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-2 border-b border-neutral-800 pb-2">
          <span className="text-emerald-300 font-bold text-[8.5px] flex items-center gap-1.5">
            <FileCode className="w-3.5 h-3.5" />
            4. ENSAIO POSITIVO B2B • createB2bEkycSession & signB2bContractEvidence
          </span>
          <span className="text-[7.5px] text-neutral-400">
            requestedClaims fixo: [&quot;nui_hash&quot;] • Preserva PRIVATE_PILOT_ATTESTATION & REVOCATION_STATUS_UNKNOWN
          </span>
        </div>

        {formBlocker && (
          <div className="p-2 rounded bg-rose-950/50 border border-rose-500/40 text-rose-200 text-[8px]">
            {formBlocker}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
          <div>
            <label className="text-neutral-400 block text-[7px] mb-0.5">CONSENT ID (SINTÉTICO):</label>
            <input
              type="text"
              value={consentId}
              onChange={(e) => setConsentId(e.target.value)}
              className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
            />
          </div>
          <div>
            <label className="text-neutral-400 block text-[7px] mb-0.5">SUBJECT UID (SINTÉTICO):</label>
            <input
              type="text"
              value={subjectUid}
              onChange={(e) => setSubjectUid(e.target.value)}
              className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
            />
          </div>
          <div>
            <label className="text-neutral-400 block text-[7px] mb-0.5">PURPOSE (LEI 22/11):</label>
            <input
              type="text"
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
            />
          </div>
          <div>
            <label className="text-neutral-400 block text-[7px] mb-0.5">TARGET TERRITORY (OPCIONAL):</label>
            <input
              type="text"
              value={targetTerritory}
              onChange={(e) => setTargetTerritory(e.target.value)}
              placeholder="Opcional (ex.: AO-LUA)"
              className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
            />
          </div>
        </div>

        {/* Passo 4A: Sessão e-KYC */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 pt-1">
          <div className="p-2.5 rounded bg-[#0d1017] border border-neutral-800 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-cyan-300 font-bold text-[8px]">4A. CRIAR SESSÃO e-KYC</span>
              {latestIssuedQrPayload && (
                <button
                  type="button"
                  onClick={() => setQrPayloadText(JSON.stringify(latestIssuedQrPayload))}
                  className="px-2 py-0.5 rounded bg-neutral-900 hover:bg-neutral-800 border border-cyan-500/40 text-cyan-300 text-[7px]"
                >
                  USAR QR EMITIDO NA ZONA 04
                </button>
              )}
            </div>

            <div className="flex gap-1.5 items-end">
              <div className="flex-1">
                <label className="text-neutral-400 block text-[7px] mb-0.5">IDEMPOTENCY KEY (SESSÃO):</label>
                <input
                  type="text"
                  value={sessionIdempotencyKey}
                  onChange={(e) => setSessionIdempotencyKey(e.target.value)}
                  className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
                />
              </div>
              <button
                type="button"
                onClick={() => setSessionIdempotencyKey(makeSyntheticKey('TEST-SILA-2026-IDEM-SESS'))}
                className="px-2 py-1.5 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-200"
                title="Gerar nova chave sintética"
              >
                <RefreshCw className="w-3 h-3" />
              </button>
            </div>

            <div>
              <label className="text-neutral-400 block text-[7px] mb-0.5">
                QR PAYLOAD Ed25519 (JSON):
              </label>
              <textarea
                rows={3}
                value={qrPayloadText}
                onChange={(e) => setQrPayloadText(e.target.value)}
                placeholder='{"credentialId":"...","nuiHash":"...","credentialVersion":1,...,"signature":{...}}'
                className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white font-mono text-[7.5px]"
              />
            </div>

            <button
              type="button"
              onClick={() => void handleCreatePositiveSession()}
              disabled={isSubmittingSession}
              className="w-full py-1.5 px-3 rounded bg-emerald-600 hover:bg-emerald-500 text-neutral-950 font-black uppercase disabled:opacity-50"
            >
              {isSubmittingSession ? 'A CRIAR SESSÃO e-KYC...' : 'EXECUTAR createB2bEkycSession'}
            </button>

            {sessionOutcome && (
              <PositiveOutcomeBox
                title="RETORNO SESSÃO e-KYC"
                outcome={sessionOutcome}
                attestationScope={sessionOutcome.data?.attestationScope}
                attestationNotice={sessionOutcome.data?.attestationNotice}
                revocationStatus={sessionOutcome.data?.session.credentialRevocationStatus}
              />
            )}
          </div>

          {/* Passo 4B: Evidência Contratual */}
          <div className="p-2.5 rounded bg-[#0d1017] border border-neutral-800 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-cyan-300 font-bold text-[8px]">4B. ASSINAR RECIBO CONTRATUAL (&lt; 128 KB)</span>
              <div className="flex gap-1">
                <button
                  type="button"
                  onClick={() => setDocSourceMode('TEXT')}
                  className={`px-2 py-0.5 rounded text-[7px] ${
                    docSourceMode === 'TEXT'
                      ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                      : 'bg-neutral-900 text-neutral-400'
                  }`}
                >
                  TEXTO SINTÉTICO
                </button>
                <button
                  type="button"
                  onClick={() => setDocSourceMode('FILE')}
                  className={`px-2 py-0.5 rounded text-[7px] ${
                    docSourceMode === 'FILE'
                      ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                      : 'bg-neutral-900 text-neutral-400'
                  }`}
                >
                  FICHEIRO &lt; 128 KB
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              <div>
                <label className="text-neutral-400 block text-[7px] mb-0.5">SESSION ID:</label>
                <input
                  type="text"
                  value={receiptSessionId}
                  onChange={(e) => setReceiptSessionId(e.target.value)}
                  placeholder="Preenchido após 4A ou informe sessionId..."
                  className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
                />
              </div>
              <div className="flex gap-1 items-end">
                <div className="flex-1">
                  <label className="text-neutral-400 block text-[7px] mb-0.5">IDEMPOTENCY KEY (RECIBO):</label>
                  <input
                    type="text"
                    value={receiptIdempotencyKey}
                    onChange={(e) => setReceiptIdempotencyKey(e.target.value)}
                    className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setReceiptIdempotencyKey(makeSyntheticKey('TEST-SILA-2026-IDEM-RCPT'))}
                  className="px-2 py-1.5 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-200"
                  title="Gerar nova chave sintética"
                >
                  <RefreshCw className="w-3 h-3" />
                </button>
              </div>
            </div>

            {docSourceMode === 'TEXT' ? (
              <div>
                <div className="flex justify-between text-[7px] text-neutral-400 mb-0.5">
                  <span>DOCUMENTO SINTÉTICO (CONVERTIDO EM BASE64):</span>
                  <span className={documentPrepared.ok ? 'text-emerald-400' : 'text-rose-400'}>
                    {documentPrepared.byteLength} / {MAX_DOCUMENT_BYTES} bytes
                  </span>
                </div>
                <textarea
                  rows={2}
                  value={syntheticDocText}
                  onChange={(e) => setSyntheticDocText(e.target.value)}
                  className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white font-mono text-[7.5px]"
                />
              </div>
            ) : (
              <div className="space-y-1">
                <label className="flex items-center justify-center gap-2 p-2 rounded border border-dashed border-neutral-700 bg-neutral-900/60 hover:bg-neutral-900 cursor-pointer text-neutral-300">
                  <FileUp className="w-3.5 h-3.5 text-cyan-400" />
                  <span>
                    {uploadedFileName
                      ? `${uploadedFileName} (${documentPrepared.byteLength} bytes)`
                      : 'Selecionar documento sintético (< 128 KB)'}
                  </span>
                  <input type="file" onChange={(e) => void handleFilePick(e)} className="hidden" />
                </label>
                {docEncodeError && <div className="text-rose-400 text-[7.5px]">{docEncodeError}</div>}
              </div>
            )}

            <button
              type="button"
              onClick={() => void handleSignContractEvidence()}
              disabled={isSubmittingReceipt || !documentPrepared.ok}
              className="w-full py-1.5 px-3 rounded bg-cyan-500 hover:bg-cyan-400 text-neutral-950 font-black uppercase disabled:opacity-50"
            >
              {isSubmittingReceipt
                ? 'A ASSINAR EVIDÊNCIA...'
                : 'EXECUTAR signB2bContractEvidence'}
            </button>

            {receiptOutcome && (
              <PositiveOutcomeBox
                title="RETORNO RECIBO CONTRATUAL"
                outcome={receiptOutcome}
                attestationScope={receiptOutcome.data?.attestationScope}
                attestationNotice={receiptOutcome.data?.attestationNotice}
                revocationStatus={receiptOutcome.data?.receipt.credentialRevocationStatus}
              />
            )}
          </div>
        </div>
      </div>

      {/* ENSAIO 5: Cadeia E2E Completa (HEAD -> BIRTH -> CERTIFICATE -> PROVISION -> ACTIVATE -> ISSUE -> VERIFY OFFLINE) */}
      <div className="p-3 rounded-lg bg-neutral-950 border border-neutral-800 space-y-3">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-2 border-b border-neutral-800 pb-2">
          <span className="text-cyan-300 font-bold text-[8.5px] flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5" />
            5. CADEIA E2E • HEAD → BIRTH → CERTIFICATE → PROVISION → ACTIVATE → ISSUE CREDENTIAL → VERIFY OFFLINE
          </span>
          <span className="text-[7.5px] text-neutral-400">
            Dados sintéticos únicos (TEST-SILA-2026-*) • isExempt: false • Sem fullName • Para ao 1.º erro (sem retry)
          </span>
        </div>

        {chainBlocker && (
          <div className="p-2 rounded bg-rose-950/50 border border-rose-500/40 text-rose-200 text-[8px]">
            {chainBlocker}
          </div>
        )}

        {chainReviewWarning && (
          <div className="p-2 rounded bg-amber-950/50 border border-amber-500/50 text-amber-200 text-[8px] font-bold flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{chainReviewWarning}</span>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
          <div>
            <label className="text-neutral-400 block text-[7px] mb-0.5">JANELA BIRTH (LEI 6/15 ART. 4.º):</label>
            <select
              value={chainBirthTiming}
              onChange={(e) =>
                setChainBirthTiming(e.target.value as 'WITHIN_72H' | 'OVER_72H_REVIEW')
              }
              className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
            >
              <option value="WITHIN_72H">≤ 72h (WITHIN_WINDOW)</option>
              <option value="OVER_72H_REVIEW">&gt; 72h (REVIEW_REQUIRED • NÃO APROVADO)</option>
            </select>
          </div>
          <div>
            <label className="text-neutral-400 block text-[7px] mb-0.5">PURPOSE INSTITUCIONAL:</label>
            <input
              type="text"
              value={chainPurpose}
              onChange={(e) => setChainPurpose(e.target.value)}
              className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
            />
          </div>
          <div>
            <label className="text-neutral-400 block text-[7px] mb-0.5">TERRITÓRIO (OPCIONAL):</label>
            <input
              type="text"
              value={chainTerritory}
              onChange={(e) => setChainTerritory(e.target.value)}
              placeholder="Opcional (ex.: AO-LUA)"
              className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
            />
          </div>
          <div>
            <label className="text-neutral-400 block text-[7px] mb-0.5">IDADE SINTÉTICA (ANOS):</label>
            <input
              type="number"
              min={0}
              max={120}
              value={chainSubjectAgeYears}
              onChange={(e) => setChainSubjectAgeYears(Number(e.target.value) || 0)}
              className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
          <div>
            <label className="text-neutral-400 block text-[7px] mb-0.5">
              CHAVE PÚBLICA Ed25519 SPKI PEM (APENAS MEMÓRIA REACT — NUNCA CHAVE PRIVADA):
            </label>
            <textarea
              rows={3}
              value={trustedPublicKeyPem}
              onChange={(e) => setTrustedPublicKeyPem(e.target.value)}
              placeholder="-----BEGIN PUBLIC KEY-----&#10;MCowBQYDK2VwAyEA...&#10;-----END PUBLIC KEY-----"
              className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white font-mono text-[7.5px]"
            />
          </div>
          <div>
            <label className="text-neutral-400 block text-[7px] mb-0.5">
              LISTA DE REVOGAÇÃO ASSINADA JSON (OPCIONAL — SEM LISTA VÁLIDA FICA REVOCATION_STATUS_UNKNOWN):
            </label>
            <textarea
              rows={3}
              value={revocationListJson}
              onChange={(e) => setRevocationListJson(e.target.value)}
              placeholder='Opcional: {"listId":"...","issuedAt":"...","keyId":"...","entries":[...],"signature":{...}}'
              className="w-full bg-neutral-900 border border-neutral-800 rounded p-1.5 text-white font-mono text-[7.5px]"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => void handleRunE2eChain()}
            disabled={isRunningChain}
            className="py-1.5 px-4 rounded bg-cyan-500 hover:bg-cyan-400 text-neutral-950 font-black uppercase flex items-center gap-1.5 disabled:opacity-50"
          >
            <Play className="w-3 h-3" />
            <span>{isRunningChain ? 'A EXECUTAR CADEIA E2E...' : 'EXECUTAR CADEIA E2E COMPLETA'}</span>
          </button>
          {chainRunTag && (
            <span className="text-[7.5px] text-neutral-400">
              EXECUÇÃO SINTÉTICA ATUAL: <strong className="text-cyan-300">TEST-SILA-2026-*-{chainRunTag}</strong>
            </span>
          )}
        </div>

        <div className="space-y-1.5">
          {chainSteps.map((step) => (
            <div
              key={step.stepId}
              className={`p-2 rounded border text-[7.5px] space-y-1 ${
                step.status === 'OK'
                  ? 'bg-emerald-950/20 border-emerald-500/40'
                  : step.status === 'FAILED'
                  ? 'bg-rose-950/30 border-rose-500/50'
                  : step.status === 'HALTED'
                  ? 'bg-neutral-900/60 border-neutral-800 opacity-70'
                  : step.status === 'RUNNING'
                  ? 'bg-cyan-950/30 border-cyan-500/50'
                  : 'bg-[#0d1017] border-neutral-800'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-bold text-neutral-200">{step.label}</span>
                <div className="flex flex-wrap items-center gap-1">
                  <span
                    className={`px-1.5 py-0.5 rounded font-bold ${
                      step.status === 'OK'
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : step.status === 'FAILED'
                        ? 'bg-rose-500/20 text-rose-300'
                        : step.status === 'HALTED'
                        ? 'bg-amber-500/15 text-amber-300'
                        : step.status === 'RUNNING'
                        ? 'bg-cyan-500/20 text-cyan-300'
                        : 'bg-neutral-800 text-neutral-400'
                    }`}
                  >
                    {step.status}
                  </span>
                  {step.httpStatus !== null && (
                    <span className="px-1.5 py-0.5 rounded bg-neutral-900 border border-neutral-700 text-neutral-200 font-bold">
                      HTTP {step.httpStatus}
                    </span>
                  )}
                  {step.errorCode && (
                    <span className="px-1.5 py-0.5 rounded bg-neutral-900 border border-rose-500/40 text-rose-300 font-bold">
                      {step.errorCode}
                    </span>
                  )}
                </div>
              </div>

              {step.warningNotice && (
                <div className="p-1.5 rounded bg-amber-950/50 border border-amber-500/40 text-amber-200 font-bold">
                  {step.warningNotice}
                </div>
              )}

              {step.sanitizedJson !== null && (
                <pre className="p-1.5 rounded bg-neutral-950 border border-neutral-800 text-neutral-300 overflow-x-auto max-h-32">
                  {JSON.stringify(step.sanitizedJson, null, 2)}
                </pre>
              )}
            </div>
          ))}
        </div>

        {chainOfflineResult && (
          <div className="p-2.5 rounded bg-[#0d1017] border border-cyan-500/30 space-y-1.5 text-[7.5px]">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="font-bold text-cyan-300">
                RESUMO VERIFICAÇÃO OFFLINE WEB CRYPTO (LIMITAÇÕES EXPLICITADAS)
              </span>
              <div className="flex flex-wrap items-center gap-1">
                <span
                  className={`px-1.5 py-0.5 rounded font-bold ${
                    chainOfflineResult.cryptoStatus === 'CRYPTOGRAPHICALLY_VALID'
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'bg-rose-500/20 text-rose-300'
                  }`}
                >
                  {chainOfflineResult.cryptoStatus}
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded font-bold border ${
                    chainOfflineResult.revocationStatus === 'REVOCATION_STATUS_UNKNOWN'
                      ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                      : chainOfflineResult.revocationStatus === 'ACTIVE'
                      ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                      : 'bg-rose-500/20 border-rose-500/40 text-rose-300'
                  }`}
                >
                  {chainOfflineResult.revocationStatus}
                </span>
                <span className="px-1.5 py-0.5 rounded bg-neutral-900 border border-neutral-700 text-neutral-300">
                  {chainOfflineResult.reasonCode}
                </span>
              </div>
            </div>
            <div className="text-neutral-400">
              replayPreventionGuaranteed: {String(chainOfflineResult.offlineLimits.replayPreventionGuaranteed)} •{' '}
              instantRevocationGuaranteed: {String(chainOfflineResult.offlineLimits.instantRevocationGuaranteed)} •{' '}
              cryptographicallyValidMeansIdentityCurrentlyActive:{' '}
              {String(chainOfflineResult.offlineLimits.cryptographicallyValidMeansIdentityCurrentlyActive)}
            </div>
            <ul className="list-disc pl-4 text-neutral-400 space-y-0.5">
              {chainOfflineResult.offlineLimits.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
};

const ProbeOutputBox: React.FC<{ readonly result: ProbeResult }> = ({ result }) => {
  return (
    <div
      className={`p-2 rounded border space-y-1 text-[7.5px] ${
        result.passed
          ? 'bg-emerald-950/30 border-emerald-500/40'
          : 'bg-rose-950/30 border-rose-500/40'
      }`}
    >
      <div className="flex items-center justify-between gap-1">
        <span className="font-bold flex items-center gap-1">
          {result.passed ? (
            <CheckCircle2 className="w-3 h-3 text-emerald-400" />
          ) : (
            <AlertTriangle className="w-3 h-3 text-rose-400" />
          )}
          <span className={result.passed ? 'text-emerald-300' : 'text-rose-300'}>
            HTTP {result.httpStatus ?? '—'}
          </span>
          {result.errorCode && (
            <span className="px-1 py-0.2 rounded bg-neutral-900 border border-neutral-700 text-amber-300">
              {result.errorCode}
            </span>
          )}
        </span>
        <span className="text-neutral-500">{result.expectedLabel}</span>
      </div>
      {result.blockerMessage && <div className="text-rose-200">{result.blockerMessage}</div>}
      <pre className="p-1.5 rounded bg-neutral-950 border border-neutral-800 text-neutral-300 overflow-x-auto max-h-28">
        {JSON.stringify(result.sanitizedJson, null, 2)}
      </pre>
    </div>
  );
};

const PositiveOutcomeBox: React.FC<{
  readonly title: string;
  readonly outcome: B2bPositiveOutcome<unknown>;
  readonly attestationScope?: string;
  readonly attestationNotice?: string;
  readonly revocationStatus?: string;
}> = ({ title, outcome, attestationScope, attestationNotice, revocationStatus }) => {
  const isOk = outcome.errorCode === null && outcome.httpStatus >= 200 && outcome.httpStatus < 300;
  return (
    <div
      className={`p-2 rounded border space-y-1.5 text-[7.5px] ${
        isOk
          ? 'bg-emerald-950/25 border-emerald-500/40'
          : 'bg-rose-950/30 border-rose-500/40'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-bold text-white">{title}</span>
        <div className="flex flex-wrap items-center gap-1">
          <span
            className={`px-1.5 py-0.5 rounded font-bold ${
              isOk ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
            }`}
          >
            HTTP {outcome.httpStatus}
          </span>
          {outcome.errorCode && (
            <span className="px-1.5 py-0.5 rounded bg-neutral-900 border border-rose-500/40 text-rose-300 font-bold">
              {outcome.errorCode}
            </span>
          )}
          {attestationScope && (
            <span className="px-1.5 py-0.5 rounded bg-cyan-500/20 border border-cyan-500/40 text-cyan-200 font-bold">
              {attestationScope}
            </span>
          )}
          {revocationStatus && (
            <span
              className={`px-1.5 py-0.5 rounded font-bold border ${
                revocationStatus === 'REVOCATION_STATUS_UNKNOWN'
                  ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                  : revocationStatus === 'ACTIVE'
                  ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                  : 'bg-rose-500/20 border-rose-500/40 text-rose-300'
              }`}
            >
              {revocationStatus}
            </span>
          )}
        </div>
      </div>

      {attestationNotice && (
        <div className="text-cyan-200/90 bg-neutral-950/80 border border-neutral-800 rounded p-1.5">
          {attestationNotice}
        </div>
      )}

      <pre className="p-1.5 rounded bg-neutral-950 border border-neutral-800 text-neutral-300 overflow-x-auto max-h-40">
        {JSON.stringify(outcome.sanitizedJson, null, 2)}
      </pre>
    </div>
  );
};
