#!/usr/bin/env node
// 一次性修正：笔记本里被错归进「事」的口味条目（「喜欢某位歌手」「想听粤语老歌」）改回「歌」。
// 2026-12 以前写笔记本时没把歌传给 classifyKind，归类规则也只认书名号，口味几乎全进了「事」。
//
//   node scripts/fix-notebook-kinds.mjs                 # 只看，不写（dry-run）
//   node scripts/fix-notebook-kinds.mjs --apply         # 真改 user/notebook.json
//   node scripts/fix-notebook-kinds.mjs --dir /data --apply
//
// 规矩：
//   - 只动 kind=event、来源是 legacy / inferred / chat 的条目（手写的不动），只改 kind，id、时间、原话、状态都不变。
//   - --apply 前把 notebook.json 复制到 <data>/notebook-fix-backup/<时间戳>/（0600）。这份备份里有当时全部条目：
//     验证通过后要删掉，否则之后在笔记本里删掉的条目还留在备份里。
//   - 跑之前先停服务器（笔记本只有一个写入方）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyKind, createNotebookStore, guessSongs } from '../server/notebook.js';
import { parseFavoriteSongs } from '../server/recommendation.js';

const args = process.argv.slice(2);
const at = args.indexOf('--dir');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(at >= 0 && args[at + 1] ? args[at + 1] : process.env.CLAUDIO_DATA_DIR || root);
const apply = args.includes('--apply');
const file = path.join(dataDir, 'user', 'notebook.json');
const label = { person: '人', habit: '习惯', song: '歌', event: '事' };

export function planFixes(notes = [], { artists = [] } = {}) {
  return notes
    .filter((note) => note.kind === 'event' && ['legacy', 'inferred', 'chat'].includes(note.source))
    .map((note) => ({ note, kind: classifyKind(note.text, [...(note.songs || []), ...guessSongs(note.text)], { artists }) }))
    .filter((fix) => fix.kind !== 'event');
}

function main() {
  if (!fs.existsSync(file)) { console.log(`没有笔记本：${file}`); return; }
  const store = createNotebookStore(file);
  let favorites = [];
  try { favorites = parseFavoriteSongs(fs.readFileSync(path.join(dataDir, 'user', 'favorites.md'), 'utf8')); } catch { /* 没有收藏也能跑 */ }
  const artists = [...new Set(favorites.flatMap((song) => String(song.artist || '').split(/\s*\/\s*/)).filter(Boolean))];
  const fixes = planFixes(store.list(), { artists });
  // 只打 id 和新旧栏，不打条目原文（日志会被看到）
  for (const { note, kind } of fixes) console.log(`${note.id}  ${label[note.kind]} → ${label[kind]}`);
  console.log(`共 ${store.list().length} 条，要改 ${fixes.length} 条${apply ? '' : '（dry-run，没写）'}`);
  if (!apply || !fixes.length) return;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const dir = path.join(dataDir, 'notebook-fix-backup', stamp);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.copyFileSync(file, path.join(dir, 'notebook.json'));
  fs.chmodSync(path.join(dir, 'notebook.json'), 0o600);
  for (const { note, kind } of fixes) store.update(note.id, { kind });
  console.log(`已改，备份在 ${dir}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
