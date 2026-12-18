/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { PortalMode, Citizen } from './types/identity';
import { DEMO_CITIZENS } from './data/demoData';
import { CitizenPwaApp } from './components/citizen/CitizenPwaApp';
import { AdminPortalApp } from './components/admin/AdminPortalApp';
import { PublicVerifierApp } from './components/verifier/PublicVerifierApp';
import { AppPinLock } from './components/common/AppPinLock';
import { Settings, ShieldCheck, Lock, Smartphone, QrCode } from 'lucide-react';
import {
  hasVerifiedOperatorSession,
  lockApplication,
} from './services/accessControlService';
import { silaApiClient } from './lib/sila-api-client';

export default function App() {
  // App starts locked by security mandate
  const [isLocked, setIsLocked] = useState<boolean>(true);
  const [currentPortal, setCurrentPortal] = useState<PortalMode>('CITIZEN_PWA');
  const [initialAuthMode, setInitialAuthMode] = useState<'CITIZEN' | 'OPERATOR'>('CITIZEN');
  const [citizens] = useState<Citizen[]>(DEMO_CITIZENS);
  const [activeCitizen, setActiveCitizen] = useState<Citizen>(DEMO_CITIZENS[0]);
  const [showDevMenu, setShowDevMenu] = useState<boolean>(false);

  const handleSelectCitizen = (citizen: Citizen) => {
    setActiveCitizen(citizen);
  };

  /**
   * Lock application, revoke server-side opaque sessions, and purge credentials
   */
  const handleLockWallet = () => {
    void silaApiClient.logoutAuthSession('ALL');
    lockApplication();
    setInitialAuthMode('CITIZEN');
    setCurrentPortal('CITIZEN_PWA');
    setIsLocked(true);
  };

  /**
   * Unlock citizen flow (strictly after server PIN or WebAuthn verification)
   */
  const handleUnlockCitizen = () => {
    setIsLocked(false);
    setCurrentPortal('CITIZEN_PWA');
  };

  /**
   * Unlock admin flow (strictly after /api/auth/operator/session verification)
   */
  const handleUnlockAdmin = () => {
    if (!hasVerifiedOperatorSession()) {
      setInitialAuthMode('OPERATOR');
      setIsLocked(true);
      return;
    }
    setIsLocked(false);
    setCurrentPortal('ADMIN_PORTAL');
  };

  const handleOpenPortal = (target: PortalMode) => {
    if (target === 'ADMIN_PORTAL' && !hasVerifiedOperatorSession()) {
      setInitialAuthMode('OPERATOR');
      setIsLocked(true);
      return;
    }
    setCurrentPortal(target);
  };

  const adminVerified = hasVerifiedOperatorSession();

  return (
    <div className="relative min-h-screen bg-[#0c0d10] text-white selection:bg-amber-500 selection:text-neutral-950 font-sans">
      {/* Banking-Grade Access Lock Screen when opening app or locked */}
      {isLocked && (
        <AppPinLock
          citizen={activeCitizen}
          initialMode={initialAuthMode}
          onUnlockCitizen={handleUnlockCitizen}
          onUnlockAdmin={handleUnlockAdmin}
        />
      )}

      {/* PORTAL 1: CITIZEN PWA (Unique ID Card, Wallet, QR, Details) */}
      {!isLocked && currentPortal === 'CITIZEN_PWA' && (
        <CitizenPwaApp
          citizen={activeCitizen}
          onOpenAdminPortal={() => handleOpenPortal('ADMIN_PORTAL')}
          onOpenPublicVerifier={() => handleOpenPortal('PUBLIC_VERIFIER')}
          onLockWallet={handleLockWallet}
        />
      )}

      {/* PORTAL 2: ADMIN PORTAL GOVOS (Strictly gated on verified server operator session) */}
      {!isLocked && currentPortal === 'ADMIN_PORTAL' && adminVerified && (
        <AdminPortalApp
          citizens={citizens}
          onSelectCitizen={handleSelectCitizen}
          onOpenCitizenPwa={() => handleOpenPortal('CITIZEN_PWA')}
          onOpenPublicVerifier={() => handleOpenPortal('PUBLIC_VERIFIER')}
          onLogout={handleLockWallet}
        />
      )}

      {/* PORTAL 3: PUBLIC VERIFIER (Terminal de Verificação QR Oficial) */}
      {!isLocked && currentPortal === 'PUBLIC_VERIFIER' && (
        <PublicVerifierApp
          citizens={citizens}
          onOpenCitizenPwa={() => handleOpenPortal('CITIZEN_PWA')}
          onOpenAdminPortal={() => handleOpenPortal('ADMIN_PORTAL')}
        />
      )}

      {/* DISCRETE PORTAL NAVIGATION MENU (no unauthenticated admin bypass) */}
      {!isLocked && (
        <div className="fixed bottom-16 right-3 z-50 pointer-events-auto">
          {showDevMenu ? (
            <div className="bg-neutral-900/95 backdrop-blur-md border border-neutral-800 rounded-2xl shadow-2xl p-2 flex flex-col space-y-1.5 animate-in fade-in duration-150 font-mono">
              <div className="px-2 py-1 text-[10px] text-neutral-500 uppercase tracking-widest font-bold">
                Navegação Portais
              </div>
              <button
                onClick={() => {
                  handleOpenPortal('CITIZEN_PWA');
                  setShowDevMenu(false);
                }}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-semibold transition-all ${
                  currentPortal === 'CITIZEN_PWA'
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
                }`}
              >
                <Smartphone className="w-3.5 h-3.5 text-amber-400" />
                <span>Cidadão PWA</span>
              </button>

              <button
                onClick={() => {
                  handleOpenPortal('ADMIN_PORTAL');
                  setShowDevMenu(false);
                }}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-semibold transition-all ${
                  currentPortal === 'ADMIN_PORTAL'
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5 text-amber-400" />
                <span>{adminVerified ? 'Portal Admin' : 'Autenticar Operador'}</span>
              </button>

              <button
                onClick={() => {
                  handleOpenPortal('PUBLIC_VERIFIER');
                  setShowDevMenu(false);
                }}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-semibold transition-all ${
                  currentPortal === 'PUBLIC_VERIFIER'
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
                }`}
              >
                <QrCode className="w-3.5 h-3.5 text-amber-400" />
                <span>Terminal Verificador</span>
              </button>

              <button
                onClick={() => {
                  handleLockWallet();
                  setShowDevMenu(false);
                }}
                className="flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-semibold text-rose-400 hover:bg-rose-500/10 border border-transparent hover:border-rose-500/30 transition-all"
              >
                <Lock className="w-3.5 h-3.5 text-rose-400" />
                <span>Terminar Sessão</span>
              </button>

              <button
                onClick={() => setShowDevMenu(false)}
                className="pt-1 text-[10px] text-neutral-500 hover:text-neutral-300 text-center uppercase"
              >
                [Fechar]
              </button>
            </div>
          ) : (
            <button
              onClick={() => setShowDevMenu(true)}
              className="p-2 rounded-full bg-neutral-900/80 hover:bg-neutral-800 border border-neutral-800 text-neutral-500 hover:text-amber-400 transition-all shadow-lg active:scale-95 flex items-center justify-center opacity-40 hover:opacity-100"
              title="Menu de Portais"
            >
              <Settings className="w-4 h-4" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

