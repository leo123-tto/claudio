import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPromptLog, promptLogEnabled } from '../server/prompt-log.js';

test('提示词调试记录：只在个人版且显式打开时记，0600，只留 3 天', () => {
  assert.equal(promptLogEnabled({}), false);
  assert.equal(promptLogEnabled({ CLAUDIO_PROMPT_LOG: '1' }), true);
  assert.equal(promptLogEnabled({ CLAUDIO_PROMPT_LOG: '1', CLAUDIO_MODE: 'public' }), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-log-'));
  fs.writeFileSync(path.join(dir, '2026-11-20.jsonl'), '{}\n');
  createPromptLog({ dir, enabled: false }).record({ kind: 'auto', prompt: 'p', raw: 'r' });
  assert.deepEqual(fs.readdirSync(dir), ['2026-11-20.jsonl']);
  const log = createPromptLog({ dir, enabled: true, now: () => new Date(2026, 10, 30, 9) });
  log.record({ kind: 'auto', prompt: 'p', raw: { say: 'x' }, ms: { total: 5 } });
  assert.deepEqual(fs.readdirSync(dir), ['2026-11-30.jsonl']);
  const file = path.join(dir, '2026-11-30.jsonl');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).raw.say, 'x');
  fs.rmSync(dir, { recursive: true, force: true });
});
