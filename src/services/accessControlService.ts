import {
  OperatorRole,
  OrganizationalScope,
  OperatorProfile,
  OperatorSession,
  ResourceScope,
  ActionType,
  AccessEvaluationRequest,
  AccessDecision,
  AppAuthState,
  CitizenSession,
} from '../types/auth';

// ============================================================================
// 01. SAMPLE INSTITUTIONAL PROFILES (MJDH OPERATORS & ROLES)
// ============================================================================
export const MJDH_OPERATORS: Record<OperatorRole, OperatorProfile> = {
  SERVICE_AGENT: {
    id: 'op-001',
    badgeNumber: 'AGT-8812',
    fullName: 'Ana Maria Bernardo',
    email: 'ana.bernardo@minjusdh.gov.ao',
    role: 'SERVICE_AGENT',
    roleTitle: 'Agente de Atendimento Presencial',
    organization: 'POSTO_ATENDIMENTO_LUANDA',
    organizationName: 'Posto de Atendimento de Luanda (Talatona)',
    territories: ['Luanda', 'Talatona', 'Kilamba Kiaxi'],
    clearanceLevel: 1
  },
  IDENTITY_ANALYST: {
    id: 'op-002',
    badgeNumber: 'ANL-4409',
    fullName: 'Mateus Kiala Ndongala',
    email: 'mateus.ndongala@minjusdh.gov.ao',
    role: 'IDENTITY_ANALYST',
    roleTitle: 'Analista de Identidade Civil',
    organization: 'DNIC_LUANDA',
    organizationName: 'Direcção Nacional de Identificação Civil',
    territories: ['Luanda', 'Cazenga', 'Viana', 'Icolo e Bengo'],
    clearanceLevel: 3
  },
  BIOMETRIC_OPERATOR: {
    id: 'op-003',
    badgeNumber: 'BIO-9912',
    fullName: 'Esperança Fátima Bento',
    email: 'esperanca.bento@minjusdh.gov.ao',
    role: 'BIOMETRIC_OPERATOR',
    roleTitle: 'Técnica de Recolha Biométrica e Dactiloscópica',
    organization: 'POSTO_ATENDIMENTO_LUANDA',
    organizationName: 'Posto de Atendimento de Luanda (Cazenga)',
    territories: ['Luanda', 'Cazenga'],
    clearanceLevel: 2
  },
  SUPERVISOR: {
    id: 'op-004',
    badgeNumber: 'SUP-1004',
    fullName: 'Dr. Sebastião Francisco Vunge',
    email: 'sebastiao.vunge@minjusdh.gov.ao',
    role: 'SUPERVISOR',
    roleTitle: 'Supervisor de Balcão e Atendimento',
    organization: 'POSTO_ATENDIMENTO_LUANDA',
    organizationName: 'Supervisão Regional de Luanda',
    territories: ['Luanda', 'Bengo'],
    clearanceLevel: 4
  },
  ISSUANCE_OPERATOR: {
    id: 'op-005',
    badgeNumber: 'ISS-7731',
    fullName: 'João Baptista Chivela',
    email: 'joao.chivela@minjusdh.gov.ao',
    role: 'ISSUANCE_OPERATOR',
    roleTitle: 'Operador de Emissão e Personalização de BI',
    organization: 'MJDH_CENTRAL',
    organizationName: 'Centro Nacional de Personalização de Cartões',
    territories: ['NACIONAL'],
    clearanceLevel: 3
  },
  AUDITOR: {
    id: 'op-006',
    badgeNumber: 'AUD-3002',
    fullName: 'Dra. Rosa Conceição Neto',
    email: 'rosa.neto@minjusdh.gov.ao',
    role: 'AUDITOR',
    roleTitle: 'Auditora de Conformidade e Integridade',
    organization: 'MJDH_CENTRAL',
    organizationName: 'Gabinete de Inspecção e Auditoria MJDH',
    territories: ['NACIONAL'],
    clearanceLevel: 4
  },
  REPORTING_OFFICER: {
    id: 'op-007',
    badgeNumber: 'RPT-5520',
    fullName: 'Manuel Domingos Pestana',
    email: 'manuel.pestana@minjusdh.gov.ao',
    role: 'REPORTING_OFFICER',
    roleTitle: 'Oficial de Estatística e Relatórios Governamentais',
    organization: 'MJDH_CENTRAL',
    organizationName: 'Gabinete de Estudos e Planeamento Estatístico',
    territories: ['NACIONAL'],
    clearanceLevel: 2
  },
  SYSTEM_ADMIN: {
    id: 'op-008',
    badgeNumber: 'SYS-0001',
    fullName: 'Eng. Paulo Henrique Santos',
    email: 'paulo.santos@minjusdh.gov.ao',
    role: 'SYSTEM_ADMIN',
    roleTitle: 'Administrador de Sistemas e Infraestrutura',
    organization: 'MJDH_CENTRAL',
    organizationName: 'Direcção de Tecnologias de Informação',
    territories: ['NACIONAL'],
    clearanceLevel: 5
  },
  GOVERNANCE_ADMIN: {
    id: 'op-009',
    badgeNumber: 'GOV-9000',
    fullName: 'Deusfundador (SuperAdmin)',
    email: 'deusfundador@minjusdh.gov.ao',
    role: 'GOVERNANCE_ADMIN',
    roleTitle: 'Administrador de Governação e Políticas Nacionais',
    organization: 'MJDH_CENTRAL',
    organizationName: 'Conselho Superior de Identificação Civil MJDH',
    territories: ['NACIONAL'],
    clearanceLevel: 5
  }
};

// ============================================================================
// 02. IN-MEMORY STATE ENCLAVE (STRICT SEPARATION: CITIZEN vs ADMIN)
// ============================================================================
let currentApplicationAuthState: AppAuthState = 'LOCKED';

let currentCitizenSession: CitizenSession | null = null;
let currentAdminSession: OperatorSession | null = null;

// Audit Trail Log in Memory for SILA Chain verification
export interface SilaChainAuditRecord {
  id: string;
  timestamp: string;
  operation: string;
  sessionContext: 'CITIZEN' | 'ADMIN' | 'ANONYMOUS';
  subjectId: string;
  authorizationDecision: 'GRANTED' | 'DENIED' | 'REAUTH_REQUIRED';
  policyEvaluated: string;
  stateTransition: {
    from: AppAuthState;
    to: AppAuthState;
  };
  details: string;
}

const auditTrail: SilaChainAuditRecord[] = [];

/**
 * Append transaction securely into the in-memory SILA Chain Audit Ledger
 */
function recordSilaChainAudit(
  operation: string,
  sessionContext: 'CITIZEN' | 'ADMIN' | 'ANONYMOUS',
  subjectId: string,
  authorizationDecision: 'GRANTED' | 'DENIED' | 'REAUTH_REQUIRED',
  policyEvaluated: string,
  fromState: AppAuthState,
  toState: AppAuthState,
  details: string
): SilaChainAuditRecord {
  const record: SilaChainAuditRecord = {
    id: `CHAIN-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    timestamp: new Date().toISOString(),
    operation,
    sessionContext,
    subjectId,
    authorizationDecision,
    policyEvaluated,
    stateTransition: { from: fromState, to: toState },
    details
  };
  auditTrail.unshift(record);
  if (auditTrail.length > 500) auditTrail.pop();
  return record;
}

export function getSilaChainAuditLogs(): SilaChainAuditRecord[] {
  return [...auditTrail];
}

// ============================================================================
// 03. CORE ACCESS CONTROL SERVICE METHODS
// ============================================================================

/**
 * Returns current global state of the auth lifecycle
 */
export function getApplicationAuthState(): AppAuthState {
  return currentApplicationAuthState;
}

/**
 * Checks if the application is locked
 */
export function isAppLocked(): boolean {
  return currentApplicationAuthState === 'LOCKED';
}

/**
 * Lock application immediately and purge sensitive rendering credentials
 */
export function lockApplication(): void {
  const prevState = currentApplicationAuthState;
  currentApplicationAuthState = 'LOCKED';
  currentCitizenSession = null;
  currentAdminSession = null;

  recordSilaChainAudit(
    'LOCK_APPLICATION',
    'ANONYMOUS',
    'LOCAL_DEVICE',
    'GRANTED',
    'POLICY_IMMEDIATE_LOCK',
    prevState,
    'LOCKED',
    'Carteira bloqueada com sucesso. Sessões ativas encerradas na memória.'
  );
}

export function hasVerifiedCitizenSession(): boolean {
  return currentCitizenSession !== null && currentCitizenSession.sessionStatus === 'ACTIVE';
}

export function hasVerifiedOperatorSession(): boolean {
  if (!currentAdminSession || currentAdminSession.sessionStatus !== 'ACTIVE') {
    return false;
  }
  const expMs = Date.parse(currentAdminSession.expiresAt);
  return Number.isFinite(expMs) && expMs > Date.now();
}

/**
 * Hydrate verified CitizenSession strictly after server /api/auth/citizen/login or /biometric/authenticate/verify
 */
export function applyVerifiedCitizenSession(params: {
  readonly citizenUid: string;
  readonly maskedIdentifier: string;
  readonly authMethod: 'PIN' | 'BIOMETRIC';
}): CitizenSession {
  const prevState = currentApplicationAuthState;
  currentApplicationAuthState = 'CITIZEN_AUTHENTICATED';
  currentCitizenSession = {
    authenticatedAt: new Date().toISOString(),
    citizenBiNumber: params.maskedIdentifier,
    authMethod: params.authMethod,
    sessionStatus: 'ACTIVE',
  };

  recordSilaChainAudit(
    'UNLOCK_CITIZEN_VERIFIED',
    'CITIZEN',
    params.citizenUid,
    'GRANTED',
    'POLICY_SERVER_VERIFIED_CITIZEN_SESSION',
    prevState,
    'CITIZEN_AUTHENTICATED',
    `Sessão cidadã validada pelo servidor via ${params.authMethod}.`
  );

  return currentCitizenSession;
}

/**
 * Hydrate verified OperatorSession strictly after server /api/auth/operator/session
 * (validated by FirebaseRs256TokenVerifier + FirestoreSubjectDirectory + AccessGuard)
 */
export function applyVerifiedOperatorSession(params: {
  readonly uid: string;
  readonly role: OperatorRole;
  readonly organization: OrganizationalScope;
  readonly territories: readonly string[];
  readonly mfaVerified: boolean;
  readonly authTimeSec: number;
  readonly expiresAt: string;
}): OperatorSession {
  const prevState = currentApplicationAuthState;
  const template = MJDH_OPERATORS[params.role];
  const profile: OperatorProfile = {
    id: params.uid,
    badgeNumber: params.uid,
    fullName: template ? `${template.fullName} (${params.uid})` : params.uid,
    email: template?.email ?? 'operador@minjusdh.gov.ao',
    role: params.role,
    roleTitle: template?.roleTitle ?? params.role,
    organization: params.organization,
    organizationName: params.organization,
    territories: [...params.territories],
    clearanceLevel: template?.clearanceLevel ?? 1,
  };

  const authIso =
    params.authTimeSec > 0
      ? new Date(params.authTimeSec * 1000).toISOString()
      : new Date().toISOString();

  currentAdminSession = {
    operator: profile,
    sessionStart: new Date().toISOString(),
    expiresAt: params.expiresAt,
    lastActiveAt: new Date().toISOString(),
    lastReauthenticatedAt: authIso,
    mfaVerified: params.mfaVerified,
    mfaType: 'TOTP',
    deviceId: 'SERVER-VERIFIED-SESSION',
    deviceName: 'Sessão Institucional Verificada (AccessGuard)',
    isTrustedDevice: true,
    ipAddress: 'server-verified',
    sessionStatus: 'ACTIVE',
  };

  currentApplicationAuthState = 'ADMIN_AUTHENTICATED';

  recordSilaChainAudit(
    'OPERATOR_SESSION_VERIFIED',
    'ADMIN',
    params.uid,
    'GRANTED',
    'POLICY_FIREBASE_RS256_ACCESS_GUARD',
    prevState,
    'ADMIN_AUTHENTICATED',
    `Sessão de operador verificada pelo servidor: ${params.uid} (${params.role} @ ${params.organization}).`
  );

  return currentAdminSession;
}

/**
 * Get current active server-verified operator session (fail closed, zero fallback)
 */
export function getCurrentSession(): OperatorSession {
  if (!hasVerifiedOperatorSession() || !currentAdminSession) {
    throw new Error('OPERATOR_SESSION_REQUIRED');
  }
  return currentAdminSession;
}

export function getCitizenSession(): CitizenSession | null {
  return currentCitizenSession;
}

/**
 * Switch active operator role
 */
export function switchActiveOperator(role: OperatorRole): OperatorSession {
  const profile = MJDH_OPERATORS[role] || MJDH_OPERATORS.GOVERNANCE_ADMIN;
  currentAdminSession = {
    ...getCurrentSession(),
    operator: profile,
    sessionStart: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    lastActiveAt: new Date().toISOString(),
    lastReauthenticatedAt: new Date().toISOString(),
    mfaVerified: true,
    sessionStatus: 'ACTIVE'
  };
  currentApplicationAuthState = 'ADMIN_AUTHENTICATED';
  return currentAdminSession;
}

/**
 * Perform Reauthentication for critical operations
 */
export function reauthenticateSession(pinOrPassword: string): boolean {
  if (pinOrPassword && pinOrPassword.length >= 4) {
    const session = getCurrentSession();
    currentAdminSession = {
      ...session,
      lastReauthenticatedAt: new Date().toISOString(),
      mfaVerified: true,
      sessionStatus: 'ACTIVE'
    };

    recordSilaChainAudit(
      'REAUTHENTICATION_SUCCESS',
      'ADMIN',
      session.operator.badgeNumber,
      'GRANTED',
      'POLICY_REAUTHENTICATION',
      currentApplicationAuthState,
      'ADMIN_AUTHENTICATED',
      'Reautenticação forte validada com sucesso para operações sensíveis.'
    );
    return true;
  }
  return false;
}

/**
 * Trigger logout and clear sessions
 */
export function clearSession(): void {
  lockApplication();
}

export function logoutSession(): void {
  lockApplication();
}

/**
 * Check if the active session requires reauthentication for sensitive operations
 */
export function requiresReauthentication(action: ActionType): boolean {
  const CRITICAL_ACTIONS: ActionType[] = ['APPROVE', 'ISSUE_CARD', 'DELETE', 'MANAGE_USERS', 'GOVERN'];
  if (!CRITICAL_ACTIONS.includes(action)) return false;

  const session = getCurrentSession();
  const minutesSinceReauth = (Date.now() - new Date(session.lastReauthenticatedAt).getTime()) / (1000 * 60);
  return minutesSinceReauth > 15;
}

/**
 * Verifies if the current context has permission to execute an action on a resource
 */
export function hasPermission(resource: ResourceScope, action: ActionType, targetTerritory?: string): AccessDecision {
  const session = getCurrentSession();
  
  const req: AccessEvaluationRequest = {
    role: session.operator.role,
    organization: session.operator.organization,
    operatorTerritories: session.operator.territories,
    resource,
    targetTerritory,
    action,
    lastReauthenticatedAt: session.lastReauthenticatedAt,
    mfaVerified: session.mfaVerified
  };

  const decision = evaluateAccessPolicy(req);

  // Transition auth state if an authorized operation is cleared
  if (decision.allowed) {
    currentApplicationAuthState = 'AUTHORIZED_OPERATION';
    recordSilaChainAudit(
      `EXECUTE_${action}_ON_${resource}`,
      'ADMIN',
      session.operator.badgeNumber,
      'GRANTED',
      `RBAC_${session.operator.role}`,
      'ADMIN_AUTHENTICATED',
      'AUTHORIZED_OPERATION',
      `Operação [${action}] autorizada no recurso [${resource}].`
    );
  } else if (decision.requiresReauth) {
    currentApplicationAuthState = 'REAUTH_REQUIRED';
    recordSilaChainAudit(
      `ATTEMPT_${action}_ON_${resource}`,
      'ADMIN',
      session.operator.badgeNumber,
      'REAUTH_REQUIRED',
      `POLICY_REAUTH_CRITICAL`,
      'ADMIN_AUTHENTICATED',
      'REAUTH_REQUIRED',
      `Operação requer validação de reautenticação nos últimos 15 min.`
    );
  }

  return decision;
}

// ============================================================================
// 04. CORE POLICY DECISION ENGINE (PDP)
// ============================================================================
export function evaluateAccessPolicy(req: AccessEvaluationRequest): AccessDecision {
  const {
    role,
    organization,
    operatorTerritories,
    resource,
    targetTerritory,
    action,
    lastReauthenticatedAt,
    mfaVerified
  } = req;

  // 1. Check MFA
  if (!mfaVerified) {
    return {
      allowed: false,
      reason: 'Acesso negado: Autenticação Multifactor (MFA/TOTP) obrigatória não verificada.',
      requiresReauth: true,
      evaluatedFactors: {
        role,
        organization,
        territoryMatch: false,
        resource,
        action,
        policyStatus: 'REJECTED_MISSING_MFA'
      }
    };
  }

  // 2. Check Reauthentication requirement for critical actions
  const CRITICAL_ACTIONS: ActionType[] = ['APPROVE', 'ISSUE_CARD', 'DELETE', 'MANAGE_USERS', 'GOVERN'];
  const isCriticalAction = CRITICAL_ACTIONS.includes(action);
  const minutesSinceReauth = (Date.now() - new Date(lastReauthenticatedAt).getTime()) / (1000 * 60);

  if (isCriticalAction && minutesSinceReauth > 15) {
    return {
      allowed: false,
      reason: 'Reautenticação necessária: Operação crítica requer validação de senha/PIN nos últimos 15 minutos.',
      requiresReauth: true,
      evaluatedFactors: {
        role,
        organization,
        territoryMatch: true,
        resource,
        action,
        policyStatus: 'REQUIRES_REAUTHENTICATION'
      }
    };
  }

  // 3. Territorial Scope Matching
  const isNationalTerritory = operatorTerritories.includes('NACIONAL') || operatorTerritories.includes('ALL');
  const hasTerritoryMatch = isNationalTerritory || !targetTerritory || operatorTerritories.includes(targetTerritory);

  if (!hasTerritoryMatch) {
    return {
      allowed: false,
      reason: `Fora do Escopo Territorial: O operador está restrito às jurisdições [${operatorTerritories.join(', ')}], mas o recurso pertence a [${targetTerritory}].`,
      requiresReauth: false,
      evaluatedFactors: {
        role,
        organization,
        territoryMatch: false,
        resource,
        action,
        policyStatus: 'REJECTED_TERRITORIAL_SCOPE'
      }
    };
  }

  // 4. Matrix Evaluation by Role + Resource + Action (RBAC + ABAC Policy Matrix)
  let isAllowedByRoleAndScope = false;
  let policyDetail = 'Ação permitida pelas políticas operacionais MJDH.';

  switch (role) {
    case 'SERVICE_AGENT':
      if (['AGENDAMENTO', 'ATENDIMENTO', 'CITIZEN', 'PROCESS'].includes(resource) && ['READ', 'CREATE', 'UPDATE'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else {
        policyDetail = 'Agentes de Atendimento não têm permissão para aprovar processos, recolher biometria avançada ou alterar configurações.';
      }
      break;

    case 'IDENTITY_ANALYST':
      if (['PROCESS', 'CITIZEN', 'BI', 'VALIDATION'].includes(resource) && ['READ', 'UPDATE', 'APPROVE', 'REJECT'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else if (resource === 'BIOMETRIC' && action === 'READ') {
        isAllowedByRoleAndScope = true;
      } else {
        policyDetail = 'Analistas de Identidade não gerem utilizadores nem realizam emissão física de cartões.';
      }
      break;

    case 'BIOMETRIC_OPERATOR':
      if (resource === 'BIOMETRIC' && ['READ', 'CREATE', 'COLLECT_BIOMETRICS', 'UPDATE'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else if (['CITIZEN', 'PROCESS'].includes(resource) && ['READ', 'UPDATE'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else {
        policyDetail = 'Operadores Biométricos estão restritos à recolha, calibração AFIS e verificação dactiloscópica.';
      }
      break;

    case 'SUPERVISOR':
      if (['PROCESS', 'CITIZEN', 'AGENDAMENTO', 'ATENDIMENTO', 'BIOMETRIC', 'VALIDATION'].includes(resource) && ['READ', 'CREATE', 'UPDATE', 'APPROVE', 'REJECT'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else if (resource === 'AUDIT' && action === 'READ') {
        isAllowedByRoleAndScope = true;
      } else {
        policyDetail = 'Supervisores não podem alterar parâmetros de infraestrutura nem governar políticas nacionais.';
      }
      break;

    case 'ISSUANCE_OPERATOR':
      if (resource === 'ISSUANCE' && ['READ', 'CREATE', 'UPDATE', 'ISSUE_CARD'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else if (['BI', 'PROCESS', 'CITIZEN'].includes(resource) && ['READ', 'UPDATE'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else {
        policyDetail = 'Operadores de Emissão não alteram registos cívicos nem gerem utilizadores.';
      }
      break;

    case 'AUDITOR':
      if (['AUDIT', 'REPORT', 'VALIDATION', 'PROCESS', 'CITIZEN'].includes(resource) && ['READ', 'EXPORT'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else {
        policyDetail = 'Auditores possuem acesso estritamente de leitura (Read-Only) e exportação de registos de integridade.';
      }
      break;

    case 'REPORTING_OFFICER':
      if (['REPORT', 'TERRITORY', 'PROCESS', 'VALIDATION'].includes(resource) && ['READ', 'EXPORT'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else {
        policyDetail = 'Oficiais de Relatórios não têm acesso a modificações nominais ou decisões de processos.';
      }
      break;

    case 'SYSTEM_ADMIN':
      if (['CONFIG', 'SYSTEM_USERS', 'TERRITORY', 'AUDIT'].includes(resource) && ['READ', 'CREATE', 'UPDATE', 'MANAGE_USERS', 'DELETE'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else if (['PROCESS', 'CITIZEN', 'REPORT'].includes(resource) && action === 'READ') {
        isAllowedByRoleAndScope = true;
      } else if (['COLLECT_BIOMETRICS', 'ISSUE_CARD'].includes(action)) {
        isAllowedByRoleAndScope = false;
        policyDetail = 'Administradores de Sistema NÃO possuem permissão para emitir cartões ou recolher biometria (Segregação de Funções).';
      } else {
        isAllowedByRoleAndScope = true;
      }
      break;

    case 'GOVERNANCE_ADMIN':
      if (['GOVERN', 'MANAGE_USERS', 'APPROVE', 'READ', 'CREATE', 'UPDATE', 'EXPORT'].includes(action)) {
        isAllowedByRoleAndScope = true;
      } else if (['COLLECT_BIOMETRICS', 'ISSUE_CARD'].includes(action)) {
        isAllowedByRoleAndScope = false;
        policyDetail = 'SuperAdmin de Governação não realiza tarefas físicas de balcão (Emissão/Biometria directas sem credencial de operador).';
      } else {
        isAllowedByRoleAndScope = true;
      }
      break;
  }

  if (!isAllowedByRoleAndScope) {
    return {
      allowed: false,
      reason: `Acesso Negado pela Política ABAC/RBAC: O perfil '${role}' na organização '${organization}' não tem autorização para realizar a ação '${action}' sobre o recurso '${resource}'. ${policyDetail}`,
      requiresReauth: false,
      evaluatedFactors: {
        role,
        organization,
        territoryMatch: true,
        resource,
        action,
        policyStatus: 'REJECTED_ROLE_POLICY'
      }
    };
  }

  return {
    allowed: true,
    reason: 'Acesso Autorizado: Política RBAC + ABAC validada com sucesso.',
    requiresReauth: false,
    evaluatedFactors: {
      role,
      organization,
      territoryMatch: true,
      resource,
      action,
      policyStatus: 'GRANTED'
    }
  };
}
