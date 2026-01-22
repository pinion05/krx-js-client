import assert from 'node:assert';
import { test } from 'node:test';
import { KRXDataClient, KRXAuthManager } from '../index.js';

test('index.js should export KRXDataClient', () => {
  assert.ok(KRXDataClient, 'KRXDataClient should be exported');
  assert.strictEqual(typeof KRXDataClient, 'function', 'KRXDataClient should be a class/function');
  assert.strictEqual(KRXDataClient.name, 'KRXDataClient');
});

test('index.js should export KRXAuthManager', () => {
  assert.ok(KRXAuthManager, 'KRXAuthManager should be exported');
  assert.strictEqual(typeof KRXAuthManager, 'function', 'KRXAuthManager should be a class/function');
  assert.strictEqual(KRXAuthManager.name, 'KRXAuthManager');
});
