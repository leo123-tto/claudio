// 调试用：把发给大模型的提示词和它的原样回复记下来，查「口播为什么千篇一律」时看真东西，不靠猜。
// 只在个人版、而且 .env 设了 CLAUDIO_PROMPT_LOG=1 才记；公用版（CLAUDIO_MODE=public）一律不记。
// 提示词里有口味、笔记本里的事，所以：只写数据目录 cache/prompt-log/（不进仓库、不进导出），文件 0600，
// 不打到控制台 / docker 日志；只留最近 3 天（笔记本里删掉的事不能在这里一直留着）。
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const KEEP_DAYS = 3;

export function promptLogEnabled(env = process.env) {
  return env.CLAUDIO_PROMPT_LOG === '1' && env.CLAUDIO_MODE !== 'public';
}

function dayName(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function createPromptLog({ dir = path.join(config.paths.cache, 'prompt-log'), enabled = promptLogEnabled(), now = () => new Date() } = {}) {
  let pruned = '';
  function prune(today) {
    if (pruned === today) return;
    pruned = today;
    const cutoff = now().getTime() - KEEP_DAYS * 86400_000;
    for (const name of fs.readdirSync(dir)) {
      const day = Date.parse(name.replace(/\.jsonl$/, ''));
      if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && day < cutoff) fs.rmSync(path.join(dir, name), { force: true });
    }
  }
  return {
    enabled,
    // kind：auto（后台节目）/ chat（当面说话）；ms：{ first, total }（毫秒）
    record({ kind, prompt, raw, ms = {} }) {
      if (!enabled) return;
      try {
        const at = now();
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const today = dayName(at);
        prune(today);
        const file = path.join(dir, `${today}.jsonl`);
        fs.appendFileSync(file, `${JSON.stringify({ at: at.toISOString(), kind, ms, prompt, raw })}\n`, { mode: 0o600 });
        fs.chmodSync(file, 0o600);
      } catch { /* 调试记录写不下不影响放歌 */ }
    },
  };
}
