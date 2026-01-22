import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('package.json exists and has correct fields', () => {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  assert.equal(pkg.name, 'krx-js-client');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.bin['krx-trigger'], './bin/krx-trigger.js');
  assert.ok(pkg.dependencies.playwright);
  assert.ok(pkg.dependencies.dotenv);
});
