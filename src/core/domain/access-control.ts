/**
 * SILA GovOS — Hexagonal Domain Core: Zero-Trust Identity & Access Control
 * Pure domain types, ports, and RBAC+ABAC policy engine (zero Firebase/HTTP imports).
 *
 * Legal & Standards Baseline:
 * - Lei n.º 22/11 (Angola): least privilege, explicit purpose, operator traceability
 * - ISO/IEC 27001: Zero Trust default deny; authentication separated from authorization;
 *   never trust client-supplied roles, organizations, territories, or JWT custom claims
 */

export type InstitutionalRole =
  | 'SERVICE_AGENT'
  | 'IDENTITY_ANALYST'
  | 'BIOMETRIC_OPERATOR'
  | 'SUPERVISOR'
  | 'ISSUANCE_OPERATOR'
  | 'AUDITOR'
  | 'REPORTING_OFFICER'
  | 'SYSTEM_ADMIN'
  | 'GOVERNANCE_ADMIN';

export type ResourceScope =
  | 'PROCESS'
  | 'CITIZEN'
  | 'BIOMETRIC'
  | 'ISSUANCE'
  | 'TERRITORY'
  | 'AGENDAMENTO'
  | 'ATENDIMENTO'
  | 'VALIDATION'
  | 'AUDIT'
  | 'REPORT'
  | 'CONFIG'
  | 'SYSTEM_USERS';

export type Permission =
  | 'READ'
  | 'CREATE'
  | 'UPDATE'
  | 'DELETE'
  | 'APPROVE'
  | 'REJECT'
  | 'COLLECT_BIOMETRICS'
  | 'ISSUE_CARD'
  | 'EXPORT'
  | 'MANAGE_USERS'
  | 'GOVERN';

export type OrganizationalScope =
  | 'MJDH_CENTRAL'
  | 'DNIC_LUANDA'
  | 'POSTO_ATENDIMENTO_LUANDA'
  | 'POSTO_ATENDIMENTO_BENGUELA'
  | 'POSTO_ATENDIMENTO_HUAMBO'
  | 'POSTO_ATENDIMENTO_CABINDA'
  | 'BALCAO_DIGITAL_NACIONAL';

export interface AccessSubject {
  readonly uid: string;
  readonly role: InstitutionalRole;
  readonly organization: OrganizationalScope;
  readonly territories: readonly string[];
  readonly mfaVerified: boolean;
  readonly active: boolean;
}

export interface SessionState {
  readonly uid: string;
  readonly issuer: string;
  readonly audience: string;
  readonly issuedAtSec: number;
  readonly expiresAtSec: number;
  readonly authTimeSec: number;
  readonly revocationCheckMode: 'stateless_exp_only';
}

export type AuthenticationFailureCode =
  | 'MISSING_TOKEN'
  | 'INVALID_TOKEN'
  | 'EXPIRED_TOKEN'
  | 'CONFIG_ERROR'
  | 'KEY_FETCH_ERROR';

export type AuthenticationResult =
  | {
      readonly authenticated: true;
      readonly session: SessionState;
    }
  | {
      readonly authenticated: false;
      readonly code: AuthenticationFailureCode;
      readonly reason: string;
    };

export interface AuthorizationContext {
  readonly subject: AccessSubject;
  readonly session: SessionState;
  readonly resource: ResourceScope;
  readonly permission: Permission;
  readonly purpose: string;
  readonly targetTerritory?: string;
  readonly nowSec?: number;
  readonly maxAuthAgeSec?: number;
}

export interface AccessDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly requiresReauth: boolean;
  readonly policyCode: string;
}

export interface TokenVerifierPort {
  verifyBearerToken(token: string): Promise<AuthenticationResult>;
}

const DEFAULT_MAX_AUTH_AGE_SEC = 15 * 60;

const CRITICAL_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  'APPROVE',
  'ISSUE_CARD',
  'DELETE',
  'MANAGE_USERS',
  'GOVERN',
]);

const VALID_ORGANIZATIONS: ReadonlySet<OrganizationalScope> = new Set<OrganizationalScope>([
  'MJDH_CENTRAL',
  'DNIC_LUANDA',
  'POSTO_ATENDIMENTO_LUANDA',
  'POSTO_ATENDIMENTO_BENGUELA',
  'POSTO_ATENDIMENTO_HUAMBO',
  'POSTO_ATENDIMENTO_CABINDA',
  'BALCAO_DIGITAL_NACIONAL',
]);

type RoleRule = {
  readonly allow: ReadonlyArray<{
    readonly resources: readonly ResourceScope[];
    readonly permissions: readonly Permission[];
  }>;
  readonly denyPermissions?: readonly Permission[];
};

/**
 * Exact parity with the 9 institutional roles and permissions defined in the repository,
 * evaluated strictly under default-deny semantics.
 */
const ROLE_POLICY_MATRIX: Record<InstitutionalRole, RoleRule> = {
  SERVICE_AGENT: {
    allow: [
      {
        resources: ['AGENDAMENTO', 'ATENDIMENTO', 'CITIZEN', 'PROCESS'],
        permissions: ['READ', 'CREATE', 'UPDATE'],
      },
    ],
  },
  IDENTITY_ANALYST: {
    allow: [
      {
        resources: ['PROCESS', 'CITIZEN', 'VALIDATION'],
        permissions: ['READ', 'UPDATE', 'APPROVE', 'REJECT'],
      },
      {
        resources: ['BIOMETRIC'],
        permissions: ['READ'],
      },
    ],
  },
  BIOMETRIC_OPERATOR: {
    allow: [
      {
        resources: ['BIOMETRIC'],
        permissions: ['READ', 'CREATE', 'COLLECT_BIOMETRICS', 'UPDATE'],
      },
      {
        resources: ['CITIZEN', 'PROCESS'],
        permissions: ['READ', 'UPDATE'],
      },
    ],
  },
  SUPERVISOR: {
    allow: [
      {
        resources: ['PROCESS', 'CITIZEN', 'AGENDAMENTO', 'ATENDIMENTO', 'BIOMETRIC', 'VALIDATION'],
        permissions: ['READ', 'CREATE', 'UPDATE', 'APPROVE', 'REJECT'],
      },
      {
        resources: ['AUDIT'],
        permissions: ['READ'],
      },
    ],
  },
  ISSUANCE_OPERATOR: {
    allow: [
      {
        resources: ['ISSUANCE'],
        permissions: ['READ', 'CREATE', 'UPDATE', 'ISSUE_CARD'],
      },
      {
        resources: ['PROCESS', 'CITIZEN'],
        permissions: ['READ', 'UPDATE'],
      },
    ],
  },
  AUDITOR: {
    allow: [
      {
        resources: ['AUDIT', 'REPORT', 'VALIDATION', 'PROCESS', 'CITIZEN'],
        permissions: ['READ', 'EXPORT'],
      },
    ],
  },
  REPORTING_OFFICER: {
    allow: [
      {
        resources: ['REPORT', 'TERRITORY', 'PROCESS', 'VALIDATION'],
        permissions: ['READ', 'EXPORT'],
      },
    ],
  },
  SYSTEM_ADMIN: {
    denyPermissions: ['COLLECT_BIOMETRICS', 'ISSUE_CARD'],
    allow: [
      {
        resources: ['CONFIG', 'SYSTEM_USERS', 'TERRITORY', 'AUDIT'],
        permissions: ['READ', 'CREATE', 'UPDATE', 'MANAGE_USERS', 'DELETE'],
      },
      {
        resources: ['PROCESS', 'CITIZEN', 'REPORT'],
        permissions: ['READ'],
      },
    ],
  },
  GOVERNANCE_ADMIN: {
    denyPermissions: ['COLLECT_BIOMETRICS', 'ISSUE_CARD'],
    allow: [
      {
        resources: [
          'PROCESS',
          'CITIZEN',
          'BIOMETRIC',
          'ISSUANCE',
          'TERRITORY',
          'AGENDAMENTO',
          'ATENDIMENTO',
          'VALIDATION',
          'AUDIT',
          'REPORT',
          'CONFIG',
          'SYSTEM_USERS',
        ],
        permissions: ['GOVERN', 'MANAGE_USERS', 'APPROVE', 'READ', 'CREATE', 'UPDATE', 'EXPORT'],
      },
    ],
  },
};

function deny(reason: string, policyCode: string, requiresReauth = false): AccessDecision {
  return {
    allowed: false,
    reason,
    requiresReauth,
    policyCode,
  };
}

export function evaluateAccess(ctx: AuthorizationContext): AccessDecision {
  const nowSec = ctx.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAuthAgeSec = ctx.maxAuthAgeSec ?? DEFAULT_MAX_AUTH_AGE_SEC;

  if (!ctx.subject || !ctx.subject.uid || !ctx.subject.active) {
    return deny('Acesso negado: operador inexistente ou inativo.', 'DENY_SUBJECT_INACTIVE');
  }

  if (!ctx.session || ctx.session.uid !== ctx.subject.uid) {
    return deny('Acesso negado: divergência entre sessão autenticada e operador.', 'DENY_UID_MISMATCH');
  }

  if (nowSec >= ctx.session.expiresAtSec) {
    return deny('Acesso negado: sessão expirada.', 'DENY_SESSION_EXPIRED', true);
  }

  if (!ctx.purpose || ctx.purpose.trim().length < 3) {
    return deny(
      'Acesso negado (Lei n.º 22/11): finalidade explícita obrigatória.',
      'DENY_MISSING_PURPOSE'
    );
  }

  if (!VALID_ORGANIZATIONS.has(ctx.subject.organization)) {
    return deny('Acesso negado: escopo organizacional inválido.', 'DENY_INVALID_ORGANIZATION');
  }

  if (!ctx.subject.territories || ctx.subject.territories.length === 0) {
    return deny('Acesso negado: operador sem jurisdição territorial atribuída.', 'DENY_NO_TERRITORY');
  }

  if (!ctx.subject.mfaVerified) {
    return deny(
      'Acesso negado: autenticação multifator (MFA) obrigatória.',
      'DENY_MISSING_MFA',
      true
    );
  }

  if (CRITICAL_PERMISSIONS.has(ctx.permission)) {
    const authAgeSec = nowSec - ctx.session.authTimeSec;
    if (ctx.session.authTimeSec <= 0 || authAgeSec < 0 || authAgeSec > maxAuthAgeSec) {
      return deny(
        'Reautenticação obrigatória: operação crítica exige authTime recente.',
        'DENY_STALE_AUTH_TIME',
        true
      );
    }
  }

  const isNationalScope =
    ctx.subject.territories.includes('NACIONAL') || ctx.subject.territories.includes('ALL');
  const hasTerritoryMatch =
    isNationalScope ||
    !ctx.targetTerritory ||
    ctx.subject.territories.includes(ctx.targetTerritory);

  if (!hasTerritoryMatch) {
    return deny(
      'Acesso negado: recurso fora da jurisdição territorial do operador.',
      'DENY_TERRITORIAL_SCOPE'
    );
  }

  const rule = ROLE_POLICY_MATRIX[ctx.subject.role];
  if (!rule) {
    return deny('Acesso negado: perfil institucional não reconhecido.', 'DENY_UNKNOWN_ROLE');
  }

  if (rule.denyPermissions?.includes(ctx.permission)) {
    return deny(
      `Acesso negado por segregação de funções para o perfil ${ctx.subject.role}.`,
      'DENY_SEGREGATION_OF_DUTIES'
    );
  }

  const isAllowed = rule.allow.some(
    (entry) =>
      entry.resources.includes(ctx.resource) && entry.permissions.includes(ctx.permission)
  );

  if (!isAllowed) {
    return deny(
      `Acesso negado por política RBAC/ABAC (${ctx.subject.role} -> ${ctx.permission}:${ctx.resource}).`,
      'DENY_RBAC_POLICY'
    );
  }

  return {
    allowed: true,
    reason: 'Acesso autorizado pela política Zero Trust RBAC/ABAC.',
    requiresReauth: false,
    policyCode: `ALLOW_${ctx.subject.role}`,
  };
}
