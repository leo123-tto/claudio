// 每周听讲的配音与音频拼接管线：
// 1. 严格音色白名单：任何分支绝不自动替换或从 5090 列表里挑选其他音色；
//    排除名单（PODCAST_EXCLUDE_VOICES / profile.json voices.exclude）为空时拒绝运行；指定音色缺失或被排除时立刻中止。
// 2. 给 DJ 让路：动用 5090 之前、章间及章内每 4 句检查 DJ 最近 10 分钟是否有播放/语音活动，
//    DJ 在用时等待让路，绝不和直播口播抢 5090。
// 3. 独立运行目录：每次合成独占 run-<uuid> 子目录，避免临时片段互相覆盖。
// 4. 逐段合成后经 ffmpeg 统一采样率/码率拼接为一个 MP3，按章节统计真实起始时间戳回填 JSON。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { config } from './config.js';
import {
  currentPc5090Config,
  ensureTunnel,
  laneState,
  mp3Audio,
  runGpuctlEnsure,
} from './tts/pc5090.js';
import { DEFAULT_TTS_MODEL, isGeminiQuotaError, synthesizeGeminiMultiSpeaker } from './podcast-gemini.js';
import {
  DEFAULT_DRAMA3_MAX_CHARS,
  prepareSpokenTextForDrama3,
  splitSpokenTextForDrama3,
  spokenCharLen,
  validateProsodyText,
} from './podcast-prosody.js';
import {
  exportBgmCompareClips,
  loadSoundLibrary,
  planEpisodeSoundDesign,
  renderSoundDesignMix,
  resolveSoundLibraryDir,
} from './podcast-sound.js';
import { stripTags } from './tts/tags.js';

export const DEFAULT_PC5090_WAIT_MS = Number(process.env.PODCAST_PC5090_WAIT_MS) || 60 * 60_000;
const DEFAULT_PC5090_TURN_RETRY_DELAYS = [5000, 15000, 30000, 45000, 60000];
export const DEFAULT_DJ_ACTIVE_WINDOW_MS = 10 * 60_000;
export const DEFAULT_MAX_EPISODE_TTS_USD = 5;
export const DEFAULT_PC5090_LEAD = '[calm, warm Chinese storyteller, unhurried, conversational, not a news anchor]';
export const DEFAULT_PC5090_TEMPERATURE = 0.78;
export const DEFAULT_PC5090_TOP_P = 0.85;
export const DEFAULT_PC5090_QUOTE_TEMPERATURE = 0.74;
export const DEFAULT_PC5090_QUOTE_TOP_P = 0.83;
export const DEFAULT_PC5090_MAX_CHARS = DEFAULT_DRAMA3_MAX_CHARS;
const SUBTURN_GAP_SEC = 0.16;
export const DEFAULT_SILENCE_ANOMALY_SEC = 1.35;
export const DEFAULT_GEMINI_QUOTE_STYLE = 'calm, even, slightly slow, reading a document aloud';
export const GAPS = {
  turn: 0.45,
  quoteIn: 0.68,
  quoteOut: 0.68,
  beat: 0.9,
  long: 1.3,
  chapter: 1.7,
};
const LEGACY_GAPS = {
  turn: 0.28,
  chapter: 0.7,
};
const GEMINI_VOICE_RE = /^gemini:([A-Za-z][A-Za-z0-9_-]{1,39})$/i;

export function gapKeyAfter(turn, nextTurn) {
  if (turn?.pause === 'long') return 'long';
  if (turn?.pause === 'beat') return 'beat';
  if (nextTurn?.speaker === 'B') return 'quoteIn';
  if (turn?.speaker === 'B') return 'quoteOut';
  return 'turn';
}

export function gapAfter(turn, nextTurn) {
  return GAPS[gapKeyAfter(turn, nextTurn)];
}

export function computeChaptersSha256(chapters) {
  return crypto.createHash('sha256').update(JSON.stringify(chapters || [])).digest('hex');
}

export function parseGeminiVoiceSpec(spec) {
  const m = String(spec || '').trim().match(GEMINI_VOICE_RE);
  return m ? m[1] : '';
}

export function resolvePc5090Lead(value) {
  const raw = value !== undefined && value !== null
    ? value
    : (process.env.PODCAST_PC5090_LEAD !== undefined ? process.env.PODCAST_PC5090_LEAD : DEFAULT_PC5090_LEAD);
  const trimmed = String(raw || '').trim();
  if (!trimmed || /^(0|off|none|false)$/i.test(trimmed)) return '';
  return trimmed;
}

function parseSamplingParam(value, envKey, fallback, { min = 0.05, max = 1.5 } = {}) {
  const raw = value !== undefined && value !== null && value !== ''
    ? value
    : (envKey && process.env[envKey] !== undefined && process.env[envKey] !== '' ? process.env[envKey] : fallback);
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function parseMaxCharsParam(value, envKey, fallback) {
  const raw = value !== undefined && value !== null && value !== ''
    ? value
    : (envKey && process.env[envKey] !== undefined && process.env[envKey] !== '' ? process.env[envKey] : fallback);
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

// 合成入口前统一校验 turn.ttsText 与 turn.text 是否逐字一致（含数字串）；不通过时一律回退原台词 turn.text。
export function resolveValidatedSpokenText(turn, { onFallback } = {}) {
  const baseText = String(turn?.text || '').trim();
  const ttsText = String(turn?.ttsText || '').trim();
  if (!ttsText || ttsText === baseText) return baseText;
  const check = validateProsodyText(baseText, ttsText);
  if (check.ok) return ttsText;
  onFallback?.(check.reason, baseText, ttsText);
  return baseText;
}

function rescaleTimestamps(chapterTimestamps, turnTimings, fromSec, toSec) {
  if (!(fromSec > 0 && toSec > 0 && Math.abs(toSec - fromSec) > 1.5)) return;
  const ratio = toSec / fromSec;
  for (const ch of chapterTimestamps) {
    ch.startSec = Math.round(ch.startSec * ratio);
  }
  for (let ci = 0; ci < turnTimings.length; ci += 1) {
    for (let ti = 0; ti < turnTimings[ci].length; ti += 1) {
      if (Number.isFinite(turnTimings[ci][ti])) {
        turnTimings[ci][ti] = Math.round(turnTimings[ci][ti] * ratio * 10) / 10;
      }
    }
  }
}

// Drama 3 标点规范：剥离内联演出标记，把句末弱标点（逗号/冒号/分号/破折号等）收成句号，防止 EOS 卡死拖音。
export function normalizePc5090Text(text) {
  const stripped = (stripTags(text) || String(text || '').trim()).replace(/\s+/g, ' ').trim();
  if (!stripped) return '';
  return stripped.replace(/[,，:：;；、—–-]+(?=[”」』）》\]"']*$)/, '。');
}

// Drama 3 防长段塌缩与断句保护：默认上限 64 等效字（单句放宽至 74 字，不把单句/原文声从中间劈开），
// 仅在句末或逗号意群边界均衡切分，绝不在顿号或词中间切分，保留唯一实测有效的 [pause]。
export function splitTextForPc5090(text, maxChars = DEFAULT_PC5090_MAX_CHARS, opts = {}) {
  return splitSpokenTextForDrama3(text, {
    maxChars,
    ...opts,
  });
}

export function findBinary(name, envKey = '') {
  const candidates = [
    envKey ? process.env[envKey] : '',
    path.join(os.homedir(), 'bin', name),
    path.join(os.homedir(), '.local', 'bin', name),
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
    name,
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      if (bin.includes('/') && !fs.existsSync(bin)) continue;
      execFileSync(bin, ['-version'], { stdio: 'ignore' });
      return bin;
    } catch { /* 继续找 */ }
  }
  return '';
}

export function hasLongSilence(filePath, ffmpegBin, minSec = 1.6) {
  if (!ffmpegBin || !filePath || !fs.existsSync(filePath)) return false;
  try {
    const res = spawnSync(ffmpegBin, [
      '-hide_banner', '-nostats',
      '-i', filePath,
      '-af', `silencedetect=noise=-42dB:d=${minSec}`,
      '-f', 'null', '-',
    ], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
    return /silence_duration:\s*[\d.]+/i.test(String(res?.stderr || ''));
  } catch {
    return false;
  }
}

export function probeDurationSec(filePath, { ffprobeBin = findBinary('ffprobe', 'FFPROBE_BIN') } = {}) {
  if (ffprobeBin) {
    try {
      const out = execFileSync(ffprobeBin, [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ], { encoding: 'utf8' }).trim();
      const secs = Number(out);
      if (Number.isFinite(secs) && secs > 0) return secs;
    } catch { /* 退回纯 JS 解析 */ }
  }
  const buf = fs.readFileSync(filePath);
  if (buf.length > 44 && buf.subarray(0, 4).toString('latin1') === 'RIFF') {
    const byteRate = buf.readUInt32LE(28);
    if (byteRate > 0) return (buf.length - 44) / byteRate;
  }
  return mp3Audio(buf).seconds || 0;
}

function makeSilenceMp3(dest, seconds, ffmpegBin) {
  execFileSync(ffmpegBin, [
    '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
    '-t', String(seconds),
    '-c:a', 'libmp3lame', '-b:a', '128k',
    dest,
  ], { stdio: 'pipe' });
}

function isHeaderedAudioBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  const h4 = buf.subarray(0, 4).toString('latin1');
  if (h4 === 'RIFF' || h4 === 'fLaC' || h4 === 'OggS') return true;
  if (buf.subarray(0, 3).toString('latin1') === 'ID3') return true;
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  return false;
}

export function normalizeToMp3(src, dest, ffmpegBin, { mimeType = '', rawBuf = null, loudnorm = false } = {}) {
  const rawPcm = /pcm|l16/i.test(String(mimeType || '')) || (Buffer.isBuffer(rawBuf) && !isHeaderedAudioBuffer(rawBuf));
  const inputArgs = [];
  if (rawPcm) {
    const rateMatch = String(mimeType || '').match(/rate=(\d+)/i);
    const rate = rateMatch ? rateMatch[1] : '24000';
    inputArgs.push('-f', 's16le', '-ar', rate, '-ac', '1');
  }
  const filterArgs = loudnorm ? ['-af', 'loudnorm=I=-16:TP=-1.5:LRA=11'] : [];
  execFileSync(ffmpegBin, [
    '-loglevel', 'error', '-y',
    ...inputArgs,
    '-i', src,
    '-ar', '44100', '-ac', '1',
    ...filterArgs,
    '-c:a', 'libmp3lame', '-b:a', '128k',
    dest,
  ], { stdio: 'pipe' });
}

export function concatFinalAudio(fileList, outPath, ffmpegBin, workDir, { format = '' } = {}) {
  const listFile = path.join(workDir, 'concat.txt');
  const content = fileList.map((f) => `file '${String(f).replace(/'/g, "'\\''")}'`).join('\n');
  fs.writeFileSync(listFile, `${content}\n`, 'utf8');
  const targetFormat = String(format || (/\.wav$/i.test(String(outPath || '')) ? 'wav' : (/\.m4a$/i.test(String(outPath || '')) ? 'm4a' : 'mp3'))).toLowerCase();
  const codecArgs = targetFormat === 'wav'
    ? ['-c:a', 'pcm_s16le']
    : (targetFormat === 'm4a'
      ? ['-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart']
      : ['-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '1']);
  execFileSync(ffmpegBin, [
    '-loglevel', 'error', '-y',
    '-f', 'concat', '-safe', '0', '-i', listFile,
    '-ar', '44100', '-ac', '1',
    ...codecArgs,
    outPath,
  ], { stdio: 'pipe' });
}

// 检查个人版 DJ 最近 activeWindowMs（默认 10 分钟）内是否有播放或 5090 语音活动，避免与直播口播抢卡。
export async function checkDjActivity({
  dataDir = config.paths.dataRoot,
  statusUrl = process.env.CLAUDIO_LOCAL_URL
    ? `${process.env.CLAUDIO_LOCAL_URL.replace(/\/+$/, '')}/api/status`
    : `http://127.0.0.1:${config.port}/api/status`,
  activeWindowMs = DEFAULT_DJ_ACTIVE_WINDOW_MS,
  now = () => Date.now(),
  fetchFn = fetch,
} = {}) {
  const playbackFile = path.join(dataDir, 'cache', 'playback.json');
  try {
    const raw = JSON.parse(fs.readFileSync(playbackFile, 'utf8'));
    const updatedAt = Number(raw?.updatedAt) || 0;
    if (raw?.playing === true && updatedAt > 0 && now() - updatedAt < activeWindowMs) {
      return { active: true, reason: `DJ 正在播放（${raw.deviceName || '客户端'}，最近 ${Math.round((now() - updatedAt) / 1000)} 秒有活动）` };
    }
  } catch { /* 没有 playback.json 时忽略 */ }

  if (statusUrl) {
    try {
      const res = await fetchFn(statusUrl, { signal: AbortSignal.timeout(2500) });
      if (res.ok) {
        const st = await res.json();
        const lane = st?.tts?.lane?.state;
        if (st?.generating === true || lane === 'busy' || lane === 'starting') {
          return { active: true, reason: `DJ 正在备节目或使用 5090 语音（lane=${lane || 'active'}）` };
        }
      }
    } catch { /* 本地 Claudio 未运行或不可达时不阻塞 */ }
  }
  return { active: false, reason: '' };
}

// 查询 5090 gpuctl 状态：若其他任务登记了占用、处于游戏模式、仲裁阻塞或 tts 正在合成，返回 busy=true 让听讲排队等待。
// 不把仅因刚用过留下的 30 秒 grace 宽限当忙（否则无法复用刚就绪的 tts 档）；查询失败时非致命放行，交由后续探活与重试兜底。
export async function checkPc5090Occupancy(cfg, { spawnFn = spawn, timeout = 8000 } = {}) {
  if (!cfg || (cfg.gpuctl !== 'wsl' && !cfg.sshHost)) return { busy: false, reason: '' };
  const gpuctlCmd = ['gpuctl', 'status', '--json'];
  let command = 'wsl.exe';
  let args = ['-e', ...gpuctlCmd];
  if (cfg.gpuctl !== 'wsl') {
    command = 'ssh';
    args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5'];
    if (cfg.jumpHost) args.push('-J', cfg.jumpHost);
    args.push(cfg.sshHost, ...gpuctlCmd);
  }
  const raw = await new Promise((resolve) => {
    let child;
    try { child = spawnFn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { resolve(''); return; }
    let out = '';
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } done(''); }, timeout);
    child.stdout?.on('data', (chunk) => { out += chunk; });
    child.on('error', () => done(''));
    child.on('close', (code) => done(code === 0 ? out : ''));
  });
  if (!raw.trim()) return { busy: false, reason: '' };
  try {
    const st = JSON.parse(raw);
    if (st?.game_mode === true) {
      return { busy: true, reason: '5090 处于游戏模式' };
    }
    if (st?.occupied) {
      const who = st.occupied.who || st.occupied.lane || '其他任务';
      return { busy: true, reason: `5090 正被其他任务登记占用（${who}）` };
    }
    if (st?.arbiter?.tts && st.arbiter.tts.ok === false) {
      const blockers = (st.arbiter.tts.blockers || []).map((b) => b?.holder).filter(Boolean).join(',');
      return { busy: true, reason: `5090 语音档正由仲裁排队等待（${blockers || '其他档占用'}）` };
    }
    const ttsHolder = (st?.holders || []).find((h) => h?.holder === 'tts');
    if (ttsHolder?.busy === true) {
      return { busy: true, reason: '5090 语音档正在为其他任务合成' };
    }
  } catch { /* 非 JSON 或结构变化时不阻塞 */ }
  return { busy: false, reason: '' };
}

// 等待 5090 语音档就绪（给 DJ 与其他 5090 任务让路；不改 gpuctl 配置、不碰动态壁纸）；最多等 maxWaitMs（默认 60 分钟）。
export async function waitForPc5090({
  cfg = currentPc5090Config(),
  maxWaitMs = DEFAULT_PC5090_WAIT_MS,
  pollMs = 60_000,
  djCheckFn = () => checkDjActivity(),
  occupancyCheckFn = (c) => checkPc5090Occupancy(c),
  fetchFn = fetch,
  ensureTunnelFn = ensureTunnel,
  laneStateFn = laneState,
  runGpuctlFn = runGpuctlEnsure,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  onProgress = () => {},
} = {}) {
  const deadline = now() + maxWaitMs;
  let attempt = 0;
  let lastReason = '';

  while (now() < deadline) {
    attempt += 1;
    try {
      const dj = await djCheckFn();
      if (dj?.active) {
        lastReason = `给 DJ 让路：${dj.reason}`;
        onProgress(`${lastReason}，稍后重检…`);
      } else {
        const occ = await occupancyCheckFn(cfg);
        if (occ?.busy) {
          lastReason = occ.reason || '5090 正被其他任务占用';
          onProgress(`${lastReason}，等待空闲…`);
        } else {
          await ensureTunnelFn(cfg);
          const state = await laneStateFn(cfg.baseUrl, { fetchFn, timeout: 5000 });
          if (state === 'up') {
            onProgress('5090 语音档已就绪');
            return { ready: true, cfg };
          }
          if (state === 'busy') {
            lastReason = '5090 语音档正在给其他任务合成';
            onProgress(`${lastReason}，等待空闲…`);
          } else {
            onProgress(`5090 语音档未启动（第 ${attempt} 次尝试经 gpuctl 拉起）…`);
            await runGpuctlFn(cfg, { timeout: 240_000 });
            for (let i = 0; i < 30 && now() < deadline; i += 1) {
              const after = await laneStateFn(cfg.baseUrl, { fetchFn, timeout: 5000 });
              if (after === 'up') {
                onProgress('5090 语音档拉起成功');
                return { ready: true, cfg };
              }
              await sleepFn(Math.min(3000, Math.max(0, deadline - now())));
            }
            lastReason = '5090 语音档拉起后尚未就绪';
          }
        }
      }
    } catch (error) {
      lastReason = error?.message || String(error);
      onProgress(`5090 暂不可用：${lastReason}`);
    }
    const left = deadline - now();
    if (left <= 0) break;
    await sleepFn(Math.min(pollMs, left));
  }
  return { ready: false, reason: lastReason || `超过 ${Math.round(maxWaitMs / 60_000)} 分钟等待上限` };
}

function parseExcludeList(value) {
  if (Array.isArray(value)) return value.map((s) => String(s || '').trim()).filter(Boolean);
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

// 严格白名单音色解析（任何分支绝不自动替换或从 5090 列表里猜选其他音色；排除名单为空时拒绝运行）。
export async function resolvePc5090Voices({
  baseUrl,
  voiceA = process.env.PODCAST_VOICE_A || 'claudio',
  voiceB = process.env.PODCAST_VOICE_B || '',
  excludeVoices = process.env.PODCAST_EXCLUDE_VOICES
    ? parseExcludeList(process.env.PODCAST_EXCLUDE_VOICES)
    : [],
  singleHost = false,
  fetchFn = fetch,
} = {}) {
  const excluded = new Set(parseExcludeList(excludeVoices));
  if (excluded.size === 0) {
    throw Object.assign(
      new Error('听讲配音排除音色列表为空（需在 profile.json voices.exclude 或 PODCAST_EXCLUDE_VOICES 显式配置），已拒绝运行'),
      { code: 'PODCAST_EXCLUDE_LIST_EMPTY' },
    );
  }

  const cleanA = String(voiceA || '').trim();
  const cleanB = String(voiceB || '').trim();
  if (!cleanA) {
    throw Object.assign(new Error('未配置第一主播音色 voiceA，拒绝自动挑选'), { code: 'PODCAST_VOICE_MISSING' });
  }

  const geminiVoiceA = parseGeminiVoiceSpec(cleanA);
  const geminiVoiceB = parseGeminiVoiceSpec(cleanB);
  const isExcluded = (raw, gem) => excluded.has(raw) || (gem && excluded.has(gem));

  if (isExcluded(cleanA, geminiVoiceA)) {
    throw Object.assign(new Error(`第一主播音色 ${cleanA} 在排除列表中，已中止配音`), { code: 'PODCAST_VOICE_EXCLUDED' });
  }
  if (!singleHost) {
    if (!cleanB) {
      throw Object.assign(
        new Error('双人模式必须显式配置第二主播音色 voiceB，禁止自动从 5090 音色列表挑选'),
        { code: 'PODCAST_VOICE_MISSING' },
      );
    }
    if (isExcluded(cleanB, geminiVoiceB)) {
      throw Object.assign(new Error(`第二主播音色 ${cleanB} 在排除列表中，已中止配音`), { code: 'PODCAST_VOICE_EXCLUDED' });
    }
  }

  const needsPc5090A = !geminiVoiceA;
  const needsPc5090B = !singleHost && !geminiVoiceB;
  let available = [];

  if (needsPc5090A || needsPc5090B) {
    let fetchedOk = false;
    try {
      const res = await fetchFn(`${String(baseUrl).replace(/\/+$/, '')}/v1/references/list`, {
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.reference_ids)) {
          available = data.reference_ids.map(String);
          fetchedOk = true;
        }
      }
    } catch { /* 下方严格拦截 */ }

    if (!fetchedOk || available.length === 0) {
      throw Object.assign(
        new Error('无法读取 5090 音色白名单列表（/v1/references/list），拒绝盲目配音'),
        { code: 'PODCAST_VOICE_MISSING' },
      );
    }
    if (needsPc5090A && !available.includes(cleanA)) {
      throw Object.assign(
        new Error(`5090 未找到指定的第一主播音色 ${cleanA}（现有：${available.join(', ')}），拒绝回退到其他音色`),
        { code: 'PODCAST_VOICE_MISSING' },
      );
    }
    if (needsPc5090B && (!available.includes(cleanB) || cleanB === cleanA)) {
      throw Object.assign(
        new Error(`5090 未找到有效的第二主播音色 ${cleanB}（现有：${available.join(', ')}），拒绝回退到其他音色`),
        { code: 'PODCAST_VOICE_MISSING' },
      );
    }
  }

  if (singleHost) {
    const specA = geminiVoiceA ? `gemini:${geminiVoiceA}` : cleanA;
    return {
      singleHost: true,
      hybrid: false,
      pureGemini: Boolean(geminiVoiceA),
      voiceA: specA,
      voiceB: specA,
      geminiVoiceA,
      geminiVoiceB: '',
      voices: [specA],
    };
  }

  if (geminiVoiceA && geminiVoiceB) {
    const specA = `gemini:${geminiVoiceA}`;
    const specB = `gemini:${geminiVoiceB}`;
    return {
      singleHost: false,
      hybrid: false,
      pureGemini: true,
      voiceA: specA,
      voiceB: specB,
      geminiVoiceA,
      geminiVoiceB,
      voices: [specA, specB],
    };
  }

  if (geminiVoiceB) {
    const specB = `gemini:${geminiVoiceB}`;
    return {
      singleHost: false,
      hybrid: true,
      pureGemini: false,
      voiceA: cleanA,
      voiceB: specB,
      geminiVoiceA: '',
      geminiVoiceB,
      voices: [cleanA, specB],
    };
  }

  return {
    singleHost: false,
    hybrid: false,
    pureGemini: false,
    voiceA: cleanA,
    voiceB: cleanB,
    geminiVoiceA: '',
    geminiVoiceB: '',
    voices: [cleanA, cleanB],
  };
}

async function synthTurnPc5090(text, voice, {
  baseUrl,
  lead = resolvePc5090Lead(),
  allowPauseTag = true,
  temperature = parseSamplingParam(undefined, 'PODCAST_PC5090_TEMPERATURE', DEFAULT_PC5090_TEMPERATURE),
  topP = parseSamplingParam(undefined, 'PODCAST_PC5090_TOP_P', DEFAULT_PC5090_TOP_P, { min: 0.1, max: 1 }),
  fetchFn = fetch,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  retryDelays = DEFAULT_PC5090_TURN_RETRY_DELAYS,
  timeoutMs = 240_000,
  waitForLaneFn = null,
  onProgress = () => {},
}) {
  const cleanText = prepareSpokenTextForDrama3(text, { allowPauseTag });
  const cleanLead = resolvePc5090Lead(lead);
  const promptText = cleanLead ? `${cleanLead} ${cleanText}` : cleanText;
  let lastError = null;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      const res = await fetchFn(`${baseUrl}/v1/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: promptText,
          reference_id: voice,
          format: 'mp3',
          temperature,
          top_p: topP,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const degraded = res.headers?.get?.('x-tts-degraded');
        if (degraded && degraded !== '0' && degraded !== 'false') {
          const engine = res.headers?.get?.('x-tts-engine') || 'unknown';
          onProgress(`警告：5090 语音引擎处于降级状态（engine=${engine}, degraded=${degraded}）`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 500) return buf;
        lastError = new Error('5090 合成返回空音频');
      } else {
        const detail = await res.text().catch(() => '');
        const err = Object.assign(
          new Error(`5090 合成失败 (${res.status}): ${detail.slice(0, 240)}`),
          { status: res.status },
        );
        // 400/401/403/404 属于参数或音色错误，不重试
        if (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408) {
          throw err;
        }
        lastError = err;
      }
    } catch (error) {
      if (error?.status >= 400 && error.status < 500 && error.status !== 429 && error.status !== 408) {
        throw error;
      }
      lastError = error;
    }
    if (attempt < retryDelays.length) {
      onProgress(`5090 本段合成暂遇忙/异常（第 ${attempt + 1} 次：${lastError?.message || lastError}），等待后重试…`);
      if (attempt >= 1 && waitForLaneFn) {
        const recovered = await waitForLaneFn();
        if (!recovered?.ready) {
          throw Object.assign(
            new Error(`5090 语音档中途等待恢复超时：${recovered?.reason || lastError?.message || '不可用'}`),
            { code: 'PODCAST_PC5090_UNAVAILABLE' },
          );
        }
      } else {
        await sleepFn(retryDelays[attempt]);
      }
    }
  }
  throw lastError || new Error('5090 合成返回空音频');
}

// 按最大汉字数把一章内的 turns 切成若干块，避免单次 Gemini TTS 超出输出上限。
export function chunkTurnsForGemini(turns, maxChars = 700) {
  const chunks = [];
  let cur = [];
  let len = 0;
  for (const t of turns) {
    const tLen = [...String(t.text || '')].length;
    if (cur.length && len + tLen > maxChars) {
      chunks.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(t);
    len += tLen;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// 给 DJ 让路的小等待（章间与章内每 N 段都会调），DJ 活跃时短等片刻避免抢 5090。
export async function yieldToDjIfBusy({
  djCheckFn,
  maxChecks = 5,
  waitMs = 30_000,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  onProgress = () => {},
  label = '配音途中',
} = {}) {
  let waited = 0;
  for (let i = 0; i < maxChecks; i += 1) {
    const dj = await djCheckFn();
    if (!dj?.active) return { yielded: waited > 0, checks: i };
    waited += 1;
    onProgress(`${label}给 DJ 让路（${dj.reason}），等待 ${Math.round(waitMs / 1000)} 秒…`);
    await sleepFn(waitMs);
  }
  return { yielded: waited > 0, checks: maxChecks, stillBusy: true };
}

async function synthTurnGeminiSingle(text, voiceName, {
  apiKey,
  model,
  fallbackModel = '',
  style = '',
  budget,
  fetchFn = fetch,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  onProgress = () => {},
}) {
  const callModel = async (targetModel, { stopOnQuota = false } = {}) => {
    let lastError = null;
    const retryDelays = [2000, 6000];
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      try {
        const res = await synthesizeGeminiMultiSpeaker({
          apiKey,
          turns: [{ speaker: 'B', text }],
          voices: { A: 'Kore', B: voiceName },
          style,
          model: targetModel,
          budget,
          fetchFn,
        });
        if (!Buffer.isBuffer(res.audioBuffer) || res.audioBuffer.length < 500) {
          throw Object.assign(new Error(`Gemini TTS (${voiceName}) 返回空或过短音频`), { code: 'PODCAST_GEMINI_VOICE_FAILED' });
        }
        return res;
      } catch (error) {
        lastError = error;
        if (error?.code === 'PODCAST_MONTHLY_CAP' || /\((400|401|403|404)\)/.test(String(error?.message || ''))) {
          throw error;
        }
        if (stopOnQuota && isGeminiQuotaError(error)) {
          throw error;
        }
        if (attempt < retryDelays.length) await sleepFn(retryDelays[attempt]);
      }
    }
    throw lastError;
  };

  const canFallback = Boolean(fallbackModel && fallbackModel !== model);
  try {
    return await callModel(model, { stopOnQuota: canFallback });
  } catch (error) {
    if (canFallback && isGeminiQuotaError(error)) {
      const reason = String(error?.message || error).slice(0, 200);
      onProgress(`Gemini 主配音模型 ${model} 配额受限（429），同音色 ${voiceName} 临时改用回退模型 ${fallbackModel}`);
      try {
        const fbRes = await callModel(fallbackModel, { stopOnQuota: false });
        return {
          ...fbRes,
          fallbackInfo: { from: model, to: fallbackModel, reason },
        };
      } catch (fbErr) {
        throw Object.assign(
          new Error(`Gemini 第二主播（${voiceName}）主模型 ${model} 配额受限且回退模型 ${fallbackModel} 失败（不回退到其他音色）：${fbErr?.message || fbErr}`),
          { code: fbErr?.code || 'PODCAST_GEMINI_VOICE_FAILED' },
        );
      }
    }
    throw Object.assign(
      new Error(`Gemini 第二主播（${voiceName}）合成失败（不回退到其他音色）：${error?.message || error}`),
      { code: error?.code || 'PODCAST_GEMINI_VOICE_FAILED' },
    );
  }
}

export async function synthesizeEpisodeAudio({
  chapters,
  outputPath,
  workDir,
  dataDir = config.paths.dataRoot,
  singleHost = false,
  quoteVoice = process.env.PODCAST_QUOTE_VOICE || 'voice',
  formatVersion = 0,
  pc5090Lead = undefined,
  pc5090Temperature = undefined,
  pc5090TopP = undefined,
  pc5090QuoteTemperature = undefined,
  pc5090QuoteTopP = undefined,
  pc5090MaxChars = undefined,
  geminiQuoteStyle = DEFAULT_GEMINI_QUOTE_STYLE,
  ttsMode = 'pc5090', // 默认固定本地 5090 Drama 3；'gemini' 仅作 demo/测试用途
  enforceLocal5090 = false,
  soundDesign = process.env.PODCAST_SOUND_DESIGN !== '0',
  soundLibDir = '',
  domain = '',
  form = '',
  exportCompareDir = '',
  pc5090Cfg = currentPc5090Config(),
  pc5090WaitMs = DEFAULT_PC5090_WAIT_MS,
  voiceConfig = null,
  maxEpisodeTtsUsd = Number(process.env.PODCAST_MAX_EPISODE_TTS_USD ?? DEFAULT_MAX_EPISODE_TTS_USD) || DEFAULT_MAX_EPISODE_TTS_USD,
  geminiApiKey = '',
  geminiVoices = { A: 'Kore', B: 'Orus' },
  geminiTtsModel = DEFAULT_TTS_MODEL,
  geminiFallbackModel = String(process.env.PODCAST_TTS_FALLBACK_MODEL || '').trim(),
  budget,
  djCheckFn = () => checkDjActivity({ dataDir }),
  occupancyCheckFn = (c) => checkPc5090Occupancy(c),
  djCheckEveryTurns = 4,
  pc5090TurnRetryDelays = DEFAULT_PC5090_TURN_RETRY_DELAYS,
  fetchFn = fetch,
  waitForPc5090Fn = waitForPc5090,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  onProgress = () => {},
} = {}) {
  const ffmpegBin = findBinary('ffmpeg', 'FFMPEG_BIN');
  const ffprobeBin = findBinary('ffprobe', 'FFPROBE_BIN');
  if (!ffmpegBin) throw new Error('找不到 ffmpeg，无法拼接听讲 MP3');

  const envExclude = parseExcludeList(process.env.PODCAST_EXCLUDE_VOICES);
  const profileExclude = parseExcludeList(voiceConfig?.exclude);
  const mergedExclude = [...new Set([...profileExclude, ...envExclude])];
  if (mergedExclude.length === 0) {
    throw Object.assign(
      new Error('听讲配音排除音色列表为空（需在 profile.json voices.exclude 或 PODCAST_EXCLUDE_VOICES 显式配置），已拒绝运行'),
      { code: 'PODCAST_EXCLUDE_LIST_EMPTY' },
    );
  }

  const effectiveQuoteVoice = quoteVoice === 'narrator' ? 'narrator' : 'voice';
  const effectiveSingleHost = Boolean(singleHost || effectiveQuoteVoice === 'narrator');
  const isV3 = Number(formatVersion) >= 3;
  const scriptSha256 = computeChaptersSha256(chapters);
  const effectivePc5090Lead = resolvePc5090Lead(pc5090Lead);
  const effectiveTempA = parseSamplingParam(pc5090Temperature, 'PODCAST_PC5090_TEMPERATURE', DEFAULT_PC5090_TEMPERATURE);
  const effectiveTopPA = parseSamplingParam(pc5090TopP, 'PODCAST_PC5090_TOP_P', DEFAULT_PC5090_TOP_P, { min: 0.1, max: 1 });
  const effectiveTempB = parseSamplingParam(pc5090QuoteTemperature, 'PODCAST_PC5090_QUOTE_TEMPERATURE', DEFAULT_PC5090_QUOTE_TEMPERATURE);
  const effectiveTopPB = parseSamplingParam(pc5090QuoteTopP, 'PODCAST_PC5090_QUOTE_TOP_P', DEFAULT_PC5090_QUOTE_TOP_P, { min: 0.1, max: 1 });
  const effectivePc5090MaxChars = parseMaxCharsParam(pc5090MaxChars, 'PODCAST_PC5090_MAX_CHARS', DEFAULT_PC5090_MAX_CHARS);

  const configuredVoiceA = process.env.PODCAST_VOICE_A || voiceConfig?.voiceA || 'claudio';
  const configuredVoiceB = effectiveSingleHost ? '' : (process.env.PODCAST_VOICE_B || voiceConfig?.voiceB || '');
  const geminiVoiceA = parseGeminiVoiceSpec(configuredVoiceA);
  const geminiVoiceB = parseGeminiVoiceSpec(configuredVoiceB);
  const needsGeminiKey = ttsMode === 'gemini' || Boolean(geminiVoiceA) || (!effectiveSingleHost && Boolean(geminiVoiceB));

  if (enforceLocal5090 && needsGeminiKey) {
    throw Object.assign(
      new Error('听讲成片配音固定走 5090 Fish Drama 3（云端 Gemini TTS 仅限 demo/参考音，禁止用于整期配音）'),
      { code: 'PODCAST_CLOUD_TTS_DISABLED' },
    );
  }

  if (needsGeminiKey) {
    if (!geminiApiKey) {
      throw Object.assign(new Error('缺少听讲专用 Gemini API key，已中止（不回退其他音色）'), {
        code: 'PODCAST_GEMINI_KEY_MISSING',
      });
    }
    budget?.assertMonthlyBudget();
  }

  // 每次合成独占独立子目录，防止临时片段互相覆盖。
  const runDir = path.join(workDir, `run-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(runDir, { recursive: true });

  // 按格式预先生成静音文件：v3 用五档时长（turn/quote/beat/long/chapter），旧格式保留 0.28 / 0.7 不变样。
  const silenceByDur = new Map();
  const getSilence = (sec) => {
    const key = String(sec);
    if (!silenceByDur.has(key)) {
      const file = path.join(runDir, `gap-${key.replace('.', '_')}.mp3`);
      makeSilenceMp3(file, sec, ffmpegBin);
      const dur = probeDurationSec(file, { ffprobeBin });
      silenceByDur.set(key, { file, dur });
    }
    return silenceByDur.get(key);
  };
  if (isV3) {
    for (const sec of new Set(Object.values(GAPS))) getSilence(sec);
  } else {
    getSilence(LEGACY_GAPS.turn);
    getSilence(LEGACY_GAPS.chapter);
  }
  const chapterGap = getSilence(isV3 ? GAPS.chapter : LEGACY_GAPS.chapter);

  let provider = 'pc5090';
  let voicesUsed = [];
  let pcVoices = null;

  if (ttsMode === 'gemini' || (geminiVoiceA && (effectiveSingleHost || geminiVoiceB))) {
    const excluded = new Set(mergedExclude);
    const voiceNameA = geminiVoiceA || geminiVoices.A || 'Kore';
    const voiceNameB = geminiVoiceB || geminiVoices.B || 'Orus';
    if (excluded.has(voiceNameA) || (!effectiveSingleHost && excluded.has(voiceNameB))) {
      throw Object.assign(new Error('指定的 Gemini 音色在排除列表中，已中止配音'), { code: 'PODCAST_VOICE_EXCLUDED' });
    }
    provider = geminiTtsModel;
    voicesUsed = effectiveSingleHost ? [voiceNameA] : [voiceNameA, voiceNameB];
  } else {
    const check = await waitForPc5090Fn({
      cfg: pc5090Cfg,
      maxWaitMs: pc5090WaitMs,
      djCheckFn,
      occupancyCheckFn,
      fetchFn,
      sleepFn,
      onProgress,
    });
    if (!check.ready) {
      throw Object.assign(
        new Error(`5090 第一主播（${configuredVoiceA}）不可用，已中止本期配音（不切换其他音色组合）：${check.reason}`),
        { code: 'PODCAST_PC5090_UNAVAILABLE' },
      );
    }
    pcVoices = await resolvePc5090Voices({
      baseUrl: pc5090Cfg.baseUrl,
      voiceA: configuredVoiceA,
      voiceB: configuredVoiceB,
      excludeVoices: mergedExclude,
      singleHost: effectiveSingleHost,
      fetchFn,
    });
    voicesUsed = pcVoices.voices;
    if (pcVoices.hybrid) {
      provider = `pc5090+${geminiTtsModel}`;
      onProgress(`使用混合配音：第一主播 5090（${pcVoices.voiceA}，temp=${effectiveTempA}, top_p=${effectiveTopPA}）+ 第二主播 ${geminiTtsModel}（${pcVoices.geminiVoiceB}），单期上限 $${maxEpisodeTtsUsd.toFixed(2)}`);
    } else {
      const samplingNote = pcVoices.singleHost
        ? `temp=${effectiveTempA}, top_p=${effectiveTopPA}`
        : `temp=${effectiveTempA}/${effectiveTempB}, top_p=${effectiveTopPA}/${effectiveTopPB}`;
      onProgress(`使用 5090 Fish Drama 3 配音，音色：${voicesUsed.join(' + ')}（${samplingNote}）`);
    }
  }

  const segmentFiles = [];
  const chapterTimestamps = [];
  const turnTimings = chapters.map(() => []);
  let cursorSec = 0;
  let ttsUsd = 0;
  let segIndex = 0;
  let activeGeminiModel = geminiTtsModel;
  let ttsFallback = null;

  const waitForLaneMidEpisode = () => waitForPc5090Fn({
    cfg: pc5090Cfg,
    maxWaitMs: pc5090WaitMs,
    djCheckFn,
    occupancyCheckFn,
    fetchFn,
    sleepFn,
    onProgress,
  });

  if (provider === 'pc5090' || pcVoices?.hybrid) {
    const isHybrid = Boolean(pcVoices?.hybrid);
    for (const [ci, ch] of chapters.entries()) {
      if (ci > 0) {
        await yieldToDjIfBusy({ djCheckFn, maxChecks: 10, waitMs: 30_000, sleepFn, onProgress, label: '章间' });
        const occ = await occupancyCheckFn(pc5090Cfg);
        if (occ?.busy) {
          onProgress(`章间检测到 ${occ.reason}，等待 5090 空闲…`);
          const recovered = await waitForLaneMidEpisode();
          if (!recovered?.ready) {
            throw Object.assign(
              new Error(`5090 语音档章间等待恢复超时：${recovered?.reason || occ.reason}`),
              { code: 'PODCAST_PC5090_UNAVAILABLE' },
            );
          }
        }
        segmentFiles.push(chapterGap.file);
        cursorSec += chapterGap.dur;
      }
      chapterTimestamps.push({
        title: ch.title,
        startSec: Math.round(cursorSec),
        ...(ch.summary ? { summary: ch.summary } : {}),
      });
      onProgress(`配音第 ${ci + 1}/${chapters.length} 章：${ch.title}（${ch.turns.length} 段）`);
      for (const [ti, turn] of ch.turns.entries()) {
        if (ti > 0) {
          if (djCheckEveryTurns > 0 && ti % djCheckEveryTurns === 0) {
            await yieldToDjIfBusy({ djCheckFn, maxChecks: 5, waitMs: 30_000, sleepFn, onProgress, label: '章内' });
          }
          const prevTurn = ch.turns[ti - 1];
          const gapSec = isV3 ? gapAfter(prevTurn, turn) : LEGACY_GAPS.turn;
          const gapObj = getSilence(gapSec);
          segmentFiles.push(gapObj.file);
          cursorSec += gapObj.dur;
        }
        const turnStartSec = Math.round(cursorSec * 10) / 10;
        turnTimings[ci][ti] = turnStartSec;
        if (isHybrid && turn.speaker === 'B') {
          const normFile = path.join(runDir, `seg-${String(segIndex).padStart(4, '0')}.mp3`);
          if (ttsUsd >= maxEpisodeTtsUsd) {
            throw Object.assign(
              new Error(`本期 Gemini TTS 费用已达单次上限（$${ttsUsd.toFixed(4)} / $${maxEpisodeTtsUsd.toFixed(2)}），已中止配音`),
              { code: 'PODCAST_EPISODE_TTS_CAP' },
            );
          }
          const { audioBuffer, mimeType, cost, fallbackInfo } = await synthTurnGeminiSingle(turn.text, pcVoices.geminiVoiceB, {
            apiKey: geminiApiKey,
            model: activeGeminiModel,
            fallbackModel: activeGeminiModel === geminiTtsModel ? geminiFallbackModel : '',
            style: geminiQuoteStyle,
            budget,
            fetchFn,
            sleepFn,
            onProgress,
          });
          if (fallbackInfo) {
            ttsFallback = fallbackInfo;
            activeGeminiModel = fallbackInfo.to;
            provider = `pc5090+${activeGeminiModel}`;
          }
          ttsUsd = Math.round((ttsUsd + cost.usd) * 10000) / 10000;
          if (ttsUsd > maxEpisodeTtsUsd) {
            throw Object.assign(
              new Error(`本期 Gemini TTS 费用超过单次上限（$${ttsUsd.toFixed(4)} > $${maxEpisodeTtsUsd.toFixed(2)}），已中止配音`),
              { code: 'PODCAST_EPISODE_TTS_CAP' },
            );
          }
          const rawFile = path.join(runDir, `seg-${String(segIndex).padStart(4, '0')}.raw`);
          segIndex += 1;
          fs.writeFileSync(rawFile, audioBuffer);
          normalizeToMp3(rawFile, normFile, ffmpegBin, { mimeType, rawBuf: audioBuffer, loudnorm: true });
          fs.rmSync(rawFile, { force: true });
          segmentFiles.push(normFile);
          cursorSec += probeDurationSec(normFile, { ffprobeBin });
        } else {
          const isQuoteRole = !pcVoices.singleHost && turn.speaker === 'B';
          const voice = isQuoteRole ? pcVoices.voiceB : pcVoices.voiceA;
          const turnTemp = isQuoteRole ? effectiveTempB : effectiveTempA;
          const turnTopP = isQuoteRole ? effectiveTopPB : effectiveTopPA;
          const usePc5090Loudnorm = isHybrid || isV3 || !pcVoices.singleHost;
          const rawSpoken = resolveValidatedSpokenText(turn, {
            onFallback: (reason) => {
              onProgress(`第 ${ci + 1}.${ti + 1} 轮 ttsText 校验未通过（${reason}），已自动回退原文 text 合成`);
            },
          });
          const allowPauseTag = !isQuoteRole;
          const pieces = splitTextForPc5090(rawSpoken, effectivePc5090MaxChars, { allowPauseTag });
          const effectivePieces = pieces.length ? pieces : [rawSpoken];
          for (const [pi, pieceText] of effectivePieces.entries()) {
            if (pi > 0) {
              const subGap = getSilence(SUBTURN_GAP_SEC);
              segmentFiles.push(subGap.file);
              cursorSec += subGap.dur;
            }
            const pieceNormFile = path.join(runDir, `seg-${String(segIndex).padStart(4, '0')}.mp3`);
            const rawFile = path.join(runDir, `seg-${String(segIndex).padStart(4, '0')}.raw.mp3`);
            segIndex += 1;
            const maxPieceSec = Math.max(4.5, spokenCharLen(pieceText) * 0.45 + 2.2);
            let bestDur = Infinity;
            let bestClean = false;
            let bestFile = '';
            for (let attempt = 0; attempt < 3; attempt += 1) {
              const rawMp3 = await synthTurnPc5090(pieceText, voice, {
                baseUrl: pc5090Cfg.baseUrl,
                lead: effectivePc5090Lead,
                allowPauseTag,
                temperature: turnTemp,
                topP: turnTopP,
                fetchFn,
                sleepFn,
                retryDelays: pc5090TurnRetryDelays,
                waitForLaneFn: waitForLaneMidEpisode,
                onProgress,
              });
              const candNorm = attempt === 0 ? pieceNormFile : `${pieceNormFile}.try${attempt}.mp3`;
              fs.writeFileSync(rawFile, rawMp3);
              normalizeToMp3(rawFile, candNorm, ffmpegBin, { loudnorm: usePc5090Loudnorm });
              fs.rmSync(rawFile, { force: true });
              const candDur = probeDurationSec(candNorm, { ffprobeBin });
              const candClean = candDur <= maxPieceSec && !hasLongSilence(candNorm, ffmpegBin, DEFAULT_SILENCE_ANOMALY_SEC);
              const better = (!bestFile)
                || (candClean && !bestClean)
                || (candClean === bestClean && candDur < bestDur);
              if (better) {
                if (bestFile && bestFile !== pieceNormFile) fs.rmSync(bestFile, { force: true });
                bestDur = candDur;
                bestClean = candClean;
                bestFile = candNorm;
              } else if (candNorm !== pieceNormFile) {
                fs.rmSync(candNorm, { force: true });
              }
              if (bestClean) break;
              if (attempt < 2) {
                onProgress(`Drama 3 分段检测到异常静音或超长（${candDur.toFixed(1)}s），重试第 ${attempt + 1} 次…`);
              }
            }
            if (bestFile && bestFile !== pieceNormFile) {
              fs.renameSync(bestFile, pieceNormFile);
            }
            segmentFiles.push(pieceNormFile);
            cursorSec += bestDur;
          }
        }
      }
    }
  } else {
    if (!geminiApiKey) throw new Error('Gemini TTS 缺少 Gemini API key');
    const effectiveGeminiVoices = { A: voicesUsed[0] || 'Kore', B: voicesUsed[1] || voicesUsed[0] || 'Orus' };
    onProgress(`使用 ${activeGeminiModel} 配音，音色：${voicesUsed.join(' + ')}`);
    const blockGap = getSilence(isV3 ? GAPS.turn : LEGACY_GAPS.turn);
    for (const [ci, ch] of chapters.entries()) {
      if (ci > 0) {
        segmentFiles.push(chapterGap.file);
        cursorSec += chapterGap.dur;
      }
      chapterTimestamps.push({
        title: ch.title,
        startSec: Math.round(cursorSec),
        ...(ch.summary ? { summary: ch.summary } : {}),
      });
      const blocks = chunkTurnsForGemini(ch.turns, 700);
      onProgress(`配音第 ${ci + 1}/${chapters.length} 章：${ch.title}（${blocks.length} 块）`);
      for (const [bi, block] of blocks.entries()) {
        if (bi > 0) {
          segmentFiles.push(blockGap.file);
          cursorSec += blockGap.dur;
        }
        if (ttsUsd >= maxEpisodeTtsUsd) {
          throw Object.assign(
            new Error(`本期 Gemini TTS 费用已达单次上限（$${ttsUsd.toFixed(4)} / $${maxEpisodeTtsUsd.toFixed(2)}），已中止配音`),
            { code: 'PODCAST_EPISODE_TTS_CAP' },
          );
        }
        let synthRes;
        try {
          synthRes = await synthesizeGeminiMultiSpeaker({
            apiKey: geminiApiKey,
            turns: block,
            voices: effectiveGeminiVoices,
            model: activeGeminiModel,
            budget,
            fetchFn,
          });
        } catch (error) {
          if (activeGeminiModel === geminiTtsModel && geminiFallbackModel && geminiFallbackModel !== activeGeminiModel && isGeminiQuotaError(error)) {
            const reason = String(error?.message || error).slice(0, 200);
            onProgress(`Gemini 主配音模型 ${activeGeminiModel} 配额受限（429），改用回退模型 ${geminiFallbackModel}`);
            synthRes = await synthesizeGeminiMultiSpeaker({
              apiKey: geminiApiKey,
              turns: block,
              voices: effectiveGeminiVoices,
              model: geminiFallbackModel,
              budget,
              fetchFn,
            });
            ttsFallback = { from: activeGeminiModel, to: geminiFallbackModel, reason };
            activeGeminiModel = geminiFallbackModel;
            provider = activeGeminiModel;
          } else {
            throw error;
          }
        }
        const { audioBuffer, mimeType, cost } = synthRes;
        ttsUsd = Math.round((ttsUsd + cost.usd) * 10000) / 10000;
        if (ttsUsd > maxEpisodeTtsUsd) {
          throw Object.assign(
            new Error(`本期 Gemini TTS 费用超过单次上限（$${ttsUsd.toFixed(4)} > $${maxEpisodeTtsUsd.toFixed(2)}），已中止配音`),
            { code: 'PODCAST_EPISODE_TTS_CAP' },
          );
        }
        const rawWav = path.join(runDir, `seg-${String(segIndex).padStart(4, '0')}.raw`);
        const normFile = path.join(runDir, `seg-${String(segIndex).padStart(4, '0')}.mp3`);
        segIndex += 1;
        fs.writeFileSync(rawWav, audioBuffer);
        normalizeToMp3(rawWav, normFile, ffmpegBin, { mimeType, rawBuf: audioBuffer, loudnorm: true });
        fs.rmSync(rawWav, { force: true });
        segmentFiles.push(normFile);
        cursorSec += probeDurationSec(normFile, { ffprobeBin });
      }
    }
  }

  // 检测是否启用克制声音设计（仅在显式找到素材库且干声时长 ≥ 15 s 时启用，不干扰短单测；任一环节失败均自动退回纯人声出片）
  const fallbackHome = Boolean(soundLibDir || process.env.PODCAST_SOUND_LIB_DIR || path.resolve(dataDir) === path.resolve(config.paths.dataRoot));
  const resolvedSoundDir = soundDesign
    ? resolveSoundLibraryDir({
      soundLibDir,
      dataDir,
    })
    : '';
  const allowResolvedDir = resolvedSoundDir
    && (fallbackHome || resolvedSoundDir.startsWith(path.resolve(dataDir) + path.sep));
  let soundLibrary = null;
  if (allowResolvedDir) {
    try {
      soundLibrary = loadSoundLibrary(resolvedSoundDir);
    } catch (err) {
      onProgress(`声音素材库加载失败（${resolvedSoundDir}），自动退回纯人声出片：${err?.message || err}`);
      soundLibrary = null;
    }
  }

  let soundDesignSummary = null;
  let compareClips = null;
  let finalRawSec = 0;
  let mixSucceeded = false;

  if (soundLibrary && cursorSec >= 15) {
    // 混音前备份未偏移的纯人声时间戳，混音失败回退纯人声时可无损还原重算
    const preMixChapters = chapterTimestamps.map((ch) => ({ ...ch }));
    const preMixTurnTimings = turnTimings.map((arr) => [...arr]);
    const dryVoiceWav = path.join(runDir, 'voice-dry.wav');
    try {
      concatFinalAudio(segmentFiles, dryVoiceWav, ffmpegBin, runDir, { format: 'wav' });
      const dryRealSec = probeDurationSec(dryVoiceWav, { ffprobeBin }) || cursorSec;
      rescaleTimestamps(chapterTimestamps, turnTimings, cursorSec, dryRealSec);
      const plan = planEpisodeSoundDesign({
        chapters,
        chapterTimestamps,
        turnTimings,
        durationSec: dryRealSec,
        domain,
        form,
        library: soundLibrary,
      });
      if (plan) {
        const mixRes = renderSoundDesignMix({
          dryVoicePath: dryVoiceWav,
          outputPath,
          plan,
          workDir: runDir,
          ffmpegBin,
          onProgress,
        });
        soundDesignSummary = mixRes.mixSummary;
        // 章节与轮次时间戳加上片头音乐先行偏移（第 1 章起始仍为 0，便于从片头完整起播）
        if (plan.introLeadSec > 0) {
          for (let ci = 1; ci < chapterTimestamps.length; ci += 1) {
            chapterTimestamps[ci].startSec = Math.round(chapterTimestamps[ci].startSec + plan.introLeadSec);
          }
          for (let ci = 0; ci < turnTimings.length; ci += 1) {
            for (let ti = 0; ti < turnTimings[ci].length; ti += 1) {
              if (Number.isFinite(turnTimings[ci][ti])) {
                turnTimings[ci][ti] = Math.round((turnTimings[ci][ti] + plan.introLeadSec) * 10) / 10;
              }
            }
          }
        }
        finalRawSec = probeDurationSec(outputPath, { ffprobeBin }) || plan.totalDurationSec;
        mixSucceeded = true;

        // 对照音频导出独立兜底：失败只记日志，不影响已成功混音的主音频入库
        if (exportCompareDir) {
          try {
            compareClips = exportBgmCompareClips({
              dryVoicePath: dryVoiceWav,
              mixedPath: outputPath,
              outDir: exportCompareDir,
              introLeadSec: plan.introLeadSec,
              durationSec: 65,
              ffmpegBin,
              format: /\.mp3$/i.test(String(outputPath || '')) ? 'mp3' : 'm4a',
            });
          } catch (cmpErr) {
            onProgress(`导出 1 分钟有无 BGM 对照音频失败（不影响主音频入库）：${cmpErr?.message || cmpErr}`);
            compareClips = null;
          }
        }
      }
    } catch (mixErr) {
      onProgress(`声音设计混音失败，自动退回纯人声出片：${mixErr?.message || mixErr}`);
      soundDesignSummary = null;
      compareClips = null;
      mixSucceeded = false;
      fs.rmSync(outputPath, { force: true });
      for (let ci = 0; ci < chapterTimestamps.length; ci += 1) {
        chapterTimestamps[ci].startSec = preMixChapters[ci].startSec;
      }
      for (let ci = 0; ci < turnTimings.length; ci += 1) {
        turnTimings[ci] = [...preMixTurnTimings[ci]];
      }
    }
  }

  if (!mixSucceeded) {
    concatFinalAudio(segmentFiles, outputPath, ffmpegBin, runDir);
    finalRawSec = probeDurationSec(outputPath, { ffprobeBin }) || cursorSec;
    rescaleTimestamps(chapterTimestamps, turnTimings, cursorSec, finalRawSec);
  }
  const realDurationSec = Math.max(1, Math.round(finalRawSec));

  return {
    audioPath: outputPath,
    durationSec: realDurationSec,
    chapters: chapterTimestamps,
    turnTimings,
    ttsProvider: provider,
    voices: voicesUsed,
    ttsUsd,
    runDir,
    scriptSha256,
    ttsFallback,
    ...(soundDesignSummary ? { soundDesign: soundDesignSummary } : {}),
    ...(compareClips ? { compareClips } : {}),
  };
}
