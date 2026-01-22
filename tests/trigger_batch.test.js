import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentFilePath = fileURLToPath(import.meta.url);
const currentDirPath = path.dirname(currentFilePath);
const scriptPath = path.resolve(currentDirPath, '..', 'trigger_batch.js');
const runDirPath = path.resolve(currentDirPath, '..');
const hasAuthEnv = Boolean(process.env.KRX_ID && process.env.KRX_PW);

const runTriggerBatch = (args) =>
  spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: runDirPath,
    env: process.env,
    encoding: 'utf8',
    timeout: 60000,
  });

const assertRunSuccess = (result) => {
  if (result.error) {
    assert.fail(
      `spawnSync failed: ${result.error.message}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    );
  }

  if (result.signal) {
    assert.fail(
      `trigger_batch.js terminated with signal ${result.signal}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    );
  }

  if (result.status !== 0) {
    assert.fail(
      `trigger_batch.js exited with ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    );
  }
};

test('trigger_batch.js --help prints usage', () => {
  const result = runTriggerBatch(['--help']);
  assertRunSuccess(result);
  assert.ok(result.stdout && result.stdout.trim().length > 0);
});

test('trigger_batch.js morning returns JSON file', { skip: !hasAuthEnv }, () => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trigger-batch-'));
  const outputPath = path.join(outputDir, 'trigger_batch.json');

  try {
    const result = runTriggerBatch(['morning', 'INFO', '--output', outputPath]);
    assertRunSuccess(result);
    assert.ok(fs.existsSync(outputPath));
    const outputStat = fs.statSync(outputPath);
    assert.ok(outputStat.isFile());
    assert.ok(outputStat.size > 0);
    let parsed;

    try {
      parsed = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      assert.fail(
        `Failed to parse trigger output JSON: ${message}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
      );
    }
    assert.ok(parsed && typeof parsed === 'object');
    assert.ok(Object.prototype.hasOwnProperty.call(parsed, 'metadata'));
  } finally {
    fs.rmSync(outputDir, { force: true, recursive: true });
  }
});
