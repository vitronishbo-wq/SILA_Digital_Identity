import type {
  CertificateQrPayload,
  OfflineCryptoStatus,
  OfflineRevocationStatus,
  QrWindowStatus,
} from '../core/application/certificate-issuer';
import type {
  DigitalIdCryptoStatus,
  DigitalIdQrPayload,
  DigitalIdRevocationStatus,
  OfflineVerificationLimits,
  SignedIdentityRevocationList,
} from '../core/application/identity-credential-issuer';
import type {
  ContractEvidenceReceipt,
  EkycVerificationSession,
  RequestedClaimKey,
} from '../core/domain/b2b-verification';
import type { InstitutionalRole, OrganizationalScope } from '../core/domain/access-control';
import type { BlindIdentifierNamespace } from '../core/domain/identity';
import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/browser';

const DEFAULT_TIMEOUT_MS = 65_000;

let memoryAuthToken: string | null = null;
let citizenSessionToken: string | null = null;
let operatorSessionToken: string | null = null;
let tokenProvider: (() => Promise<string | null>) | null = null;

export function setApiAuthToken(token: string | null): void {
  const trimmed = token?.trim() ?? '';
  memoryAuthToken = trimmed ? trimmed : null;
}

export function clearApiAuthToken(): void {
  memoryAuthToken = null;
}

export function hasApiAuthToken(): boolean {
  return memoryAuthToken !== null || tokenProvider !== null;
}

export function setApiTokenProvider(provider: (() => Promise<string | null>) | null): void {
  tokenProvider = provider;
}

export function setCitizenSessionToken(token: string | null): void {
  const trimmed = token?.trim() ?? '';
  citizenSessionToken = trimmed ? trimmed : null;
}

export function getCitizenSessionToken(): string | null {
  return citizenSessionToken;
}

export function clearCitizenSessionToken(): void {
  citizenSessionToken = null;
}

export function setOperatorSessionToken(token: string | null): void {
  const trimmed = token?.trim() ?? '';
  operatorSessionToken = trimmed ? trimmed : null;
}

export function getOperatorSessionToken(): string | null {
  return operatorSessionToken;
}

export function clearOperatorSessionToken(): void {
  operatorSessionToken = null;
}

export function clearAllAuthTokensInMemory(): void {
  citizenSessionToken = null;
  operatorSessionToken = null;
  memoryAuthToken = null;
}

export function isWebAuthnBrowserSupported(): boolean {
  return typeof window !== 'undefined' && browserSupportsWebAuthn();
}

const DEFAULT_RENDER_API_BASE_URL = 'https://sila-digital-identity-govos.onrender.com';

export function getApiBaseUrl(): string {
  const raw = (import.meta.env.VITE_API_BASE_URL ?? '').trim().replace(/\/+$/, '');
  if (raw) {
    return raw;
  }
  if (typeof window !== 'undefined') {
    const hostname = window.location.hostname.toLowerCase();
    if (hostname !== 'localhost' && hostname !== '127.0.0.1') {
      return DEFAULT_RENDER_API_BASE_URL;
    }
  }
  return '';
}

export function isApiConfigured(): boolean {
  return getApiBaseUrl().length > 0;
}

export class SilaApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly isNetworkError: boolean;
  readonly isTimeout: boolean;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    isNetworkError?: boolean;
    isTimeout?: boolean;
  }) {
    super(params.message);
    this.name = 'SilaApiError';
    this.status = params.status;
    this.code = params.code;
    this.isNetworkError = Boolean(params.isNetworkError);
    this.isTimeout = Boolean(params.isTimeout);
  }
}

export interface ApiHealthResponse {
  readonly status: 'ok';
  readonly service: string;
  readonly uptimeSec: number;
  readonly timestamp: string;
}

export interface CivilLedgerHeadResponse {
  readonly lastSequence: number;
  readonly lastEntryHash: string | null;
}

export interface VerifyCredentialResponse {
  readonly cryptoStatus: DigitalIdCryptoStatus;
  readonly revocationStatus: DigitalIdRevocationStatus;
  readonly revocationReason?: string;
  readonly temporalValid: boolean;
  readonly reasonCode: string;
  readonly verifiedAt: string;
  readonly credentialId: string | null;
  readonly credentialVersion: number | null;
  readonly isLifetime: boolean | null;
  readonly expiresAt: string | null;
  readonly issuedAt: string | null;
  readonly issuerId: string | null;
  readonly keyId: string | null;
  readonly algorithm: 'Ed25519';
  readonly offlineLimits: OfflineVerificationLimits;
}

export interface VerifyCertificateResponse {
  readonly cryptoStatus: OfflineCryptoStatus;
  readonly revocationStatus: OfflineRevocationStatus;
  readonly temporalCoherenceValid: boolean;
  readonly qrWindowStatus: QrWindowStatus;
  readonly reasonCode: string;
  readonly verifiedAt: string;
  readonly certificateId: string | null;
  readonly certificateType: string | null;
  readonly asOfSequence: number | null;
  readonly keyId: string | null;
  readonly algorithm: 'Ed25519';
}

export interface IssueDigitalCredentialRequest {
  readonly credentialId?: string;
  readonly idempotencyKey: string;
  readonly citizenUid: string;
  readonly subjectAgeYears: number;
  readonly issuerId?: string;
  readonly purpose: string;
  readonly targetTerritory?: string;
  readonly fullAttributes: Record<string, unknown>;
}

export interface IssueDigitalCredentialResponse {
  readonly idempotentReplay: boolean;
  readonly credential: {
    readonly id: string;
    readonly citizenUid: string;
    readonly nuiHash: string;
    readonly credentialVersion: number;
    readonly identityAsOfSequence: number;
    readonly birthActSequence: number;
    readonly policyVersion: string;
    readonly issuedAt: string;
    readonly expiresAt: string | null;
    readonly isLifetime: boolean;
    readonly issuerId: string;
    readonly keyId: string;
    readonly status: 'ACTIVE';
    readonly algorithm: 'Ed25519';
  };
  readonly qrPayload: DigitalIdQrPayload;
}

export interface CreateB2bEkycSessionRequest {
  readonly sessionId?: string;
  readonly idempotencyKey: string;
  readonly subjectUid: string;
  readonly consentId: string;
  readonly purpose: string;
  readonly targetTerritory?: string;
  readonly requestedClaims: readonly RequestedClaimKey[];
  readonly qrPayload: DigitalIdQrPayload;
  readonly revocationList?: SignedIdentityRevocationList | null;
  readonly maxRevocationAgeSeconds?: number;
  readonly disclosedAttributes?: Record<string, unknown>;
  readonly verifiedAt?: string;
  readonly sessionTtlSeconds?: number;
}

export interface CreateB2bEkycSessionResponse {
  readonly attestationScope: 'PRIVATE_PILOT_ATTESTATION';
  readonly attestationNotice: string;
  readonly idempotentReplay: boolean;
  readonly session: EkycVerificationSession;
}

export type SignB2bContractEvidenceRequest = {
  readonly receiptId?: string;
  readonly idempotencyKey: string;
  readonly sessionId: string;
  readonly subjectUid: string;
  readonly consentId: string;
  readonly purpose: string;
  readonly targetTerritory?: string;
  readonly qrPayload?: DigitalIdQrPayload;
  readonly revocationList?: SignedIdentityRevocationList | null;
  readonly maxRevocationAgeSeconds?: number;
  readonly verifiedAt?: string;
} & (
  | { readonly documentBase64: string; readonly documentRefId?: never }
  | { readonly documentRefId: string; readonly documentBase64?: never }
);

export interface SignB2bContractEvidenceResponse {
  readonly attestationScope: 'PRIVATE_PILOT_ATTESTATION';
  readonly attestationNotice: string;
  readonly idempotentReplay: boolean;
  readonly receipt: ContractEvidenceReceipt;
}

export interface CitizenLoginResponse {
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

export interface AuthSessionStatusResponse {
  readonly authenticated: true;
  readonly kind: 'CITIZEN' | 'OPERATOR';
  readonly subjectUid: string;
  readonly authMethod: 'PIN' | 'BIOMETRIC' | 'FIREBASE_OPERATOR';
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly citizen?: CitizenLoginResponse['citizen'];
  readonly operator?: OperatorSessionResponse['operator'];
}

async function resolveBearerToken(): Promise<string | null> {
  if (memoryAuthToken) return memoryAuthToken;
  if (tokenProvider) {
    const provided = await tokenProvider();
    return provided?.trim() ? provided.trim() : null;
  }
  return null;
}

async function requestJson<TResponse>(
  path: string,
  options: {
    readonly method: 'GET' | 'POST';
    readonly body?: unknown;
    readonly requireAuth?: boolean;
    readonly bearerOverride?: string | null;
    readonly timeoutMs?: number;
  }
): Promise<TResponse> {
  const baseUrl = getApiBaseUrl();
  if (!baseUrl) {
    throw new SilaApiError({
      status: 0,
      code: 'API_BASE_URL_NOT_CONFIGURED',
      message: 'VITE_API_BASE_URL não configurado no ambiente do cliente.',
    });
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (options.bearerOverride !== undefined) {
    const explicit = options.bearerOverride?.trim() ?? '';
    if (!explicit) {
      throw new SilaApiError({
        status: 401,
        code: 'MISSING_CLIENT_BEARER_TOKEN',
        message: 'Token de sessão ausente em memória.',
      });
    }
    headers.Authorization = `Bearer ${explicit}`;
  } else if (options.requireAuth) {
    const token = await resolveBearerToken();
    if (!token) {
      throw new SilaApiError({
        status: 401,
        code: 'MISSING_CLIENT_BEARER_TOKEN',
        message: 'Token de autenticação Firebase ausente em memória.',
      });
    }
    headers.Authorization = `Bearer ${token}`;
  }

  if (options.method === 'POST') {
    headers['Content-Type'] = 'application/json';
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: options.method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const isAbort = err instanceof DOMException && err.name === 'AbortError';
    throw new SilaApiError({
      status: 0,
      code: isAbort ? 'API_TIMEOUT' : 'NETWORK_ERROR',
      message: isAbort
        ? 'Tempo limite excedido ao contactar a API SILA (cold start ou rede lenta).'
        : 'Falha de ligação à API SILA.',
      isNetworkError: !isAbort,
      isTimeout: isAbort,
    });
  } finally {
    clearTimeout(timer);
  }

  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new SilaApiError({
        status: response.status,
        code: 'INVALID_JSON_RESPONSE',
        message: `Resposta não-JSON recebida da API (HTTP ${response.status}).`,
      });
    }
  }

  if (!response.ok) {
    const errObj =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const code =
      typeof errObj.code === 'string' && errObj.code.trim()
        ? errObj.code
        : `HTTP_${response.status}`;
    throw new SilaApiError({
      status: response.status,
      code,
      message: `Erro da API SILA (${response.status}): ${code}`,
    });
  }

  return parsed as TResponse;
}

export const silaApiClient = {
  checkHealth(): Promise<ApiHealthResponse> {
    return requestJson<ApiHealthResponse>('/api/health', {
      method: 'GET',
      requireAuth: false,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
  },

  getCivilLedgerHead(params?: {
    readonly purpose?: string;
    readonly targetTerritory?: string;
  }): Promise<CivilLedgerHeadResponse> {
    const query = new URLSearchParams();
    if (params?.purpose !== undefined) {
      query.set('purpose', params.purpose);
    }
    if (params?.targetTerritory !== undefined && params.targetTerritory.trim()) {
      query.set('targetTerritory', params.targetTerritory.trim());
    }
    const qs = query.toString();
    return requestJson<CivilLedgerHeadResponse>(qs ? `/api/civil/head?${qs}` : '/api/civil/head', {
      method: 'GET',
      requireAuth: true,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
  },

  submitCivilAct(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return requestJson<Record<string, unknown>>('/api/civil/acts', {
      method: 'POST',
      body: payload,
      requireAuth: true,
    });
  },

  issueCertificate(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return requestJson<Record<string, unknown>>('/api/civil/certificates', {
      method: 'POST',
      body: payload,
      requireAuth: true,
    });
  },

  verifyCertificate(params: {
    readonly qrPayload: CertificateQrPayload;
    readonly purpose: string;
    readonly targetTerritory?: string;
  }): Promise<VerifyCertificateResponse> {
    return requestJson<VerifyCertificateResponse>('/api/civil/certificates/verify', {
      method: 'POST',
      body: params,
      requireAuth: true,
    });
  },

  executeIdentityLifecycle(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return requestJson<Record<string, unknown>>('/api/identity/lifecycle', {
      method: 'POST',
      body: payload,
      requireAuth: true,
    });
  },

  issueDigitalCredential(
    payload: IssueDigitalCredentialRequest
  ): Promise<IssueDigitalCredentialResponse> {
    return requestJson<IssueDigitalCredentialResponse>('/api/credentials/issue', {
      method: 'POST',
      body: payload,
      requireAuth: true,
    });
  },

  verifyDigitalCredential(params: {
    readonly qrPayload: DigitalIdQrPayload;
    readonly purpose: string;
    readonly targetTerritory?: string;
  }): Promise<VerifyCredentialResponse> {
    return requestJson<VerifyCredentialResponse>('/api/credentials/verify', {
      method: 'POST',
      body: params,
      requireAuth: true,
    });
  },

  createB2bEkycSession(
    payload: CreateB2bEkycSessionRequest
  ): Promise<CreateB2bEkycSessionResponse> {
    return requestJson<CreateB2bEkycSessionResponse>('/api/b2b/ekyc/sessions', {
      method: 'POST',
      body: payload,
      requireAuth: true,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
  },

  signB2bContractEvidence(
    payload: SignB2bContractEvidenceRequest
  ): Promise<SignB2bContractEvidenceResponse> {
    return requestJson<SignB2bContractEvidenceResponse>('/api/b2b/contracts/evidence', {
      method: 'POST',
      body: payload,
      requireAuth: true,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
  },

  async loginCitizenWithPin(params: {
    readonly namespace: BlindIdentifierNamespace;
    readonly identifierValue: string;
    readonly pin: string;
  }): Promise<CitizenLoginResponse> {
    const res = await requestJson<CitizenLoginResponse>('/api/auth/citizen/login', {
      method: 'POST',
      body: params,
      requireAuth: false,
    });
    setCitizenSessionToken(res.sessionToken);
    return res;
  },

  async requestBiometricRegistrationOptions(): Promise<{
    readonly challengeId: string;
    readonly options: PublicKeyCredentialCreationOptionsJSON;
  }> {
    return requestJson('/api/auth/biometric/register/options', {
      method: 'POST',
      body: {},
      bearerOverride: citizenSessionToken,
    });
  },

  async verifyBiometricRegistration(params: {
    readonly challengeId: string;
    readonly response: RegistrationResponseJSON;
  }): Promise<{ readonly verified: true; readonly credentialId: string; readonly deviceType: string }> {
    return requestJson('/api/auth/biometric/register/verify', {
      method: 'POST',
      body: params,
      bearerOverride: citizenSessionToken,
    });
  },

  async enrollCitizenBiometric(): Promise<{
    readonly verified: true;
    readonly credentialId: string;
    readonly deviceType: string;
  }> {
    const { challengeId, options } = await this.requestBiometricRegistrationOptions();
    const attestation = await startRegistration({ optionsJSON: options });
    return this.verifyBiometricRegistration({ challengeId, response: attestation });
  },

  async requestBiometricAuthenticationOptions(params: {
    readonly namespace: BlindIdentifierNamespace;
    readonly identifierValue: string;
  }): Promise<{
    readonly challengeId: string;
    readonly options: PublicKeyCredentialRequestOptionsJSON;
  }> {
    return requestJson('/api/auth/biometric/authenticate/options', {
      method: 'POST',
      body: params,
      requireAuth: false,
    });
  },

  async verifyBiometricAuthentication(params: {
    readonly challengeId: string;
    readonly response: AuthenticationResponseJSON;
  }): Promise<CitizenLoginResponse> {
    const res = await requestJson<CitizenLoginResponse>('/api/auth/biometric/authenticate/verify', {
      method: 'POST',
      body: params,
      requireAuth: false,
    });
    setCitizenSessionToken(res.sessionToken);
    return res;
  },

  async authenticateCitizenWithWebAuthn(params: {
    readonly namespace: BlindIdentifierNamespace;
    readonly identifierValue: string;
  }): Promise<CitizenLoginResponse> {
    const { challengeId, options } = await this.requestBiometricAuthenticationOptions(params);
    const assertion = await startAuthentication({ optionsJSON: options });
    return this.verifyBiometricAuthentication({ challengeId, response: assertion });
  },

  confirmCitizenRecovery(params: {
    readonly namespace: BlindIdentifierNamespace;
    readonly identifierValue: string;
    readonly recoveryCode: string;
    readonly newPin: string;
  }): Promise<{
    readonly citizenUid: string;
    readonly status: 'RECOVERED';
    readonly invalidatedSessionsCount: number;
  }> {
    return requestJson('/api/auth/citizen/recovery/confirm', {
      method: 'POST',
      body: params,
      requireAuth: false,
    });
  },

  provisionCitizenAuth(params: {
    readonly citizenUid: string;
    readonly identifiers: ReadonlyArray<{
      readonly namespace: BlindIdentifierNamespace;
      readonly value: string;
    }>;
    readonly pin: string;
    readonly displayName?: string;
    readonly purpose: string;
    readonly targetTerritory?: string;
  }): Promise<Record<string, unknown>> {
    return requestJson('/api/auth/citizen/provision', {
      method: 'POST',
      body: params,
      requireAuth: true,
    });
  },

  initiateCitizenRecovery(params: {
    readonly citizenUid: string;
    readonly purpose: string;
    readonly targetTerritory?: string;
  }): Promise<{
    readonly citizenUid: string;
    readonly recoveryCode: string;
    readonly expiresAt: string;
    readonly invalidatedSessionsCount: number;
  }> {
    return requestJson('/api/auth/citizen/recovery', {
      method: 'POST',
      body: params,
      requireAuth: true,
    });
  },

  async createOperatorSession(params?: {
    readonly firebaseBearerToken?: string;
    readonly purpose?: string;
    readonly targetTerritory?: string;
  }): Promise<OperatorSessionResponse> {
    if (params?.firebaseBearerToken?.trim()) {
      setApiAuthToken(params.firebaseBearerToken.trim());
    }
    const res = await requestJson<OperatorSessionResponse>('/api/auth/operator/session', {
      method: 'POST',
      body: {
        purpose: params?.purpose ?? 'ABERTURA_SESSAO_OPERADOR_MJDH',
        ...(params?.targetTerritory ? { targetTerritory: params.targetTerritory } : {}),
      },
      ...(params?.firebaseBearerToken?.trim()
        ? { bearerOverride: params.firebaseBearerToken.trim() }
        : { requireAuth: true }),
    });
    setOperatorSessionToken(res.sessionToken);
    return res;
  },

  getAuthSession(tokenKind: 'CITIZEN' | 'OPERATOR' = 'CITIZEN'): Promise<AuthSessionStatusResponse> {
    const token = tokenKind === 'OPERATOR' ? operatorSessionToken : citizenSessionToken;
    return requestJson<AuthSessionStatusResponse>('/api/auth/session', {
      method: 'GET',
      bearerOverride: token,
    });
  },

  async logoutAuthSession(tokenKind: 'CITIZEN' | 'OPERATOR' | 'ALL' = 'ALL'): Promise<void> {
    const tokens: Array<{ kind: 'CITIZEN' | 'OPERATOR'; token: string }> = [];
    if ((tokenKind === 'CITIZEN' || tokenKind === 'ALL') && citizenSessionToken) {
      tokens.push({ kind: 'CITIZEN', token: citizenSessionToken });
    }
    if ((tokenKind === 'OPERATOR' || tokenKind === 'ALL') && operatorSessionToken) {
      tokens.push({ kind: 'OPERATOR', token: operatorSessionToken });
    }

    if (tokenKind === 'CITIZEN') {
      clearCitizenSessionToken();
    } else if (tokenKind === 'OPERATOR') {
      clearOperatorSessionToken();
    } else {
      clearAllAuthTokensInMemory();
    }

    await Promise.allSettled(
      tokens.map((entry) =>
        requestJson<{ readonly revoked: boolean }>('/api/auth/logout', {
          method: 'POST',
          body: {},
          bearerOverride: entry.token,
        })
      )
    );
  },
};

