import React, { useRef, useState } from 'react';
import { Citizen } from '../../types/identity';
import { Lock, Fingerprint, Delete } from 'lucide-react';
import {
  unlockCitizen,
  requestAdminAuthentication
} from '../../services/accessControlService';

interface AppPinLockProps {
  citizen: Citizen;
  onUnlockCitizen: () => void;
  onUnlockAdmin?: () => void;
}

export const AppPinLock: React.FC<AppPinLockProps> = ({
  citizen,
  onUnlockCitizen,
  onUnlockAdmin
}) => {
  const inputRef = useRef<HTMLInputElement>(null);

  // Input buffer strictly for device keyboard acquisition
  const [inputBuffer, setInputBuffer] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [shake, setShake] = useState<boolean>(false);
  const [biometricScanning, setBiometricScanning] = useState<boolean>(false);
  const [isSuccess, setIsSuccess] = useState<boolean>(false);
  const [successLabel, setSuccessLabel] = useState<string>('Autenticado com Sucesso');

  // Maximum buffer limit for security
  const MAX_BUFFER_LENGTH = 8;

  /**
   * NATIVE DEVICE KEYBOARD HANDLER:
   * Accepts exclusively '0'-'9', '*', '#'
   * Pure input acquisition without embedded authorization logic
   */
  const handleNativeInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isSuccess) return;
    const sanitized = e.target.value.replace(/[^0-9*#]/g, '').slice(0, MAX_BUFFER_LENGTH);
    setErrorMsg(null);
    const isGrowing = sanitized.length > inputBuffer.length;
    setInputBuffer(sanitized);

    if (isGrowing) {
      evaluateInputSequence(sanitized);
    }
  };

  const handleBackspace = () => {
    if (inputBuffer.length > 0 && !isSuccess) {
      setErrorMsg(null);
      setInputBuffer(inputBuffer.slice(0, -1));
      inputRef.current?.focus();
    }
  };

  const handleClear = () => {
    if (!isSuccess) {
      setErrorMsg(null);
      setInputBuffer('');
      inputRef.current?.focus();
    }
  };

  /**
   * Delegates all authentication evaluation to the Access Control Service
   * The UI never grants ADMIN or elevation by itself.
   */
  const evaluateInputSequence = (sequence: string) => {
    // 1. Institutional sequence invocation check via Access Control Service
    if (sequence.startsWith('*') && sequence.endsWith('#') && sequence.length >= 6) {
      const authResult = requestAdminAuthentication({ secretSequence: sequence });
      if (authResult.success) {
        setIsSuccess(true);
        setSuccessLabel('Sessão Administrativa MJDH Iniciada');
        setTimeout(() => {
          setInputBuffer('');
          if (onUnlockAdmin) {
            onUnlockAdmin();
          } else {
            onUnlockCitizen();
          }
        }, 500);
        return;
      } else {
        triggerError('Código ou credencial institucional inválida.');
        return;
      }
    }

    // 2. Standard Citizen PIN length trigger (5 or 6 digits)
    if (sequence.length >= 5 && !sequence.includes('*') && !sequence.includes('#')) {
      const unlocked = unlockCitizen(sequence, citizen.biNumber);
      if (unlocked) {
        setIsSuccess(true);
        setSuccessLabel('Identidade do Cidadão Desbloqueada');
        setTimeout(() => {
          setInputBuffer('');
          onUnlockCitizen();
        }, 450);
      } else if (sequence.length >= 6) {
        triggerError('PIN incorreto. Tente novamente.');
      }
    }
  };

  const triggerError = (msg: string) => {
    setErrorMsg(msg);
    setShake(true);
    setTimeout(() => {
      setShake(false);
      setInputBuffer('');
      inputRef.current?.focus();
    }, 600);
  };

  const handleBiometricAuth = () => {
    setBiometricScanning(true);
    setTimeout(() => {
      setBiometricScanning(false);
      const unlocked = unlockCitizen('BIOMETRIC_OK', citizen.biNumber);
      if (unlocked) {
        setIsSuccess(true);
        setSuccessLabel('Biometria Validada');
        setTimeout(() => {
          setInputBuffer('');
          onUnlockCitizen();
        }, 450);
      }
    }, 600);
  };

  return (
    <div className="fixed inset-0 z-[100] flex flex-col items-center justify-between p-4 bg-[#07080a] text-white select-none overflow-y-auto animate-in fade-in duration-300 font-mono">

      {/* CENTER CONTENT: Citizen Profile & Device PIN Entry */}
      <div className="relative z-10 w-full max-w-xs my-auto py-2 flex flex-col items-center text-center space-y-4">
        
        {/* User Avatar */}
        <div className="flex flex-col items-center space-y-1.5">
          <div className="relative w-16 h-16 rounded-full p-0.5 bg-gradient-to-tr from-amber-500 via-amber-400/40 to-emerald-500/50 shadow-[0_0_20px_rgba(245,158,11,0.2)]">
            <img
              src={citizen.photoUrl}
              alt={citizen.fullName}
              className="w-full h-full object-cover rounded-full bg-neutral-900 border border-neutral-800"
            />
            <div className="absolute bottom-0 right-0 p-1 bg-amber-500 text-neutral-950 rounded-full shadow">
              <Lock className="w-3 h-3" />
            </div>
          </div>

          <div>
            <h2 className="text-sm font-bold text-white uppercase tracking-tight truncate max-w-[240px]">
              {citizen.fullName}
            </h2>
            <p className="text-[10px] text-amber-400 font-bold tracking-wider">
              IDENTIDADE DIGITAL ANGOLANA
            </p>
          </div>
        </div>

        {/* DEVICE KEYBOARD PIN INPUT */}
        <div className="w-full space-y-3 flex flex-col items-center">
          
          {/* Status Feedback */}
          <div className="min-h-[22px]">
            {isSuccess ? (
              <p className="text-xs text-emerald-400 font-bold tracking-tight">
                ✓ {successLabel}
              </p>
            ) : errorMsg ? (
              <p className="text-xs text-rose-400 font-bold animate-pulse">
                {errorMsg}
              </p>
            ) : (
              <p className="text-xs text-neutral-400">
                Introduza o PIN de acesso
              </p>
            )}
          </div>

          {/* BUFFER DISPLAY SLOTS (6 square indicators + native device keyboard input) */}
          <div
            onClick={() => inputRef.current?.focus()}
            className={`relative flex items-center justify-center gap-2.5 py-2 px-4 cursor-text ${shake ? 'animate-shake' : ''}`}
          >
            <input
              ref={inputRef}
              type="tel"
              inputMode="tel"
              autoComplete="off"
              autoFocus
              aria-label="PIN de acesso"
              value={inputBuffer}
              onChange={handleNativeInputChange}
              maxLength={MAX_BUFFER_LENGTH}
              className="absolute inset-0 w-full h-full opacity-0 cursor-text"
            />
            {Array.from({ length: 6 }).map((_, idx) => {
              const char = inputBuffer[idx];
              const isFilled = idx < inputBuffer.length;
              const isSymbol = char === '*' || char === '#';

              return (
                <div
                  key={idx}
                  className={`w-4 h-4 rounded-[3px] border flex items-center justify-center text-[10px] font-bold transition-all duration-200 pointer-events-none ${
                    isSuccess
                      ? 'bg-emerald-400 border-emerald-400 shadow-[0_0_10px_#10b981] scale-110'
                      : isFilled
                      ? isSymbol
                        ? 'bg-purple-500 border-purple-400 text-white shadow-[0_0_8px_#a855f7] scale-110'
                        : 'bg-amber-400 border-amber-400 shadow-[0_0_8px_#f59e0b] scale-110'
                      : 'bg-neutral-900 border-neutral-700/80'
                  }`}
                >
                  {isSymbol ? char : ''}
                </div>
              );
            })}
          </div>

          {/* CONTROLS BAR: BIOMETRICS, CLEAR, BACKSPACE */}
          <div className="w-full max-w-[260px] flex items-center justify-between px-2 pt-1">
            <button
              type="button"
              onClick={handleBiometricAuth}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 text-[10px] text-amber-400 font-bold transition-colors"
              title="Autenticação Biométrica"
            >
              <Fingerprint className={`w-3.5 h-3.5 ${biometricScanning ? 'animate-pulse text-emerald-400' : ''}`} />
              <span>BIOMETRIA</span>
            </button>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleClear}
                disabled={inputBuffer.length === 0}
                className="px-2 py-1 rounded-lg bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 text-[10px] text-neutral-400 hover:text-white font-bold transition-colors disabled:opacity-30"
                title="Limpar sequência"
              >
                LIMPAR
              </button>
              <button
                type="button"
                onClick={handleBackspace}
                disabled={inputBuffer.length === 0}
                className="p-1 rounded-lg bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 text-neutral-400 hover:text-white transition-colors disabled:opacity-30"
                title="Apagar último dígito"
              >
                <Delete className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* FOOTER: Security Enclave Indicator */}
      <div className="relative z-10 w-full max-w-xs flex items-center justify-between text-[10px] text-neutral-500 pt-2 border-t border-neutral-900">
        <div className="flex items-center gap-1.5">
          <Lock className="w-3 h-3 text-emerald-500" />
          <span>SESSÃO PROTEGIDA GOV.AO</span>
        </div>
        <span>SILA ID v2.4</span>
      </div>
    </div>
  );
};
