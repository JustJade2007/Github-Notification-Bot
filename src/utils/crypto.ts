const IV_LENGTH = 12;

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Derives/imports a 256-bit AES-GCM CryptoKey from a 64-char hex key or passphrase.
 */
export async function importEncryptionKey(rawKey: string): Promise<CryptoKey> {
  const keyBytes = /^[0-9a-fA-F]{64}$/.test(rawKey)
    ? hexToBytes(rawKey)
    : new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawKey))
      );

  return crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt'
  ]);
}

/**
 * Encrypts a plaintext secret using Web Crypto AES-256-GCM.
 * Returns `iv:ciphertext` (base64-encoded, where ciphertext includes the 16-byte auth tag).
 */
export async function encryptSecret(plaintext: string, key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const encoded = new TextEncoder().encode(plaintext);
  const cipherBuffer = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  return `${toBase64(iv)}:${toBase64(new Uint8Array(cipherBuffer))}`;
}

/**
 * Decrypts an AES-256-GCM secret encoded as `iv:ciphertext`.
 */
export async function decryptSecret(encoded: string, key: CryptoKey): Promise<string> {
  const parts = encoded.split(':');
  if (parts.length !== 2) {
    throw new Error('Invalid encrypted secret format');
  }
  const iv = fromBase64(parts[0]!);
  const cipherBytes = fromBase64(parts[1]!);
  const plainBuffer = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipherBytes);
  return new TextDecoder().decode(plainBuffer);
}
