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
): Promise<{ key: CryptoKey; algorithm: AlgorithmIdentifier }> {
  try {
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'Ed25519' }, false, [
      'verify'
    ]);
    return { key, algorithm: 'Ed25519' };
  } catch {
    const cfAlgo = { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' } as unknown as EcKeyImportParams;
    const key = await crypto.subtle.importKey('raw', keyBytes, cfAlgo, false, ['verify']);
    return { key, algorithm: { name: 'NODE-ED25519' } };
  }
}

/**
 * Verifies a Discord HTTP Interaction request using Ed25519 via Web Crypto.
 * Supports both standard 'Ed25519' and Cloudflare Workers' 'NODE-ED25519' identifier.
 */
export async function verifyDiscordRequest(
  request: Request,
  publicKeyHex: string
): Promise<{ isValid: boolean; rawBody: string }> {
  const signatureHex = request.headers.get('X-Signature-Ed25519');
  const timestamp = request.headers.get('X-Signature-Timestamp');
  const rawBody = await request.text();

  if (!signatureHex || !timestamp) {
    return { isValid: false, rawBody };
  }

  const keyBytes = hexToUint8Array(publicKeyHex.trim());
  const sigBytes = hexToUint8Array(signatureHex.trim());
  if (!keyBytes || !sigBytes) {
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
