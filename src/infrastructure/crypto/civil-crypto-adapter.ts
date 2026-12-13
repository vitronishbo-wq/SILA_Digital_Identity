import {
  createHash,
  createPrivateKey,
  createPublicKey,
  verify as ed25519Verify,
  type KeyObject,
} from 'node:crypto';
import type { CivilCryptoPort } from '../../core/domain/civil-registry';
import type {
  BlindIdentifierNamespace,
  EncryptedEnvelope,
  SignedEnvelope,
} from '../../core/domain/identity';
import {
  decryptPayload,
  encryptPayload,
  hashBlindIdentifier,
  signPayload,
} from './envelope';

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

function resolveEd25519PublicKey(explicitPublicKeyPem?: string): KeyObject {
  const pubPem = explicitPublicKeyPem?.trim() || process.env.SIGNING_PUBLIC_KEY_PEM?.trim();
  if (pubPem) {
    const key = createPublicKey({
      key: pubPem.replace(/\\n/g, '\n'),
      format: 'pem',
    });
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new Error('SIGNING_PUBLIC_KEY_PEM must be Ed25519');
    }
    return key;
  }

  const privPem = process.env.SIGNING_PRIVATE_KEY_PEM?.trim();
  if (!privPem) {
    throw new Error('Missing SIGNING_PUBLIC_KEY_PEM or SIGNING_PRIVATE_KEY_PEM');
  }
  const privKey = createPrivateKey({
    key: privPem.replace(/\\n/g, '\n'),
    format: 'pem',
  });
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('SIGNING_PRIVATE_KEY_PEM must be Ed25519');
  }
  return createPublicKey(privKey);
}

export class CivilCryptoAdapter implements CivilCryptoPort {
  encryptPayload(plaintext: unknown, aad?: string): EncryptedEnvelope {
    return encryptPayload(plaintext, aad);
  }

  decryptPayload<T = unknown>(envelope: EncryptedEnvelope, expectedAad?: string): T {
    return decryptPayload<T>(envelope, expectedAad);
  }

  hashBlindIdentifier(
    identifier: string,
    namespace: BlindIdentifierNamespace = 'BI'
  ): string {
    return hashBlindIdentifier(identifier, namespace);
  }

  signPayload(payload: unknown): SignedEnvelope {
    return signPayload(payload);
  }

  hashCanonical(payload: unknown): string {
    const canonical = canonicalize(payload);
    return createHash('sha256').update(canonical, 'utf8').digest('hex');
  }

  verifySignature(
    payload: string | Uint8Array,
    signatureB64: string,
    publicKeyPem?: string
  ): boolean {
    try {
      const trimmedSig = signatureB64?.trim();
      if (!trimmedSig) return false;
      const sigBuffer = Buffer.from(trimmedSig, 'base64');
      if (sigBuffer.length !== 64) return false;

      const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
      const publicKey = resolveEd25519PublicKey(publicKeyPem);
      return ed25519Verify(null, data, publicKey, sigBuffer);
    } catch {
      return false;
    }
  }
}
