import React, { useState } from 'react';
import { Citizen } from '../../types/identity';
import { SilaLogo } from '../common/SilaLogo';
import { validateQrToken, formatBiNumber } from '../../utils/cryptoUtils';
import {
  silaApiClient,
  isApiConfigured,
  hasApiAuthToken,
  setApiAuthToken,
  SilaApiError,
  type VerifyCredentialResponse,
  type VerifyCertificateResponse,
} from '../../lib/sila-api-client';
import type {
  DigitalIdQrPayload,
  OfflineVerificationLimits,
  SignedIdentityRevocationList,
} from '../../core/application/identity-credential-issuer';
import type {
  CertificateQrPayload,
  SignedRevocationList,
} from '../../core/application/certificate-issuer';
import {
  BROWSER_OFFLINE_LIMITS,
  buildTrustedKeysMap,
  verifyCertificateBrowserOffline,
  verifyDigitalIdCredentialBrowserOffline,
} from '../../core/crypto/web-crypto-verifier';
import { QrCode, ShieldCheck, AlertTriangle, Search, CheckCircle2, Camera, Lock, FileUp, Sun, Hand } from 'lucide-react';
import { BiRequestModal } from './BiRequestModal';

interface PublicVerifierAppProps {
  citizens: Citizen[];
  onOpenCitizenPwa?: () => void;
  onOpenAdminPortal?: () => void;
}

type ValidationMode = 'SCANNER' | 'MANUAL' | 'CITIZENS';

interface VerifierDisplayState {
  valid: boolean;
  biNumber?: string;
  name?: string;
  signature?: string;
  statusText: string;
  cryptoStatus: 'CRYPTOGRAPHICALLY_VALID' | 'INVALID' | 'DEMO_UNVERIFIED_OFFLINE';
  revocationStatus: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED' | 'REVOCATION_STATUS_UNKNOWN';
  keyId: string;
  isLifetime?: boolean | null;
  expiresAt?: string | null;
  sourceLabel: string;
  offlineNote?: string;
  offlineLimits?: OfflineVerificationLimits;
}

function tryParseEd25519Qr(raw: string):
  | { kind: 'CREDENTIAL'; payload: DigitalIdQrPayload }
  | { kind: 'CERTIFICATE'; payload: CertificateQrPayload }
  | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.credentialId === 'string' &&
      typeof parsed.nuiHash === 'string' &&
      typeof parsed.keyId === 'string'
    ) {
      return { kind: 'CREDENTIAL', payload: parsed as unknown as DigitalIdQrPayload };
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.certificateId === 'string' &&
      typeof parsed.subjectUid === 'string' &&
      typeof parsed.keyId === 'string'
    ) {
      return { kind: 'CERTIFICATE', payload: parsed as unknown as CertificateQrPayload };
    }
    return null;
  } catch {
    return null;
  }
}

function parseOptionalRevocationList(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function getEnvTrustedKeys(manualKeyId?: string, manualPublicKeyPem?: string): Record<string, string> {
  return buildTrustedKeysMap({
    trustedKeysJson: import.meta.env.VITE_TRUSTED_PUBLIC_KEYS_JSON,
    defaultKeyId: import.meta.env.VITE_SIGNING_KEY_ID,
    defaultPublicKeyPem: import.meta.env.VITE_SIGNING_PUBLIC_KEY_PEM,
    manualKeyId,
    manualPublicKeyPem,
  });
}

function buildLocalPreviewState(val: string): VerifierDisplayState {
  const legacy = validateQrToken(val);
  return {
    valid: legacy.valid,
    biNumber: legacy.biNumber,
    name: legacy.name,
    signature: legacy.signature,
    statusText: legacy.valid
      ? 'PRÉ-VISUALIZAÇÃO DEMO LOCAL • REVOGAÇÃO NÃO CONFIRMADA'
      : legacy.statusText,
    cryptoStatus: legacy.valid ? 'DEMO_UNVERIFIED_OFFLINE' : 'INVALID',
    revocationStatus: 'REVOCATION_STATUS_UNKNOWN',
    keyId: 'demo-local-preview',
    sourceLabel: 'Pré-visualização local',
  };
}

export const PublicVerifierApp: React.FC<PublicVerifierAppProps> = ({
  citizens,
  onOpenCitizenPwa,
  onOpenAdminPortal,
}) => {
  const [inputToken, setInputToken] = useState('001234567LA032');
  const [result, setResult] = useState<VerifierDisplayState>(() =>
    buildLocalPreviewState('001234567LA032')
  );
  const [isScanning, setIsScanning] = useState(false);
  const [isVerifyingApi, setIsVerifyingApi] = useState(false);
  const [selectedCitizenId, setSelectedCitizenId] = useState<string>('citizen-2');
  const [showRequestModal, setShowRequestModal] = useState(false);
  const [highContrast, setHighContrast] = useState(false);
  const [verifierTokenInput, setVerifierTokenInput] = useState('');
  const [offlinePubKeyPem, setOfflinePubKeyPem] = useState('');
  const [offlineRevocationJson, setOfflineRevocationJson] = useState('');

  const [activeMode, setActiveMode] = useState<ValidationMode>('SCANNER');
  const [touchStartX, setTouchStartX] = useState<number | null>(null);
  const [touchEndX, setTouchEndX] = useState<number | null>(null);
  const [swipeFeedback, setSwipeFeedback] = useState<string | null>(null);

  const MODES: { id: ValidationMode; label: string; icon: React.ReactNode }[] = [
    { id: 'SCANNER', label: 'LEITOR QR', icon: <QrCode className="w-3.5 h-3.5" /> },
    { id: 'MANUAL', label: 'PESQUISA BI', icon: <Search className="w-3.5 h-3.5" /> },
    { id: 'CITIZENS', label: 'PERFIS DEMO', icon: <ShieldCheck className="w-3.5 h-3.5" /> },
  ];

  const handleTouchStart = (e: React.TouchEvent) => {
    setTouchEndX(null);
    setTouchStartX(e.touches[0].clientX);
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    setTouchEndX(e.touches[0].clientX);
  };

  const handleTouchEnd = () => {
    if (touchStartX === null || touchEndX === null) return;
    const distance = touchStartX - touchEndX;
    const minSwipeDistance = 45;

    const modeIds: ValidationMode[] = ['SCANNER', 'MANUAL', 'CITIZENS'];
    const currentIndex = modeIds.indexOf(activeMode);

    if (distance > minSwipeDistance) {
      const nextIndex = (currentIndex + 1) % modeIds.length;
      setActiveMode(modeIds[nextIndex]);
      triggerSwipeFeedback(`◄ Modo: ${modeIds[nextIndex]}`);
    } else if (distance < -minSwipeDistance) {
      const prevIndex = (currentIndex - 1 + modeIds.length) % modeIds.length;
      setActiveMode(modeIds[prevIndex]);
      triggerSwipeFeedback(`Modo: ${modeIds[prevIndex]} ►`);
    }
  };

  const triggerSwipeFeedback = (msg: string) => {
    setSwipeFeedback(msg);
    setTimeout(() => setSwipeFeedback(null), 1200);
  };

  const verifyOfflineEd25519 = async (
    parsedQr:
      | { kind: 'CREDENTIAL'; payload: DigitalIdQrPayload }
      | { kind: 'CERTIFICATE'; payload: CertificateQrPayload },
    fallbackReason?: string
  ): Promise<VerifierDisplayState> => {
    const trustedKeysById = getEnvTrustedKeys(
      parsedQr.payload.keyId,
      offlinePubKeyPem
    );
    const parsedRevocationList = parseOptionalRevocationList(offlineRevocationJson);

    if (parsedQr.kind === 'CREDENTIAL') {
      const res = await verifyDigitalIdCredentialBrowserOffline({
        qrPayload: parsedQr.payload,
        trustedKeysById,
        revocationList: parsedRevocationList as SignedIdentityRevocationList | null,
      });
      const isRevokedOrSuperseded =
        res.revocationStatus === 'REVOKED' || res.revocationStatus === 'SUPERSEDED';
      const cryptoOk = res.cryptoStatus === 'CRYPTOGRAPHICALLY_VALID' && res.temporalValid;
      return {
        valid: cryptoOk && !isRevokedOrSuperseded,
        biNumber: parsedQr.payload.credentialId,
        name: `Credencial Digital v${parsedQr.payload.credentialVersion}`,
        signature: `Ed25519 WebCrypto • ${res.reasonCode}`,
        statusText:
          cryptoOk && !isRevokedOrSuperseded
            ? res.revocationStatus === 'ACTIVE'
              ? `ASSINATURA Ed25519 VERIFICADA OFFLINE • LISTA ASSINADA ATIVA`
              : `ASSINATURA Ed25519 VERIFICADA OFFLINE • REVOGAÇÃO DESCONHECIDA`
            : `FALHA OFFLINE (${res.reasonCode}${res.revocationReason ? ` / ${res.revocationReason}` : ''})`,
        cryptoStatus: res.cryptoStatus,
        revocationStatus: res.revocationStatus,
        keyId: parsedQr.payload.keyId,
        isLifetime: parsedQr.payload.isLifetime,
        expiresAt: parsedQr.payload.expiresAt,
        sourceLabel: fallbackReason
          ? `Browser Web Crypto Offline (após falha API: ${fallbackReason})`
          : 'Browser Web Crypto Offline (Ed25519 + SHA-256)',
        offlineNote:
          res.reasonCode === 'UNKNOWN_TRUSTED_KEY_ID'
            ? `Chave pública SPKI para keyId "${parsedQr.payload.keyId}" não configurada no verificador offline.`
            : res.offlineLimits.notes.join(' '),
        offlineLimits: res.offlineLimits,
      };
    }

    const res = await verifyCertificateBrowserOffline({
      qrPayload: parsedQr.payload,
      trustedKeysById,
      revocationList: parsedRevocationList as SignedRevocationList | null,
    });
    const isRevoked = res.revocationStatus === 'REVOKED';
    const cryptoOk =
      res.cryptoStatus === 'CRYPTOGRAPHICALLY_VALID' &&
      res.temporalCoherenceValid &&
      res.qrWindowStatus === 'WITHIN_WINDOW';

    return {
      valid: cryptoOk && !isRevoked,
      biNumber: parsedQr.payload.certificateId,
      name: `Certidão ${parsedQr.payload.certificateType} (seq #${parsedQr.payload.asOfSequence})`,
      signature: `Ed25519 WebCrypto • ${res.reasonCode}`,
      statusText:
        cryptoOk && !isRevoked
          ? res.revocationStatus === 'ACTIVE'
            ? `CERTIDÃO Ed25519 VERIFICADA OFFLINE (${res.qrWindowStatus}) • ATIVA`
            : `CERTIDÃO Ed25519 VERIFICADA OFFLINE (${res.qrWindowStatus}) • REVOGAÇÃO DESCONHECIDA`
          : `FALHA OFFLINE (${res.reasonCode})`,
      cryptoStatus: res.cryptoStatus,
      revocationStatus: res.revocationStatus,
      keyId: parsedQr.payload.keyId,
      expiresAt: parsedQr.payload.qrValidUntil,
      sourceLabel: fallbackReason
        ? `Browser Web Crypto Offline (após falha API: ${fallbackReason})`
        : 'Browser Web Crypto Offline (Ed25519 + SHA-256)',
      offlineNote:
        res.reasonCode === 'UNKNOWN_TRUSTED_KEY_ID'
          ? `Chave pública SPKI para keyId "${parsedQr.payload.keyId}" não configurada no verificador offline.`
          : `${res.replayMitigationNote}: ${BROWSER_OFFLINE_LIMITS.notes.join(' ')}`,
      offlineLimits: BROWSER_OFFLINE_LIMITS,
    };
  };

  const verifyViaApiIfApplicable = async (val: string) => {
    const parsedQr = tryParseEd25519Qr(val);
    if (!parsedQr) {
      setResult(buildLocalPreviewState(val));
      return;
    }

    if (verifierTokenInput.trim()) {
      setApiAuthToken(verifierTokenInput.trim());
    }

    if (!isApiConfigured() || !hasApiAuthToken()) {
      setIsVerifyingApi(true);
      try {
        setResult(await verifyOfflineEd25519(parsedQr));
      } finally {
        setIsVerifyingApi(false);
      }
      return;
    }

    setIsVerifyingApi(true);
    try {
      if (parsedQr.kind === 'CREDENTIAL') {
        const res: VerifyCredentialResponse = await silaApiClient.verifyDigitalCredential({
          qrPayload: parsedQr.payload,
          purpose: 'VERIFICACAO_QR_TERMINAL_PUBLICO',
        });
        setResult({
          valid:
            res.cryptoStatus === 'CRYPTOGRAPHICALLY_VALID' &&
            res.temporalValid &&
            res.revocationStatus !== 'REVOKED' &&
            res.revocationStatus !== 'SUPERSEDED',
          biNumber: res.credentialId ?? parsedQr.payload.credentialId,
          signature: `${res.algorithm} • ${res.reasonCode}`,
          statusText:
            res.cryptoStatus === 'CRYPTOGRAPHICALLY_VALID'
              ? `ASSINATURA ${res.algorithm} VERIFICADA (${res.reasonCode})`
              : `FALHA CRIPTOGRÁFICA (${res.reasonCode})`,
          cryptoStatus: res.cryptoStatus,
          revocationStatus: res.revocationStatus,
          keyId: res.keyId ?? parsedQr.payload.keyId,
          isLifetime: res.isLifetime,
          expiresAt: res.expiresAt,
          sourceLabel: `API SILA • ${res.algorithm}`,
          offlineLimits: res.offlineLimits,
        });
      } else {
        const res: VerifyCertificateResponse = await silaApiClient.verifyCertificate({
          qrPayload: parsedQr.payload,
          purpose: 'VERIFICACAO_CERTIDAO_QR',
        });
        setResult({
          valid:
            res.cryptoStatus === 'CRYPTOGRAPHICALLY_VALID' &&
            res.temporalCoherenceValid &&
            res.revocationStatus !== 'REVOKED',
          biNumber: res.certificateId ?? parsedQr.payload.certificateId,
          signature: `${res.algorithm} • ${res.reasonCode}`,
          statusText:
            res.cryptoStatus === 'CRYPTOGRAPHICALLY_VALID'
              ? `CERTIDÃO ${res.algorithm} VERIFICADA (${res.qrWindowStatus})`
              : `FALHA CRIPTOGRÁFICA (${res.reasonCode})`,
          cryptoStatus: res.cryptoStatus,
          revocationStatus: res.revocationStatus,
          keyId: res.keyId ?? parsedQr.payload.keyId,
          expiresAt: parsedQr.payload.qrValidUntil,
          sourceLabel: `API SILA • ${res.algorithm}`,
        });
      }
    } catch (err) {
      const code = err instanceof SilaApiError ? err.code : 'API_VERIFY_FAILED';
      setResult(await verifyOfflineEd25519(parsedQr, code));
    } finally {
      setIsVerifyingApi(false);
    }
  };

  const handleValidate = (val: string) => {
    setInputToken(val);
    void verifyViaApiIfApplicable(val);
  };

  const handleSimulateScan = (biNumber: string) => {
    setIsScanning(true);
    setTimeout(() => {
      setIsScanning(false);
      handleValidate(biNumber);
    }, 600);
  };

  const currentCitizen =
    citizens.find((c) => c.biNumber === result.biNumber || c.id === selectedCitizenId) || citizens[0];

  return (
    <div
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      className={`PublicVerifierApp min-h-screen transition-colors duration-300 flex flex-col justify-between p-4 md:p-8 pt-12 font-sans select-none relative touch-pan-y ${
        highContrast ? 'bg-white text-black' : 'bg-[#0c0d10] text-neutral-200'
      }`}
    >
      {swipeFeedback && (
        <div className="fixed top-20 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-amber-500 text-neutral-950 font-mono text-xs font-bold shadow-2xl animate-in fade-in zoom-in-90 duration-150">
          {swipeFeedback}
        </div>
      )}

      {/* HEADER WITH ACCESSIBILITY TOGGLE */}
      <div
        className={`max-w-xl mx-auto w-full flex items-center justify-between pb-4 border-b ${
          highContrast ? 'border-black' : 'border-neutral-800'
        }`}
      >
        <SilaLogo size="md" showSubtitle={true} />

        <div className="flex items-center gap-2">
          <button
            onClick={() => setHighContrast(!highContrast)}
            className={`px-3 py-1.5 rounded-full border text-xs font-mono font-bold flex items-center gap-1.5 transition-all shadow-sm active:scale-95 ${
              highContrast
                ? 'bg-black text-amber-300 border-black ring-2 ring-black'
                : 'bg-neutral-900/90 text-neutral-300 border-neutral-700 hover:text-white hover:border-amber-500'
            }`}
            title="Modo de Acessibilidade / Alto Contraste (Para leitura sob luz forte)"
          >
            <Sun className={`w-3.5 h-3.5 ${highContrast ? 'text-amber-300' : 'text-amber-400'}`} />
            <span className="text-[11px] uppercase tracking-wider">
              {highContrast ? 'MODO SOL / CONTRASTE' : 'ALTO CONTRASTE'}
            </span>
          </button>

          <button
            onClick={() => setShowRequestModal(true)}
            className="p-2.5 rounded-full bg-amber-500/15 hover:bg-amber-500/30 border border-amber-500/40 text-amber-400 transition-all shadow-sm active:scale-95"
            title="Solicitação 1ª Vez ou Renovação de BI (Upload & Dados Digital)"
          >
            <FileUp className="w-4 h-4" />
          </button>

          <div
            className={`hidden sm:flex items-center gap-1.5 px-3 py-1 rounded-full border text-xs font-mono font-bold ${
              highContrast
                ? 'bg-black text-white border-black'
                : 'bg-emerald-500/15 border-emerald-500/30 text-emerald-400'
            }`}
          >
            <ShieldCheck className="w-4 h-4" />
            <span>TERMINAL DE VERIFICAÇÃO</span>
          </div>
        </div>
      </div>

      {/* MAIN CONTAINER */}
      <div className="max-w-xl mx-auto w-full my-auto py-6 space-y-5">
        <div className="flex items-center justify-between gap-4">
          <div className="text-left space-y-1">
            <h1
              className={`text-2xl font-extrabold uppercase tracking-tight ${
                highContrast ? 'text-black font-black' : 'text-white'
              }`}
            >
              LEITOR PÚBLICO & OFICIAL DE BI ELETRÓNICO
            </h1>
            <p
              className={`text-xs font-mono ${
                highContrast ? 'text-neutral-800 font-bold' : 'text-neutral-400'
              }`}
            >
              Sistema Institucional de Validação Criptográfica GOV.AO CA • Ed25519 ({result.keyId})
            </p>
          </div>
          <button
            onClick={() => setShowRequestModal(true)}
            className="p-3.5 rounded-2xl bg-amber-500 hover:bg-amber-400 text-neutral-950 transition-all shadow-lg active:scale-95 flex-shrink-0"
            title="Submeter Pedido Digital (1ª Vez ou Renovação + Upload PDF/Imagem)"
          >
            <FileUp className="w-5 h-5" />
          </button>
        </div>

        {/* VALIDATION MODE SELECTOR */}
        <div className="space-y-2">
          <div
            className={`flex items-center justify-between p-1 rounded-2xl border font-mono text-xs ${
              highContrast ? 'bg-neutral-100 border-black' : 'bg-neutral-950 border-neutral-800'
            }`}
          >
            {MODES.map((m) => (
              <button
                key={m.id}
                onClick={() => setActiveMode(m.id)}
                className={`flex-1 py-2 px-2 rounded-xl flex items-center justify-center gap-1.5 font-bold transition-all ${
                  activeMode === m.id
                    ? highContrast
                      ? 'bg-black text-white shadow-md'
                      : 'bg-amber-500 text-neutral-950 shadow-lg'
                    : highContrast
                    ? 'text-neutral-700 hover:text-black'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                {m.icon}
                <span className="text-[10px] uppercase tracking-wider">{m.label}</span>
              </button>
            ))}
          </div>

          <div className="flex items-center justify-center gap-1 text-[9px] font-mono text-neutral-500 uppercase tracking-widest pt-0.5">
            <Hand className="w-3 h-3 text-amber-400 animate-pulse" />
            <span>DESLIZE (SWIPE ◄ ►) PARA ALTERNAR MODO</span>
          </div>
        </div>

        {/* MODE 1: SCANNER CANVAS */}
        {(activeMode === 'SCANNER' || activeMode === 'MANUAL') && (
          <div
            className={`relative rounded-3xl p-6 flex flex-col items-center justify-center min-h-[220px] shadow-2xl overflow-hidden group border-2 ${
              highContrast
                ? 'bg-white border-black text-black'
                : 'bg-[#13151c] border-dashed border-amber-500/40'
            }`}
          >
            {!highContrast && (
              <div className="absolute inset-0 bg-gradient-to-t from-neutral-900/60 via-transparent to-transparent pointer-events-none" />
            )}

            {isScanning || isVerifyingApi ? (
              <div className="flex flex-col items-center justify-center space-y-4">
                <div className="w-16 h-16 rounded-full bg-amber-500/20 border border-amber-500 flex items-center justify-center animate-pulse">
                  <Camera className="w-8 h-8 text-amber-500" />
                </div>
                <span
                  className={`text-xs font-mono uppercase tracking-widest font-bold animate-pulse ${
                    highContrast ? 'text-black' : 'text-amber-400'
                  }`}
                >
                  {isVerifyingApi
                    ? 'A VALIDAR ASSINATURA Ed25519 NA API SILA...'
                    : 'DECODIFICANDO TOKEN QR GOV.AO...'}
                </span>
              </div>
            ) : (
              <>
                <div
                  className={`w-16 h-16 rounded-2xl border flex items-center justify-center mb-3 ${
                    highContrast ? 'bg-amber-100 border-black' : 'bg-amber-500/10 border-amber-500/30'
                  }`}
                >
                  <QrCode className="w-8 h-8 text-amber-600" />
                </div>
                <span
                  className={`text-xs font-mono uppercase font-extrabold text-center ${
                    highContrast ? 'text-black' : 'text-neutral-300'
                  }`}
                >
                  POSICIONE O QR CODE DO BI OU INSIRA O PAYLOAD JSON / Nº BI
                </span>
                <span
                  className={`text-[10px] font-mono mt-1 ${
                    highContrast ? 'text-neutral-700 font-semibold' : 'text-neutral-500'
                  }`}
                >
                  Validação via API • Assinatura Ed25519 • keyId: {result.keyId}
                </span>
              </>
            )}

            {(isScanning || isVerifyingApi) && (
              <div className="absolute inset-x-0 top-1/2 h-0.5 bg-amber-500 shadow-[0_0_20px_#f59e0b] animate-ping" />
            )}
          </div>
        )}

        {/* DEMO SELECTOR */}
        {(activeMode === 'CITIZENS' || activeMode === 'SCANNER') && (
          <div className="space-y-2">
            <span
              className={`text-[10px] font-mono uppercase tracking-widest font-bold block text-center ${
                highContrast ? 'text-black' : 'text-neutral-500'
              }`}
            >
              TESTE INSTANTÂNEO DE LEITURA (CLIQUE PARA VALIDAR)
            </span>

            <div className="grid grid-cols-3 gap-2">
              {citizens.map((c) => (
                <button
                  key={c.id}
                  onClick={() => {
                    setSelectedCitizenId(c.id);
                    handleSimulateScan(c.biNumber);
                  }}
                  className={`flex flex-col items-center gap-1.5 p-3 rounded-2xl border transition-all ${
                    c.biNumber === result.biNumber
                      ? highContrast
                        ? 'bg-amber-200 border-2 border-black text-black font-extrabold shadow-md'
                        : 'bg-amber-500/15 border-amber-500/50 text-amber-300 shadow-lg'
                      : highContrast
                      ? 'bg-neutral-100 border-neutral-400 text-black hover:border-black'
                      : 'bg-neutral-900 border-neutral-800 text-neutral-400 hover:border-neutral-700 hover:text-white'
                  }`}
                >
                  <img
                    src={c.photoUrl}
                    alt={c.fullName}
                    className="w-10 h-10 rounded-full object-cover border border-amber-500/60"
                  />
                  <span className="text-xs font-bold uppercase truncate max-w-full">
                    {c.preferredName}
                  </span>
                  <span
                    className={`text-[10px] font-mono ${
                      highContrast ? 'text-black font-semibold' : 'text-neutral-500'
                    }`}
                  >
                    {c.biNumber}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* MANUAL INPUT BAR */}
        {(activeMode === 'MANUAL' || activeMode === 'SCANNER') && (
          <div className="space-y-2">
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Search
                  className={`w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 ${
                    highContrast ? 'text-black' : 'text-neutral-500'
                  }`}
                />
                <input
                  type="text"
                  value={inputToken}
                  onChange={(e) => handleValidate(e.target.value)}
                  placeholder="Digite o Número do BI ou JSON QR Ed25519..."
                  className={`w-full rounded-2xl pl-10 pr-4 py-3 text-xs font-mono font-semibold focus:outline-none ${
                    highContrast
                      ? 'bg-white border-2 border-black text-black placeholder-neutral-600 focus:border-amber-500'
                      : 'bg-[#13151c] border border-neutral-800 text-white placeholder-neutral-500 focus:border-amber-500/50'
                  }`}
                />
              </div>
              <button
                onClick={() => handleValidate(inputToken)}
                disabled={isVerifyingApi}
                className="px-6 py-3 bg-amber-500 hover:bg-amber-400 text-neutral-950 rounded-2xl font-mono text-xs font-bold transition-all shrink-0 shadow-lg disabled:opacity-60"
              >
                {isVerifyingApi ? 'A VERIFICAR...' : 'VALIDAR'}
              </button>
            </div>

            {isApiConfigured() && !hasApiAuthToken() && (
              <input
                type="password"
                value={verifierTokenInput}
                onChange={(e) => {
                  setVerifierTokenInput(e.target.value);
                  setApiAuthToken(e.target.value);
                }}
                placeholder="Token Firebase Bearer (apenas em memória para verificação online Ed25519)"
                className={`w-full rounded-xl px-3 py-2 text-[10px] font-mono focus:outline-none ${
                  highContrast
                    ? 'bg-white border border-black text-black'
                    : 'bg-neutral-950 border border-neutral-800 text-neutral-300'
                }`}
              />
            )}

            {tryParseEd25519Qr(inputToken) && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="text"
                  value={offlinePubKeyPem}
                  onChange={(e) => setOfflinePubKeyPem(e.target.value)}
                  placeholder="Chave pública SPKI PEM offline (opcional, só em memória)"
                  className={`w-full rounded-xl px-3 py-2 text-[10px] font-mono focus:outline-none ${
                    highContrast
                      ? 'bg-white border border-black text-black'
                      : 'bg-neutral-950 border border-neutral-800 text-neutral-300'
                  }`}
                />
                <input
                  type="text"
                  value={offlineRevocationJson}
                  onChange={(e) => setOfflineRevocationJson(e.target.value)}
                  placeholder="Lista de revogação assinada JSON (opcional offline)"
                  className={`w-full rounded-xl px-3 py-2 text-[10px] font-mono focus:outline-none ${
                    highContrast
                      ? 'bg-white border border-black text-black'
                      : 'bg-neutral-950 border border-neutral-800 text-neutral-300'
                  }`}
                />
              </div>
            )}
          </div>
        )}

        {/* OFFICIAL INSTITUTIONAL CERTIFICATE RESULT */}
        <div
          className={`rounded-3xl p-6 border transition-all shadow-2xl relative overflow-hidden ${
            highContrast
              ? result.valid
                ? 'bg-emerald-100 border-4 border-emerald-700 text-black'
                : 'bg-red-100 border-4 border-red-700 text-black'
              : result.valid
              ? 'bg-gradient-to-br from-emerald-950/40 via-[#11161b] to-emerald-950/30 border-emerald-500/60 shadow-[0_0_25px_rgba(16,185,129,0.15)]'
              : 'bg-gradient-to-br from-red-950/40 via-[#161113] to-red-950/30 border-red-500/60 shadow-[0_0_25px_rgba(239,68,68,0.15)]'
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-4">
              <div
                className={`w-14 h-14 rounded-2xl flex items-center justify-center shrink-0 border ${
                  result.valid
                    ? 'bg-emerald-500/20 text-emerald-600 border-emerald-500/40'
                    : 'bg-red-500/20 text-red-600 border-red-500/40'
                }`}
              >
                {result.valid ? (
                  <CheckCircle2 className="w-8 h-8" />
                ) : (
                  <AlertTriangle className="w-8 h-8" />
                )}
              </div>
              <div className="flex flex-col">
                <span
                  className={`text-base font-extrabold uppercase tracking-tight ${
                    highContrast
                      ? 'text-black font-black'
                      : result.valid
                      ? 'text-emerald-300'
                      : 'text-red-300'
                  }`}
                >
                  {result.valid
                    ? result.revocationStatus === 'REVOCATION_STATUS_UNKNOWN'
                      ? '✔ ASSINATURA OFFLINE VÁLIDA (REVOGAÇÃO DESCONHECIDA)'
                      : '✔ DOCUMENTO VERIFICADO'
                    : result.cryptoStatus === 'DEMO_UNVERIFIED_OFFLINE'
                    ? '⚠ PRÉ-VISUALIZAÇÃO DEMO LOCAL'
                    : '✖ FALHA NA AUTENTICAÇÃO'}
                </span>
                <span
                  className={`text-xs font-mono font-semibold mt-0.5 ${
                    highContrast ? 'text-neutral-900 font-bold' : 'text-neutral-300'
                  }`}
                >
                  {result.statusText}
                </span>
              </div>
            </div>

            <div className="flex flex-col items-end gap-1 shrink-0">
              <span
                className={`px-2.5 py-0.5 rounded-full border text-[9px] font-mono font-bold ${
                  result.cryptoStatus === 'CRYPTOGRAPHICALLY_VALID'
                    ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-400'
                    : result.cryptoStatus === 'DEMO_UNVERIFIED_OFFLINE'
                    ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                    : 'bg-red-500/20 border-red-500/40 text-red-300'
                }`}
              >
                {result.cryptoStatus}
              </span>
              <span
                className={`px-2.5 py-0.5 rounded-full border text-[9px] font-mono font-bold ${
                  result.revocationStatus === 'ACTIVE'
                    ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                    : result.revocationStatus === 'REVOKED' ||
                      result.revocationStatus === 'SUPERSEDED'
                    ? 'bg-red-500/20 border-red-500/40 text-red-300'
                    : 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                }`}
              >
                {result.revocationStatus}
              </span>
            </div>
          </div>

          {result.offlineNote && (
            <div className="mt-3 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-[10px] font-mono text-amber-300 space-y-1">
              <div className="font-bold uppercase tracking-wider">LIMITES DA VERIFICAÇÃO OFFLINE</div>
              <div>{result.offlineNote}</div>
            </div>
          )}

          {(result.valid || result.isLifetime !== undefined) && currentCitizen && (
            <div
              className={`mt-6 pt-6 border-t grid grid-cols-1 sm:grid-cols-3 gap-4 items-center ${
                highContrast ? 'border-black' : 'border-emerald-500/20'
              }`}
            >
              <div className="flex items-center gap-3">
                <img
                  src={currentCitizen.photoUrl}
                  alt={currentCitizen.fullName}
                  className="w-16 h-16 rounded-full object-cover border-2 border-emerald-600"
                />
                <div className="flex flex-col">
                  <span className={`text-sm font-bold ${highContrast ? 'text-black' : 'text-white'}`}>
                    {result.name || currentCitizen.fullName}
                  </span>
                  <span
                    className={`text-xs font-mono font-bold ${
                      highContrast ? 'text-amber-800' : 'text-amber-400'
                    }`}
                  >
                    {formatBiNumber(result.biNumber || '')}
                  </span>
                </div>
              </div>

              <div className="sm:col-span-2 grid grid-cols-2 gap-3 text-xs font-mono">
                <div
                  className={`p-2.5 rounded-xl border ${
                    highContrast
                      ? 'bg-white border-black text-black'
                      : 'bg-neutral-900/80 border-neutral-800'
                  }`}
                >
                  <span
                    className={`text-[9px] uppercase block ${
                      highContrast ? 'text-neutral-700 font-bold' : 'text-neutral-500'
                    }`}
                  >
                    VALIDADE DOCUMENTAL
                  </span>
                  <span className="font-semibold">
                    {result.isLifetime === true
                      ? 'VITALÍCIO (Lei n.º 4/09 e 3/21)'
                      : result.expiresAt
                      ? new Date(result.expiresAt).toLocaleDateString('pt-AO')
                      : 'Não declarada no QR'}
                  </span>
                </div>
                <div
                  className={`p-2.5 rounded-xl border ${
                    highContrast
                      ? 'bg-white border-black text-black'
                      : 'bg-neutral-900/80 border-neutral-800'
                  }`}
                >
                  <span
                    className={`text-[9px] uppercase block ${
                      highContrast ? 'text-neutral-700 font-bold' : 'text-neutral-500'
                    }`}
                  >
                    NACIONALIDADE
                  </span>
                  <span className="font-semibold">{currentCitizen.nationality}</span>
                </div>
                <div
                  className={`p-2.5 rounded-xl border col-span-2 ${
                    highContrast
                      ? 'bg-white border-black text-black'
                      : 'bg-neutral-900/80 border-neutral-800'
                  }`}
                >
                  <span
                    className={`text-[9px] uppercase block ${
                      highContrast ? 'text-neutral-700 font-bold' : 'text-neutral-500'
                    }`}
                  >
                    ORIGEM DA VALIDAÇÃO
                  </span>
                  <span className="font-semibold truncate block">{result.sourceLabel}</span>
                </div>
              </div>
            </div>
          )}

          {/* Cryptographic Signature Footer */}
          <div
            className={`mt-4 pt-3 border-t flex items-center justify-between text-[10px] font-mono ${
              highContrast
                ? 'border-black text-black font-bold'
                : 'border-neutral-800/80 text-neutral-500'
            }`}
          >
            <span className="flex items-center gap-1">
              <Lock className="w-3 h-3 text-emerald-600" />
              <span>ASSINATURA DIGITAL Ed25519 • keyId: {result.keyId}</span>
            </span>
            <span
              className={
                highContrast
                  ? 'text-black font-extrabold truncate max-w-[180px]'
                  : 'text-amber-400/80 font-bold truncate max-w-[180px]'
              }
            >
              {result.signature}
            </span>
          </div>
        </div>
      </div>

      {/* FOOTER & PORTAL SWITCHER HELPER */}
      <div
        className={`max-w-xl mx-auto w-full flex items-center justify-between pt-6 border-t text-xs font-mono ${
          highContrast ? 'border-black text-black font-bold' : 'border-neutral-800 text-neutral-500'
        }`}
      >
        <span>REPÚBLICA DE ANGOLA • SILA DIGITAL IDENTITY</span>

        <div className="flex items-center gap-3">
          {onOpenCitizenPwa && (
            <button
              onClick={onOpenCitizenPwa}
              className={`underline font-semibold ${
                highContrast ? 'text-black' : 'text-amber-400 hover:text-amber-300'
              }`}
            >
              Cidadão PWA &gt;
            </button>
          )}
          {onOpenAdminPortal && (
            <button
              onClick={onOpenAdminPortal}
              className={`underline font-semibold ${
                highContrast ? 'text-black' : 'text-neutral-400 hover:text-white'
              }`}
            >
              Admin Portal &gt;
            </button>
          )}
        </div>
      </div>

      {showRequestModal && <BiRequestModal onClose={() => setShowRequestModal(false)} />}
    </div>
  );
};
