#!/usr/bin/env node
// 每周听讲生成命令（学知识 · 论文精读版；只个人版；只喂公开学术与公开资料）。
// 用法：
//   按课程表生成下一期（周四/周六定时）：node scripts/generate-podcast.mjs --next [--domain AI|心理|管理|金融]
//   生成课程表指定一题：                node scripts/generate-podcast.mjs --topic-id <id>
//   手动转公开材料（需放 podcasts/inbox/ 或给公开网址）：
//                                       node scripts/generate-podcast.mjs --input <inbox文件|https://...> [--title "..."]
// 可选参数：
//   --tts auto|pc5090|gemini    配音路由（默认 auto：给 DJ 让路，先 5090 最多等 30 分钟，不行退到 gemini-3.8-flash-tts）
//   --with-research             强制启用 Deep Research 学术补充（仍受每周最多 2 次上限限制）
//   --no-research               禁止自动触发 Deep Research 补充
//   --no-cache                  忽略上次写稿缓存草稿，强制重新写稿
//   --data-dir <dir>            Claudio 数据目录（默认读 CLAUDIO_DATA_DIR 或仓库根）
//   --id <slug>                 指定期数 id
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../server/config.js';
import { createPodcastStore } from '../server/podcasts.js';
import { beijingDateStr, createBudgetGuard } from '../server/podcast-budget.js';
import {
  buildAcademicSupplementPrompt,
  generateScript,
  readGeminiApiKey,
  runDeepResearch,
} from '../server/podcast-gemini.js';
import { loadPublicInput } from '../server/podcast-input.js';
import { formatAuthorsShort, formatPapersForPrompt, gatherTopicPapers } from '../server/podcast-papers.js';
import { createTopicQueue, generateInitialCurriculum, loadPodcastProfile } from '../server/podcast-topics.js';
import { synthesizeEpisodeAudio } from '../server/podcast-tts.js';

function parseArgs(argv) {
  const args = {
    next: false,
    topicId: '',
    domain: '',
    input: '',
    title: '',
    tts: 'auto',
    research: 'auto', // 'auto' | 'force' | 'off'
    noCache: false,
    dataDir: '',
    id: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--next' || a === '--weekly') args.next = true;
    else if (a === '--topic-id' && argv[i + 1]) args.topicId = argv[++i];
    else if (a === '--domain' && argv[i + 1]) args.domain = argv[++i];
    else if (a === '--input' && argv[i + 1]) args.input = argv[++i];
    else if (a === '--title' && argv[i + 1]) args.title = argv[++i];
    else if (a === '--tts' && argv[i + 1]) args.tts = argv[++i];
    else if (a === '--with-research') args.research = 'force';
    else if (a === '--no-research') args.research = 'off';
    else if (a === '--no-cache') args.noCache = true;
    else if (a === '--data-dir' && argv[i + 1]) args.dataDir = argv[++i];
    else if (a === '--id' && argv[i + 1]) args.id = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log([
        '用法：',
        '  node scripts/generate-podcast.mjs --next [--domain AI|心理|管理|金融] [--tts auto|pc5090|gemini] [--data-dir <dir>]',
        '  node scripts/generate-podcast.mjs --topic-id <id> [--tts auto|pc5090|gemini] [--no-cache]',
        '  node scripts/generate-podcast.mjs --input <podcasts/inbox/内文件|https://...> [--title "..."] [--tts auto|pc5090|gemini]',
      ].join('\n'));
      process.exit(0);
    }
  }
  return args;
}

function log(msg) {
  console.log(`[podcast ${new Date().toISOString()}] ${msg}`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 进程级防重叠锁（与 cron 的 flock 互为双保险，手动和定时同时触发也不会并发打架）。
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
      // 陈旧死锁文件清理后重试一次
      fs.rmSync(lockFile, { force: true });
    }
  }
  throw new Error(`无法获取听讲运行锁：${lockFile}`);
}

function readDraft(draftFile) {
  try {
    const raw = JSON.parse(fs.readFileSync(draftFile, 'utf8'));
    if (raw?.script?.chapters?.length && raw?.script?.title) return raw;
  } catch { /* ignore */ }
  return null;
}

function writeDraft(draftFile, payload) {
  fs.mkdirSync(path.dirname(draftFile), { recursive: true });
  const tmp = `${draftFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, draftFile);
}

async function main() {
  if (process.env.CLAUDIO_MODE === 'public') {
    throw new Error('公用版不允许运行听讲生成');
  }
  const args = parseArgs(process.argv.slice(2));
  if (!args.next && !args.topicId && !args.input) {
    throw new Error('请指定 --next（按课程表出下一期）、--topic-id <id> 或 --input <公开收件目录文件/公开网址>');
  }
  if (!['auto', 'pc5090', 'gemini'].includes(args.tts)) {
    throw new Error(`不支持的 --tts 值：${args.tts}`);
  }

  const dataDir = args.dataDir ? path.resolve(args.dataDir) : config.paths.dataRoot;
  const podcastsDir = path.join(dataDir, 'podcasts');
  const releaseLock = acquireRunLock(path.join(podcastsDir, '.generate.lock'));

  const store = createPodcastStore({ dir: podcastsDir });
  const queue = createTopicQueue({ dir: podcastsDir });
  const profile = loadPodcastProfile({ dir: podcastsDir });
  const budget = createBudgetGuard({ dir: podcastsDir });
  const apiKey = readGeminiApiKey();

  const today = beijingDateStr();
  const isManual = Boolean(args.input);
  const kind = isManual ? 'manual' : 'knowledge';

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-podcast-'));
  let researchUsd = 0;
  let scriptUsd = 0;
  let ttsUsd = 0;

  try {
    let topic = null;
    let domain = args.domain || '';

    if (!isManual) {
      if (!queue.list().length) {
        log('课程表为空，先用 gemini-4 起草首版 24 题课程表（AI / 心理 / 管理 / 金融 各 6 题）…');
        const initRes = await generateInitialCurriculum({ apiKey, dir: podcastsDir, profile, budget });
        queue.save(initRes.topics);
        scriptUsd = Math.round((scriptUsd + initRes.cost.usd) * 10000) / 10000;
        log(`课程表已生成：24 题，花费 $${initRes.cost.usd.toFixed(4)}`);
      }
      topic = args.topicId ? queue.findById(args.topicId) : queue.peekNext({ domain: args.domain });
      if (!topic) throw new Error(args.topicId ? `课程表里找不到题目：${args.topicId}` : '课程表里没有待讲的题目了，请用 podcast-topics.mjs add 加题');
      domain = topic.domain;
      log(`本期选题：[${topic.domain}] (${topic.id}) ${topic.title}`);
    }

    const episodeId = args.id || (topic
      ? `${today}-${topic.id}`
      : `${today}-manual-${Date.now().toString(36).slice(-5)}`);
    // 草稿按题目 id 命名（不绑日期），周四夜里 TTS 失败、周六夜里重跑也能复用草稿不重复付写稿费
    const draftFile = path.join(podcastsDir, '.drafts', `${topic ? `topic-${topic.id}` : episodeId}.script.json`);

    let script = null;
    let mergedSources = [];
    const cachedDraft = !args.noCache && !isManual ? readDraft(draftFile) : null;

    if (cachedDraft) {
      script = cachedDraft.script;
      mergedSources = Array.isArray(cachedDraft.sources) ? cachedDraft.sources : [];
      researchUsd = Number(cachedDraft.researchUsd) || 0;
      scriptUsd = Number(cachedDraft.scriptUsd) || 0;
      log(`命中已落盘草稿（${path.basename(draftFile)}），跳过重复写稿，直接进入配音`);
    } else {
      let sourceText = '';
      let titleHint = args.title;
      let extraSources = [];

      if (!isManual) {
        log('步骤 1/4：从免费学术库检索论文并抽取合法开放获取全文');
        const papers = await gatherTopicPapers(topic, { workDir, onProgress: log });
        const fullCount = papers.filter((p) => p.readScope === 'fulltext').length;
        const thinAbstracts = papers.filter((p) => (p.abstract?.length || 0) >= 120).length;

        extraSources = papers
          .filter((p) => p.url || p.pdfUrl)
          .map((p) => ({
            title: p.title,
            authors: formatAuthorsShort(p.authors),
            ...(p.year > 1900 ? { year: p.year } : {}),
            url: p.url || p.pdfUrl,
            readScope: p.readScope,
          }));

        const parts = [];
        if (papers.length) parts.push(formatPapersForPrompt(papers));

        // Deep Research 仅在材料偏薄需要学术背景梳理、或手动指定 --with-research 时补充（仍受每周最多 2 次上限限制）
        const needsSupplement = args.research === 'force'
          || (args.research === 'auto' && (papers.length < 2 || (fullCount === 0 && thinAbstracts < 2)));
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
            parts.push(`=== Deep Research 学术背景补充 ===\n${supplement.report}`);
            log(`Deep Research 补充完成：${supplement.report.length} 字，花费 $${researchUsd.toFixed(4)}`);
          } catch (err) {
            if (papers.length > 0) {
              log(`Deep Research 补充跳过（${err.message}），继续使用已检索到的 ${papers.length} 篇论文`);
            } else {
              throw err;
            }
          }
        }
        sourceText = parts.join('\n\n');
        if (!sourceText.trim()) throw new Error('未能获取到该题目的任何公开论文或学术材料');
      } else {
        log(`步骤 1/4：读取公开输入（${args.input}）`);
        const loaded = await loadPublicInput(args.input, { inboxDir: path.join(podcastsDir, 'inbox') });
        sourceText = loaded.sourceText;
        if (!titleHint) titleHint = loaded.titleHint;
        extraSources = loaded.sources;
        log(`输入已读取：${sourceText.length} 字`);
      }

      log('步骤 2/4：改写两位主播中文对谈口播稿与结构化元数据');
      const practiceFocus = topic?.practiceFocus || profile.domainFocus?.[domain] || '';
      const scriptRes = await generateScript({
        apiKey,
        sourceText,
        kind,
        domain,
        topicTitle: topic?.title || '',
        whyUseful: topic?.why || '',
        practiceFocus,
        singleHost: false,
        titleHint,
        episodeId,
        budget,
      });
      scriptUsd = Math.round((scriptUsd + scriptRes.cost.usd) * 10000) / 10000;
      script = scriptRes.script;

      const byUrl = new Map();
      for (const s of [...extraSources, ...script.sources]) {
        const prev = byUrl.get(s.url);
        if (!prev) {
          const item = { ...s };
          byUrl.set(s.url, item);
          mergedSources.push(item);
        } else {
          if (!prev.authors && s.authors) prev.authors = s.authors;
          if (!prev.year && s.year) prev.year = s.year;
          if (!prev.readScope && s.readScope) prev.readScope = s.readScope;
        }
      }

      // 写稿成功后立即落草稿，避免后续 TTS 故障导致下次重跑重复付写稿费
      if (!isManual) {
        writeDraft(draftFile, {
          episodeId,
          topicId: topic?.id || '',
          domain,
          script,
          sources: mergedSources,
          researchUsd,
          scriptUsd,
          savedAt: new Date().toISOString(),
        });
      }

      const totalChars = script.chapters.reduce((acc, ch) => acc + ch.turns.reduce((a, t) => a + [...t.text].length, 0), 0);
      log(`写稿完成：《${script.title}》，${script.chapters.length} 章，约 ${totalChars} 字，${script.glossary.length} 张名词卡，${mergedSources.length} 条文献，花费 $${scriptRes.cost.usd.toFixed(4)}`);
    }

    log('步骤 3/4：语音合成与真实章节时间戳回填');
    const finalAudioTmp = path.join(workDir, 'episode.mp3');
    const ttsRes = await synthesizeEpisodeAudio({
      chapters: script.chapters,
      outputPath: finalAudioTmp,
      workDir: path.join(workDir, 'segs'),
      dataDir,
      ttsMode: args.tts,
      geminiApiKey: apiKey,
      budget,
      onProgress: log,
    });
    ttsUsd = ttsRes.ttsUsd;
    log(`配音完成：路线=${ttsRes.ttsProvider}，音色=${ttsRes.voices.join('+')}，总时长=${ttsRes.durationSec} 秒，花费 $${ttsUsd.toFixed(4)}`);

    log('步骤 4/4：入库（含完整台词 script.json）、更新课程表并记录费用日志');
    const totalUsd = Math.round((researchUsd + scriptUsd + ttsUsd) * 10000) / 10000;
    const episodePayload = {
      id: episodeId,
      date: today,
      kind,
      ...(domain ? { domain } : {}),
      ...(topic ? { topicId: topic.id } : {}),
      title: script.title,
      summary: script.summary,
      durationSec: ttsRes.durationSec,
      ttsProvider: ttsRes.ttsProvider,
      voices: ttsRes.voices,
      chapters: ttsRes.chapters,
      glossary: script.glossary,
      sources: mergedSources,
      cost: {
        currency: 'USD',
        totalUsd,
        breakdown: { researchUsd, scriptUsd, ttsUsd },
      },
      createdAt: new Date().toISOString(),
    };
    const fullScriptPayload = {
      id: episodeId,
      title: script.title,
      domain,
      chapters: script.chapters.map((ch, idx) => ({
        title: ttsRes.chapters[idx]?.title || ch.title,
        startSec: ttsRes.chapters[idx]?.startSec ?? ch.approxStartSec ?? 0,
        summary: ch.summary || '',
        turns: ch.turns,
      })),
      glossary: script.glossary,
      sources: mergedSources,
      generatedAt: episodePayload.createdAt,
    };

    const saved = store.saveEpisode(episodePayload, finalAudioTmp, {
      script: fullScriptPayload,
      strictKnowledge: !isManual,
    });
    fs.rmSync(draftFile, { force: true });
    if (topic) queue.markStatus(topic.id, 'done', { episodeId: saved.id });
    const costLine = budget.appendCostLog({
      episodeId: saved.id,
      kind,
      status: 'ok',
      title: saved.title,
      ttsProvider: saved.ttsProvider,
      durationSec: saved.durationSec,
      breakdown: { researchUsd, scriptUsd, ttsUsd },
      totalUsd,
    });
    log(`已入库：${path.join(podcastsDir, saved.id)}（含 audio.mp3 / episode.json / script.json）`);
    log(`费用日志：${costLine}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    releaseLock();
  }
}

main().catch((error) => {
  console.error(`[podcast error] ${error?.message || error}`);
  process.exit(1);
});
