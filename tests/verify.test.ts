import { describe, expect, it } from 'vitest';
import { verifyDiscordRequest } from '../src/discord/verify.js';

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

describe('verifyDiscordRequest (Ed25519)', () => {
  it('accepts a valid Ed25519 signature and rejects tampered payloads', async () => {
    const keyPair = (await crypto.subtle.generateKey('Ed25519', true, [
      'sign',
      'verify'
    ])) as CryptoKeyPair;

    const rawPubKey = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    const publicKeyHex = bytesToHex(rawPubKey);

    const timestamp = '1700000000';
    const body = JSON.stringify({ type: 1 });
    const message = new TextEncoder().encode(`${timestamp}${body}`);
    const signature = new Uint8Array(
      await crypto.subtle.sign('Ed25519', keyPair.privateKey, message)
    );

    const validReq = new Request('https://example.com/interactions', {
      method: 'POST',
      headers: {
        'X-Signature-Ed25519': bytesToHex(signature),
        'X-Signature-Timestamp': timestamp
      },
      body
    });

    const validResult = await verifyDiscordRequest(validReq, publicKeyHex);
    expect(validResult.isValid).toBe(true);

    const tamperedReq = new Request('https://example.com/interactions', {
      method: 'POST',
      headers: {
        'X-Signature-Ed25519': bytesToHex(signature),
        'X-Signature-Timestamp': timestamp
      },
      body: JSON.stringify({ type: 2 })
    });

    const tamperedResult = await verifyDiscordRequest(tamperedReq, publicKeyHex);
    expect(tamperedResult.isValid).toBe(false);
  });
});
