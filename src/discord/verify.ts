import { logger } from '../utils/logger.js';

function hexToUint8Array(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) {
    return null;
  }
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function importEd25519Key(
  keyBytes: Uint8Array<ArrayBuffer>
): Promise<{ key: CryptoKey; algorithm: AlgorithmIdentifier; label: string }> {
  try {
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'Ed25519' }, false, [
      'verify'
    ]);
    return { key, algorithm: 'Ed25519', label: 'Ed25519' };
  } catch {
    const cfAlgo = { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' } as unknown as EcKeyImportParams;
    const key = await crypto.subtle.importKey('raw', keyBytes, cfAlgo, false, ['verify']);
    return { key, algorithm: { name: 'NODE-ED25519' }, label: 'NODE-ED25519' };
  }
}

export async function checkEd25519Runtime(publicKeyHex: string): Promise<{
  keyLength: number;
  keyValidHex: boolean;
  ed25519Ok: boolean;
  algorithm?: string;
  error?: string;
}> {
  const trimmed = publicKeyHex.trim();
  const keyBytes = hexToUint8Array(trimmed);
  const keyValidHex = Boolean(keyBytes && keyBytes.length === 32);
  if (!keyBytes || !keyValidHex) {
    return {
      keyLength: trimmed.length,
      keyValidHex: false,
      ed25519Ok: false,
      error: 'Expected a 64-character hex Ed25519 public key'
    };
  }

  try {
    const { label } = await importEd25519Key(keyBytes);
    return {
      keyLength: trimmed.length,
      keyValidHex: true,
      ed25519Ok: true,
      algorithm: label
    };
  } catch {
    return {
      keyLength: trimmed.length,
      keyValidHex: true,
      ed25519Ok: false,
      error: 'Ed25519 runtime check failed'
    };
  }
}

/**
 * Verifies a Discord HTTP Interaction request using Ed25519 via Web Crypto.
 * Enforces timestamp freshness to prevent capture-replay attacks.
 * Supports both standard 'Ed25519' and Cloudflare Workers' 'NODE-ED25519' identifier.
 */
export async function verifyDiscordRequest(
  request: Request,
  publicKeyHex: string,
  maxAgeSeconds = 300
): Promise<{ isValid: boolean; rawBody: string }> {
  const signatureHex = request.headers.get('X-Signature-Ed25519');
  const timestamp = request.headers.get('X-Signature-Timestamp');
  const rawBody = await request.text();

  if (!signatureHex || !timestamp) {
    return { isValid: false, rawBody };
  }

  const trimmedTs = timestamp.trim();
  if (!/^\d+$/.test(trimmedTs)) {
    return { isValid: false, rawBody };
  }
  const tsSec = Number.parseInt(trimmedTs, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsSec) > maxAgeSeconds) {
    return { isValid: false, rawBody };
  }

  const keyBytes = hexToUint8Array(publicKeyHex.trim());
  const sigBytes = hexToUint8Array(signatureHex.trim());
  if (!keyBytes || keyBytes.length !== 32 || !sigBytes || sigBytes.length !== 64) {
    return { isValid: false, rawBody };
  }

  try {
    const { key, algorithm } = await importEd25519Key(keyBytes);
    const payload = new TextEncoder().encode(`${timestamp}${rawBody}`);
    const isValid = await crypto.subtle.verify(algorithm, key, sigBytes, payload);
    return { isValid, rawBody };
  } catch (error) {
    logger.warn('Ed25519 verification error:', error);
    return { isValid: false, rawBody };
  }
}
