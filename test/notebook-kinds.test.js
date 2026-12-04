// 记忆归类：口味（歌手、语种、曲风）归「歌」，以前全进了「事」。文本都是编的，不用真实条目。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { classifyKind, createNotebookStore, guessSongs } from '../server/notebook.js';
import { planFixes } from '../scripts/fix-notebook-kinds.mjs';

test('口味归「歌」：说到某人的歌、语种老歌、曲风；只有歌手名时要认得这位歌手', () => {
  assert.equal(classifyKind('喜欢某某的歌'), 'song');
  assert.equal(classifyKind('想听日语老歌'), 'song');
  assert.equal(classifyKind('最近爱听爵士'), 'song');
  assert.equal(classifyKind('喜欢陈小春'), 'event');
  assert.equal(classifyKind('喜欢陈小春', [], { artists: ['陈小春'] }), 'song');
  assert.equal(classifyKind('喜欢《某首歌》', guessSongs('喜欢《某首歌》')), 'song');
  assert.equal(classifyKind('每天通勤路上听'), 'habit');
  assert.equal(classifyKind('同事送的耳机'), 'person');
  assert.equal(classifyKind('下周要出差'), 'event');
});

test('一次性修正：只改来源是旧记忆 / 推断的「事」，id、时间、原话不变；dry-run 不写；--apply 先备份', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-fixkinds-'));
  const file = path.join(dir, 'user', 'notebook.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.join(dir, 'user', 'favorites.md'), '- 某首歌 — 陈小春\n');
  const store = createNotebookStore(file);
  const a = store.create({ kind: 'event', text: '喜欢某某的歌', source: 'inferred' });
  const b = store.create({ kind: 'event', text: '喜欢陈小春', source: 'legacy' });
  const c = store.create({ kind: 'event', text: '喜欢某某的歌（手写）', source: 'manual' });
  const d = store.create({ kind: 'event', text: '下周要出差', source: 'inferred' });
  assert.deepEqual(planFixes(store.list(), { artists: ['陈小春'] }).map((fix) => fix.note.id).sort(), [a.id, b.id].sort());
  const script = path.resolve(import.meta.dirname, '../scripts/fix-notebook-kinds.mjs');
  const before = fs.readFileSync(file, 'utf8');
  execFileSync(process.execPath, [script, '--dir', dir]);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const out = execFileSync(process.execPath, [script, '--dir', dir, '--apply'], { encoding: 'utf8' });
  assert.doesNotMatch(out, /喜欢/); // 日志不打条目原文
  const after = createNotebookStore(file).list();
  const byId = Object.fromEntries(after.map((note) => [note.id, note]));
  assert.equal(byId[a.id].kind, 'song');
  assert.equal(byId[b.id].kind, 'song');
  assert.equal(byId[b.id].at, b.at);
  assert.equal(byId[c.id].kind, 'event');
  assert.equal(byId[d.id].kind, 'event');
  const backups = fs.readdirSync(path.join(dir, 'notebook-fix-backup'));
  assert.equal(backups.length, 1);
  const copy = path.join(dir, 'notebook-fix-backup', backups[0], 'notebook.json');
  assert.equal(fs.readFileSync(copy, 'utf8'), before);
  assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});
