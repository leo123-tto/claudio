// 一次性：把老的 listening-events.jsonl 回填成听歌账本 cache/listening-stats.json。
// 默认只预览；--apply 才写。写之前把现有账本和流水日志各拷一份 .bak-<时间>。
// 合并办法：同一首歌 15 分钟内的 started / progress / completed / skip 算一次播放，取最大的 listenedSec；
// 只有 play_started 的记 0 秒；按北京时间归日。账本里已有数据时拒绝覆盖，除非加 --force。
// 用法：CLAUDIO_DATA_DIR=<数据目录> node scripts/backfill-stats.mjs [--apply] [--force]
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../server/config.js';
import { createEventStore } from '../server/events.js';
import { backfillFromEvents, summarize } from '../server/stats.js';

const apply = process.argv.includes('--apply');
const force = process.argv.includes('--force');
const eventsFile = path.join(config.paths.cache, 'listening-events.jsonl');
const statsFile = path.join(config.paths.cache, 'listening-stats.json');

const events = createEventStore(eventsFile).read(Number.MAX_SAFE_INTEGER);
const ledger = backfillFromEvents(events);
const summary = summarize(ledger);
const hours = (sec) => `${Math.floor(sec / 3600)} 时 ${Math.round((sec % 3600) / 60)} 分`;
console.log(`流水 ${events.length} 条 → 听了 ${ledger.total.plays} 首，共 ${hours(ledger.total.sec)}，起算日 ${ledger.total.firstDay || '无'}`);
console.log(`今天 ${hours(summary.today.sec)}；本周 ${hours(summary.week.sec)}`);

if (!apply) { console.log('预览，没写任何文件。确认后加 --apply。'); process.exit(0); }
if (fs.existsSync(statsFile) && !force) {
  console.error(`${statsFile} 已存在，不覆盖；确实要重算加 --force（会先备份）。`);
  process.exit(2);
}
const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
for (const file of [statsFile, eventsFile]) {
  if (fs.existsSync(file)) { fs.copyFileSync(file, `${file}.bak-${stamp}`); console.log(`已备份 ${path.basename(file)}.bak-${stamp}`); }
}
fs.mkdirSync(path.dirname(statsFile), { recursive: true });
fs.writeFileSync(statsFile, JSON.stringify(ledger));
console.log(`已写 ${statsFile}`);
