import { describe, expect, it } from 'vitest';
import { decryptSecret, deriveEncryptionKey, encryptSecret } from '../src/utils/crypto.js';
import { redactSecrets } from '../src/utils/redact.js';

describe('crypto & redaction', () => {
  it('encrypts and decrypts secrets with AES-256-GCM', () => {
    const key = deriveEncryptionKey('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const plaintext = 'ghp_exampleSecretTokenValue1234567890';
    const encrypted = encryptSecret(plaintext, key);

    expect(encrypted).not.toContain(plaintext);
    expect(encrypted.split(':')).toHaveLength(3);
    expect(decryptSecret(encrypted, key)).toBe(plaintext);
  });

  it('fails decryption if ciphertext is tampered with', () => {
    const key = deriveEncryptionKey('test-passphrase');
    const encrypted = encryptSecret('secret-value', key);
    const parts = encrypted.split(':');
    const tampered = `${parts[0]}:${parts[1]}:AAAA`;

    expect(() => decryptSecret(tampered, key)).toThrow();
  });

  it('redacts Discord webhook URLs and GitHub tokens', () => {
    const raw =
      'Webhook https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz and token ghp_abcdefghijklmnopqrstuv123456';
    const safe = redactSecrets(raw);

    expect(safe).toContain('[REDACTED_WEBHOOK_URL]');
    expect(safe).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(safe).not.toContain('AbCdEfGhIjKlMnOpQrStUvWxYz');
    expect(safe).not.toContain('ghp_');
  });
});
