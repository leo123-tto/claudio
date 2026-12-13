import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTailReader } from '../server/events.js';

test('听歌流水只记最后几千行：长了只读新增的，半截行等写完再算，文件被换掉从尾巴重读', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-tail-')), 'e.jsonl');
  const write = (a, b) => { for (let i = a; i < b; i++) fs.appendFileSync(f, `${JSON.stringify({ i, s: '中文'.repeat(i % 7) })}\n`); };
  write(0, 12000);
  const t = createTailReader(f, { keep: 5000, chunk: 4096 });
  let l = t.lines(5000);
  assert.equal(l.length, 5000);
  assert.equal(JSON.parse(l[0]).i, 7000);
  assert.equal(JSON.parse(l.at(-1)).i, 11999);
  fs.appendFileSync(f, '{"i":12000,"s":"半');
  assert.equal(JSON.parse(t.lines(10).at(-1)).i, 11999);
  fs.appendFileSync(f, '截"}\n');
  write(12001, 12003);
  l = t.lines(3);
  assert.deepEqual(l.map((x) => JSON.parse(x).i), [12000, 12001, 12002]);
  assert.equal(JSON.parse(l[0]).s, '半截');
  fs.writeFileSync(f, '{"i":1}\n');
  assert.deepEqual(t.lines(10).map((x) => JSON.parse(x).i), [1]);
});

test('半截行断在汉字中间不乱码；同一个文件被原地重写（更长）也能认出来', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-tail-')), 'e.jsonl');
  fs.writeFileSync(f, '');
  const t = createTailReader(f);
  const line = Buffer.from('{"i":1,"s":"半截"}\n');
  fs.appendFileSync(f, line.subarray(0, 14));
  assert.deepEqual(t.lines(5), []);
  fs.appendFileSync(f, line.subarray(14));
  assert.equal(JSON.parse(t.lines(1)[0]).s, '半截');
  fs.writeFileSync(f, '{"i":2}\n{"i":3}\n{"i":4}\n');
  assert.deepEqual(t.lines(10).map((x) => JSON.parse(x).i), [2, 3, 4]);
});
