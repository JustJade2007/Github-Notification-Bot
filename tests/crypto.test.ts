import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, importEncryptionKey } from '../src/utils/crypto.js';
import { redactSecrets } from '../src/utils/redact.js';

describe('crypto & redaction', () => {
  it('encrypts and decrypts secrets with Web Crypto AES-256-GCM', async () => {
    const key = await importEncryptionKey(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    );
    const plaintext = 'ghp_exampleSecretTokenValue1234567890';
    const encrypted = await encryptSecret(plaintext, key);

    expect(encrypted).not.toContain(plaintext);
    expect(encrypted.split(':')).toHaveLength(2);
    expect(await decryptSecret(encrypted, key)).toBe(plaintext);
  });

  it('fails decryption if ciphertext is tampered with', async () => {
    const key = await importEncryptionKey('test-passphrase');
    const encrypted = await encryptSecret('secret-value', key);
    const parts = encrypted.split(':');
    const tampered = `${parts[0]}:AAAA`;

    await expect(decryptSecret(tampered, key)).rejects.toThrow();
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
