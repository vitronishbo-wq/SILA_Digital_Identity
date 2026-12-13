import { createVerify } from 'node:crypto';
import type { AuthenticationResult, TokenVerifierPort } from '../../core/domain/access-control';

const GOOGLE_SECURETOKEN_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const MAX_UID_LENGTH = 128;

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
}

interface FirebaseJwtPayload {
  iss?: unknown;
  aud?: unknown;
  sub?: unknown;
  exp?: unknown;
  iat?: unknown;
  auth_time?: unknown;
}

interface CertCacheEntry {
  certs: Record<string, string>;
  expiresAtMs: number;
}

function decodeBase64UrlToBuffer(segment: string): Buffer {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

function decodeJsonSegment<T>(segment: string): T | null {
  try {
    const raw = decodeBase64UrlToBuffer(segment).toString('utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 0;
  if (/no-store|no-cache/i.test(cacheControl)) return 0;
  const match = cacheControl.match(/max-age\s*=\s*(\d+)/i);
  if (!match) return 0;
  const seconds = Number.parseInt(match[1], 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

function fail(
  code: Extract<AuthenticationResult, { authenticated: false }>['code'],
  reason: string
): AuthenticationResult {
  return { authenticated: false, code, reason };
}

export class FirebaseRs256TokenVerifier implements TokenVerifierPort {
  private certCache: CertCacheEntry | null = null;
  private readonly certsUrl: string;
  private readonly explicitProjectId?: string;

  constructor(options?: { projectId?: string; certsUrl?: string }) {
    this.explicitProjectId = options?.projectId;
    this.certsUrl = options?.certsUrl ?? GOOGLE_SECURETOKEN_CERTS_URL;
  }

  private resolveProjectId(): string | null {
    const raw =
      this.explicitProjectId ??
      process.env.FIREBASE_PROJECT_ID ??
      process.env.VITE_FIREBASE_PROJECT_ID;
    const trimmed = raw?.trim();
    return trimmed ? trimmed : null;
  }

  private async fetchCerts(): Promise<Record<string, string>> {
    const response = await fetch(this.certsUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`X.509 cert fetch failed with HTTP ${response.status}`);
    }
    const body = (await response.json()) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Invalid X.509 cert payload from Google securetoken metadata endpoint');
    }

    const certs: Record<string, string> = {};
    for (const [kid, pem] of Object.entries(body as Record<string, unknown>)) {
      if (typeof pem === 'string' && pem.includes('BEGIN CERTIFICATE')) {
        certs[kid] = pem;
      }
    }

    const maxAgeSec = parseMaxAgeSeconds(response.headers.get('cache-control'));
    this.certCache = {
      certs,
      expiresAtMs: maxAgeSec > 0 ? Date.now() + maxAgeSec * 1000 : 0,
    };
    return certs;
  }

  private async getCertificateForKid(kid: string): Promise<string | null> {
    const nowMs = Date.now();
    if (this.certCache && nowMs < this.certCache.expiresAtMs && this.certCache.certs[kid]) {
      return this.certCache.certs[kid];
    }

    // Cache expired or unknown kid: perform single fresh fetch
    const refreshed = await this.fetchCerts();
    return refreshed[kid] ?? null;
  }

  async verifyBearerToken(token: string): Promise<AuthenticationResult> {
    const projectId = this.resolveProjectId();
    if (!projectId) {
      return fail(
        'CONFIG_ERROR',
        'FIREBASE_PROJECT_ID (ou VITE_FIREBASE_PROJECT_ID) ausente no servidor.'
      );
    }

    const trimmed = token.trim();
    if (!trimmed) {
      return fail('MISSING_TOKEN', 'Bearer token ausente.');
    }

    const parts = trimmed.split('.');
    if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
      return fail('INVALID_TOKEN', 'Formato JWT inválido.');
    }

    const [headerB64, payloadB64, signatureB64] = parts;
    const header = decodeJsonSegment<JwtHeader>(headerB64);
    if (!header || header.alg !== 'RS256') {
      return fail('INVALID_TOKEN', 'Algoritmo JWT não permitido; exigido RS256.');
    }

    if (typeof header.kid !== 'string' || header.kid.trim().length === 0 || header.kid.length > 128) {
      return fail('INVALID_TOKEN', 'Cabeçalho JWT sem kid válido.');
    }

    let certPem: string | null;
    try {
      certPem = await this.getCertificateForKid(header.kid);
    } catch {
      return fail('KEY_FETCH_ERROR', 'Falha ao obter certificados públicos X.509 do Firebase.');
    }

    if (!certPem) {
      return fail('INVALID_TOKEN', 'Certificado público correspondente ao kid não encontrado.');
    }

    let signatureValid = false;
    try {
      const verifier = createVerify('RSA-SHA256');
      verifier.update(`${headerB64}.${payloadB64}`, 'utf8');
      verifier.end();
      signatureValid = verifier.verify(certPem, decodeBase64UrlToBuffer(signatureB64));
    } catch {
      signatureValid = false;
    }

    if (!signatureValid) {
      return fail('INVALID_TOKEN', 'Assinatura RS256 do token inválida.');
    }

    const payload = decodeJsonSegment<FirebaseJwtPayload>(payloadB64);
    if (!payload) {
      return fail('INVALID_TOKEN', 'Payload JWT inválido.');
    }

    const expectedIssuer = `https://securetoken.google.com/${projectId}`;
    if (payload.iss !== expectedIssuer) {
      return fail('INVALID_TOKEN', 'Emissor (iss) do token inválido.');
    }

    if (payload.aud !== projectId) {
      return fail('INVALID_TOKEN', 'Audiência (aud) do token inválida.');
    }

    if (
      typeof payload.sub !== 'string' ||
      payload.sub.trim().length === 0 ||
      payload.sub.length > MAX_UID_LENGTH
    ) {
      return fail('INVALID_TOKEN', 'Subject (sub) do token inválido.');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
      return fail('EXPIRED_TOKEN', 'Token JWT expirado.');
    }

    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSec) {
      return fail('INVALID_TOKEN', 'Claim iat inválida ou no futuro.');
    }

    if (
      typeof payload.auth_time !== 'number' ||
      !Number.isFinite(payload.auth_time) ||
      payload.auth_time > nowSec
    ) {
      return fail('INVALID_TOKEN', 'Claim auth_time inválida ou no futuro.');
    }

    return {
      authenticated: true,
      session: {
        uid: payload.sub,
        issuer: expectedIssuer,
        audience: projectId,
        issuedAtSec: payload.iat,
        expiresAtSec: payload.exp,
        authTimeSec: payload.auth_time,
        revocationCheckMode: 'stateless_exp_only',
      },
    };
  }
}
