// 每周听讲的独立费用与配额护栏：
// 1. 听讲单独记账（podcasts/budget.json + podcasts/cost.log），不和生图共用账本。
// 2. 所有 budget.json 读改写加跨进程文件锁（budget.lock，O_CREAT|O_EXCL + 过期死锁回收），防并发竞态绕过上限。
// 3. Deep Research 每周（北京时间周一 00:00 切周）最多 2 次（含重试），发起前先原子占位并预扣保守金额，结束后按真实用量结算；
//    失败或超时（服务端可能已计费）按保守估价入账而不是记 0。
// 4. 写稿 / 课程表 / TTS 拿到模型响应后立即入账（在 JSON.parse 之前），坏 JSON 也照实记账。
// 注意：本模块按公开价目做本地估算，防止超出赠金后扣费仍须在 Google 控制台配独立项目预算告警 / 配额。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

const BEIJING_OFFSET_MS = 8 * 3600_000;
const LOCK_STALE_MS = 60_000;
const LOCK_TIMEOUT_MS = 10_000;

export const CONSERVATIVE_DR_PRECHARGE_USD = 2.5;
export const CONSERVATIVE_DR_FAILED_USD = 1.0;
export const CONSERVATIVE_DR_NO_USAGE_FLOOR_USD = 1.5;

// 2026 年 Gemini Developer API 公开参考标价（美元 / 百万 token；实际以 Google 控制台账单为准）。
export const MODEL_PRICING = {
  'deep-research-preview-04-2026': { inputPerM: 2.0, cachedInputPerM: 0.2, outputPerM: 12.0 },
  'deep-research-max-preview-04-2026': { inputPerM: 2.0, cachedInputPerM: 0.2, outputPerM: 12.0 },
  'gemini-4-neon': { inputPerM: 3.0, cachedInputPerM: 0.15, outputPerM: 15.0 },
  'gemini-4-hydrogen': { inputPerM: 1.5, cachedInputPerM: 0.075, outputPerM: 7.5 },
  'gemini-4-carbon': { inputPerM: 4.0, cachedInputPerM: 0.2, outputPerM: 20.0 },
  'gemini-3.8-flash-tts': { inputPerM: 0.5, cachedInputPerM: 0.05, outputPerM: 9.0, audioOutputPerM: 9.0 },
  'gemini-3.8-flash-lite-tts': { inputPerM: 0.25, cachedInputPerM: 0.025, outputPerM: 4.5, audioOutputPerM: 4.5 },
  pc5090: { inputPerM: 0, cachedInputPerM: 0, outputPerM: 0, audioOutputPerM: 0 },
};

// 北京时间 ISO 周键（YYYY-Www），周一 00:00 切周。
export function beijingWeekKey(now = new Date()) {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  const utc = new Date(Date.UTC(year, month, day));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((utc - yearStart) / 86400_000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function beijingMonthKey(now = new Date()) {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function beijingDateStr(now = new Date()) {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
}

export function beijingTimeHM(now = new Date()) {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS);
  return `${String(shifted.getUTCHours()).padStart(2, '0')}:${String(shifted.getUTCMinutes()).padStart(2, '0')}`;
}

// 失败时向巡检日志目录（默认 ~/.local/state/simo-morning/<日期>.log）写一行「问题」，便于后续跟进处理。
export function appendMorningAlert({
  message,
  status = '问题',
  topic = '听讲配音',
  dir = process.env.PODCAST_ALERT_LOG_DIR || path.join(os.homedir(), '.local', 'state', 'simo-morning'),
  now = new Date(),
} = {}) {
  const cleanMsg = String(message || '未知错误').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 300);
  const file = path.join(dir, `${beijingDateStr(now)}.log`);
  fs.mkdirSync(dir, { recursive: true });
  const line = `${beijingTimeHM(now)} ${topic} ${status} ${cleanMsg}`;
  fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
  return { file, line };
}

export function estimateCost(model, usage = {}, { fallbackInputChars = 0, fallbackOutputChars = 0 } = {}) {
  const key = String(model || '').replace(/^models\//, '');
  const rate = MODEL_PRICING[key] || MODEL_PRICING['gemini-4-neon'];
  let totalIn = Number(usage.inputTokens ?? usage.promptTokenCount ?? usage.prompt_tokens ?? usage.total_input_tokens ?? 0) || 0;
  const cachedIn = Math.min(totalIn, Number(usage.cachedTokens ?? usage.cachedContentTokenCount ?? usage.cached_tokens ?? 0) || 0);
  const thoughtOut = Number(usage.thoughtsTokenCount ?? usage.thought_tokens ?? 0) || 0;
  let candOut = Number(usage.outputTokens ?? usage.candidatesTokenCount ?? usage.candidates_tokens ?? usage.total_output_tokens ?? 0) || 0;
  const totalOnly = Number(usage.totalTokenCount ?? usage.total_tokens ?? 0) || 0;

  let estimated = false;
  if (totalIn === 0 && candOut === 0 && thoughtOut === 0) {
    if (totalOnly > 0) {
      // 只有总 token 数时按保守输出单价计，不低估
      candOut = totalOnly;
      estimated = true;
    } else if (fallbackInputChars > 0 || fallbackOutputChars > 0) {
      totalIn = Math.ceil(fallbackInputChars * 0.8);
      candOut = Math.ceil(fallbackOutputChars * 1.2);
      estimated = true;
    }
  }

  const uncachedIn = Math.max(0, totalIn - cachedIn);
  const totalOut = candOut + thoughtOut;
  const outRate = rate.audioOutputPerM && usage.isAudio ? rate.audioOutputPerM : rate.outputPerM;
  const usd = (uncachedIn / 1e6) * rate.inputPerM
    + (cachedIn / 1e6) * rate.cachedInputPerM
    + (totalOut / 1e6) * outRate;
  return {
    model: key,
    inputTokens: totalIn,
    cachedTokens: cachedIn,
    outputTokens: totalOut,
    estimated,
    usd: Math.round(usd * 10000) / 10000,
  };
}

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 同步跨进程文件锁：O_CREAT|O_EXCL 原子建锁，过期或持有进程已退出时自动清理死锁。
export function withFileLock(lockFile, fn, { timeoutMs = LOCK_TIMEOUT_MS, staleMs = LOCK_STALE_MS } = {}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (true) {
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const stat = fs.statSync(lockFile);
        const info = readJsonSafe(lockFile, {});
        const age = Date.now() - stat.mtimeMs;
        if (age > staleMs || (info?.pid && !isPidAlive(info.pid))) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`等待听讲账本锁超时（${lockFile}）`), { code: 'PODCAST_LOCK_TIMEOUT' });
      }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    fs.rmSync(lockFile, { force: true });
  }
}

export function createBudgetGuard({
  dir = config.paths.podcasts,
  weeklyResearchLimit = 2,
  monthlyCapUsd = Number(process.env.PODCAST_MONTHLY_CAP_USD ?? 90) || 90,
} = {}) {
  const budgetFile = path.join(dir, 'budget.json');
  const lockFile = path.join(dir, 'budget.lock');
  const costLogFile = path.join(dir, 'cost.log');

  function loadUnsafe() {
    const raw = readJsonSafe(budgetFile, null);
    if (!raw || typeof raw !== 'object') {
      return { weeklyResearch: {}, monthlyUsd: {} };
    }
    return {
      weeklyResearch: raw.weeklyResearch && typeof raw.weeklyResearch === 'object' ? raw.weeklyResearch : {},
      monthlyUsd: raw.monthlyUsd && typeof raw.monthlyUsd === 'object' ? raw.monthlyUsd : {},
    };
  }

  function snapshotUnsafe(state, now = new Date()) {
    const week = beijingWeekKey(now);
    const month = beijingMonthKey(now);
    const researchCalls = Array.isArray(state.weeklyResearch[week]) ? state.weeklyResearch[week] : [];
    const monthSpentUsd = Number(state.monthlyUsd[month]) || 0;
    return {
      week,
      month,
      researchUsed: researchCalls.length,
      researchLimit: weeklyResearchLimit,
      monthSpentUsd: Math.round(monthSpentUsd * 10000) / 10000,
      monthlyCapUsd,
    };
  }

  function snapshot(now = new Date()) {
    return snapshotUnsafe(loadUnsafe(), now);
  }

  function assertMonthlyBudgetUnsafe(state, now = new Date(), pendingUsd = 0) {
    const snap = snapshotUnsafe(state, now);
    if (snap.monthSpentUsd + (Number(pendingUsd) || 0) > monthlyCapUsd || snap.monthSpentUsd >= monthlyCapUsd) {
      throw Object.assign(
        new Error(`本月听讲赠金消耗已达上限（$${snap.monthSpentUsd.toFixed(2)} / $${monthlyCapUsd.toFixed(2)}），已中止云端调用`),
        { code: 'PODCAST_MONTHLY_CAP' },
      );
    }
    return snap;
  }

  function assertMonthlyBudget(now = new Date()) {
    return withFileLock(lockFile, () => assertMonthlyBudgetUnsafe(loadUnsafe(), now));
  }

  function assertDeepResearchAllowed(now = new Date()) {
    return withFileLock(lockFile, () => {
      const state = loadUnsafe();
      const snap = assertMonthlyBudgetUnsafe(state, now);
      if (snap.researchUsed >= weeklyResearchLimit) {
        throw Object.assign(
          new Error(`本周（${snap.week}）Deep Research 调用已达上限（${snap.researchUsed}/${weeklyResearchLimit} 次，含重试），不再发起新调研`),
          { code: 'PODCAST_RESEARCH_WEEKLY_CAP' },
        );
      }
      return snap;
    });
  }

  // 原子校验 + 占周名额 + 预扣保守费用，防止多进程并发同时通过检查。
  function reserveResearchAttempt({ estimatedUsd = CONSERVATIVE_DR_PRECHARGE_USD, now = new Date() } = {}) {
    return withFileLock(lockFile, () => {
      const state = loadUnsafe();
      const snap = assertMonthlyBudgetUnsafe(state, now, 0);
      if (snap.researchUsed >= weeklyResearchLimit) {
        throw Object.assign(
          new Error(`本周（${snap.week}）Deep Research 调用已达上限（${snap.researchUsed}/${weeklyResearchLimit} 次，含重试），不再发起新调研`),
          { code: 'PODCAST_RESEARCH_WEEKLY_CAP' },
        );
      }
      const attemptId = crypto.randomUUID();
      const precharge = Math.max(0, Number(estimatedUsd) || 0);
      const list = Array.isArray(state.weeklyResearch[snap.week]) ? state.weeklyResearch[snap.week] : [];
      list.push({
        attemptId,
        at: now.toISOString(),
        interactionId: '',
        status: 'reserved',
        usd: precharge,
      });
      state.weeklyResearch[snap.week] = list;
      state.monthlyUsd[snap.month] = Math.round(((Number(state.monthlyUsd[snap.month]) || 0) + precharge) * 10000) / 10000;
      writeJsonAtomic(budgetFile, state);
      return { attemptId, week: snap.week, month: snap.month, prechargeUsd: precharge, used: list.length };
    });
  }

  // 按真实花费（或失败/超时保守估价）结算此前预扣的 Deep Research 费用。
  function settleResearchAttempt({ attemptId = '', week = '', month = '', interactionId = '', status = 'completed', usd = 0, now = new Date() } = {}) {
    return withFileLock(lockFile, () => {
      const state = loadUnsafe();
      const wk = week || beijingWeekKey(now);
      const mo = month || beijingMonthKey(now);
      const list = Array.isArray(state.weeklyResearch[wk]) ? state.weeklyResearch[wk] : [];
      const target = attemptId
        ? list.find((item) => item.attemptId === attemptId)
        : list[list.length - 1];
      if (!target) return null;
      const prevUsd = Number(target.usd) || 0;
      const nextUsd = Math.max(0, Math.round((Number(usd) || 0) * 10000) / 10000);
      if (interactionId) target.interactionId = interactionId;
      target.status = status;
      target.usd = nextUsd;
      target.finishedAt = now.toISOString();
      const delta = nextUsd - prevUsd;
      if (delta !== 0) {
        state.monthlyUsd[mo] = Math.round(Math.max(0, (Number(state.monthlyUsd[mo]) || 0) + delta) * 10000) / 10000;
      }
      writeJsonAtomic(budgetFile, state);
      return target;
    });
  }

  // 兼容旧调用名（全部走加锁实现）
  function recordResearchAttempt({ interactionId = '', status = 'started', usd = 0, now = new Date() } = {}) {
    const res = reserveResearchAttempt({ estimatedUsd: usd, now });
    if (interactionId || status !== 'reserved') {
      settleResearchAttempt({ attemptId: res.attemptId, week: res.week, month: res.month, interactionId, status, usd, now });
    }
    return res.used;
  }

  function updateLastResearchAttempt({ interactionId = '', status = 'completed', usd = 0, now = new Date() } = {}) {
    return settleResearchAttempt({ interactionId, status, usd, now });
  }

  function addSpend(usd, now = new Date()) {
    const amount = Number(usd) || 0;
    if (amount <= 0) return snapshot(now).monthSpentUsd;
    return withFileLock(lockFile, () => {
      const state = loadUnsafe();
      const month = beijingMonthKey(now);
      state.monthlyUsd[month] = Math.round(((Number(state.monthlyUsd[month]) || 0) + amount) * 10000) / 10000;
      writeJsonAtomic(budgetFile, state);
      return state.monthlyUsd[month];
    });
  }

  function appendCostLog({
    episodeId = '-',
    kind = 'knowledge',
    status = 'ok',
    title = '',
    ttsProvider = '-',
    durationSec = 0,
    breakdown = {},
    totalUsd = 0,
    now = new Date(),
  } = {}) {
    return withFileLock(lockFile, () => {
      fs.mkdirSync(dir, { recursive: true });
      const snap = snapshotUnsafe(loadUnsafe(), now);
      const safeTitle = String(title || '').replace(/[\r\n\t]+/g, ' ').slice(0, 60);
      const line = [
        beijingDateStr(now),
        `id=${episodeId}`,
        `kind=${kind}`,
        `status=${status}`,
        `tts=${ttsProvider}`,
        `dur=${Math.round(Number(durationSec) || 0)}s`,
        `research=$${(Number(breakdown.researchUsd) || 0).toFixed(4)}`,
        `script=$${(Number(breakdown.scriptUsd) || 0).toFixed(4)}`,
        `tts_usd=$${(Number(breakdown.ttsUsd) || 0).toFixed(4)}`,
        `total=$${(Number(totalUsd) || 0).toFixed(4)}`,
        `month_total=$${snap.monthSpentUsd.toFixed(4)}/$${monthlyCapUsd}`,
        `title=${safeTitle}`,
      ].join('\t');
      fs.appendFileSync(costLogFile, `${line}\n`, { mode: 0o600 });
      return line;
    });
  }

  return {
    budgetFile,
    lockFile,
    costLogFile,
    snapshot,
    assertMonthlyBudget,
    assertDeepResearchAllowed,
    reserveResearchAttempt,
    settleResearchAttempt,
    recordResearchAttempt,
    updateLastResearchAttempt,
    addSpend,
    appendCostLog,
  };
}
