// 提示词层面的口播去重：用临时数据目录，不读写仓库里的 user/ 和 cache/。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TZ = 'Asia/Shanghai';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-variety-test-'));
process.env.CLAUDIO_RESOURCE_ROOT = path.resolve(import.meta.dirname, '..');
process.env.CLAUDIO_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('提示词层面：后台连着备两期，第二期不问好；当面说话不拦问好；后台节目不带结束语', async (t) => {
  const { buildPromptBundle } = await import('../server/context.js');
  const now = new Date(2026, 10, 24, 8, 40);
  const first = buildPromptBundle({ now, recentSays: [] });
  const second = buildPromptBundle({ now, recentSays: [first.prompt ? '早，周二路上别急。' : ''] });
  const chat = buildPromptBundle({ now, userInput: '早', recentSays: ['早，周二路上别急。'] });
  if (first.greet) assert.doesNotMatch(first.prompt, /这段不是开头/);
  assert.equal(second.greet, false);
  assert.match(second.prompt, /这段不是开头/);
  assert.equal(chat.greet, true);
  assert.doesNotMatch(chat.prompt, /这段不是开头/);
  assert.equal(second.closing, false);
  t.diagnostic(`angles: ${first.angle} → ${second.angle}`);
  assert.notEqual(first.angle, second.angle);
});
