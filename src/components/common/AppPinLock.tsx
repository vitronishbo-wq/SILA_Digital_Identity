import React, { useState } from 'react';
import { Citizen } from '../../types/identity';
import {
  ChevronDown,
  Eye,
  EyeOff,
  Fingerprint,
  Globe,
  IdCard,
  KeyRound,
  Lock,
  LogIn,
  Mail,
  Scale,
  ShieldCheck,
  UserRound,
  Users,
} from 'lucide-react';
import { getApp } from 'firebase/app';
import {
  getAuth,
  inMemoryPersistence,
  setPersistence,
  signInWithEmailAndPassword,
} from 'firebase/auth';
import { db as _firebaseInitAnchor } from '../../lib/firebase';
import angolaLoginBackdrop from '../../assets/images/angola_login_backdrop_1797633015219.jpg';
import { SilaLogo } from './SilaLogo';
import {
  LOGIN_TRANSLATIONS,
  translateAuthErrorCode,
  type LoginLocale,
} from '../../i18n/loginTranslations';
import {
  applyVerifiedCitizenSession,
  applyVerifiedOperatorSession,
} from '../../services/accessControlService';
import {
  isWebAuthnBrowserSupported,
  silaApiClient,
  SilaApiError,
} from '../../lib/sila-api-client';
import type { BlindIdentifierNamespace } from '../../core/domain/identity';

interface AppPinLockProps {
  citizen: Citizen;
  initialMode?: 'CITIZEN' | 'OPERATOR';
  onUnlockCitizen: () => void;
  onUnlockAdmin?: () => void;
}

type InvalidField =
  | 'identifier'
  | 'pin'
  | 'operatorEmail'
  | 'operatorPassword'
  | 'operatorToken'
  | null;

export const AppPinLock: React.FC<AppPinLockProps> = ({
  citizen,
  initialMode = 'CITIZEN',
  onUnlockCitizen,
  onUnlockAdmin,
}) => {
  const [locale, setLocale] = useState<LoginLocale>('PT');
  const [authMode, setAuthMode] = useState<'CITIZEN' | 'OPERATOR'>(initialMode);
  const [namespace, setNamespace] = useState<BlindIdentifierNamespace>('BI');
  const [identifierValue, setIdentifierValue] = useState<string>('');
  const [pin, setPin] = useState<string>('');
  const [showPin, setShowPin] = useState<boolean>(false);
  const [operatorEmail, setOperatorEmail] = useState<string>('');
  const [operatorPassword, setOperatorPassword] = useState<string>('');
  const [showOperatorPassword, setShowOperatorPassword] = useState<boolean>(false);
  const [showManualToken, setShowManualToken] = useState<boolean>(false);
  const [operatorToken, setOperatorToken] = useState<string>('');
  const [showOperatorToken, setShowOperatorToken] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [biometricScanning, setBiometricScanning] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<InvalidField>(null);
  const [successLabel, setSuccessLabel] = useState<string | null>(null);
  const [backdropFailed, setBackdropFailed] = useState<boolean>(false);

  const t = LOGIN_TRANSLATIONS[locale];

  const clearFeedback = () => {
    setErrorMsg(null);
    setInvalidField(null);
    setSuccessLabel(null);
  };

  const mapAuthError = (err: unknown): string => {
    if (err instanceof SilaApiError) {
      return translateAuthErrorCode(t, err.code);
    }
    if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
      switch (err.code) {
        case 'auth/invalid-credential':
        case 'auth/wrong-password':
        case 'auth/user-not-found':
        case 'auth/invalid-email':
          return t.apiErrors.FIREBASE_INVALID_CREDENTIALS;
        case 'auth/user-disabled':
          return t.apiErrors.FIREBASE_USER_DISABLED;
        case 'auth/too-many-requests':
          return t.apiErrors.FIREBASE_TOO_MANY_REQUESTS;
        case 'auth/multi-factor-auth-required':
          return t.apiErrors.FIREBASE_MFA_REQUIRED;
        case 'auth/network-request-failed':
          return t.apiErrors.FIREBASE_NETWORK_ERROR;
        default:
          if (err.code.startsWith('auth/')) {
            return `${t.apiErrors.fallbackCodePrefix} (${err.code}).`;
          }
      }
    }
    return t.apiErrors.fallbackGeneric;
  };

  const handleCitizenPinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || biometricScanning) return;

    const cleanId = identifierValue.trim();
    const cleanPin = pin.trim();
    if (!cleanId) {
      setInvalidField('identifier');
      setErrorMsg(t.validationMissingIdentifier);
      return;
    }
    if (!/^\d{4,8}$/.test(cleanPin)) {
      setInvalidField('pin');
      setErrorMsg(t.validationInvalidPin);
      return;
    }

    clearFeedback();
    setIsSubmitting(true);
    try {
      const session = await silaApiClient.loginCitizenWithPin({
        namespace,
        identifierValue: cleanId,
        pin: cleanPin,
      });
      applyVerifiedCitizenSession({
        citizenUid: session.citizen.citizenUid,
        maskedIdentifier: session.citizen.maskedIdentifier,
        authMethod: 'PIN',
      });
      setPin('');
      setSuccessLabel(t.successCitizenSession);
      onUnlockCitizen();
    } catch (err) {
      setErrorMsg(mapAuthError(err));
      setPin('');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleBiometricAuth = async () => {
    if (biometricScanning || isSubmitting) return;
    if (!isWebAuthnBrowserSupported()) {
      setInvalidField(null);
      setErrorMsg(t.validationWebAuthnUnsupported);
      return;
    }
    const cleanId = identifierValue.trim();
    if (!cleanId) {
      setInvalidField('identifier');
      setErrorMsg(t.validationMissingBiometricIdentifier);
      return;
    }

    clearFeedback();
    setBiometricScanning(true);
    try {
      const session = await silaApiClient.authenticateCitizenWithWebAuthn({
        namespace,
        identifierValue: cleanId,
      });
      applyVerifiedCitizenSession({
        citizenUid: session.citizen.citizenUid,
        maskedIdentifier: session.citizen.maskedIdentifier,
        authMethod: 'BIOMETRIC',
      });
      setSuccessLabel(t.successBiometricSession);
      onUnlockCitizen();
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setBiometricScanning(false);
    }
  };

  const completeOperatorSession = async (firebaseBearerToken: string) => {
    const session = await silaApiClient.createOperatorSession({
      firebaseBearerToken,
      purpose: 'ABERTURA_SESSAO_OPERADOR_MJDH',
    });
    applyVerifiedOperatorSession({
      uid: session.operator.uid,
      role: session.operator.role,
      organization: session.operator.organization,
      territories: session.operator.territories,
      mfaVerified: session.operator.mfaVerified,
      authTimeSec: session.operator.authTimeSec,
      expiresAt: session.expiresAt,
    });
    setOperatorToken('');
    setSuccessLabel(t.successOperatorSession);
    if (onUnlockAdmin) {
      onUnlockAdmin();
    } else {
      onUnlockCitizen();
    }
  };

  const handleOperatorEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || biometricScanning) return;

    const cleanEmail = operatorEmail.trim();
    const rawPassword = operatorPassword;
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setInvalidField('operatorEmail');
      setErrorMsg(t.validationInvalidOperatorEmail);
      return;
    }
    if (!rawPassword) {
      setInvalidField('operatorPassword');
      setErrorMsg(t.validationMissingOperatorPassword);
      return;
    }

    clearFeedback();
    setIsSubmitting(true);
    try {
      void _firebaseInitAnchor;
      const auth = getAuth(getApp());
      await setPersistence(auth, inMemoryPersistence);
      const userCredential = await signInWithEmailAndPassword(auth, cleanEmail, rawPassword);
      setOperatorPassword('');
      const idToken = await userCredential.user.getIdToken(true);
      await completeOperatorSession(idToken);
    } catch (err) {
      setOperatorPassword('');
      setErrorMsg(mapAuthError(err));
    } finally {
      setOperatorPassword('');
      setIsSubmitting(false);
    }
  };

  const handleOperatorSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || biometricScanning) return;

    const cleanToken = operatorToken.trim();
    if (!cleanToken) {
      setInvalidField('operatorToken');
      setErrorMsg(t.validationMissingOperatorToken);
      return;
    }

    clearFeedback();
    setIsSubmitting(true);
    try {
      await completeOperatorSession(cleanToken);
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  const inputBaseClass =
    'w-full min-h-[46px] pl-10 pr-3 py-2.5 rounded-xl bg-[#07090d]/88 border text-sm text-white placeholder:text-neutral-400 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/90';

  return (
    <div
      data-citizen-jurisdiction={citizen.nationality}
      className="fixed inset-0 z-[100] bg-[#06070a] text-white overflow-y-auto overflow-x-hidden font-sans"
    >
      {/* Clean scenic backdrop without embedded mockup card/text */}
      <div className="fixed inset-0 pointer-events-none select-none overflow-hidden" aria-hidden="true">
        {!backdropFailed ? (
          <img
            src={angolaLoginBackdrop}
            alt={t.backdropLabel}
            onError={() => setBackdropFailed(true)}
            className="w-full h-full sila-login-backdrop-img"
          />
        ) : (
          <div className="w-full h-full bg-[radial-gradient(circle_at_25%_25%,rgba(180,120,24,0.22),transparent_55%),radial-gradient(circle_at_80%_70%,rgba(217,155,38,0.18),transparent_50%),linear-gradient(180deg,#08090d_0%,#050608_100%)]" />
        )}
        <div className="absolute inset-0 sila-login-scrim" />
      </div>

      <div className="relative z-10 min-h-dvh flex flex-col justify-between px-4 sm:px-6 lg:px-10 py-4 sm:py-6 gap-5">
        {/* Top institutional crest & PT/EN/FR selector */}
        <header className="w-full max-w-7xl mx-auto flex flex-col sm:grid sm:grid-cols-[1fr_auto_1fr] items-center sm:items-start gap-3 sm:gap-4">
          <div className="hidden sm:block" aria-hidden="true" />

          <div className="order-2 sm:order-none flex flex-col items-center text-center">
            <SilaLogo
              size="lg"
              showSubtitle={false}
              className="justify-center [&_span]:text-amber-300"
            />
            <p className="mt-2 text-xs sm:text-sm font-extrabold tracking-[0.28em] text-amber-400 uppercase">
              {t.headerCountry}
            </p>
            <p className="mt-0.5 text-sm sm:text-lg font-extrabold tracking-[0.14em] sm:tracking-[0.18em] text-white uppercase drop-shadow-sm">
              {t.headerPlatformTitle}
            </p>
            <p className="mt-1 text-[10px] sm:text-[11px] font-medium tracking-[0.14em] text-neutral-200 uppercase max-w-[34rem]">
              {t.headerTagline}
            </p>
          </div>

          <div className="order-1 sm:order-none self-end sm:justify-self-end">
            <div className="relative inline-flex items-center rounded-xl bg-[#0b0d12]/88 backdrop-blur-md border border-amber-400/35 hover:border-amber-400/65 transition-colors">
              <Globe
                className="w-4 h-4 text-amber-400 ml-3 pointer-events-none shrink-0"
                aria-hidden="true"
              />
              <select
                aria-label={t.languageSelectorAria}
                value={locale}
                onChange={(e) => {
                  const next = e.target.value as LoginLocale;
                  setLocale(next);
                  clearFeedback();
                }}
                className="min-h-[44px] bg-transparent text-xs font-bold tracking-wider text-white pl-2 pr-7 py-2 rounded-xl appearance-none cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
              >
                <option value="PT" className="bg-[#0c0e13] text-white">
                  PT — Português
                </option>
                <option value="EN" className="bg-[#0c0e13] text-white">
                  EN — English
                </option>
                <option value="FR" className="bg-[#0c0e13] text-white">
                  FR — Français
                </option>
              </select>
              <span
                className="pointer-events-none absolute right-2.5 text-[10px] text-amber-300"
                aria-hidden="true"
              >
                ▾
              </span>
            </div>
          </div>
        </header>

        {/* Central smoked-glass authentication card */}
        <main className="flex-1 flex items-center justify-center py-2 sm:py-4">
          <section
            aria-labelledby="sila-login-card-title"
            className="relative w-full max-w-[430px] mt-6 sm:mt-4 rounded-[24px] bg-[#0b0d12]/86 backdrop-blur-xl border border-amber-400/40 shadow-[0_24px_80px_rgba(0,0,0,0.88)] px-5 sm:px-7 pt-10 pb-6"
          >
            {/* Top centered metallic-gold circular badge */}
            <div
              className="absolute -top-7 left-1/2 -translate-x-1/2 w-14 h-14 rounded-full bg-gradient-to-b from-amber-300/30 via-[#171209] to-[#0b0d12] border border-amber-400/65 shadow-[0_0_24px_rgba(245,158,11,0.35)] flex items-center justify-center text-amber-300"
              aria-hidden="true"
            >
              {authMode === 'CITIZEN' ? (
                <UserRound className="w-6 h-6" />
              ) : (
                <ShieldCheck className="w-6 h-6" />
              )}
            </div>

            {/* Citizen vs Operator switcher */}
            <div
              role="group"
              aria-label={t.modeSwitcherAria}
              className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-black/55 border border-white/10 mb-5"
            >
              <button
                type="button"
                aria-pressed={authMode === 'CITIZEN'}
                onClick={() => {
                  setAuthMode('CITIZEN');
                  clearFeedback();
                }}
                className={`min-h-[44px] px-3 rounded-lg text-xs sm:text-sm font-semibold whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                  authMode === 'CITIZEN'
                    ? 'bg-gradient-to-r from-[#d4972a] to-[#eab34a] text-[#090a0d] shadow-sm'
                    : 'text-neutral-200 hover:text-white hover:bg-white/5'
                }`}
              >
                {t.modeCitizen}
              </button>
              <button
                type="button"
                aria-pressed={authMode === 'OPERATOR'}
                onClick={() => {
                  setAuthMode('OPERATOR');
                  clearFeedback();
                }}
                className={`min-h-[44px] px-3 rounded-lg text-xs sm:text-sm font-semibold whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                  authMode === 'OPERATOR'
                    ? 'bg-gradient-to-r from-[#d4972a] to-[#eab34a] text-[#090a0d] shadow-sm'
                    : 'text-neutral-200 hover:text-white hover:bg-white/5'
                }`}
              >
                {t.modeOperator}
              </button>
            </div>

            <div className="text-center mb-5">
              <h1
                id="sila-login-card-title"
                className="text-xl sm:text-[22px] font-bold tracking-tight text-white"
              >
                {authMode === 'CITIZEN' ? t.citizenCardTitle : t.operatorCardTitle}
              </h1>
              <p className="mt-1 text-xs sm:text-[13px] text-neutral-300 leading-relaxed">
                {authMode === 'CITIZEN' ? t.citizenCardSubtitle : t.operatorCardSubtitle}
              </p>
            </div>

            {/* Live region for status and validation errors */}
            <div aria-live="polite" className="space-y-2 mb-4 empty:hidden">
              {successLabel && (
                <div
                  role="status"
                  className="p-3 rounded-xl bg-emerald-950/75 border border-emerald-400/50 text-xs text-emerald-200 font-semibold"
                >
                  {successLabel}
                </div>
              )}

              {errorMsg && (
                <div
                  id="sila-login-error"
                  role="alert"
                  className="p-3 rounded-xl bg-rose-950/80 border border-rose-400/55 text-xs text-rose-100 leading-relaxed"
                >
                  {errorMsg}
                </div>
              )}
            </div>

            {authMode === 'CITIZEN' ? (
              <form onSubmit={handleCitizenPinSubmit} noValidate className="space-y-3.5">
                <div className="space-y-1.5">
                  <span className="block text-[11px] font-semibold uppercase tracking-wider text-neutral-300">
                    {t.documentTypeLabel}
                  </span>
                  <div
                    role="group"
                    aria-label={t.documentTypeLabel}
                    className="grid grid-cols-3 gap-1.5"
                  >
                    {(['BI', 'NIF', 'PASSPORT'] as const).map((ns) => (
                      <button
                        key={ns}
                        type="button"
                        aria-pressed={namespace === ns}
                        onClick={() => {
                          setNamespace(ns);
                          clearFeedback();
                        }}
                        className={`min-h-[44px] px-2 rounded-xl border text-xs font-bold tracking-wide transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                          namespace === ns
                            ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                            : 'bg-[#07090d]/80 border-white/15 text-neutral-300 hover:text-white hover:border-white/30'
                        }`}
                      >
                        {t.namespaces[ns]}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="sila-citizen-identifier"
                    className="block text-xs font-semibold text-neutral-200"
                  >
                    {t.identifierLabels[namespace]}
                  </label>
                  <div className="relative">
                    <IdCard
                      className="w-4 h-4 text-neutral-300 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                      aria-hidden="true"
                    />
                    <input
                      id="sila-citizen-identifier"
                      name="identifierValue"
                      type="text"
                      autoComplete="username"
                      value={identifierValue}
                      onChange={(e) => {
                        setIdentifierValue(e.target.value);
                        if (invalidField === 'identifier') {
                          setInvalidField(null);
                          setErrorMsg(null);
                        }
                      }}
                      aria-invalid={invalidField === 'identifier'}
                      aria-describedby={errorMsg ? 'sila-login-error' : undefined}
                      placeholder={t.identifierPlaceholders[namespace]}
                      className={`${inputBaseClass} ${
                        invalidField === 'identifier'
                          ? 'border-rose-400/80'
                          : 'border-white/20 hover:border-white/35'
                      }`}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="sila-citizen-pin"
                    className="block text-xs font-semibold text-neutral-200"
                  >
                    {t.pinLabel}
                  </label>
                  <div className="relative">
                    <Lock
                      className="w-4 h-4 text-neutral-300 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                      aria-hidden="true"
                    />
                    <input
                      id="sila-citizen-pin"
                      name="pin"
                      type={showPin ? 'text' : 'password'}
                      inputMode="numeric"
                      autoComplete="current-password"
                      maxLength={8}
                      value={pin}
                      onChange={(e) => {
                        setPin(e.target.value.replace(/\D/g, '').slice(0, 8));
                        if (invalidField === 'pin') {
                          setInvalidField(null);
                          setErrorMsg(null);
                        }
                      }}
                      aria-invalid={invalidField === 'pin'}
                      aria-describedby={errorMsg ? 'sila-login-error' : undefined}
                      placeholder={t.pinPlaceholder}
                      className={`${inputBaseClass} pr-12 ${
                        invalidField === 'pin'
                          ? 'border-rose-400/80'
                          : 'border-white/20 hover:border-white/35'
                      }`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPin((prev) => !prev)}
                      aria-pressed={showPin}
                      aria-label={showPin ? t.hidePinAria : t.showPinAria}
                      className="absolute right-1 top-1/2 -translate-y-1/2 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-neutral-300 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                    >
                      {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isSubmitting || biometricScanning}
                  className="w-full min-h-[48px] px-4 rounded-xl bg-gradient-to-r from-[#d4972a] via-[#eab34a] to-[#c9871d] hover:from-[#e0a435] hover:to-[#d79628] text-[#090a0d] font-bold text-sm flex items-center justify-center gap-2 shadow-[0_10px_28px_rgba(212,151,42,0.28)] transition-colors disabled:opacity-55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0b0d12]"
                >
                  <LogIn className="w-4 h-4" aria-hidden="true" />
                  <span>{isSubmitting ? t.citizenSubmitLoading : t.citizenSubmitIdle}</span>
                </button>

                <div className="flex items-center gap-3 py-0.5" aria-hidden="true">
                  <span className="h-px flex-1 bg-white/15" />
                  <span className="text-xs font-medium text-neutral-300">{t.dividerOr}</span>
                  <span className="h-px flex-1 bg-white/15" />
                </div>

                <button
                  type="button"
                  onClick={handleBiometricAuth}
                  disabled={biometricScanning || isSubmitting}
                  className="w-full min-h-[48px] px-4 rounded-xl border border-white/25 bg-black/45 hover:bg-black/65 hover:border-amber-400/60 text-white font-semibold text-sm flex items-center justify-center gap-2.5 transition-colors disabled:opacity-55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                >
                  <Fingerprint className="w-5 h-5 text-amber-300 shrink-0" aria-hidden="true" />
                  <span>{biometricScanning ? t.biometricLoading : t.biometricIdle}</span>
                </button>
              </form>
            ) : (
              <div className="space-y-4">
                <form onSubmit={handleOperatorEmailSubmit} noValidate className="space-y-3.5">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="sila-operator-email"
                      className="block text-xs font-semibold text-neutral-200"
                    >
                      {t.operatorEmailLabel}
                    </label>
                    <div className="relative">
                      <Mail
                        className="w-4 h-4 text-neutral-300 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                        aria-hidden="true"
                      />
                      <input
                        id="sila-operator-email"
                        name="operatorEmail"
                        type="email"
                        autoComplete="email"
                        value={operatorEmail}
                        onChange={(e) => {
                          setOperatorEmail(e.target.value);
                          if (invalidField === 'operatorEmail') {
                            setInvalidField(null);
                            setErrorMsg(null);
                          }
                        }}
                        aria-invalid={invalidField === 'operatorEmail'}
                        aria-describedby={errorMsg ? 'sila-login-error' : undefined}
                        placeholder={t.operatorEmailPlaceholder}
                        className={`${inputBaseClass} ${
                          invalidField === 'operatorEmail'
                            ? 'border-rose-400/80'
                            : 'border-white/20 hover:border-white/35'
                        }`}
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="sila-operator-password"
                      className="block text-xs font-semibold text-neutral-200"
                    >
                      {t.operatorPasswordLabel}
                    </label>
                    <div className="relative">
                      <Lock
                        className="w-4 h-4 text-neutral-300 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                        aria-hidden="true"
                      />
                      <input
                        id="sila-operator-password"
                        name="operatorPassword"
                        type={showOperatorPassword ? 'text' : 'password'}
                        autoComplete="current-password"
                        value={operatorPassword}
                        onChange={(e) => {
                          setOperatorPassword(e.target.value);
                          if (invalidField === 'operatorPassword') {
                            setInvalidField(null);
                            setErrorMsg(null);
                          }
                        }}
                        aria-invalid={invalidField === 'operatorPassword'}
                        aria-describedby={errorMsg ? 'sila-login-error' : undefined}
                        placeholder={t.operatorPasswordPlaceholder}
                        className={`${inputBaseClass} pr-12 ${
                          invalidField === 'operatorPassword'
                            ? 'border-rose-400/80'
                            : 'border-white/20 hover:border-white/35'
                        }`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowOperatorPassword((prev) => !prev)}
                        aria-pressed={showOperatorPassword}
                        aria-label={
                          showOperatorPassword
                            ? t.hideOperatorPasswordAria
                            : t.showOperatorPasswordAria
                        }
                        className="absolute right-1 top-1/2 -translate-y-1/2 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-neutral-300 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                      >
                        {showOperatorPassword ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={isSubmitting || biometricScanning}
                    className="w-full min-h-[48px] px-4 rounded-xl bg-gradient-to-r from-[#d4972a] via-[#eab34a] to-[#c9871d] hover:from-[#e0a435] hover:to-[#d79628] text-[#090a0d] font-bold text-sm flex items-center justify-center gap-2 shadow-[0_10px_28px_rgba(212,151,42,0.28)] transition-colors disabled:opacity-55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0b0d12]"
                  >
                    <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                    <span>{isSubmitting ? t.operatorSubmitLoading : t.operatorSubmitIdle}</span>
                  </button>
                </form>

                <div className="pt-1 border-t border-white/10">
                  <button
                    type="button"
                    aria-expanded={showManualToken}
                    aria-controls="sila-manual-token-panel"
                    onClick={() => {
                      setShowManualToken((prev) => !prev);
                      clearFeedback();
                    }}
                    className="w-full min-h-[44px] px-2 flex items-center justify-between text-xs font-medium text-neutral-300 hover:text-amber-300 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                  >
                    <span>
                      {showManualToken ? t.operatorManualToggleHide : t.operatorManualToggleShow}
                    </span>
                    <ChevronDown
                      className={`w-4 h-4 transition-transform ${showManualToken ? 'rotate-180' : ''}`}
                      aria-hidden="true"
                    />
                  </button>

                  {showManualToken && (
                    <form
                      id="sila-manual-token-panel"
                      onSubmit={handleOperatorSubmit}
                      noValidate
                      className="mt-2.5 space-y-3"
                    >
                      <div className="space-y-1.5">
                        <label
                          htmlFor="sila-operator-token"
                          className="block text-xs font-semibold text-neutral-200"
                        >
                          {t.operatorTokenLabel}
                        </label>
                        <div className="relative">
                          <KeyRound
                            className="w-4 h-4 text-neutral-300 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                            aria-hidden="true"
                          />
                          <input
                            id="sila-operator-token"
                            name="operatorToken"
                            type={showOperatorToken ? 'text' : 'password'}
                            autoComplete="off"
                            value={operatorToken}
                            onChange={(e) => {
                              setOperatorToken(e.target.value);
                              if (invalidField === 'operatorToken') {
                                setInvalidField(null);
                                setErrorMsg(null);
                              }
                            }}
                            aria-invalid={invalidField === 'operatorToken'}
                            aria-describedby={errorMsg ? 'sila-login-error' : undefined}
                            placeholder={t.operatorTokenPlaceholder}
                            className={`${inputBaseClass} pr-12 ${
                              invalidField === 'operatorToken'
                                ? 'border-rose-400/80'
                                : 'border-white/20 hover:border-white/35'
                            }`}
                          />
                          <button
                            type="button"
                            onClick={() => setShowOperatorToken((prev) => !prev)}
                            aria-pressed={showOperatorToken}
                            aria-label={
                              showOperatorToken ? t.hideOperatorTokenAria : t.showOperatorTokenAria
                            }
                            className="absolute right-1 top-1/2 -translate-y-1/2 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-neutral-300 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                          >
                            {showOperatorToken ? (
                              <EyeOff className="w-4 h-4" />
                            ) : (
                              <Eye className="w-4 h-4" />
                            )}
                          </button>
                        </div>
                      </div>

                      <button
                        type="submit"
                        disabled={isSubmitting || biometricScanning}
                        className="w-full min-h-[46px] px-4 rounded-xl border border-white/25 bg-black/45 hover:bg-black/65 hover:border-amber-400/60 text-white font-semibold text-xs flex items-center justify-center gap-2 transition-colors disabled:opacity-55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                      >
                        <KeyRound className="w-4 h-4 text-amber-300" aria-hidden="true" />
                        <span>
                          {isSubmitting ? t.operatorSubmitLoading : t.operatorManualSubmitIdle}
                        </span>
                      </button>
                    </form>
                  )}
                </div>
              </div>
            )}

            <p className="mt-4 pt-3 border-t border-white/10 text-center text-[11px] font-medium tracking-wider uppercase text-neutral-300">
              {t.sessionVerifiedBadge}
            </p>
          </section>
        </main>

        {/* Bottom institutional 3 pillars & Angola Digital signature */}
        <footer className="w-full max-w-7xl mx-auto flex flex-col lg:grid lg:grid-cols-[1fr_auto_1fr] items-center lg:items-end gap-4 pb-1">
          <div className="hidden lg:block" aria-hidden="true" />

          <div
            role="region"
            aria-label={t.footerPillarsAria}
            className="w-full sm:w-auto rounded-2xl bg-[#0b0d12]/78 backdrop-blur-md border border-amber-400/25 px-4 sm:px-6 py-3 grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-0 sm:divide-x sm:divide-amber-400/20"
          >
            <div className="flex sm:flex-col items-center justify-center gap-2 sm:gap-1.5 sm:px-5 text-center">
              <ShieldCheck className="w-5 h-5 text-amber-400 shrink-0" aria-hidden="true" />
              <span className="text-xs font-medium text-neutral-100 whitespace-nowrap">
                {t.pillarSecurity}
              </span>
            </div>
            <div className="flex sm:flex-col items-center justify-center gap-2 sm:gap-1.5 sm:px-5 text-center">
              <Scale className="w-5 h-5 text-amber-400 shrink-0" aria-hidden="true" />
              <span className="text-xs font-medium text-neutral-100 whitespace-nowrap">
                {t.pillarStateServices}
              </span>
            </div>
            <div className="flex sm:flex-col items-center justify-center gap-2 sm:gap-1.5 sm:px-5 text-center">
              <Users className="w-5 h-5 text-amber-400 shrink-0" aria-hidden="true" />
              <span className="text-xs font-medium text-neutral-100 whitespace-nowrap">
                {t.pillarDigitalCitizenship}
              </span>
            </div>
          </div>

          <div className="lg:justify-self-end text-center lg:text-right">
            <p className="text-sm sm:text-base font-extrabold text-amber-400 leading-tight">
              {t.signatureBrand}
            </p>
            <p className="text-xs text-neutral-200 mt-0.5">{t.signatureTagline}</p>
          </div>
        </footer>
      </div>
    </div>
  );
};
