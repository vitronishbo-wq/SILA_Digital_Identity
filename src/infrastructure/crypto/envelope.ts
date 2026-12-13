import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign as ed25519Sign,
} from 'node:crypto';

export interface EncryptedEnvelope {
  readonly alg: 'AES-256-GCM';
  readonly ivB64: string;
  readonly tagB64: string;
  readonly ciphertextB64: string;
  readonly aad?: string;
}

export interface SignedEnvelope {
  readonly alg: 'Ed25519';
  readonly payloadHashSha256: string;
  readonly signatureB64: string;
  readonly signedAt: string;
}

export interface AuditChainInput {
  readonly id: string;
  readonly sequence: number;
  readonly subjectUid: string;
  readonly actorUid: string;
  readonly action: string;
  readonly purpose: string;
  readonly resourcePath: string;
  readonly timestamp?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface ChainedAuditEntry {
  readonly id: string;
  readonly sequence: number;
  readonly subjectUid: string;
  readonly actorUid: string;
  readonly action: string;
  readonly purpose: string;
  readonly resourcePath: string;
  readonly prevHash: string;
  readonly entryHash: string;
  readonly timestamp: string;
  readonly signature: SignedEnvelope;
}

const GENESIS_HASH = '0'.repeat(64);
const AES_ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function loadMasterKey(): Buffer {
  const key = Buffer.from(requireEnv('IDENTITY_MASTER_KEY_B64'), 'base64');
  if (key.length !== 32) {
    throw new Error('IDENTITY_MASTER_KEY_B64 must decode to exactly 32 bytes for AES-256-GCM');
  }
  return key;
}

function loadBlindPepper(): Buffer {
  const pepper = Buffer.from(requireEnv('IDENTITY_BLIND_PEPPER_B64'), 'base64');
  if (pepper.length < 32) {
    throw new Error('IDENTITY_BLIND_PEPPER_B64 must decode to at least 32 bytes for HMAC-SHA256');
  }
  return pepper;
}

function loadSigningKey() {
  const pem = requireEnv('SIGNING_PRIVATE_KEY_PEM').replace(/\\n/g, '\n');
  const keyObject = createPrivateKey({ key: pem, format: 'pem' });
  if (keyObject.asymmetricKeyType !== 'ed25519') {
    throw new Error('SIGNING_PRIVATE_KEY_PEM must be an Ed25519 private key');
  }
  return keyObject;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(record[k])}`).join(',')}}`;
}

export function encryptPayload(plaintext: unknown, aad?: string): EncryptedEnvelope {
  const key = loadMasterKey();
  const iv = randomBytes(IV_BYTES);
  const serialized = typeof plaintext === 'string' ? plaintext : JSON.stringify(plaintext);
  const cipher = createCipheriv(AES_ALGO, key, iv, { authTagLength: TAG_BYTES });

  if (aad) {
    cipher.setAAD(Buffer.from(aad, 'utf8'));
  }

  const ciphertext = Buffer.concat([cipher.update(serialized, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    alg: 'AES-256-GCM',
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
    ciphertextB64: ciphertext.toString('base64'),
    ...(aad ? { aad } : {}),
  };
}

export function decryptPayload<T = unknown>(envelope: EncryptedEnvelope, expectedAad?: string): T {
  if (envelope.alg !== 'AES-256-GCM') {
    throw new Error(`Unsupported cipher algorithm: ${envelope.alg}`);
  }

  const key = loadMasterKey();
  const iv = Buffer.from(envelope.ivB64, 'base64');
  const tag = Buffer.from(envelope.tagB64, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertextB64, 'base64');

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Invalid AES-256-GCM envelope parameters');
  }

  const aadToVerify = expectedAad ?? envelope.aad;
  if (expectedAad && envelope.aad && expectedAad !== envelope.aad) {
    throw new Error('Envelope AAD mismatch');
  }

  const decipher = createDecipheriv(AES_ALGO, key, iv, { authTagLength: TAG_BYTES });
  if (aadToVerify) {
    decipher.setAAD(Buffer.from(aadToVerify, 'utf8'));
  }
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  try {
    return JSON.parse(decrypted) as T;
  } catch {
    return decrypted as unknown as T;
  }
}

export function hashBlindIdentifier(identifier: string, namespace: string = 'BI'): string {
  const normalized = identifier.trim().toUpperCase().replace(/\s+/g, '');
  if (!normalized) {
    throw new Error('Identifier cannot be empty');
  }
  const pepper = loadBlindPepper();
  return createHmac('sha256', pepper)
    .update(`${namespace.trim().toUpperCase()}:${normalized}`, 'utf8')
    .digest('hex');
}

export function signPayload(payload: unknown): SignedEnvelope {
  const privateKey = loadSigningKey();
  const canonical = canonicalize(payload);
  const payloadBytes = Buffer.from(canonical, 'utf8');
  const payloadHashSha256 = createHash('sha256').update(payloadBytes).digest('hex');
  const signature = ed25519Sign(null, payloadBytes, privateKey);

  return {
    alg: 'Ed25519',
    payloadHashSha256,
    signatureB64: signature.toString('base64'),
    signedAt: new Date().toISOString(),
  };
}

export function chainAuditEntry(
  input: AuditChainInput,
  prevHash: string = GENESIS_HASH
): ChainedAuditEntry {
  const timestamp = input.timestamp ?? new Date().toISOString();
  const metadataHash = input.metadata
    ? createHash('sha256').update(canonicalize(input.metadata), 'utf8').digest('hex')
    : GENESIS_HASH;

  const entryBody = {
    id: input.id,
    sequence: input.sequence,
    subjectUid: input.subjectUid,
    actorUid: input.actorUid,
    action: input.action,
    purpose: input.purpose,
    resourcePath: input.resourcePath,
    timestamp,
    prevHash,
    metadataHash,
  };

  const entryHash = createHash('sha256').update(canonicalize(entryBody), 'utf8').digest('hex');
  const signature = signPayload({ entryHash, prevHash, sequence: input.sequence, timestamp });

  return {
    id: input.id,
    sequence: input.sequence,
    subjectUid: input.subjectUid,
    actorUid: input.actorUid,
    action: input.action,
    purpose: input.purpose,
    resourcePath: input.resourcePath,
    prevHash,
    entryHash,
    timestamp,
    signature,
  };
}
