import type { BlindIdentifierNamespace } from '../core/domain/identity';

export type LoginLocale = 'PT' | 'EN' | 'FR';

export interface LoginTranslationDictionary {
  readonly localeCode: LoginLocale;
  readonly localeShortLabel: string;
  readonly localeName: string;
  readonly languageSelectorAria: string;
  readonly backdropLabel: string;
  readonly headerCountry: string;
  readonly headerPlatformTitle: string;
  readonly headerTagline: string;
  readonly modeSwitcherAria: string;
  readonly modeCitizen: string;
  readonly modeOperator: string;
  readonly citizenCardTitle: string;
  readonly citizenCardSubtitle: string;
  readonly operatorCardTitle: string;
  readonly operatorCardSubtitle: string;
  readonly documentTypeLabel: string;
  readonly namespaces: Readonly<Record<BlindIdentifierNamespace, string>>;
  readonly identifierLabels: Readonly<Record<BlindIdentifierNamespace, string>>;
  readonly identifierPlaceholders: Readonly<Record<BlindIdentifierNamespace, string>>;
  readonly pinLabel: string;
  readonly pinPlaceholder: string;
  readonly showPinAria: string;
  readonly hidePinAria: string;
  readonly citizenSubmitIdle: string;
  readonly citizenSubmitLoading: string;
  readonly dividerOr: string;
  readonly biometricIdle: string;
  readonly biometricLoading: string;
  readonly operatorEmailLabel: string;
  readonly operatorEmailPlaceholder: string;
  readonly operatorPasswordLabel: string;
  readonly operatorPasswordPlaceholder: string;
  readonly showOperatorPasswordAria: string;
  readonly hideOperatorPasswordAria: string;
  readonly operatorManualToggleShow: string;
  readonly operatorManualToggleHide: string;
  readonly operatorTokenLabel: string;
  readonly operatorTokenPlaceholder: string;
  readonly showOperatorTokenAria: string;
  readonly hideOperatorTokenAria: string;
  readonly operatorSubmitIdle: string;
  readonly operatorSubmitLoading: string;
  readonly operatorManualSubmitIdle: string;
  readonly sessionVerifiedBadge: string;
  readonly validationMissingIdentifier: string;
  readonly validationMissingBiometricIdentifier: string;
  readonly validationInvalidPin: string;
  readonly validationInvalidOperatorEmail: string;
  readonly validationMissingOperatorPassword: string;
  readonly validationMissingOperatorToken: string;
  readonly validationWebAuthnUnsupported: string;
  readonly successCitizenSession: string;
  readonly successBiometricSession: string;
  readonly successOperatorSession: string;
  readonly apiErrors: {
    readonly CITIZEN_AUTH_NOT_PROVISIONED: string;
    readonly CITIZEN_AUTH_DISABLED: string;
    readonly AUTH_ACCOUNT_LOCKED: string;
    readonly RATE_LIMITED: string;
    readonly BIOMETRIC_NOT_ENROLLED: string;
    readonly WEBAUTHN_CHALLENGE_EXPIRED: string;
    readonly WEBAUTHN_CHALLENGE_ALREADY_USED: string;
    readonly WEBAUTHN_VERIFICATION_FAILED: string;
    readonly SESSION_EXPIRED: string;
    readonly SESSION_REVOKED: string;
    readonly AUTH_SESSION_INVALID: string;
    readonly INVALID_CREDENTIALS: string;
    readonly INVALID_IDENTIFIER: string;
    readonly INVALID_PIN_FORMAT: string;
    readonly MISSING_TOKEN: string;
    readonly INVALID_TOKEN: string;
    readonly DENY_SUBJECT_NOT_FOUND: string;
    readonly DENY_RBAC_POLICY: string;
    readonly DENY_MISSING_MFA: string;
    readonly API_BASE_URL_NOT_CONFIGURED: string;
    readonly API_TIMEOUT: string;
    readonly NETWORK_ERROR: string;
    readonly AUTH_PEPPER_NOT_CONFIGURED: string;
    readonly WEBAUTHN_CONFIG_ERROR: string;
    readonly FIREBASE_INVALID_CREDENTIALS: string;
    readonly FIREBASE_USER_DISABLED: string;
    readonly FIREBASE_TOO_MANY_REQUESTS: string;
    readonly FIREBASE_MFA_REQUIRED: string;
    readonly FIREBASE_NETWORK_ERROR: string;
    readonly fallbackCodePrefix: string;
    readonly fallbackGeneric: string;
  };
  readonly footerPillarsAria: string;
  readonly pillarSecurity: string;
  readonly pillarStateServices: string;
  readonly pillarDigitalCitizenship: string;
  readonly signatureBrand: string;
  readonly signatureTagline: string;
}

export const LOGIN_TRANSLATIONS: Readonly<Record<LoginLocale, LoginTranslationDictionary>> = {
  PT: {
    localeCode: 'PT',
    localeShortLabel: 'PT',
    localeName: 'Português',
    languageSelectorAria: 'Selecionar idioma do portal',
    backdropLabel: 'Paisagem institucional de Angola com identidade digital SILA',
    headerCountry: 'ANGOLA',
    headerPlatformTitle: 'IDENTIDADE DIGITAL ANGOLANA',
    headerTagline: 'AUTENTICAÇÃO SEGURA · ACESSO CONFIÁVEL · UM SÓ PAÍS',
    modeSwitcherAria: 'Selecionar perfil de autenticação',
    modeCitizen: 'Cidadão',
    modeOperator: 'Operador',
    citizenCardTitle: 'Entrar na Sua Conta',
    citizenCardSubtitle: 'Aceda aos serviços digitais do Estado Angolano',
    operatorCardTitle: 'Acesso Institucional',
    operatorCardSubtitle: 'Autenticação reservada a operadores autorizados',
    documentTypeLabel: 'Identificador Civil',
    namespaces: {
      BI: 'BI',
      NIF: 'NIF',
      PASSPORT: 'PASSAPORTE',
    },
    identifierLabels: {
      BI: 'Nº de Bilhete de Identidade (BI)',
      NIF: 'Número de Identificação Fiscal (NIF)',
      PASSPORT: 'Nº de Passaporte',
    },
    identifierPlaceholders: {
      BI: 'Introduza o Nº de BI',
      NIF: 'Introduza o Nº de NIF',
      PASSPORT: 'Introduza o Nº de Passaporte',
    },
    pinLabel: 'PIN de Acesso',
    pinPlaceholder: 'PIN de Acesso (4–8 dígitos)',
    showPinAria: 'Mostrar PIN de acesso',
    hidePinAria: 'Ocultar PIN de acesso',
    citizenSubmitIdle: 'Entrar',
    citizenSubmitLoading: 'A verificar credenciais...',
    dividerOr: 'Ou',
    biometricIdle: 'Autenticação Biométrica',
    biometricLoading: 'A validar biometria...',
    operatorEmailLabel: 'E-mail Institucional',
    operatorEmailPlaceholder: 'operador@mjdh.gov.ao',
    operatorPasswordLabel: 'Palavra-passe',
    operatorPasswordPlaceholder: 'Introduza a palavra-passe',
    showOperatorPasswordAria: 'Mostrar palavra-passe',
    hideOperatorPasswordAria: 'Ocultar palavra-passe',
    operatorManualToggleShow: 'Usar token RS256 manual',
    operatorManualToggleHide: 'Ocultar token RS256 manual',
    operatorTokenLabel: 'Token Institucional (Firebase RS256)',
    operatorTokenPlaceholder: 'Cole o token Bearer autorizado',
    showOperatorTokenAria: 'Mostrar token institucional',
    hideOperatorTokenAria: 'Ocultar token institucional',
    operatorSubmitIdle: 'Entrar como Operador',
    operatorSubmitLoading: 'A validar credencial...',
    operatorManualSubmitIdle: 'Iniciar Sessão com Token Manual',
    sessionVerifiedBadge: 'Sessão verificada pelo servidor',
    validationMissingIdentifier: 'Introduza o número de BI, NIF ou Passaporte.',
    validationMissingBiometricIdentifier:
      'Indique primeiro o seu BI, NIF ou Passaporte para iniciar a autenticação biométrica.',
    validationInvalidPin: 'O PIN deve conter entre 4 e 8 dígitos numéricos.',
    validationInvalidOperatorEmail: 'Introduza um e-mail institucional válido.',
    validationMissingOperatorPassword: 'Introduza a palavra-passe da conta institucional.',
    validationMissingOperatorToken: 'Introduza o token Bearer Firebase do operador autorizado.',
    validationWebAuthnUnsupported:
      'Este navegador não suporta autenticação biométrica WebAuthn.',
    successCitizenSession: 'Sessão cidadã verificada.',
    successBiometricSession: 'Autenticação biométrica validada.',
    successOperatorSession: 'Sessão institucional verificada.',
    apiErrors: {
      CITIZEN_AUTH_NOT_PROVISIONED:
        'Conta sem credencial provisionada. Dirija-se ao balcão MJDH para ativação.',
      CITIZEN_AUTH_DISABLED:
        'Credencial cidadã suspensa ou revogada. Contacte os serviços de atendimento.',
      AUTH_ACCOUNT_LOCKED:
        'Demasiadas tentativas falhadas. Acesso temporariamente bloqueado; aguarde antes de tentar novamente.',
      RATE_LIMITED:
        'Limite temporário de pedidos excedido. Aguarde alguns instantes antes de tentar novamente.',
      BIOMETRIC_NOT_ENROLLED: 'Biometria WebAuthn ainda não registada para este titular.',
      WEBAUTHN_CHALLENGE_EXPIRED:
        'O desafio biométrico expirou. Inicie novamente a autenticação biométrica.',
      WEBAUTHN_CHALLENGE_ALREADY_USED:
        'O desafio biométrico já foi utilizado. Tente novamente.',
      WEBAUTHN_VERIFICATION_FAILED:
        'Não foi possível validar a assinatura biométrica no servidor.',
      SESSION_EXPIRED: 'A sua sessão expirou. Autentique-se novamente.',
      SESSION_REVOKED: 'A sessão foi encerrada ou revogada pelo titular ou operador.',
      AUTH_SESSION_INVALID: 'Sessão inválida ou inexistente. Inicie sessão novamente.',
      INVALID_CREDENTIALS: 'Identificador ou PIN incorreto.',
      INVALID_IDENTIFIER: 'O identificador civil introduzido tem formato inválido.',
      INVALID_PIN_FORMAT: 'O PIN deve conter entre 4 e 8 dígitos numéricos.',
      MISSING_TOKEN: 'Token de autenticação em falta ou inválido.',
      INVALID_TOKEN: 'Token institucional inválido ou expirado.',
      DENY_SUBJECT_NOT_FOUND: 'Operador não registado no diretório institucional.',
      DENY_RBAC_POLICY: 'O perfil do operador não tem permissão para esta operação.',
      DENY_MISSING_MFA: 'Autenticação multifator (MFA) obrigatória para operadores.',
      API_BASE_URL_NOT_CONFIGURED:
        'Servidor de autenticação SILA não configurado neste ambiente.',
      API_TIMEOUT: 'Tempo limite excedido na ligação ao servidor de autenticação.',
      NETWORK_ERROR: 'Não foi possível contactar o servidor de autenticação SILA.',
      AUTH_PEPPER_NOT_CONFIGURED:
        'Serviço de autenticação indisponível por configuração criptográfica pendente.',
      WEBAUTHN_CONFIG_ERROR:
        'Configuração WebAuthn do servidor indisponível neste ambiente.',
      FIREBASE_INVALID_CREDENTIALS: 'E-mail institucional ou palavra-passe incorretos.',
      FIREBASE_USER_DISABLED: 'Esta conta institucional encontra-se desativada.',
      FIREBASE_TOO_MANY_REQUESTS:
        'Demasiadas tentativas seguidas. Aguarde antes de tentar novamente.',
      FIREBASE_MFA_REQUIRED:
        'Esta conta exige segundo fator MFA ativo para conclusão da sessão.',
      FIREBASE_NETWORK_ERROR: 'Falha de rede ao contactar o serviço de autenticação.',
      fallbackCodePrefix: 'Falha de autenticação',
      fallbackGeneric: 'Não foi possível concluir a autenticação.',
    },
    footerPillarsAria: 'Pilares institucionais da identidade digital',
    pillarSecurity: 'Segurança Avançada',
    pillarStateServices: 'Serviços do Estado',
    pillarDigitalCitizenship: 'Cidadania Digital',
    signatureBrand: 'Angola Digital',
    signatureTagline: 'Um País Conectado',
  },
  EN: {
    localeCode: 'EN',
    localeShortLabel: 'EN',
    localeName: 'English',
    languageSelectorAria: 'Select portal language',
    backdropLabel: 'Angola institutional scenic backdrop for SILA digital identity',
    headerCountry: 'ANGOLA',
    headerPlatformTitle: 'ANGOLAN DIGITAL IDENTITY',
    headerTagline: 'SECURE AUTHENTICATION · TRUSTED ACCESS · ONE NATION',
    modeSwitcherAria: 'Select authentication profile',
    modeCitizen: 'Citizen',
    modeOperator: 'Operator',
    citizenCardTitle: 'Sign In to Your Account',
    citizenCardSubtitle: 'Access digital services of the Angolan State',
    operatorCardTitle: 'Institutional Access',
    operatorCardSubtitle: 'Authentication restricted to authorized operators',
    documentTypeLabel: 'Civil Identifier',
    namespaces: {
      BI: 'BI',
      NIF: 'NIF',
      PASSPORT: 'PASSPORT',
    },
    identifierLabels: {
      BI: 'National ID Number (BI)',
      NIF: 'Tax Identification Number (NIF)',
      PASSPORT: 'Passport Number',
    },
    identifierPlaceholders: {
      BI: 'Enter National ID (BI) number',
      NIF: 'Enter Tax ID (NIF) number',
      PASSPORT: 'Enter Passport number',
    },
    pinLabel: 'Access PIN',
    pinPlaceholder: 'Access PIN (4–8 digits)',
    showPinAria: 'Show access PIN',
    hidePinAria: 'Hide access PIN',
    citizenSubmitIdle: 'Sign In',
    citizenSubmitLoading: 'Verifying credentials...',
    dividerOr: 'Or',
    biometricIdle: 'Biometric Authentication',
    biometricLoading: 'Validating biometrics...',
    operatorEmailLabel: 'Institutional Email',
    operatorEmailPlaceholder: 'operator@mjdh.gov.ao',
    operatorPasswordLabel: 'Password',
    operatorPasswordPlaceholder: 'Enter your password',
    showOperatorPasswordAria: 'Show password',
    hideOperatorPasswordAria: 'Hide password',
    operatorManualToggleShow: 'Use manual RS256 token',
    operatorManualToggleHide: 'Hide manual RS256 token',
    operatorTokenLabel: 'Institutional Token (Firebase RS256)',
    operatorTokenPlaceholder: 'Paste authorized Bearer token',
    showOperatorTokenAria: 'Show institutional token',
    hideOperatorTokenAria: 'Hide institutional token',
    operatorSubmitIdle: 'Sign In as Operator',
    operatorSubmitLoading: 'Validating credential...',
    operatorManualSubmitIdle: 'Start Session with Manual Token',
    sessionVerifiedBadge: 'Server-verified session',
    validationMissingIdentifier: 'Enter your BI, NIF, or Passport number.',
    validationMissingBiometricIdentifier:
      'Enter your BI, NIF, or Passport number first to start biometric authentication.',
    validationInvalidPin: 'PIN must contain 4 to 8 numeric digits.',
    validationInvalidOperatorEmail: 'Enter a valid institutional email address.',
    validationMissingOperatorPassword: 'Enter the password for the institutional account.',
    validationMissingOperatorToken:
      'Enter the authorized operator Firebase Bearer token.',
    validationWebAuthnUnsupported:
      'This browser does not support WebAuthn biometric authentication.',
    successCitizenSession: 'Citizen session verified.',
    successBiometricSession: 'Biometric authentication validated.',
    successOperatorSession: 'Institutional session verified.',
    apiErrors: {
      CITIZEN_AUTH_NOT_PROVISIONED:
        'Account credentials are not provisioned yet. Visit an MJDH desk to activate.',
      CITIZEN_AUTH_DISABLED:
        'Citizen credential is suspended or revoked. Contact citizen support.',
      AUTH_ACCOUNT_LOCKED:
        'Too many failed attempts. Access is temporarily locked; please wait before retrying.',
      RATE_LIMITED:
        'Temporary request limit reached. Please wait a moment before trying again.',
      BIOMETRIC_NOT_ENROLLED:
        'WebAuthn biometrics is not yet enrolled for this citizen.',
      WEBAUTHN_CHALLENGE_EXPIRED:
        'The biometric challenge expired. Start biometric authentication again.',
      WEBAUTHN_CHALLENGE_ALREADY_USED:
        'This biometric challenge has already been used. Please try again.',
      WEBAUTHN_VERIFICATION_FAILED:
        'Could not verify the biometric signature on the server.',
      SESSION_EXPIRED: 'Your session has expired. Please sign in again.',
      SESSION_REVOKED: 'This session was closed or revoked.',
      AUTH_SESSION_INVALID: 'Invalid or missing session. Please sign in again.',
      INVALID_CREDENTIALS: 'Invalid identifier or PIN.',
      INVALID_IDENTIFIER: 'The civil identifier format is invalid.',
      INVALID_PIN_FORMAT: 'PIN must contain 4 to 8 numeric digits.',
      MISSING_TOKEN: 'Authentication token is missing or malformed.',
      INVALID_TOKEN: 'Institutional token is invalid or expired.',
      DENY_SUBJECT_NOT_FOUND: 'Operator is not registered in the institutional directory.',
      DENY_RBAC_POLICY: 'Operator role lacks permission for this action.',
      DENY_MISSING_MFA: 'Multi-factor authentication (MFA) is required for operators.',
      API_BASE_URL_NOT_CONFIGURED:
        'SILA authentication server is not configured in this environment.',
      API_TIMEOUT: 'Connection to the authentication server timed out.',
      NETWORK_ERROR: 'Unable to reach the SILA authentication server.',
      AUTH_PEPPER_NOT_CONFIGURED:
        'Authentication service unavailable due to pending cryptographic configuration.',
      WEBAUTHN_CONFIG_ERROR:
        'Server WebAuthn configuration is unavailable in this environment.',
      FIREBASE_INVALID_CREDENTIALS: 'Incorrect institutional email or password.',
      FIREBASE_USER_DISABLED: 'This institutional account has been disabled.',
      FIREBASE_TOO_MANY_REQUESTS:
        'Too many attempts in a short window. Wait before retrying.',
      FIREBASE_MFA_REQUIRED:
        'Multi-factor authentication (MFA) completion is required for this account.',
      FIREBASE_NETWORK_ERROR: 'Network error while reaching the authentication service.',
      fallbackCodePrefix: 'Authentication failed',
      fallbackGeneric: 'Unable to complete authentication.',
    },
    footerPillarsAria: 'Digital identity institutional pillars',
    pillarSecurity: 'Advanced Security',
    pillarStateServices: 'State Services',
    pillarDigitalCitizenship: 'Digital Citizenship',
    signatureBrand: 'Digital Angola',
    signatureTagline: 'A Connected Nation',
  },
  FR: {
    localeCode: 'FR',
    localeShortLabel: 'FR',
    localeName: 'Français',
    languageSelectorAria: 'Choisir la langue du portail',
    backdropLabel: "Arrière-plan institutionnel de l'identité numérique SILA d'Angola",
    headerCountry: 'ANGOLA',
    headerPlatformTitle: 'IDENTITÉ NUMÉRIQUE ANGOLAISE',
    headerTagline: 'AUTHENTIFICATION SÛRE · ACCÈS FIABLE · UN SEUL PAYS',
    modeSwitcherAria: "Choisir le profil d'authentification",
    modeCitizen: 'Citoyen',
    modeOperator: 'Opérateur',
    citizenCardTitle: 'Connectez-vous à Votre Compte',
    citizenCardSubtitle: "Accédez aux services numériques de l'État angolais",
    operatorCardTitle: 'Accès Institutionnel',
    operatorCardSubtitle: 'Authentification réservée aux opérateurs autorisés',
    documentTypeLabel: 'Identifiant Civil',
    namespaces: {
      BI: 'BI',
      NIF: 'NIF',
      PASSPORT: 'PASSEPORT',
    },
    identifierLabels: {
      BI: "N° de Carte d'Identité (BI)",
      NIF: "Numéro d'Identification Fiscale (NIF)",
      PASSPORT: 'N° de Passeport',
    },
    identifierPlaceholders: {
      BI: 'Saisissez votre N° de BI',
      NIF: 'Saisissez votre N° NIF',
      PASSPORT: 'Saisissez votre N° de passeport',
    },
    pinLabel: "Code PIN d'accès",
    pinPlaceholder: "Code PIN d'accès (4–8 chiffres)",
    showPinAria: 'Afficher le code PIN',
    hidePinAria: 'Masquer le code PIN',
    citizenSubmitIdle: 'Se connecter',
    citizenSubmitLoading: 'Vérification en cours...',
    dividerOr: 'Ou',
    biometricIdle: 'Authentification Biométrique',
    biometricLoading: 'Validation biométrique...',
    operatorEmailLabel: 'E-mail Institutionnel',
    operatorEmailPlaceholder: 'operateur@mjdh.gov.ao',
    operatorPasswordLabel: 'Mot de passe',
    operatorPasswordPlaceholder: 'Saisissez le mot de passe',
    showOperatorPasswordAria: 'Afficher le mot de passe',
    hideOperatorPasswordAria: 'Masquer le mot de passe',
    operatorManualToggleShow: 'Utiliser un jeton RS256 manuel',
    operatorManualToggleHide: 'Masquer le jeton RS256 manuel',
    operatorTokenLabel: 'Jeton Institutionnel (Firebase RS256)',
    operatorTokenPlaceholder: 'Collez le jeton Bearer autorisé',
    showOperatorTokenAria: 'Afficher le jeton institutionnel',
    hideOperatorTokenAria: 'Masquer le jeton institutionnel',
    operatorSubmitIdle: 'Connexion Opérateur',
    operatorSubmitLoading: 'Validation du jeton...',
    operatorManualSubmitIdle: 'Ouvrir Session avec Jeton Manuel',
    sessionVerifiedBadge: 'Session vérifiée par le serveur',
    validationMissingIdentifier: 'Saisissez votre numéro de BI, NIF ou passeport.',
    validationMissingBiometricIdentifier:
      "Indiquez d'abord votre BI, NIF ou passeport pour lancer la biométrie.",
    validationInvalidPin: 'Le code PIN doit comporter entre 4 et 8 chiffres.',
    validationInvalidOperatorEmail: 'Saisissez une adresse e-mail institutionnelle valide.',
    validationMissingOperatorPassword: 'Saisissez le mot de passe du compte institutionnel.',
    validationMissingOperatorToken:
      "Saisissez le jeton Bearer Firebase de l'opérateur autorisé.",
    validationWebAuthnUnsupported:
      "Ce navigateur ne prend pas en charge l'authentification biométrique WebAuthn.",
    successCitizenSession: 'Session citoyenne vérifiée.',
    successBiometricSession: 'Authentification biométrique validée.',
    successOperatorSession: 'Session institutionnelle vérifiée.',
    apiErrors: {
      CITIZEN_AUTH_NOT_PROVISIONED:
        "Compte sans justificatif activé. Rendez-vous au guichet MJDH pour l'activation.",
      CITIZEN_AUTH_DISABLED:
        'Identifiant citoyen suspendu ou révoqué. Contactez le support officiel.',
      AUTH_ACCOUNT_LOCKED:
        'Trop de tentatives échouées. Accès temporairement verrouillé ; patientez avant de réessayer.',
      RATE_LIMITED:
        'Limite temporaire de requêtes atteinte. Patientez un instant avant de réessayer.',
      BIOMETRIC_NOT_ENROLLED:
        "La biométrie WebAuthn n'est pas encore enregistrée pour ce titulaire.",
      WEBAUTHN_CHALLENGE_EXPIRED:
        "Le défi biométrique a expiré. Relancez l'authentification biométrique.",
      WEBAUTHN_CHALLENGE_ALREADY_USED:
        'Ce défi biométrique a déjà été utilisé. Veuillez réessayer.',
      WEBAUTHN_VERIFICATION_FAILED:
        'Impossible de vérifier la signature biométrique sur le serveur.',
      SESSION_EXPIRED: 'Votre session a expiré. Veuillez vous reconnecter.',
      SESSION_REVOKED: 'Cette session a été fermée ou révoquée.',
      AUTH_SESSION_INVALID: 'Session invalide ou absente. Veuillez vous reconnecter.',
      INVALID_CREDENTIALS: 'Identifiant ou code PIN incorrect.',
      INVALID_IDENTIFIER: "Le format de l'identifiant civil est invalide.",
      INVALID_PIN_FORMAT: 'Le code PIN doit comporter entre 4 et 8 chiffres.',
      MISSING_TOKEN: "Jeton d'authentification manquant ou invalide.",
      INVALID_TOKEN: 'Jeton institutionnel invalide ou expiré.',
      DENY_SUBJECT_NOT_FOUND:
        "Opérateur non enregistré dans l'annuaire institutionnel.",
      DENY_RBAC_POLICY: "Le rôle de l'opérateur n'autorise pas cette action.",
      DENY_MISSING_MFA:
        'Authentification multifacteur (MFA) requise pour les opérateurs.',
      API_BASE_URL_NOT_CONFIGURED:
        "Serveur d'authentification SILA non configuré dans cet environnement.",
      API_TIMEOUT: "Délai dépassé lors de la connexion au serveur d'authentification.",
      NETWORK_ERROR: "Impossible de joindre le serveur d'authentification SILA.",
      AUTH_PEPPER_NOT_CONFIGURED:
        "Service d'authentification indisponible en raison d'une configuration cryptographique manquante.",
      WEBAUTHN_CONFIG_ERROR:
        'Configuration WebAuthn du serveur indisponible dans cet environnement.',
      FIREBASE_INVALID_CREDENTIALS: 'E-mail institutionnel ou mot de passe incorrect.',
      FIREBASE_USER_DISABLED: 'Ce compte institutionnel est désactivé.',
      FIREBASE_TOO_MANY_REQUESTS:
        'Trop de tentatives consécutives. Patientez avant de réessayer.',
      FIREBASE_MFA_REQUIRED:
        'Une validation multifacteur (MFA) est requise pour ce compte.',
      FIREBASE_NETWORK_ERROR: "Erreur réseau lors de l'accès au service d'authentification.",
      fallbackCodePrefix: "Échec d'authentification",
      fallbackGeneric: "Impossible de finaliser l'authentification.",
    },
    footerPillarsAria: "Piliers institutionnels de l'identité numérique",
    pillarSecurity: 'Sécurité Avancée',
    pillarStateServices: "Services de l'État",
    pillarDigitalCitizenship: 'Citoyenneté Numérique',
    signatureBrand: 'Angola Numérique',
    signatureTagline: 'Un Pays Connecté',
  },
};

export function translateAuthErrorCode(
  dict: LoginTranslationDictionary,
  code?: string
): string {
  if (!code) return dict.apiErrors.fallbackGeneric;
  const known = dict.apiErrors[code as keyof typeof dict.apiErrors];
  if (typeof known === 'string' && code !== 'fallbackCodePrefix' && code !== 'fallbackGeneric') {
    return known;
  }
  return `${dict.apiErrors.fallbackCodePrefix} (${code}).`;
}
