// 每周听讲的配音与音频拼接管线：
// 1. 优先走 Claudio 现成的 pc5090（Fish Drama 3），复用 server/tts/pc5090.js 的隧道与 gpuctl 拉起；
//    不改 gpuctl 配置、不碰 Windows 动态壁纸。
// 2. 给 DJ 让路：动用 5090 之前及每章之间检查 DJ 最近 10 分钟是否有播放/语音活动（playback.json 与 /api/status），
//    DJ 在用时等待让路，绝不和直播口播抢 5090。
// 3. 支持混合双主播（如第一主播 5090 claudio + 第二主播 gemini:Orus）：按固定组合分别合成并用同一 loudnorm 拉齐响度；
//    混合模式下任何失败（5090 不可用、Gemini 失败、超单期上限）直接中止报错，绝不静默回退到被排除或其它音色。
// 4. 纯 5090 模式下 30 分钟内拉不起来可自动退到 gemini-3.8-flash-tts（多说话人）。
// 5. 逐段合成后经 ffmpeg 统一采样率/码率拼接为一个 MP3，按章节统计真实起始时间戳回填 JSON。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { config } from './config.js';
import {
  currentPc5090Config,
  ensureTunnel,
  laneState,
  mp3Audio,
  runGpuctlEnsure,
} from './tts/pc5090.js';
import { DEFAULT_TTS_MODEL, synthesizeGeminiMultiSpeaker } from './podcast-gemini.js';

export const DEFAULT_PC5090_WAIT_MS = 30 * 60_000;
export const DEFAULT_DJ_ACTIVE_WINDOW_MS = 10 * 60_000;
export const DEFAULT_MAX_EPISODE_TTS_USD = 5;
const TURN_GAP_SEC = 0.28;
const CHAPTER_GAP_SEC = 0.7;
const GEMINI_VOICE_RE = /^gemini:([A-Za-z][A-Za-z0-9_-]{1,39})$/i;

export function parseGeminiVoiceSpec(spec) {
  const m = String(spec || '').trim().match(GEMINI_VOICE_RE);
  return m ? m[1] : '';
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

function concatMp3Files(fileList, outPath, ffmpegBin, workDir) {
  const listFile = path.join(workDir, 'concat.txt');
  const content = fileList.map((f) => `file '${String(f).replace(/'/g, "'\\''")}'`).join('\n');
  fs.writeFileSync(listFile, `${content}\n`, 'utf8');
  execFileSync(ffmpegBin, [
    '-loglevel', 'error', '-y',
    '-f', 'concat', '-safe', '0', '-i', listFile,
    '-ar', '44100', '-ac', '1',
    '-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '1',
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

// 等待 5090 语音档就绪（给 DJ 让路；不改 gpuctl 配置、不碰动态壁纸）；最多等 maxWaitMs（默认 30 分钟）。
export async function waitForPc5090({
  cfg = currentPc5090Config(),
  maxWaitMs = DEFAULT_PC5090_WAIT_MS,
  pollMs = 60_000,
  djCheckFn = () => checkDjActivity(),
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
    } catch (error) {
      lastReason = error?.message || String(error);
      onProgress(`5090 暂不可用：${lastReason}`);
    }
    const left = deadline - now();
    if (left <= 0) break;
    await sleepFn(Math.min(pollMs, left));
  }
  return { ready: false, reason: lastReason || '超过 30 分钟等待上限' };
}

function parseExcludeList(value) {
  if (Array.isArray(value)) return value.map((s) => String(s || '').trim()).filter(Boolean);
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

export async function resolvePc5090Voices({
  baseUrl,
  voiceA = process.env.PODCAST_VOICE_A || 'claudio',
  voiceB = process.env.PODCAST_VOICE_B || '',
  excludeVoices = process.env.PODCAST_EXCLUDE_VOICES
    ? parseExcludeList(process.env.PODCAST_EXCLUDE_VOICES)
    : [],
  fetchFn = fetch,
} = {}) {
  const excluded = new Set(parseExcludeList(excludeVoices));
  const geminiVoiceB = parseGeminiVoiceSpec(voiceB);
  let available = [];
  try {
    const res = await fetchFn(`${String(baseUrl).replace(/\/+$/, '')}/v1/references/list`, {
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.reference_ids)) available = data.reference_ids.map(String);
    }
  } catch { /* 读取列表失败时按配置走 */ }

  const allowed = available.filter((id) => !excluded.has(id));

  // 混合组合（如第一主播 5090 claudio + 第二主播 gemini:Orus）：严格锁死组合，绝不静默替换成任何其他 5090 音色。
  if (geminiVoiceB) {
    if (excluded.has(voiceA)) {
      throw Object.assign(new Error(`第一主播音色 ${voiceA} 在排除列表中，已中止配音`), { code: 'PODCAST_VOICE_EXCLUDED' });
    }
    if (available.length && !available.includes(voiceA)) {
      throw Object.assign(new Error(`5090 未找到指定的第一主播音色 ${voiceA}（现有：${available.join(', ')}），拒绝回退到其他音色`), { code: 'PODCAST_VOICE_MISSING' });
    }
    const specB = `gemini:${geminiVoiceB}`;
    return { singleHost: false, hybrid: true, voiceA, voiceB: specB, geminiVoiceB, voices: [voiceA, specB] };
  }

  if (excluded.has(voiceA) && !allowed.length) {
    throw Object.assign(new Error(`所有 5090 音色均已被排除，无法继续配音`), { code: 'PODCAST_VOICE_EXCLUDED' });
  }
  const primary = allowed.length && !allowed.includes(voiceA) ? allowed[0] : voiceA;
  let secondary = '';
  if (
    voiceB
    && !excluded.has(voiceB)
    && (!available.length || available.includes(voiceB))
    && voiceB !== primary
  ) {
    secondary = voiceB;
  } else if (allowed.length > 1) {
    secondary = allowed.find((id) => id !== primary) || '';
  }

  if (!secondary) {
    return { singleHost: true, hybrid: false, voiceA: primary, voiceB: primary, geminiVoiceB: '', voices: [primary] };
  }
  return { singleHost: false, hybrid: false, voiceA: primary, voiceB: secondary, geminiVoiceB: '', voices: [primary, secondary] };
}

async function synthTurnPc5090(text, voice, {
  baseUrl,
  fetchFn = fetch,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const lead = '[warm, natural Chinese podcast host, clear conversational tone]';
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetchFn(`${baseUrl}/v1/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: `${lead} ${text}`,
          reference_id: voice,
          format: 'mp3',
        }),
        signal: AbortSignal.timeout(180_000),
      });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 500) return buf;
        lastError = new Error('5090 合成返回空音频');
      } else {
        const detail = await res.text().catch(() => '');
        lastError = new Error(`5090 合成失败 (${res.status}): ${detail.slice(0, 240)}`);
      }
    } catch (error) {
      lastError = error;
    }
    if (attempt === 0) await sleepFn(1500);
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
  budget,
  fetchFn = fetch,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  let lastError = null;
  const retryDelays = [2000, 6000];
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      const res = await synthesizeGeminiMultiSpeaker({
        apiKey,
        turns: [{ speaker: 'B', text }],
        voices: { A: 'Kore', B: voiceName },
        model,
        budget,
        fetchFn,
      });
      if (!Buffer.isBuffer(res.audioBuffer) || res.audioBuffer.length < 500) {
        throw Object.assign(new Error(`Gemini TTS (${voiceName}) 返回空或过短音频`), { code: 'PODCAST_GEMINI_VOICE_FAILED' });
      }
      return res;
    } catch (error) {
      lastError = error;
      // 预算上限或鉴权/参数错误立刻中止，不重试
      if (error?.code === 'PODCAST_MONTHLY_CAP' || /\((400|401|403|404)\)/.test(String(error?.message || ''))) {
        throw error;
      }
      if (attempt < retryDelays.length) await sleepFn(retryDelays[attempt]);
    }
  }
  throw Object.assign(
    new Error(`Gemini 第二主播（${voiceName}）合成失败（不回退到其他音色）：${lastError?.message || lastError}`),
    { code: lastError?.code || 'PODCAST_GEMINI_VOICE_FAILED' },
  );
}

export async function synthesizeEpisodeAudio({
  chapters,
  outputPath,
  workDir,
  dataDir = config.paths.dataRoot,
  ttsMode = 'auto', // 'auto' | 'pc5090' | 'gemini'
  pc5090Cfg = currentPc5090Config(),
  pc5090WaitMs = DEFAULT_PC5090_WAIT_MS,
  voiceConfig = null,
  maxEpisodeTtsUsd = Number(process.env.PODCAST_MAX_EPISODE_TTS_USD ?? DEFAULT_MAX_EPISODE_TTS_USD) || DEFAULT_MAX_EPISODE_TTS_USD,
  geminiApiKey = '',
  geminiVoices = { A: 'Kore', B: 'Orus' },
  geminiTtsModel = process.env.PODCAST_TTS_FALLBACK_MODEL || DEFAULT_TTS_MODEL,
  budget,
  djCheckFn = () => checkDjActivity({ dataDir }),
  djCheckEveryTurns = 4,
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
  const configuredVoiceA = process.env.PODCAST_VOICE_A || voiceConfig?.voiceA || 'claudio';
  const configuredVoiceB = process.env.PODCAST_VOICE_B || voiceConfig?.voiceB || '';
  const hybridGeminiVoiceB = parseGeminiVoiceSpec(configuredVoiceB);

  // 混合组合（5090 第一主播 + Gemini 第二主播，如 claudio + gemini:Orus）：启动前即校验 key 与月预算
  if (hybridGeminiVoiceB && ttsMode !== 'gemini') {
    if (!geminiApiKey) {
      throw Object.assign(new Error(`第二主播 ${configuredVoiceB} 缺少听讲专用 Gemini API key，已中止（不回退其他音色）`), {
        code: 'PODCAST_GEMINI_KEY_MISSING',
      });
    }
    budget?.assertMonthlyBudget();
  }

  fs.mkdirSync(workDir, { recursive: true });
  const gapTurn = path.join(workDir, 'gap-turn.mp3');
  const gapChapter = path.join(workDir, 'gap-chapter.mp3');
  makeSilenceMp3(gapTurn, TURN_GAP_SEC, ffmpegBin);
  makeSilenceMp3(gapChapter, CHAPTER_GAP_SEC, ffmpegBin);
  const gapTurnDur = probeDurationSec(gapTurn, { ffprobeBin });
  const gapChapterDur = probeDurationSec(gapChapter, { ffprobeBin });

  let provider = 'pc5090';
  let voicesUsed = [];
  let pcVoices = null;

  if (ttsMode === 'gemini') {
    provider = geminiTtsModel;
  } else {
    const check = await waitForPc5090Fn({ cfg: pc5090Cfg, maxWaitMs: pc5090WaitMs, djCheckFn, fetchFn, onProgress });
    if (check.ready) {
      pcVoices = await resolvePc5090Voices({
        baseUrl: pc5090Cfg.baseUrl,
        voiceA: configuredVoiceA,
        voiceB: configuredVoiceB,
        excludeVoices: mergedExclude,
        fetchFn,
      });
      voicesUsed = pcVoices.voices;
      if (pcVoices.hybrid) {
        provider = `pc5090+${geminiTtsModel}`;
        onProgress(`使用混合配音：第一主播 5090（${pcVoices.voiceA}）+ 第二主播 ${geminiTtsModel}（${pcVoices.geminiVoiceB}），单期上限 $${maxEpisodeTtsUsd.toFixed(2)}`);
      } else {
        onProgress(`使用 5090 Fish Drama 3 配音，音色：${voicesUsed.join(' + ')}`);
      }
    } else if (hybridGeminiVoiceB) {
      // 老板选定固定组合（claudio + Orus）：5090 不可用时不静默换成别的组合，也不回退到任何被排除音色
      throw Object.assign(
        new Error(`5090 第一主播（${configuredVoiceA}）不可用，已中止本期配音（不切换其他音色组合）：${check.reason}`),
        { code: 'PODCAST_PC5090_UNAVAILABLE' },
      );
    } else if (ttsMode === 'pc5090') {
      throw new Error(`5090 语音不可用：${check.reason}`);
    } else {
      onProgress(`5090 未就绪或让路给 DJ（${check.reason}），自动退回 ${geminiTtsModel}`);
      provider = geminiTtsModel;
    }
  }

  const segmentFiles = [];
  const chapterTimestamps = [];
  let cursorSec = 0;
  let ttsUsd = 0;
  let segIndex = 0;

  if (provider === 'pc5090' || pcVoices?.hybrid) {
    const isHybrid = Boolean(pcVoices?.hybrid);
    for (const [ci, ch] of chapters.entries()) {
      // 章间再次检查 DJ 是否突然开播，有则短等让路，避免和直播口播打架
      if (ci > 0) {
        await yieldToDjIfBusy({ djCheckFn, maxChecks: 10, waitMs: 30_000, sleepFn, onProgress, label: '章间' });
        segmentFiles.push(gapChapter);
        cursorSec += gapChapterDur;
      }
      chapterTimestamps.push({
        title: ch.title,
        startSec: Math.round(cursorSec),
        ...(ch.summary ? { summary: ch.summary } : {}),
      });
      onProgress(`配音第 ${ci + 1}/${chapters.length} 章：${ch.title}（${ch.turns.length} 段）`);
      for (const [ti, turn] of ch.turns.entries()) {
        if (ti > 0) {
          // 章内每 djCheckEveryTurns 段再检一次 DJ 活跃状态，避免整章持续占卡
          if (djCheckEveryTurns > 0 && ti % djCheckEveryTurns === 0) {
            await yieldToDjIfBusy({ djCheckFn, maxChecks: 5, waitMs: 30_000, sleepFn, onProgress, label: '章内' });
          }
          segmentFiles.push(gapTurn);
          cursorSec += gapTurnDur;
        }
        const normFile = path.join(workDir, `seg-${String(segIndex).padStart(4, '0')}.mp3`);
        if (isHybrid && turn.speaker === 'B') {
          if (ttsUsd >= maxEpisodeTtsUsd) {
            throw Object.assign(
              new Error(`本期 Gemini TTS 费用已达单次上限（$${ttsUsd.toFixed(4)} / $${maxEpisodeTtsUsd.toFixed(2)}），已中止配音`),
              { code: 'PODCAST_EPISODE_TTS_CAP' },
            );
          }
          const { audioBuffer, mimeType, cost } = await synthTurnGeminiSingle(turn.text, pcVoices.geminiVoiceB, {
            apiKey: geminiApiKey,
            model: geminiTtsModel,
            budget,
            fetchFn,
            sleepFn,
          });
          ttsUsd = Math.round((ttsUsd + cost.usd) * 10000) / 10000;
          if (ttsUsd > maxEpisodeTtsUsd) {
            throw Object.assign(
              new Error(`本期 Gemini TTS 费用超过单次上限（$${ttsUsd.toFixed(4)} > $${maxEpisodeTtsUsd.toFixed(2)}），已中止配音`),
              { code: 'PODCAST_EPISODE_TTS_CAP' },
            );
          }
          const rawFile = path.join(workDir, `seg-${String(segIndex).padStart(4, '0')}.raw`);
          segIndex += 1;
          fs.writeFileSync(rawFile, audioBuffer);
          normalizeToMp3(rawFile, normFile, ffmpegBin, { mimeType, rawBuf: audioBuffer, loudnorm: true });
          fs.rmSync(rawFile, { force: true });
        } else {
          const voice = turn.speaker === 'B' ? pcVoices.voiceB : pcVoices.voiceA;
          const rawMp3 = await synthTurnPc5090(turn.text, voice, { baseUrl: pc5090Cfg.baseUrl, fetchFn, sleepFn });
          const rawFile = path.join(workDir, `seg-${String(segIndex).padStart(4, '0')}.raw.mp3`);
          segIndex += 1;
          fs.writeFileSync(rawFile, rawMp3);
          normalizeToMp3(rawFile, normFile, ffmpegBin, { loudnorm: isHybrid });
          fs.rmSync(rawFile, { force: true });
        }
        segmentFiles.push(normFile);
        cursorSec += probeDurationSec(normFile, { ffprobeBin });
      }
    }
  } else {
    if (!geminiApiKey) throw new Error('退回 Gemini TTS 时缺少 Gemini API key');
    const resolvedGeminiB = hybridGeminiVoiceB || geminiVoices.B || 'Orus';
    const effectiveGeminiVoices = { A: geminiVoices.A || 'Kore', B: resolvedGeminiB };
    voicesUsed = [effectiveGeminiVoices.A, effectiveGeminiVoices.B];
    onProgress(`使用 ${geminiTtsModel} 多说话人配音，音色：${voicesUsed.join(' + ')}`);
    for (const [ci, ch] of chapters.entries()) {
      if (ci > 0) {
        segmentFiles.push(gapChapter);
        cursorSec += gapChapterDur;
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
          segmentFiles.push(gapTurn);
          cursorSec += gapTurnDur;
        }
        if (ttsUsd >= maxEpisodeTtsUsd) {
          throw Object.assign(
            new Error(`本期 Gemini TTS 费用已达单次上限（$${ttsUsd.toFixed(4)} / $${maxEpisodeTtsUsd.toFixed(2)}），已中止配音`),
            { code: 'PODCAST_EPISODE_TTS_CAP' },
          );
        }
        const { audioBuffer, mimeType, cost } = await synthesizeGeminiMultiSpeaker({
          apiKey: geminiApiKey,
          turns: block,
          voices: effectiveGeminiVoices,
          model: geminiTtsModel,
          budget,
          fetchFn,
        });
        ttsUsd = Math.round((ttsUsd + cost.usd) * 10000) / 10000;
        if (ttsUsd > maxEpisodeTtsUsd) {
          throw Object.assign(
            new Error(`本期 Gemini TTS 费用超过单次上限（$${ttsUsd.toFixed(4)} > $${maxEpisodeTtsUsd.toFixed(2)}），已中止配音`),
            { code: 'PODCAST_EPISODE_TTS_CAP' },
          );
        }
        const rawWav = path.join(workDir, `seg-${String(segIndex).padStart(4, '0')}.raw`);
        const normFile = path.join(workDir, `seg-${String(segIndex).padStart(4, '0')}.mp3`);
        segIndex += 1;
        fs.writeFileSync(rawWav, audioBuffer);
        normalizeToMp3(rawWav, normFile, ffmpegBin, { mimeType, rawBuf: audioBuffer, loudnorm: true });
        fs.rmSync(rawWav, { force: true });
        segmentFiles.push(normFile);
        cursorSec += probeDurationSec(normFile, { ffprobeBin });
      }
    }
  }

  concatMp3Files(segmentFiles, outputPath, ffmpegBin, workDir);
  const realDurationSec = Math.max(1, Math.round(probeDurationSec(outputPath, { ffprobeBin }) || cursorSec));

  return {
    audioPath: outputPath,
    durationSec: realDurationSec,
    chapters: chapterTimestamps,
    ttsProvider: provider,
    voices: voicesUsed,
    ttsUsd,
  };
}
