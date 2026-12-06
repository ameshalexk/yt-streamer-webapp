import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {delimiter} from 'node:path';
import {fileURLToPath} from 'node:url';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const moduleName = 'teslamon_webm_normalize_test';
const modulePath = fileURLToPath(new URL(`./${moduleName}.py`, import.meta.url));

test('Safari WebM normalizer preserves audio length and yields seekable M4A', () => {
  assert.ok(existsSync(modulePath), `Missing Python test module: ${modulePath}`);
  const env = {
    ...process.env,
    PYTHONPATH: process.env.PYTHONPATH ? `${testDir}${delimiter}${process.env.PYTHONPATH}` : testDir,
  };
  const run = spawnSync('python3', ['-m', 'unittest', moduleName], {
    cwd: testDir,
    env,
    encoding: 'utf8',
    timeout: 25000,
  });
  const output = (run.stderr || run.stdout || '').trim();
  assert.equal(run.status, 0, run.error?.message || output || 'PowerALX audio regression');
  const summary = (run.stderr || '').match(
    /-{20,}\r?\nRan (\d+) tests? in [^\r\n]+\r?\n\r?\nOK(?: \(([^)]+)\))?\s*$/,
  );
  const ranCount = summary ? Number(summary[1]) : 0;
  const skippedCount = Number(summary?.[2]?.match(/\bskipped=(\d+)\b/)?.[1] || 0);
  assert.ok(
    summary && (ranCount > 0 || skippedCount > 0),
    `Expected Python unittest module ${moduleName} to run or skip at least one test:\n${output || '(no output)'}`,
  );
});
