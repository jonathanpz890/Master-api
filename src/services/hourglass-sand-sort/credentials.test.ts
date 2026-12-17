import { generateKeyPairSync } from 'node:crypto';
import { expect, test } from 'vitest';
import { firebaseOptions } from './auth.js';

test('Firebase keeps default credentials or accepts a matching service account only', () => {
  expect(firebaseOptions('test')).toEqual({ projectId: 'test' });
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const encoded = Buffer.from(JSON.stringify({
    type: 'service_account', project_id: 'test', client_email: 'test@example.com',
    private_key: key.export({ format: 'pem', type: 'pkcs8' }),
  })).toString('base64');
  expect(firebaseOptions('test', encoded).credential).toBeDefined();
  expect(() => firebaseOptions('another', encoded)).toThrow();
  expect(() => firebaseOptions('test', 'malformed')).toThrow();
});
