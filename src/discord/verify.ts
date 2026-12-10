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

/**
 * Verifies a Discord HTTP Interaction request using Ed25519 via Web Crypto.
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
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'Ed25519' },
      false,
      ['verify']
    );

    const payload = new TextEncoder().encode(`${timestamp}${rawBody}`);
    const isValid = await crypto.subtle.verify('Ed25519', cryptoKey, sigBytes, payload);
    return { isValid, rawBody };
  } catch {
    return { isValid: false, rawBody };
  }
}
