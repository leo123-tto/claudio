#!/usr/bin/env node
// 每周听讲课程表管理命令（存数据目录 podcasts/topics.json，不进仓库）。
// 用法：
//   初始化 24 题课程表：node scripts/podcast-topics.mjs init [--force] [--data-dir <dir>]
//   查看课程表与预告：  node scripts/podcast-topics.mjs list [--data-dir <dir>]
//   加一期新题目：      node scripts/podcast-topics.mjs add --domain AI --title "题目" [--why "为什么有用"] [--query "english keywords"] [--front]
//   跳过某题：          node scripts/podcast-topics.mjs skip <topic-id>
//   导入季表：          node scripts/podcast-topics.mjs import <season.json> [--data-dir <dir>]
//   查看单题详情：      node scripts/podcast-topics.mjs show <topic-id> [--data-dir <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../server/config.js';
import { createBudgetGuard } from '../server/podcast-budget.js';
import { readGeminiApiKey } from '../server/podcast-gemini.js';
import { createTopicQueue, generateInitialCurriculum } from '../server/podcast-topics.js';

function parseArgs(argv) {
  const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'list';
  const opts = { cmd, positional: [], domain: '', title: '', why: '', query: '', seminalHint: '', front: false, force: false, dataDir: '' };
  for (let i = cmd === argv[0] ? 1 : 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--domain' && argv[i + 1]) opts.domain = argv[++i];
    else if (a === '--title' && argv[i + 1]) opts.title = argv[++i];
    else if (a === '--why' && argv[i + 1]) opts.why = argv[++i];
    else if (a === '--query' && argv[i + 1]) opts.query = argv[++i];
    else if (a === '--seminal' && argv[i + 1]) opts.seminalHint = argv[++i];
    else if (a === '--data-dir' && argv[i + 1]) opts.dataDir = argv[++i];
    else if (a === '--front') opts.front = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--help' || a === '-h') {
      console.log([
        '用法：',
        '  node scripts/podcast-topics.mjs init [--force] [--data-dir <dir>]',
        '  node scripts/podcast-topics.mjs list [--data-dir <dir>]',
        '  node scripts/podcast-topics.mjs add --domain <AI|心理|管理|金融> --title "题目" [--why "..."] [--query "..."] [--front]',
        '  node scripts/podcast-topics.mjs skip <id>',
        '  node scripts/podcast-topics.mjs import <season.json> [--data-dir <dir>]',
        '  node scripts/podcast-topics.mjs show <id> [--data-dir <dir>]',
      ].join('\n'));
      process.exit(0);
    } else if (!a.startsWith('-')) {
      opts.positional.push(a);
    }
  }
  return opts;
}

async function main() {
  if (process.env.CLAUDIO_MODE === 'public') throw new Error('公用版不支持听讲课程表');
  const opts = parseArgs(process.argv.slice(2));
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : config.paths.dataRoot;
  const podcastsDir = path.join(dataDir, 'podcasts');
  const queue = createTopicQueue({ dir: podcastsDir });

  if (opts.cmd === 'init') {
    const existing = queue.list();
    if (existing.length && !opts.force) {
      console.log(`课程表已存在（${existing.length} 题）：${queue.file}（加 --force 重新生成）`);
      return;
    }
    const apiKey = readGeminiApiKey();
    const budget = createBudgetGuard({ dir: podcastsDir });
    const { topics, cost, model } = await generateInitialCurriculum({ apiKey, dir: podcastsDir, budget });
    queue.save(topics);
    console.log(`已用 ${model} 生成首版 24 题课程表（花费 $${cost.usd.toFixed(4)}）：${queue.file}`);
    for (const [i, t] of topics.entries()) {
      console.log(`${String(i + 1).padStart(2, ' ')}. [${t.domain}] (${t.id}) ${t.title} — ${t.why}`);
    }
    return;
  }

  if (opts.cmd === 'add') {
    const title = opts.title || opts.positional.join(' ').trim();
    const entry = queue.add({
      domain: opts.domain || 'AI',
      title,
      why: opts.why,
      query: opts.query,
      seminalHint: opts.seminalHint,
      front: opts.front,
    });
    console.log(`已加入课程表${opts.front ? '（插队到下一期）' : ''}：[${entry.domain}] ${entry.id} · ${entry.title}`);
    return;
  }

  if (opts.cmd === 'skip') {
    const id = opts.positional[0];
    if (!id) throw new Error('请指定要跳过的题目 id');
    const updated = queue.markStatus(id, 'skipped');
    if (!updated) throw new Error(`未找到题目：${id}`);
    console.log(`已标记跳过：${updated.id} · ${updated.title}`);
    return;
  }

  if (opts.cmd === 'import') {
    const srcFile = opts.positional[0];
    if (!srcFile) throw new Error('请指定季表 JSON 文件路径');
    const abs = path.resolve(srcFile);
    if (!fs.existsSync(abs)) throw new Error(`季表文件不存在：${abs}`);
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const res = queue.importSeason(parsed);
    console.log(`已导入季表：保留已完成 ${res.keptDone} 题，导入待讲 ${res.addedPending} 题，共 ${res.topics.length} 题${res.backupFile ? `（旧表已备份：${res.backupFile}）` : ''}`);
    for (const [i, t] of res.topics.entries()) {
      const mark = t.status === 'done' ? '✓' : t.status === 'skipped' ? '−' : '·';
      console.log(`${String(i + 1).padStart(2, ' ')}. ${mark} [${t.domain}] ${t.id} (${t.form || '-'}) · ${t.title}`);
    }
    return;
  }

  if (opts.cmd === 'show') {
    const id = opts.positional[0];
    if (!id) throw new Error('请指定要查看的题目 id');
    const item = queue.findById(id);
    if (!item) throw new Error(`未找到题目：${id}`);
    console.log(JSON.stringify(item, null, 2));
    return;
  }

  // list
  const list = queue.list();
  if (!list.length) {
    console.log(`课程表为空（${queue.file}）。运行 node scripts/podcast-topics.mjs init 生成首版 24 题。`);
    return;
  }
  const upcoming = queue.upcoming(2);
  console.log(`课程表：共 ${list.length} 题，待讲 ${list.filter((t) => t.status === 'pending').length} 题`);
  if (upcoming.length) {
    console.log('\n下一期预告：');
    for (const u of upcoming) console.log(`  ▶ [${u.domain}] ${u.id} · ${u.title}（${u.why}）`);
  }
  console.log('\n全部题目：');
  for (const [i, t] of list.entries()) {
    const mark = t.status === 'done' ? '✓' : t.status === 'skipped' ? '−' : '·';
    console.log(`${String(i + 1).padStart(2, ' ')}. ${mark} [${t.domain}] ${t.id} · ${t.title}${t.why ? ` — ${t.why}` : ''}`);
  }
}

main().catch((error) => {
  console.error(`[topics error] ${error?.message || error}`);
  process.exit(1);
});
