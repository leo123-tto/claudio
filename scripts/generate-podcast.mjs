#!/usr/bin/env node
// 每周听讲生成命令（v3 说书式：取材 → 消化+引文比对 → 写稿+文稿检查+事实复核 → 预告注入 → 配音+哈希核对 → 安全网入库）。
// 用法：
//   按课程表生成下一期（周日/周二/周五定时）：node scripts/generate-podcast.mjs --next [--domain AI|心理|管理|金融]
//   生成课程表指定一题：                node scripts/generate-podcast.mjs --topic-id <id> [--dry-run] [--quote-voice voice|narrator]
//   使用手工核过的稿子配音入库：        node scripts/generate-podcast.mjs --topic-id <id> --id <epId> --script <script.json> --brief <brief.json> [--dry-run]
//   手动转公开材料（旧模式）：          node scripts/generate-podcast.mjs --input <inbox文件|https://...> [--title "..."]
//   用新音色重配已有期数（不重写稿）：  node scripts/generate-podcast.mjs --revoice <episodeId> [--quote-voice voice|narrator] [--tts auto|pc5090|gemini]
//   离线复检某期内容合规（不花钱）：    node scripts/generate-podcast.mjs --check <episodeId> [--data-dir <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { config } from '../server/config.js';
import { createPodcastStore } from '../server/podcasts.js';
import { appendMorningAlert, beijingDateStr, createBudgetGuard } from '../server/podcast-budget.js';
import { scanBriefContent, scanPodcastContent } from '../server/podcast-content-guard.js';
import {
  assertBriefUsable,
  buildAcademicSupplementPrompt,
  generateDigest,
  generateScript,
  normalizeScriptPayload,
  readGeminiApiKey,
  redactKey,
  runDeepResearch,
  runFactCheckGate,
  runQualityGate,
  verifyDigestFacts,
} from '../server/podcast-gemini.js';
import { loadPublicInput } from '../server/podcast-input.js';
import { lintScript, loadExtraLintBans } from '../server/podcast-lint.js';
import { buildSourceRecords, formatSourceRecordsForPrompt, gatherTopicPapers } from '../server/podcast-papers.js';
import { annotateScriptProsody } from '../server/podcast-prosody.js';
import {
  appendNextHook,
  createTopicQueue,
  generateInitialCurriculum,
  loadPodcastProfile,
} from '../server/podcast-topics.js';
import { computeChaptersSha256, parseGeminiVoiceSpec, synthesizeEpisodeAudio } from '../server/podcast-tts.js';

let currentStage = '初始化';

export function parseArgs(argv) {
  const args = {
    next: false,
    topicId: '',
    revoice: '',
    check: '',
    domain: '',
    input: '',
    title: '',
    scriptPath: '',
    briefPath: '',
    dryRun: false,
    quoteVoice: '',
    tts: 'pc5090',
    allowCloudTtsDemo: false,
    noProsody: false,
    soundDesignExplicit: false,
    noSoundDesign: false,
    soundLibDir: '',
    exportCompareDir: '',
    privateOnly: false,
    noMarkTopic: false,
    titlePrefix: '',
    research: 'auto', // 'auto' | 'force' | 'off'
    noCache: false,
    dataDir: '',
    id: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--next' || a === '--weekly') args.next = true;
    else if (a === '--topic-id' && argv[i + 1]) args.topicId = argv[++i];
    else if (a === '--revoice' && argv[i + 1]) args.revoice = argv[++i];
    else if (a === '--check' && argv[i + 1]) args.check = argv[++i];
    else if (a === '--domain' && argv[i + 1]) args.domain = argv[++i];
    else if (a === '--input' && argv[i + 1]) args.input = argv[++i];
    else if (a === '--title' && argv[i + 1]) args.title = argv[++i];
    else if (a === '--title-prefix' && argv[i + 1]) args.titlePrefix = argv[++i];
    else if (a === '--script' && argv[i + 1]) args.scriptPath = argv[++i];
    else if (a === '--brief' && argv[i + 1]) args.briefPath = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--quote-voice' && argv[i + 1]) args.quoteVoice = argv[++i];
    else if (a === '--tts' && argv[i + 1]) args.tts = argv[++i];
    else if (a === '--allow-cloud-tts-demo') args.allowCloudTtsDemo = true;
    else if (a === '--no-prosody') args.noProsody = true;
    else if (a === '--sound-design') args.soundDesignExplicit = true;
    else if (a === '--no-sound-design') args.noSoundDesign = true;
    else if (a === '--sound-lib' && argv[i + 1]) args.soundLibDir = argv[++i];
    else if (a === '--export-bgm-compare' && argv[i + 1]) args.exportCompareDir = argv[++i];
    else if (a === '--private') args.privateOnly = true;
    else if (a === '--no-mark-topic') args.noMarkTopic = true;
    else if (a === '--with-research') args.research = 'force';
    else if (a === '--no-research') args.research = 'off';
    else if (a === '--no-cache') args.noCache = true;
    else if (a === '--data-dir' && argv[i + 1]) args.dataDir = argv[++i];
    else if (a === '--id' && argv[i + 1]) args.id = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log([
        '用法：',
        '  node scripts/generate-podcast.mjs --next [--domain AI|心理|管理|金融] [--dry-run] [--quote-voice voice|narrator] [--data-dir <dir>]',
        '  node scripts/generate-podcast.mjs --topic-id <id> [--id <epId>] [--private] [--no-mark-topic] [--title-prefix "..."] [--sound-lib <dir>] [--export-bgm-compare <dir>] [--no-cache]',
        '  node scripts/generate-podcast.mjs --topic-id <id> --id <epId> --script <script.json> --brief <brief.json> [--dry-run] [--quote-voice voice|narrator]',
        '  node scripts/generate-podcast.mjs --input <podcasts/inbox/内文件|https://...> [--title "..."] [--tts pc5090]',
        '  node scripts/generate-podcast.mjs --revoice <episodeId> [--private] [--quote-voice voice|narrator] [--sound-design] [--sound-lib <dir>] [--no-sound-design] [--data-dir <dir>]',
        '  node scripts/generate-podcast.mjs --check <episodeId> [--data-dir <dir>]',
      ].join('\n'));
      process.exit(0);
    }
  }
  return args;
}

function log(msg) {
  console.log(`[podcast ${new Date().toISOString()}] ${msg}`);
}

function recordTtsFallbackAlert(episodeId, ttsRes) {
  const fb = ttsRes?.ttsFallback;
  if (!fb) return;
  const voicesLabel = Array.isArray(ttsRes.voices) ? ttsRes.voices.join('+') : '';
  const alert = appendMorningAlert({
    status: '问题',
    topic: '听讲配音',
    message: `${episodeId} 主配音模型 ${fb.from} 返回 429/配额错误，已自动改用回退模型 ${fb.to} 完成（音色 ${voicesLabel} 与排除白名单不变）`,
  });
  log(`配音模型回退告警已写入：${alert.file} -> ${alert.line}`);
}

export function resolvePublicPublishFlag({
  privateOnly = false,
  allowCloudTtsDemo = false,
  existingPublicPublish = undefined,
  isRevoice = false,
} = {}) {
  if (privateOnly || allowCloudTtsDemo) return false;
  if (isRevoice) return existingPublicPublish === false ? false : true;
  return true;
}

export function resolveRevoiceSoundDesign({ soundDesignExplicit = false, noSoundDesign = false } = {}) {
  // --revoice 重配旧期默认关闭声音设计，避免改动既有上线期听感与章节时间戳；需要时显式传 --sound-design 开启
  return Boolean(soundDesignExplicit && !noSoundDesign);
}

export function assertCloudDemoTargetSafe({
  allowCloudTtsDemo = false,
  isRevoice = false,
  episodeId = '',
  exists = false,
} = {}) {
  if (!allowCloudTtsDemo) return;
  if (isRevoice) {
    throw Object.assign(
      new Error(`--allow-cloud-tts-demo 仅限新建私有试音 demo，禁止 --revoice 覆盖已有期数：${episodeId}`),
      { code: 'PODCAST_CLOUD_DEMO_OVERWRITE' },
    );
  }
  if (exists) {
    throw Object.assign(
      new Error(`--allow-cloud-tts-demo 仅限新建私有试音 demo，禁止覆盖已有期数：${episodeId}；请用 --id 指定新编号`),
      { code: 'PODCAST_CLOUD_DEMO_OVERWRITE' },
    );
  }
}

export function applyPrePublishContentCheck({ episode, script, podcastsDir, writeAlert = true }) {
  const scan = scanPodcastContent({ episode, script, dir: podcastsDir });
  // 只写 contentCheck，绝不覆盖调用方已定好的 episode.publicPublish（防止 --revoice 把私人期变成公开）
  episode.contentCheck = {
    passed: scan.passed,
    warnOnly: true,
    checkedAt: scan.checkedAt,
    hitsCount: scan.hits.length,
    categories: scan.categories,
  };
  if (scan.passed) {
    log(`轻量安全网检查通过（内置规则 ${scan.builtinRuleCount} 条 + 外置词表 ${scan.blocklistCount} 条）`);
  } else {
    log(`轻量安全网告警（${scan.summary}），仅告警不阻断发布`);
    if (writeAlert) {
      const alert = appendMorningAlert({
        status: '问题',
        topic: '听讲安全网告警',
        message: `${episode.id} 安全网命中（未阻断）：${scan.summary}`,
      });
      log(`安全网告警已写入：${alert.file} -> ${alert.line}`);
    }
  }
  return scan;
}

function archiveExistingEpisodeDir(podcastsDir, episodeId, tag = 'pre-rewrite') {
  const srcDir = path.join(podcastsDir, episodeId);
  if (!fs.existsSync(srcDir)) return '';
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const destDir = path.join(podcastsDir, '_archive', `${episodeId}-${tag}-${stamp}`);
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true });
  log(`旧版整期已留档：${destDir}`);
  return destDir;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function acquireRunLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      fs.closeSync(fd);
      return () => fs.rmSync(lockFile, { force: true });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const info = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (info?.pid && isPidAlive(info.pid)) {
          throw Object.assign(new Error(`已有听讲生成任务在运行（pid=${info.pid}），本次跳过避免重叠`), { code: 'PODCAST_ALREADY_RUNNING' });
        }
      } catch (readErr) {
        if (readErr?.code === 'PODCAST_ALREADY_RUNNING') throw readErr;
      }
      fs.rmSync(lockFile, { force: true });
    }
  }
  throw new Error(`无法获取听讲运行锁：${lockFile}`);
}

// v3 草稿只认 formatVersion === 3，自动忽略盒子上遗留的旧格式草稿。
function readDraft(draftFile) {
  try {
    const raw = JSON.parse(fs.readFileSync(draftFile, 'utf8'));
    if (raw?.formatVersion === 3 && raw?.script?.chapters?.length && raw?.script?.title) return raw;
  } catch { /* ignore */ }
  return null;
}

function writeDraft(draftFile, payload) {
  fs.mkdirSync(path.dirname(draftFile), { recursive: true });
  const tmp = `${draftFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...payload, formatVersion: 3 }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, draftFile);
}

function mapSourceRecordsToPublic(sourceRecords) {
  return (sourceRecords || [])
    .filter((r) => r.sourceType !== 'secondary' && r.url)
    .map((r) => ({
      title: r.title,
      ...(r.authors ? { authors: r.authors } : {}),
      ...(r.journal ? { journal: r.journal } : {}),
      ...(r.volume ? { volume: r.volume } : {}),
      ...(r.issue ? { issue: r.issue } : {}),
      ...(r.pages ? { pages: r.pages } : {}),
      ...(r.citation ? { citation: r.citation } : {}),
      ...(r.doi ? { doi: r.doi } : {}),
      ...(r.year > 1900 ? { year: r.year } : {}),
      url: r.url,
      readScope: r.readScope,
      ...(r.kind ? { kind: r.kind } : {}),
    }));
}

function attachTurnTimings(chapters, turnTimings) {
  return (chapters || []).map((ch, ci) => {
    const chTimings = Array.isArray(turnTimings?.[ci]) ? turnTimings[ci] : [];
    const turns = Array.isArray(ch.turns)
      ? ch.turns.map((t, ti) => (
        Number.isFinite(Number(chTimings[ti]))
          ? { ...t, startSec: Number(chTimings[ti]) }
          : t
      ))
      : ch.turns;
    return { ...ch, turns };
  });
}

async function main() {
  if (process.env.CLAUDIO_MODE === 'public') {
    throw new Error('公用版不允许运行听讲生成');
  }
  const args = parseArgs(process.argv.slice(2));
  if (!args.next && !args.topicId && !args.input && !args.revoice && !args.check) {
    throw new Error('请指定 --next（按课程表出下一期）、--topic-id <id>、--revoice <episodeId>、--check <episodeId> 或 --input <公开收件目录文件/公开网址>');
  }
  if (!['auto', 'pc5090', 'gemini'].includes(args.tts)) {
    throw new Error(`不支持的 --tts 值：${args.tts}`);
  }
  if (args.quoteVoice && !['voice', 'narrator'].includes(args.quoteVoice)) {
    throw new Error(`不支持的 --quote-voice 值：${args.quoteVoice}（需为 voice 或 narrator）`);
  }
  if ((args.scriptPath || args.briefPath) && (!args.scriptPath || !args.briefPath || !args.topicId)) {
    throw new Error('使用手工核过稿件时，必须同时指定 --topic-id、--script 与 --brief');
  }

  const dataDir = args.dataDir ? path.resolve(args.dataDir) : config.paths.dataRoot;
  if (dataDir !== config.paths.dataRoot) {
    dotenv.config({ path: path.join(dataDir, '.env'), override: true });
    dotenv.config({ path: path.join(dataDir, '.env.local'), override: true });
  }
  const podcastsDir = path.join(dataDir, 'podcasts');
  const store = createPodcastStore({ dir: podcastsDir });

  // 离线内容合规复检模式（只读、零费用、不写巡检日志）
  if (args.check) {
    currentStage = '离线合规复检';
    const existing = store.get(args.check);
    if (!existing) throw new Error(`找不到要检查的听讲期数：${args.check}`);
    const scriptFile = path.join(podcastsDir, existing.id, existing.scriptFile || 'script.json');
    const savedScript = fs.existsSync(scriptFile) ? JSON.parse(fs.readFileSync(scriptFile, 'utf8')) : null;
    const scan = scanPodcastContent({ episode: existing, script: savedScript, dir: podcastsDir });
    console.log(JSON.stringify({
      id: existing.id,
      title: existing.title,
      publicPublish: existing.publicPublish === true,
      passed: scan.passed,
      builtinRuleCount: scan.builtinRuleCount,
      blocklistCount: scan.blocklistCount,
      summary: scan.summary,
      hits: scan.hits.map(({ category, rule, field }) => ({ category, rule, field })),
    }, null, 2));
    if (!scan.passed) process.exit(2);
    return;
  }

  const releaseLock = acquireRunLock(path.join(podcastsDir, '.generate.lock'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-podcast-'));
  let researchUsd = 0;
  let scriptUsd = 0;
  let ttsUsd = 0;

  try {
    const queue = createTopicQueue({ dir: podcastsDir });
    const profile = loadPodcastProfile({ dir: podcastsDir });
    const budget = createBudgetGuard({ dir: podcastsDir });
    const quoteVoice = args.quoteVoice || (process.env.PODCAST_QUOTE_VOICE === 'narrator' ? 'narrator' : 'voice');
    const effectiveVoiceA = process.env.PODCAST_VOICE_A || profile.voices?.voiceA || 'claudio';
    const effectiveVoiceB = quoteVoice === 'narrator' ? '' : (process.env.PODCAST_VOICE_B || profile.voices?.voiceB || '');
    const needsGeminiVoice = args.tts === 'gemini'
      || Boolean(parseGeminiVoiceSpec(effectiveVoiceA))
      || Boolean(parseGeminiVoiceSpec(effectiveVoiceB));
    if (needsGeminiVoice && !args.allowCloudTtsDemo) {
      throw Object.assign(
        new Error(`听讲成片配音固定走 5090 Fish Drama 3（当前配置触发云端 TTS：tts=${args.tts}, voiceA=${effectiveVoiceA}, voiceB=${effectiveVoiceB}）；云端 TTS 仅限 demo/参考音，如需显式调试请加 --allow-cloud-tts-demo`),
        { code: 'PODCAST_CLOUD_TTS_DISABLED' },
      );
    }
    const enforceLocal5090 = !args.allowCloudTtsDemo;
    const soundDesignEnabled = !args.noSoundDesign && (args.soundDesignExplicit || process.env.PODCAST_SOUND_DESIGN !== '0');
    const isManualScript = Boolean(args.scriptPath && args.briefPath);
    const skipGeminiKey = (args.revoice && !needsGeminiVoice)
      || (isManualScript && (args.dryRun || !needsGeminiVoice));
    const apiKey = skipGeminiKey ? '' : readGeminiApiKey();

    const today = beijingDateStr();
    const isManualInput = Boolean(args.input);
    const kind = isManualInput ? 'manual' : 'knowledge';

    // 已有期数重配音模式：直接读盘上 script.json + episode.json，不重写稿、不花写稿费
    if (args.revoice) {
      currentStage = '重配音频';
      assertCloudDemoTargetSafe({
        allowCloudTtsDemo: args.allowCloudTtsDemo,
        isRevoice: true,
        episodeId: args.revoice,
        exists: true,
      });
      const existing = store.get(args.revoice);
      if (!existing) throw new Error(`找不到要重配的听讲期数：${args.revoice}`);
      const scriptFile = path.join(podcastsDir, existing.id, existing.scriptFile || 'script.json');
      if (!fs.existsSync(scriptFile)) throw new Error(`该期缺少台词文件：${scriptFile}`);
      const savedScript = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
      if (!Array.isArray(savedScript?.chapters) || !savedScript.chapters.length) {
        throw new Error(`台词文件格式无效：${scriptFile}`);
      }
      const briefFile = path.join(podcastsDir, existing.id, existing.briefFile || 'brief.json');
      const savedBrief = fs.existsSync(briefFile) ? JSON.parse(fs.readFileSync(briefFile, 'utf8')) : null;
      const scriptFormatVersion = Number(savedScript.formatVersion || existing.formatVersion || 0);
      const effectiveRevoiceQuote = args.quoteVoice || existing.quoteVoice || quoteVoice;
      const expectedSha = computeChaptersSha256(savedScript.chapters);
      const revoiceSoundDesign = resolveRevoiceSoundDesign(args);

      log(`重配模式：复用 ${existing.id}《${existing.title}》既有台词（${savedScript.chapters.length} 章，formatVersion=${scriptFormatVersion || 'legacy'}，quoteVoice=${effectiveRevoiceQuote}，soundDesign=${revoiceSoundDesign}），不重写稿`);
      const finalAudioTmp = path.join(workDir, `episode.${String(process.env.PODCAST_AUDIO_FORMAT || 'm4a').toLowerCase() === 'mp3' ? 'mp3' : 'm4a'}`);
      const ttsRes = await synthesizeEpisodeAudio({
        chapters: savedScript.chapters,
        outputPath: finalAudioTmp,
        workDir: path.join(workDir, 'segs'),
        dataDir,
        formatVersion: scriptFormatVersion,
        quoteVoice: effectiveRevoiceQuote,
        ttsMode: args.tts,
        enforceLocal5090,
        soundDesign: revoiceSoundDesign,
        soundLibDir: args.soundLibDir,
        domain: existing.domain || '',
        form: existing.form || '',
        exportCompareDir: args.exportCompareDir,
        voiceConfig: profile.voices,
        geminiApiKey: apiKey,
        budget,
        onProgress: log,
      });
      if (ttsRes.scriptSha256 !== expectedSha) {
        throw Object.assign(new Error('配音前后台词哈希不一致，已中止入库'), { code: 'PODCAST_SCRIPT_HASH_MISMATCH' });
      }
      ttsUsd = ttsRes.ttsUsd;
      recordTtsFallbackAlert(existing.id, ttsRes);
      log(`重配完成：路线=${ttsRes.ttsProvider}，音色=${ttsRes.voices.join('+')}，总时长=${ttsRes.durationSec} 秒，花费 $${ttsUsd.toFixed(4)}`);

      const {
        audioUrl: _omitAudioUrl,
        progress: _omitProgress,
        quotes: _omitQuotes,
        hostNotes: _omitHostNotes,
        soundDesign: _omitPrevSoundDesign,
        ...prevMeta
      } = existing;
      const {
        soundDesign: _omitPrevScriptSoundDesign,
        ...prevScriptRest
      } = savedScript;
      const nextPublicPublish = resolvePublicPublishFlag({
        privateOnly: args.privateOnly,
        allowCloudTtsDemo: args.allowCloudTtsDemo,
        existingPublicPublish: existing.publicPublish,
        isRevoice: true,
      });
      const updatedEpisode = {
        ...prevMeta,
        ...(scriptFormatVersion >= 3 ? { formatVersion: scriptFormatVersion, quoteVoice: effectiveRevoiceQuote, scriptSha256: expectedSha } : {}),
        publicPublish: nextPublicPublish,
        durationSec: ttsRes.durationSec,
        ttsProvider: ttsRes.ttsProvider,
        voices: ttsRes.voices,
        chapters: ttsRes.chapters,
        ...(ttsRes.soundDesign ? { soundDesign: ttsRes.soundDesign } : {}),
        revoicedAt: new Date().toISOString(),
      };
      const updatedScript = {
        ...prevScriptRest,
        chapters: attachTurnTimings(savedScript.chapters, ttsRes.turnTimings).map((ch, idx) => ({
          ...ch,
          title: ttsRes.chapters[idx]?.title || ch.title,
          startSec: ttsRes.chapters[idx]?.startSec ?? ch.startSec ?? 0,
        })),
        ...(scriptFormatVersion >= 3 ? { scriptSha256: expectedSha } : {}),
        ...(ttsRes.soundDesign ? { soundDesign: ttsRes.soundDesign } : {}),
        revoicedAt: updatedEpisode.revoicedAt,
      };
      applyPrePublishContentCheck({ episode: updatedEpisode, script: updatedScript, podcastsDir });
      if (updatedEpisode.publicPublish === false) {
        log('重配保留/启用私有标志（publicPublish=false），不对公用版暴露');
      }
      const prevAudioFile = store.audioPath(existing.id);
      if (prevAudioFile && fs.existsSync(prevAudioFile)) {
        const archiveDir = path.join(podcastsDir, '_archive');
        fs.mkdirSync(archiveDir, { recursive: true });
        const prevVoicesTag = (Array.isArray(existing.voices) ? existing.voices.join('+') : 'prev')
          .replace(/[^A-Za-z0-9_+-]+/g, '_')
          .slice(0, 40) || 'prev';
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        const archivedAudio = path.join(archiveDir, `${existing.id}-audio-${prevVoicesTag}-${stamp}.mp3`);
        fs.copyFileSync(prevAudioFile, archivedAudio);
        log(`旧音频已留档：${archivedAudio}`);
      }
      const saved = store.saveEpisode(updatedEpisode, finalAudioTmp, {
        script: updatedScript,
        brief: savedBrief,
        strictKnowledge: existing.kind !== 'manual',
      });
      store.rescaleProgress(saved.id, existing.durationSec, saved.durationSec, saved.revoicedAt);
      const costLine = budget.appendCostLog({
        episodeId: saved.id,
        kind: existing.kind || 'knowledge',
        status: 'revoice',
        title: saved.title,
        ttsProvider: saved.ttsProvider,
        durationSec: saved.durationSec,
        breakdown: { researchUsd: 0, scriptUsd: 0, ttsUsd },
        totalUsd: ttsUsd,
      });
      log(`已替换音频与时间戳：${path.join(podcastsDir, saved.id)}（音色 ${saved.voices.join('+')}）`);
      log(`费用日志：${costLine}`);
      return;
    }

    // 手动 --input 模式保持旧流程（旧提示词、旧校验）
    if (isManualInput) {
      currentStage = '读取公开输入';
      const episodeId = args.id || `${today}-manual-${Date.now().toString(36).slice(-5)}`;
      assertCloudDemoTargetSafe({
        allowCloudTtsDemo: args.allowCloudTtsDemo,
        isRevoice: false,
        episodeId,
        exists: Boolean(store.get(episodeId)),
      });
      log(`步骤 1/4：读取公开输入（${args.input}）`);
      const loaded = await loadPublicInput(args.input, { inboxDir: path.join(podcastsDir, 'inbox') });
      const sourceText = loaded.sourceText;
      const titleHint = args.title || loaded.titleHint;
      const extraSources = loaded.sources;
      log(`输入已读取：${sourceText.length} 字`);

      currentStage = '写稿与事实复核';
      log('步骤 2/4：写稿与写后低温度事实复核（有错重写一次，仍有错则中止）');
      const gateRes = await runFactCheckGate({
        apiKey,
        sourceText,
        episodeId,
        budget,
        onProgress: log,
        writeFn: ({ feedback }) => generateScript({
          apiKey,
          sourceText,
          kind: 'manual',
          domain: args.domain || '',
          singleHost: false,
          titleHint,
          factCheckFeedback: feedback,
          injectedSources: extraSources.length ? extraSources : null,
          episodeId,
          budget,
        }),
      });
      scriptUsd = Math.round((scriptUsd + gateRes.cost.totalUsd) * 10000) / 10000;
      const script = gateRes.script;
      const mergedSources = extraSources.length ? extraSources : script.sources;

      currentStage = '语音合成';
      log('步骤 3/4：语音合成与真实章节时间戳回填');
      const finalAudioTmp = path.join(workDir, `episode.${String(process.env.PODCAST_AUDIO_FORMAT || 'm4a').toLowerCase() === 'mp3' ? 'mp3' : 'm4a'}`);
      const ttsRes = await synthesizeEpisodeAudio({
        chapters: script.chapters,
        outputPath: finalAudioTmp,
        workDir: path.join(workDir, 'segs'),
        dataDir,
        ttsMode: args.tts,
        enforceLocal5090,
        soundDesign: soundDesignEnabled,
        soundLibDir: args.soundLibDir,
        domain: args.domain || '',
        exportCompareDir: args.exportCompareDir,
        voiceConfig: profile.voices,
        geminiApiKey: apiKey,
        budget,
        onProgress: log,
      });
      ttsUsd = ttsRes.ttsUsd;
      recordTtsFallbackAlert(episodeId, ttsRes);

      currentStage = '安全网与入库';
      const existingPrev = store.get(episodeId);
      const nowIso = new Date().toISOString();
      const totalUsd = Math.round((researchUsd + scriptUsd + ttsUsd) * 10000) / 10000;
      const episodePayload = {
        id: episodeId,
        date: existingPrev?.date || today,
        kind: 'manual',
        publicPublish: resolvePublicPublishFlag({
          privateOnly: args.privateOnly,
          allowCloudTtsDemo: args.allowCloudTtsDemo,
          isRevoice: false,
        }),
        ...(args.domain ? { domain: args.domain } : {}),
        title: script.title,
        summary: script.summary,
        durationSec: ttsRes.durationSec,
        ttsProvider: ttsRes.ttsProvider,
        voices: ttsRes.voices,
        chapters: ttsRes.chapters,
        glossary: script.glossary,
        sources: mergedSources,
        cost: { currency: 'USD', totalUsd, breakdown: { researchUsd, scriptUsd, ttsUsd } },
        createdAt: nowIso,
        ...(existingPrev ? { revoicedAt: nowIso } : {}),
      };
      const fullScriptPayload = {
        id: episodeId,
        title: script.title,
        domain: args.domain || '',
        chapters: script.chapters.map((ch, idx) => ({
          title: ttsRes.chapters[idx]?.title || ch.title,
          startSec: ttsRes.chapters[idx]?.startSec ?? ch.approxStartSec ?? 0,
          summary: ch.summary || '',
          turns: ch.turns,
        })),
        glossary: script.glossary,
        sources: mergedSources,
        generatedAt: nowIso,
        ...(existingPrev ? { revoicedAt: nowIso } : {}),
      };
      const contentScan = applyPrePublishContentCheck({ episode: episodePayload, script: fullScriptPayload, podcastsDir });
      if (existingPrev) archiveExistingEpisodeDir(podcastsDir, episodeId, 'pre-rewrite');
      const saved = store.saveEpisode(episodePayload, finalAudioTmp, { script: fullScriptPayload, strictKnowledge: false });
      if (existingPrev) store.resetProgressForUpdate(saved.id, saved.revoicedAt);
      const costLine = budget.appendCostLog({
        episodeId: saved.id,
        kind: 'manual',
        status: contentScan.passed ? 'ok' : 'warn_safety_net',
        title: saved.title,
        ttsProvider: saved.ttsProvider,
        durationSec: saved.durationSec,
        breakdown: { researchUsd, scriptUsd, ttsUsd },
        totalUsd,
      });
      log(`已入库：${path.join(podcastsDir, saved.id)}`);
      log(`费用日志：${costLine}`);
      return;
    }

    // ===========================
    // v3 课程表期数流程（含 --script / --brief 手工核过稿件路径）
    // ===========================
    if (!queue.list().length) {
      currentStage = '初始化课程表';
      log('课程表为空，先用 gemini-4 起草首版 24 题课程表（AI / 心理 / 管理 / 金融 各 6 题）…');
      const initRes = await generateInitialCurriculum({ apiKey, dir: podcastsDir, profile, budget });
      queue.save(initRes.topics);
      scriptUsd = Math.round((scriptUsd + initRes.cost.usd) * 10000) / 10000;
      log(`课程表已生成：24 题，花费 $${initRes.cost.usd.toFixed(4)}`);
    }
    const topic = args.topicId ? queue.findById(args.topicId) : queue.peekNext({ domain: args.domain });
    if (!topic) {
      throw new Error(args.topicId ? `课程表里找不到题目：${args.topicId}` : '课程表里没有待讲的题目了，请用 podcast-topics.mjs add 或 import 加题');
    }
    const domain = topic.domain;
    const episodeId = args.id || `${today}-${topic.id}`;
    assertCloudDemoTargetSafe({
      allowCloudTtsDemo: args.allowCloudTtsDemo,
      isRevoice: false,
      episodeId,
      exists: Boolean(store.get(episodeId)),
    });
    const draftFile = path.join(podcastsDir, '.drafts', `topic-${topic.id}.script.json`);
    const extraBans = loadExtraLintBans({ dir: podcastsDir });

    log(`本期选题：[${domain}] (${topic.id}) ${topic.title}（讲法：${topic.form || 'question'}，quoteVoice=${quoteVoice}）`);

    let script = null;
    let brief = null;
    let mergedSources = [];
    let scriptSha256 = '';
    const cachedDraft = !args.noCache && !isManualScript ? readDraft(draftFile) : null;

    if (cachedDraft) {
      script = cachedDraft.script;
      brief = cachedDraft.brief || null;
      mergedSources = Array.isArray(cachedDraft.sources) ? cachedDraft.sources : [];
      researchUsd = Number(cachedDraft.researchUsd) || 0;
      scriptUsd = Number(cachedDraft.scriptUsd) || 0;
      scriptSha256 = cachedDraft.scriptSha256 || computeChaptersSha256(script.chapters);
      log(`命中已落盘 v3 草稿（${path.basename(draftFile)}），跳过重复取材与写稿`);
      if (args.dryRun) {
        log(`--dry-run：草稿已就绪（${draftFile}，scriptSha256=${scriptSha256.slice(0, 12)}）`);
        return;
      }
    } else if (isManualScript) {
      // 手工核过稿件路径：跳过消化与模型写稿；仍重取钉住来源逐条核对原句、跑 normalize + lint + 安全网 + 接下期预告
      currentStage = '1/6 取材（钉住来源）';
      log('步骤 1/6（手工稿）：重新获取钉住来源全文用于原句比对');
      const papers = await gatherTopicPapers(topic, { workDir, onProgress: log });
      const sourceRecords = buildSourceRecords({ papers });
      mergedSources = mapSourceRecordsToPublic(sourceRecords);

      currentStage = '2/6 原句比对';
      log('步骤 2/6（手工稿）：逐条核对 brief 里的全部原句');
      const rawBrief = JSON.parse(fs.readFileSync(path.resolve(args.briefPath), 'utf8'));
      const rawScript = JSON.parse(fs.readFileSync(path.resolve(args.scriptPath), 'utf8'));
      const rawFactCount = Array.isArray(rawBrief.facts) ? rawBrief.facts.length : 0;
      const rawQuoteCount = Array.isArray(rawBrief.quotes) ? rawBrief.quotes.length : 0;

      const verified = verifyDigestFacts(rawBrief, sourceRecords, { onProgress: log });
      const matchedTotal = verified.brief.facts.length + verified.brief.quotes.length;
      const expectedTotal = rawFactCount + rawQuoteCount;
      log(`原句比对结果：facts ${verified.brief.facts.length}/${rawFactCount}，quotes ${verified.brief.quotes.length}/${rawQuoteCount}（合计 ${matchedTotal}/${expectedTotal}）`);
      if (verified.droppedFacts.length > 0 || verified.droppedQuotes.length > 0) {
        for (const d of verified.droppedFacts) {
          log(`  [未命中 fact] ${d.id || '-'} (${d.reason}): ${d.quote}`);
        }
        for (const d of verified.droppedQuotes) {
          log(`  [未命中 quote] ${d.id || '-'} (${d.reason}): ${d.quote}`);
        }
        throw Object.assign(
          new Error(`手工底稿原句比对未全中（${matchedTotal}/${expectedTotal}，丢弃 ${verified.droppedFacts.length} 条事实 + ${verified.droppedQuotes.length} 条引文），已中止配音`),
          { code: 'PODCAST_QUOTE_MISMATCH', droppedFacts: verified.droppedFacts, droppedQuotes: verified.droppedQuotes },
        );
      }
      assertBriefUsable(verified.brief, { quoteMode: quoteVoice });
      const briefScan = scanBriefContent({ brief: verified.brief, dir: podcastsDir });
      if (!briefScan.passed) log(`底稿轻量安全网告警：${briefScan.summary}（仅告警不阻断）`);
      brief = verified.brief;

      currentStage = '3/6 标准化与文稿检查';
      log('步骤 3/6（手工稿）：文稿标准化与纯代码检查');
      script = normalizeScriptPayload(rawScript, {
        kind: 'knowledge',
        injectedSources: mergedSources,
        formatVersion: 3,
      });
      const lint = lintScript(script, brief, {
        quoteMode: quoteVoice,
        hasPrevCarry: false,
        domain,
        profileTerms: profile.profileTerms,
        extraBans,
      });
      log(`文稿检查：ok=${lint.ok}，错误=${lint.errors.length}，警告=${lint.warnings.length}，统计=${JSON.stringify(lint.stats)}`);
      if (!lint.ok) {
        for (const e of lint.errors) log(`  [lint error] ${e}`);
        throw Object.assign(
          new Error(`手工稿未通过文稿检查（${lint.errors.length} 处错误）：${lint.errors.slice(0, 3).join('；')}`),
          { code: 'PODCAST_QUALITY_FAILED', lint },
        );
      }

      currentStage = '4/6 接下期预告与哈希';
      const nextTopic = queue.nextAfter(topic.id);
      if (nextTopic?.hook) {
        script = appendNextHook(script, nextTopic.hook);
        log(`片尾已接下期预告（来自 ${nextTopic.id}）：${nextTopic.hook}`);
      } else {
        log('下一期无 hook，片尾不追加预告');
      }
      script.sources = mergedSources;
      scriptSha256 = computeChaptersSha256(script.chapters);

      if (args.dryRun) {
        writeDraft(draftFile, {
          episodeId,
          topicId: topic.id,
          domain,
          script,
          brief,
          sources: mergedSources,
          scriptSha256,
          lint,
          quoteVerify: { factsMatched: verified.brief.facts.length, factsTotal: rawFactCount, quotesMatched: verified.brief.quotes.length, quotesTotal: rawQuoteCount },
          researchUsd: 0,
          scriptUsd: 0,
          savedAt: new Date().toISOString(),
        });
        log(`--dry-run 完成：53/全量原句核验（${matchedTotal}/${expectedTotal}）与文稿检查（0 错误）均通过，草稿已写 ${draftFile}，未配音、未入库`);
        return;
      }
    } else {
      // 标准 v3 自动化 6 步流程
      currentStage = '1/6 取材';
      log('步骤 1/6：获取钉住来源或免费学术库论文并抽取全文');
      const papers = await gatherTopicPapers(topic, { workDir, onProgress: log });
      const fullCount = papers.filter((p) => p.readScope === 'fulltext').length;
      const usableAbstracts = papers.filter((p) => p.readScope === 'abstract_only').length;
      let drReport = '';

      // topic.pinnedOnly === true 时不触发 Deep Research
      const needsSupplement = !topic.pinnedOnly && (
        args.research === 'force'
        || (args.research === 'auto' && (papers.length < 2 || (fullCount === 0 && usableAbstracts < 2)))
      );
      if (needsSupplement) {
        log('学术库全文偏少，启动 Deep Research 学术背景补充（仅限论文、教科书与权威综述）…');
        try {
          const supplement = await runDeepResearch({
            apiKey,
            prompt: buildAcademicSupplementPrompt(topic),
            budget,
            maxRetries: 1,
            onProgress: log,
          });
          researchUsd = supplement.cost.usd;
          drReport = supplement.report;
          log(`Deep Research 补充完成：${drReport.length} 字，花费 $${researchUsd.toFixed(4)}`);
        } catch (err) {
          if (papers.length > 0) {
            log(`Deep Research 补充跳过（${err.message}），继续使用已获取的 ${papers.length} 份材料`);
          } else {
            throw err;
          }
        }
      }

      const sourceRecords = buildSourceRecords({ papers, deepResearchReport: drReport });
      mergedSources = mapSourceRecordsToPublic(sourceRecords);
      const sourceText = formatSourceRecordsForPrompt(sourceRecords);
      if (!sourceText.trim()) throw new Error('未能获取到该题目的任何公开论文或背景史料');

      currentStage = '2/6 消化与原句比对';
      log('步骤 2/6：消化原文产出底稿 → 程序逐条比对原句 → 检查底稿厚度与安全网');
      const digestRes = await generateDigest({
        apiKey,
        domain,
        topicTitle: topic.title,
        mechanism: topic.mechanism || topic.why || '',
        form: topic.form || 'question',
        sourceText,
        episodeId,
        budget,
      });
      scriptUsd = Math.round((scriptUsd + digestRes.cost.usd) * 10000) / 10000;
      const verified = verifyDigestFacts(digestRes.rawBrief, sourceRecords, { onProgress: log });
      log(`消化完成（$${digestRes.cost.usd.toFixed(4)}）：事实保留 ${verified.brief.facts.length}（丢弃 ${verified.droppedFacts.length}），引文保留 ${verified.brief.quotes.length}（丢弃 ${verified.droppedQuotes.length}），比方 ${verified.brief.sourceMetaphors.length}，边界 ${verified.brief.limits.length}`);
      assertBriefUsable(verified.brief, { quoteMode: quoteVoice });
      const briefScan = scanBriefContent({ brief: verified.brief, dir: podcastsDir });
      if (!briefScan.passed) log(`底稿轻量安全网告警：${briefScan.summary}（仅告警不阻断）`);
      brief = verified.brief;

      currentStage = '3/6 写稿与质量闸门';
      log('步骤 3/6：按底稿写稿 → 纯代码文稿检查 → 低温度事实复核');
      const prevCarry = store.latestCarry(domain, today);
      const gateRes = await runQualityGate({
        apiKey,
        brief,
        listenerBlock: profile.listenerBlock,
        lintOpts: {
          quoteMode: quoteVoice,
          hasPrevCarry: Boolean(prevCarry),
          domain,
          profileTerms: profile.profileTerms,
          extraBans,
        },
        episodeId,
        budget,
        onProgress: log,
        writeFn: ({ feedback, previousScript = null, mode = 'draft' }) => generateScript({
          apiKey,
          brief,
          listenerBlock: profile.listenerBlock,
          form: brief.form || topic.form || 'question',
          domain,
          topicTitle: topic.title,
          prevCarry,
          callbacks: topic.callbacks || [],
          quoteMode: quoteVoice,
          formatVersion: 3,
          factCheckFeedback: feedback,
          previousScript,
          editMode: mode,
          injectedSources: mergedSources,
          episodeId,
          budget,
        }),
      });
      scriptUsd = Math.round((scriptUsd + gateRes.cost.totalUsd) * 10000) / 10000;
      script = gateRes.script;
      if (gateRes.lint?.downgradedErrors?.length) {
        log(`文稿检查降级告警（共 ${gateRes.lint.downgradedErrors.length} 条）：${gateRes.lint.downgradedErrors.join('；')}`);
      }
      log(`写稿与质量闸门通过（写稿 ${gateRes.attempts} 次，花费 $${gateRes.cost.totalUsd.toFixed(4)}）：《${script.title}》，${JSON.stringify(gateRes.lint.stats)}`);

      currentStage = '4/6 朗读断句、接下期预告与落草稿';
      if (!args.noProsody) {
        try {
          const prosodyRes = await annotateScriptProsody({
            apiKey,
            chapters: script.chapters,
            budget,
            onProgress: log,
          });
          script = { ...script, chapters: prosodyRes.chapters };
          scriptUsd = Math.round((scriptUsd + (Number(prosodyRes.cost?.usd) || 0)) * 10000) / 10000;
        } catch (err) {
          log(`朗读断句模型调用失败，回退确定性意群规则（不阻断出片）：${redactKey(err.message, apiKey)}`);
        }
      }
      const nextTopic = queue.nextAfter(topic.id);
      if (nextTopic?.hook) {
        script = appendNextHook(script, nextTopic.hook);
        log(`片尾已接下期预告（来自 ${nextTopic.id}）：${nextTopic.hook}`);
      }
      script.sources = mergedSources;
      scriptSha256 = computeChaptersSha256(script.chapters);

      writeDraft(draftFile, {
        episodeId,
        topicId: topic.id,
        domain,
        script,
        brief,
        sources: mergedSources,
        scriptSha256,
        lint: gateRes.lint,
        factCheck: gateRes.factCheck,
        researchUsd,
        scriptUsd,
        savedAt: new Date().toISOString(),
      });

      if (args.dryRun) {
        log(`--dry-run 完成：草稿已写入 ${draftFile}（总花费 $${(researchUsd + scriptUsd).toFixed(4)}），未配音、未入库`);
        return;
      }
    }

    currentStage = '5/6 配音';
    log(`步骤 5/6：语音合成与真实章节时间戳回填（quoteVoice=${quoteVoice}）`);
    const finalAudioTmp = path.join(workDir, `episode.${String(process.env.PODCAST_AUDIO_FORMAT || 'm4a').toLowerCase() === 'mp3' ? 'mp3' : 'm4a'}`);
    const ttsRes = await synthesizeEpisodeAudio({
      chapters: script.chapters,
      outputPath: finalAudioTmp,
      workDir: path.join(workDir, 'segs'),
      dataDir,
      formatVersion: 3,
      quoteVoice,
      ttsMode: args.tts,
      enforceLocal5090,
      soundDesign: soundDesignEnabled,
      soundLibDir: args.soundLibDir,
      domain,
      form: brief?.form || script.form || topic.form || 'question',
      exportCompareDir: args.exportCompareDir,
      voiceConfig: profile.voices,
      geminiApiKey: apiKey,
      budget,
      onProgress: log,
    });
    if (ttsRes.scriptSha256 !== scriptSha256) {
      throw Object.assign(
        new Error(`配音前后台词哈希不一致（预期 ${scriptSha256.slice(0, 12)}，实际 ${ttsRes.scriptSha256.slice(0, 12)}），已中止入库`),
        { code: 'PODCAST_SCRIPT_HASH_MISMATCH' },
      );
    }
    ttsUsd = ttsRes.ttsUsd;
    recordTtsFallbackAlert(episodeId, ttsRes);
    log(`配音完成：路线=${ttsRes.ttsProvider}，音色=${ttsRes.voices.join('+')}，总时长=${ttsRes.durationSec} 秒，花费 $${ttsUsd.toFixed(4)}`);

    currentStage = '6/6 安全网与入库';
    log('步骤 6/6：安全网检查 → 旧版留档 → 原子入库（含 brief.json / script.json）→ 清旧进度 → 更新课程表与费用日志');
    const existingPrev = store.get(episodeId);
    const nowIso = new Date().toISOString();
    const totalUsd = Math.round((researchUsd + scriptUsd + ttsUsd) * 10000) / 10000;
    const effectiveForm = brief?.form || script.form || topic.form || 'question';
    const carry = script.carry || brief?.carry || {};

    const displayTitle = args.titlePrefix
      ? `${args.titlePrefix}${script.title}`.slice(0, 80)
      : script.title;
    const episodePayload = {
      id: episodeId,
      date: existingPrev?.date || today,
      kind,
      formatVersion: 3,
      form: effectiveForm,
      quoteVoice,
      domain,
      topicId: topic.id,
      title: displayTitle,
      summary: script.summary,
      publicPublish: resolvePublicPublishFlag({
        privateOnly: args.privateOnly,
        allowCloudTtsDemo: args.allowCloudTtsDemo,
        isRevoice: false,
      }),
      durationSec: ttsRes.durationSec,
      ttsProvider: ttsRes.ttsProvider,
      voices: ttsRes.voices,
      chapters: ttsRes.chapters,
      glossary: script.glossary,
      sources: mergedSources,
      carry,
      scriptSha256,
      ...(ttsRes.soundDesign ? { soundDesign: ttsRes.soundDesign } : {}),
      cost: {
        currency: 'USD',
        totalUsd,
        breakdown: { researchUsd, scriptUsd, ttsUsd },
      },
      createdAt: nowIso,
      ...(existingPrev ? { revoicedAt: nowIso } : {}),
    };
    const fullScriptPayload = {
      id: episodeId,
      formatVersion: 3,
      form: effectiveForm,
      title: displayTitle,
      domain,
      chapters: attachTurnTimings(script.chapters, ttsRes.turnTimings).map((ch, idx) => ({
        title: ttsRes.chapters[idx]?.title || ch.title,
        startSec: ttsRes.chapters[idx]?.startSec ?? ch.approxStartSec ?? 0,
        summary: ch.summary || '',
        turns: ch.turns,
      })),
      glossary: script.glossary,
      sources: mergedSources,
      carry,
      scriptSha256,
      ...(ttsRes.soundDesign ? { soundDesign: ttsRes.soundDesign } : {}),
      generatedAt: nowIso,
      ...(existingPrev ? { revoicedAt: nowIso } : {}),
    };

    const contentScan = applyPrePublishContentCheck({
      episode: episodePayload,
      script: fullScriptPayload,
      podcastsDir,
    });
    if (episodePayload.publicPublish === false) {
      log(args.allowCloudTtsDemo
        ? '已启用 --allow-cloud-tts-demo：强制私有（publicPublish=false），不对公用版暴露且不改课程表'
        : '已启用 --private：本期仅个人版可见，不对公用版暴露');
    }
    if (existingPrev) {
      archiveExistingEpisodeDir(podcastsDir, episodeId, 'pre-rewrite');
    }

    const saved = store.saveEpisode(episodePayload, finalAudioTmp, {
      script: fullScriptPayload,
      brief,
      strictKnowledge: true,
    });
    if (existingPrev) store.resetProgressForUpdate(saved.id, saved.revoicedAt);
    fs.rmSync(draftFile, { force: true });
    if (!args.noMarkTopic && !args.privateOnly && !args.allowCloudTtsDemo) {
      queue.markStatus(topic.id, 'done', { episodeId: saved.id });
    } else {
      log(`已跳过课程表状态改写（保留 ${topic.id} 原状态不变）`);
    }
    const costLine = budget.appendCostLog({
      episodeId: saved.id,
      kind,
      status: contentScan.passed ? 'ok' : 'warn_safety_net',
      title: saved.title,
      ttsProvider: saved.ttsProvider,
      durationSec: saved.durationSec,
      breakdown: { researchUsd, scriptUsd, ttsUsd },
      totalUsd,
    });
    log(`已入库：${path.join(podcastsDir, saved.id)}（formatVersion=3，publicPublish=${saved.publicPublish === true}，含 ${saved.audioFile || 'audio.m4a'} / episode.json / script.json / brief.json）`);
    log(`费用日志：${costLine}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    releaseLock();
  }
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    let rawKey = '';
    try { rawKey = readGeminiApiKey(); } catch { /* ignore */ }
    const msg = redactKey(error?.message || String(error), rawKey);
    console.error(`[podcast error] [${currentStage}] ${msg}`);
    // 任何生成或配音失败都在巡检日志写一行「问题」，主题用「听讲生成」并带失败所在步骤
    try {
      const alert = appendMorningAlert({ status: '问题', topic: '听讲生成', message: `[${currentStage}] ${msg}` });
      console.error(`[podcast alert] ${alert.file}: ${alert.line}`);
    } catch (alertErr) {
      console.error(`[podcast alert-error] ${alertErr?.message || alertErr}`);
    }
    process.exit(1);
  });
}
