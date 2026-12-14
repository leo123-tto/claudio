// 每周听讲测试：个人版入口与接口（含下期预告）、公用版完全隔离（404）、JSON 结构校验（含英文原名）、
// 课程表与外置个人画像、学术论文硬校验与冷门预印本过滤、预算文件锁与坏 JSON / DR 入账、
// 专用 key 不静默回退与脱敏、白名单 --input（含符号链接/DNS/重定向拦截）、DJ 让路与 5090 等待重试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import express from 'express';

import {
  createPodcastStore,
  extractEpisodeAnnotations,
  mountPodcastRoutes,
  toPublicEpisode,
  V3_GLOSSARY_MAX,
  V3_GLOSSARY_MIN,
  validateEpisode,
} from '../server/podcasts.js';
import {
  BUILTIN_CONTENT_RULES,
  loadContentBlocklist,
  scanBriefContent,
  scanPodcastContent,
  scanUpcomingTopic,
  summarizeContentHits,
} from '../server/podcast-content-guard.js';
import { createRemotePodcastClient, parseByteRange, startSlotServer } from '../server/ncm-shared.js';
import {
  appendMorningAlert,
  beijingWeekKey,
  CONSERVATIVE_DR_NO_USAGE_FLOOR_USD,
  CONSERVATIVE_DR_PRECHARGE_USD,
  createBudgetGuard,
  estimateCost,
  withFileLock,
} from '../server/podcast-budget.js';
import {
  assertBriefUsable,
  buildDigestPrompt,
  buildFactCheckPrompt,
  buildScriptPrompt,
  buildStoryScriptPrompt,
  buildTargetedScriptEditPrompt,
  extractCandidateText,
  factCheckScript,
  generateDigest,
  generateScript,
  normalizeScriptPayload,
  readGeminiApiKey,
  redactKey,
  runDeepResearch,
  runFactCheckGate,
  runQualityGate,
  verifyDigestFacts,
  verifyQuoteInSourceText,
} from '../server/podcast-gemini.js';
import {
  downgradeSoftLintErrors,
  formatLintFeedback,
  formatTargetedLintFeedback,
  isOnlySoftLintErrors,
  lintScript,
} from '../server/podcast-lint.js';
import {
  annotateScriptProsody,
  extractNumericTokens,
  prepareSpokenTextForDrama3,
  splitSpokenTextForDrama3,
  validateProsodyText,
} from '../server/podcast-prosody.js';
import {
  DEFAULT_MIX_PARAMS,
  exportBgmCompareClips,
  loadSoundLibrary,
  planEpisodeSoundDesign,
  renderSoundDesignMix,
} from '../server/podcast-sound.js';
import {
  assertPublicFilePath,
  assertPublicUrl,
  assertPublicUrlResolved,
  fetchPublicUrl,
  htmlToText,
} from '../server/podcast-input.js';
import {
  buildSourceRecords,
  fetchPinnedSources,
  formatSourceRecordsForPrompt,
  gatherTopicPapers,
  inferFallbackReadScope,
  isStronglyOnTopic,
  mergePaperCandidates,
  parseArxivAtom,
  reconstructOpenAlexAbstract,
  selectCorePapers,
} from '../server/podcast-papers.js';
import {
  appendNextHook,
  createTopicQueue,
  DEFAULT_AI_TOPICS,
  interleaveByDomain,
  loadPodcastProfile,
} from '../server/podcast-topics.js';
import {
  checkDjActivity,
  chunkTurnsForGemini,
  computeChaptersSha256,
  DEFAULT_PC5090_LEAD,
  DEFAULT_PC5090_QUOTE_TEMPERATURE,
  DEFAULT_PC5090_QUOTE_TOP_P,
  DEFAULT_PC5090_TEMPERATURE,
  DEFAULT_PC5090_TOP_P,
  findBinary,
  gapAfter,
  GAPS,
  normalizePc5090Text,
  parseGeminiVoiceSpec,
  resolvePc5090Lead,
  resolvePc5090Voices,
  resolveValidatedSpokenText,
  splitTextForPc5090,
  synthesizeEpisodeAudio,
  waitForPc5090,
  yieldToDjIfBusy,
} from '../server/podcast-tts.js';
import {
  applyPrePublishContentCheck,
  assertCloudDemoTargetSafe,
  parseArgs as parseGenerateArgs,
  resolvePublicPublishFlag,
  resolveRevoiceSoundDesign,
} from '../scripts/generate-podcast.mjs';
import { createPublicApp } from '../server/public/app.js';
import { createMemberStore, parseVaultKey } from '../server/public/members.js';
import {
  activeChapterIndex,
  formatClock,
  formatCnDate,
  formatDurationLabel,
  formatRemainingClock,
  formatRemainingMinutes,
  formatSourceCitationParts,
  mergeProgress,
} from '../web/podcasts.js';
import { computeScrubSpeed, computeScrubStep, snapToChapter } from '../web/scrubber.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-pod-'));

function makeSampleEpisode(overrides = {}) {
  const glossary = Array.from({ length: 12 }, (_, i) => ({
    term: `概念${i + 1}`,
    en: `Concept Term ${i + 1}`,
    definition: `这是第 ${i + 1} 个核心概念的一两句大白话解释。`,
  }));
  return {
    id: '2026-12-09-ai-01',
    date: '2026-12-09',
    kind: 'knowledge',
    domain: 'AI',
    title: '检索增强（RAG）为什么会答非所问：从召回到忠实度评测',
    summary: '本期精读 RAG 奠基论文与忠实度评测综述，讲清检索召回、上下文噪声和幻觉校验机制，帮助团队在实际落地中避开典型坑。',
    durationSec: 980,
    ttsProvider: 'pc5090',
    voices: ['claudio', 'host2'],
    chapters: [
      { title: '这个问题是什么', startSec: 0, summary: '为什么接了知识库还是会胡说' },
      { title: '核心概念与代表论文', startSec: 185, summary: '奠基论文与评测框架到底做了什么' },
      { title: '证据有多扎实', startSec: 460, summary: '实验边界与基准局限' },
      { title: '怎么用到工作与产品里', startSec: 710, summary: '知识库与评测落地建议' },
      { title: '留给你想的一个问题', startSec: 900, summary: '通勤路上值得回味的问题' },
    ],
    glossary,
    sources: [
      {
        title: 'Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks',
        authors: 'Patrick Lewis et al.',
        year: 2020,
        url: 'https://arxiv.org/abs/2005.11401',
        readScope: 'fulltext',
      },
      {
        title: 'RAGAS: Automated Evaluation of Retrieval Augmented Generation',
        authors: 'Shahul Es et al.',
        year: 2023,
        url: 'https://arxiv.org/abs/2309.15217',
        readScope: 'abstract_only',
      },
    ],
    ...overrides,
  };
}

test('JSON 结构校验：合法知识期通过，缺字段/超长提要/缺英文原名/乱序章节/非法链接/名词卡越界均拒绝', () => {
  const valid = makeSampleEpisode();
  assert.equal(validateEpisode(valid, { strictKnowledge: true }).ok, true);

  const longSummary = makeSampleEpisode({ summary: '字'.repeat(151) });
  const r1 = validateEpisode(longSummary, { strictKnowledge: true });
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some((e) => e.includes('150')));

  const missingEn = makeSampleEpisode({
    glossary: valid.glossary.map((g, i) => (i === 0 ? { term: g.term, definition: g.definition } : g)),
  });
  const rEn = validateEpisode(missingEn, { strictKnowledge: true });
  assert.equal(rEn.ok, false);
  assert.ok(rEn.errors.some((e) => e.includes('英文原名')));

  assert.equal(validateEpisode(makeSampleEpisode({ id: '../secret' })).ok, false);

  const badChapters = makeSampleEpisode({
    chapters: [{ title: '第一章', startSec: 120 }, { title: '第二章', startSec: 60 }],
  });
  const r3 = validateEpisode(badChapters);
  assert.equal(r3.ok, false);
  assert.ok(r3.errors.some((e) => e.includes('升序')));

  const badSource = makeSampleEpisode({
    sources: [{ title: '恶意链接', url: 'javascript:alert(1)' }],
  });
  assert.equal(validateEpisode(badSource).ok, false);

  const fewGlossary = makeSampleEpisode({ glossary: [{ term: 'RAG', en: 'Retrieval-Augmented Generation', definition: '检索增强生成' }] });
  assert.equal(validateEpisode(fewGlossary, { strictKnowledge: true }).ok, false);
  assert.equal(validateEpisode(fewGlossary, { strictKnowledge: false }).ok, true);

  const manyGlossary = makeSampleEpisode({
    glossary: Array.from({ length: 21 }, (_, i) => ({ term: `词${i}`, en: `Term ${i}`, definition: '解释' })),
  });
  assert.equal(validateEpisode(manyGlossary, { strictKnowledge: true }).ok, false);
});

test('个人版听讲接口：列表（带下两期预告）、详情、音频流、播放进度读写与 script.json 台词存盘', async () => {
  const dir = tmp();
  try {
    const store = createPodcastStore({ dir });
    store.topicQueue.add({ domain: '心理', title: '锚定效应与谈判策略', why: '看清报价怎么悄悄影响判断' });
    store.topicQueue.add({ domain: '管理', title: '内在激励与挤出效应', why: '给团队设计激励时避开越奖越没劲的坑' });
    store.topicQueue.add({ domain: '金融', title: '分散化与相关性崩塌', why: '理解资产配置在危机里为什么会同时跌' });

    const fakeMp3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00' + 'A'.repeat(1024));
    const fullScript = {
      id: '2026-12-09-ai-01',
      title: '测试台词',
      chapters: [{ title: '第一章', startSec: 0, turns: [{ speaker: 'A', text: '测试台词第一句。' }] }],
    };
    store.saveEpisode(makeSampleEpisode(), fakeMp3, { script: fullScript, strictKnowledge: true });

    // 验证完整台词 script.json 落盘可核对
    const scriptFile = path.join(dir, '2026-12-09-ai-01', 'script.json');
    assert.equal(fs.existsSync(scriptFile), true);
    const savedScript = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
    assert.equal(savedScript.chapters[0].turns[0].text, '测试台词第一句。');

    const app = express();
    app.use(express.json());
    assert.equal(mountPodcastRoutes(app, { store }), true);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      const listRes = await fetch(`${base}/api/podcasts`);
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.ok, true);
      assert.equal(listJson.episodes.length, 1);
      assert.equal(listJson.episodes[0].domain, 'AI');
      assert.equal(listJson.episodes[0].progress.finished, false);
      assert.equal(listJson.upcoming.length, 2);
      assert.equal(listJson.upcoming[0].domain, '心理');
      assert.equal(listJson.upcoming[1].domain, '管理');

      const detailRes = await fetch(`${base}/api/podcasts/2026-12-09-ai-01`);
      assert.equal(detailRes.status, 200);
      const detailJson = await detailRes.json();
      assert.equal(detailJson.episode.chapters.length, 5);
      assert.equal(detailJson.episode.glossary[0].en, 'Concept Term 1');
      assert.equal(detailJson.episode.sources[0].year, 2020);
      assert.equal(detailJson.episode.scriptFile, 'script.json');
      assert.equal(detailJson.episode.audioUrl, '/api/podcasts/2026-12-09-ai-01/audio');

      const audioRes = await fetch(`${base}/api/podcasts/2026-12-09-ai-01/audio`);
      assert.equal(audioRes.status, 200);
      assert.equal(Buffer.from(await audioRes.arrayBuffer()).length, fakeMp3.length);

      const progRes = await fetch(`${base}/api/podcasts/2026-12-09-ai-01/progress`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: 215.4, playbackRate: 1.25, finished: false }),
      });
      assert.equal(progRes.status, 200);
      const progJson = await progRes.json();
      assert.equal(progJson.progress.positionSec, 215.4);
      assert.equal(progJson.progress.playbackRate, 1.25);

      const afterRes = await (await fetch(`${base}/api/podcasts`)).json();
      assert.equal(afterRes.episodes[0].progress.positionSec, 215.4);
      assert.equal(afterRes.episodes[0].progress.playbackRate, 1.25);

      assert.equal((await fetch(`${base}/api/podcasts/missing-ep`)).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/..%2Fetc/audio`)).status, 404);
      assert.equal(listJson.audition, null);
      assert.equal((await fetch(`${base}/api/podcasts/audition/fish-01/audio`)).status, 404);

      // 临时试音包：数据目录存在 audition/audition.json 时暴露，删目录后自动消失
      const audDir = path.join(dir, 'audition');
      fs.mkdirSync(audDir, { recursive: true });
      const fakeAudMp3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00' + 'B'.repeat(512));
      fs.writeFileSync(path.join(audDir, 'fish-01.mp3'), fakeAudMp3);
      fs.writeFileSync(path.join(audDir, 'audition.json'), JSON.stringify({
        title: '第二主播男声试音',
        subtitle: '30 秒对谈样音',
        items: [
          {
            id: 'fish-01',
            name: '候选 1 · 温润播客',
            source: 'Fish Audio',
            voiceId: 'abc123',
            url: 'https://fish.audio/m/abc123',
            style: '温润从容',
            durationSec: 28,
            audioFile: 'fish-01.mp3',
          },
          {
            id: '../escape',
            name: '非法越权',
            audioFile: '../progress.json',
          },
        ],
      }));
      const withAud = await (await fetch(`${base}/api/podcasts`)).json();
      assert.equal(withAud.audition.items.length, 1);
      assert.equal(withAud.audition.items[0].audioUrl, '/api/podcasts/audition/fish-01/audio');
      const audAudioRes = await fetch(`${base}/api/podcasts/audition/fish-01/audio`);
      assert.equal(audAudioRes.status, 200);
      assert.equal(Buffer.from(await audAudioRes.arrayBuffer()).length, fakeAudMp3.length);
      assert.equal((await fetch(`${base}/api/podcasts/audition/..%2Fprogress/audio`)).status, 404);
      fs.rmSync(audDir, { recursive: true, force: true });
      const withoutAud = await (await fetch(`${base}/api/podcasts`)).json();
      assert.equal(withoutAud.audition, null);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('公用版完全隔离：/api/mode 不含 podcasts，所有 /api/podcasts 接口返回 404，mountPodcastRoutes 在公用模式下拒绝挂载', async () => {
  const dir = tmp();
  const prevMode = process.env.CLAUDIO_MODE;
  try {
    process.env.CLAUDIO_MODE = 'public';
    const dummyApp = express();
    assert.equal(mountPodcastRoutes(dummyApp, { store: createPodcastStore({ dir }) }), false);

    const members = createMemberStore({ dir: path.join(dir, 'members'), vaultKey: parseVaultKey('22'.repeat(32)) });
    const hub = { verify: async () => null, forget: () => {} };
    const ncm = { search: async () => [], resolve: async () => null };
    const brain = { chat: async () => ({ say: '', play: [] }) };
    const { app } = createPublicApp({
      hub,
      ncm,
      brain,
      members,
      webRoot: path.resolve(import.meta.dirname, '../web'),
      cookieSecure: false,
    });
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      const modeRes = await (await fetch(`${base}/api/mode`)).json();
      assert.equal(modeRes.mode, 'public');
      assert.equal(Boolean(modeRes.features?.podcasts), false);

      assert.equal((await fetch(`${base}/api/podcasts`)).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-09-ai-01`)).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-09-ai-01/audio`)).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/audition/fish-01/audio`)).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-09-ai-01/progress`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: 10 }),
      })).status, 404);
    } finally {
      server.close();
    }
  } finally {
    if (prevMode === undefined) delete process.env.CLAUDIO_MODE;
    else process.env.CLAUDIO_MODE = prevMode;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('个人版 /api/mode 返回 features.podcasts=true，且网页模板入口带 data-cap="podcasts" 默认隐藏', () => {
  const indexSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../server/index.js'), 'utf8');
  assert.match(indexSrc, /features:\s*\{[^}]*podcasts:\s*true/);
  assert.match(indexSrc, /mountPodcastRoutes\(/);

  const html = fs.readFileSync(path.resolve(import.meta.dirname, '../web/index.html'), 'utf8');
  assert.match(html, /class="top-tab hidden"[^>]*id="podcastBtn"[^>]*data-cap="podcasts"/);
});

test('个人场景不写进公开源码，改为从数据目录 profile.json 读取；课程表保持 AI 六步主线', () => {
  const topicsSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../server/podcast-topics.js'), 'utf8');
  assert.equal(/律所|诉讼律师|十年归档|Qwen4-35B-A3B/.test(topicsSrc), false);

  const dir = tmp();
  try {
    // 无 profile.json 时返回通用默认
    const def = loadPodcastProfile({ dir });
    assert.ok(def.audience.length > 0);
    assert.deepEqual(def.domainFocus, {});

    // 有 profile.json 时读取数据目录里的个人定制落点
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({
      audience: '定制听众画像',
      domainFocus: { AI: '定制落点：数据量、格式、显存、评估。' },
    }));
    const custom = loadPodcastProfile({ dir });
    assert.equal(custom.audience, '定制听众画像');
    assert.match(custom.domainFocus.AI, /数据量/);

    const q = createTopicQueue({ dir });
    const a1 = q.add({ domain: 'AI', title: 'RAG 评测' });
    const p1 = q.add({ domain: '心理', title: '前景理论' });
    const ins = q.add({ domain: '管理', title: '心理安全感', front: true });
    assert.equal(q.peekNext().id, ins.id);
    assert.equal(q.peekNext({ domain: 'AI' }).id, a1.id);
    assert.deepEqual(q.upcoming(2).map((x) => x.id), [ins.id, a1.id]);

    q.markStatus(ins.id, 'done', { episodeId: '2026-12-09-mgmt-01' });
    assert.deepEqual(q.upcoming(2).map((x) => x.id), [a1.id, p1.id]);

    const mixed = interleaveByDomain([
      { domain: 'AI', title: 'a1' }, { domain: 'AI', title: 'a2' },
      { domain: '心理', title: 'p1' }, { domain: '管理', title: 'm1' }, { domain: '金融', title: 'f1' },
    ]);
    assert.deepEqual(mixed.map((x) => x.domain), ['AI', '心理', '管理', '金融', 'AI']);

    assert.equal(DEFAULT_AI_TOPICS.length, 6);
    assert.match(DEFAULT_AI_TOPICS[0].title, /梯度下降.*反向传播/);
    assert.match(DEFAULT_AI_TOPICS[1].title, /Transformer/);
    assert.match(DEFAULT_AI_TOPICS[2].title, /SFT/);
    assert.match(DEFAULT_AI_TOPICS[3].title, /LoRA.*QLoRA/);
    assert.match(DEFAULT_AI_TOPICS[4].title, /RLHF.*DPO/);
    assert.match(DEFAULT_AI_TOPICS[5].title, /MoE.*RAG/);

    assert.match(buildScriptPrompt({ sourceText: 'x', domain: '心理', topicTitle: '说服' }), /复现失败/);
    assert.match(buildScriptPrompt({ sourceText: 'x', domain: '金融', topicTitle: '估值' }), /绝不给任何具体投资建议/);

    // v3 公开模板不传 listenerBlock 时不含个人职业/机构词，podcast-lint.js 亦不含
    const lintSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../server/podcast-lint.js'), 'utf8');
    assert.equal(/律师|诉讼|律所|庭审/.test(lintSrc), false);
    const digestPrompt = buildDigestPrompt({ domain: 'AI', topicTitle: '测试题目', mechanism: '测试机制', form: 'question', sourceText: 'sample text' });
    assert.equal(/律师|诉讼|律所|庭审/.test(digestPrompt), false);
    for (const d of ['AI', '心理', '管理', '金融']) {
      const storyPrompt = buildStoryScriptPrompt({ brief: { form: 'question', facts: [] }, domain: d });
      assert.equal(/律师|诉讼|律所|庭审/.test(storyPrompt), false, `buildStoryScriptPrompt(${d}) 不应含个人场景词`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('学术库选论文硬校验：锁定奠基论文、过滤低引冷门预印本与无关高引，未命中奠基论文时直接报错', () => {
  const abs = reconstructOpenAlexAbstract({ Retrieval: [0], augmented: [1], generation: [2] });
  assert.equal(abs, 'Retrieval augmented generation');

  const xml = `<feed><entry><id>http://arxiv.org/abs/2005.11401v4</id><title>Retrieval-Augmented Generation</title><summary>A seminal paper on RAG.</summary><published>2020-05-22T00:00:00Z</published><author><name>Patrick Lewis</name></author></entry></feed>`;
  const arxiv = parseArxivAtom(xml);
  assert.equal(arxiv.length, 1);
  assert.equal(arxiv[0].arxivId, '2005.11401');
  assert.equal(arxiv[0].pdfUrl, 'https://arxiv.org/pdf/2005.11401.pdf');

  const merged = mergePaperCandidates([
    [
      { title: 'Learning representations by back-propagating errors', authors: ['David E. Rumelhart', 'Geoffrey E. Hinton'], doi: '10.1/a', year: 1986, citations: 41000, abstract: '' },
      { title: 'Deep learning', authors: ['Yann LeCun', 'Yoshua Bengio', 'Geoffrey E. Hinton'], doi: '10.1/lecun', year: 2015, citations: 85000, abstract: 'deep learning backpropagation representation'.repeat(4) },
      { title: 'Learning representations by forward-propagating errors', authors: ['Single Author'], type: 'preprint', source: 'arxiv', doi: '10.1/niche', year: 2023, citations: 5, abstract: 'backpropagation forward error'.repeat(5), pdfUrl: 'https://arxiv.org/pdf/2308.09728.pdf' },
      { title: 'Stochastic Backpropagation and Approximate Inference in Deep Generative Models', authors: ['D. Rezende'], doi: '10.1/vae', year: 2014, citations: 5000, abstract: 'variational inference latent gaussian generative models stochastic backpropagation'.repeat(4), pdfUrl: 'https://arxiv.org/pdf/1401.4082.pdf' },
      { title: 'Recent Advances in Stochastic Gradient Descent in Deep Learning', authors: ['Y. Tian'], doi: '10.1/c', year: 2023, citations: 420, abstract: 'stochastic gradient descent optimization backpropagation deep learning'.repeat(5), pdfUrl: 'https://example.org/sgd.pdf' },
      { title: 'Diffusion Models: A Comprehensive Survey', doi: '10.1/off', year: 2023, citations: 9000, abstract: 'image generation denoising diffusion'.repeat(5), pdfUrl: 'https://example.org/off.pdf' },
    ],
  ]);
  const picked = selectCorePapers(merged, {
    query: 'backpropagation stochastic gradient descent optimization deep learning',
    seminalHint: 'Rumelhart Hinton Williams 1986 Learning representations by back-propagating errors; LeCun Bengio Hinton 2015 Deep learning',
    currentYear: 2026,
  });
  assert.equal(picked.length, 3);
  assert.equal(picked[0].title, 'Learning representations by back-propagating errors');
  assert.equal(picked[1].title, 'Deep learning');
  assert.equal(picked[2].title, 'Recent Advances in Stochastic Gradient Descent in Deep Learning');
  assert.ok(!picked.some((p) => p.title.includes('forward-propagating')));
  assert.ok(!picked.some((p) => p.title.includes('Deep Generative Models')));
  assert.ok(!picked.some((p) => p.title.includes('Diffusion')));
  assert.equal(isStronglyOnTopic({
    title: 'Stochastic Backpropagation and Approximate Inference in Deep Generative Models',
    abstract: 'variational latent generative models',
  }, { query: 'backpropagation stochastic gradient descent optimization' }), false);

  // 未命中任何 seminalHint 时抛出硬错误，不拿无关论文凑数
  assert.throws(() => selectCorePapers([
    { title: 'Unrelated TensorFlow Systems Paper', year: 2016, citations: 20000, abstract: 'distributed graph execution'.repeat(5) },
  ], {
    query: 'backpropagation gradient descent',
    seminalHint: 'Rumelhart Hinton 1986 Learning representations by back-propagating errors',
  }), { code: 'PODCAST_SEMINAL_MISS' });
});

test('费用护栏：专用 key 不静默回退与脱敏、坏 JSON 照实入账、DR 真实/无用量/超时入账、文件锁与死锁恢复', async () => {
  const dir = tmp();
  const prevKeyFile = process.env.GEMINI_API_KEY_FILE;
  const prevEnvKey = process.env.GEMINI_API_KEY;
  try {
    // 1. 专用 key 必须显式配置，不静默回退到环境变量或生图 key
    delete process.env.GEMINI_API_KEY_FILE;
    process.env.GEMINI_API_KEY = 'should-never-be-picked-silently';
    assert.throws(() => readGeminiApiKey(), /请显式配置 GEMINI_API_KEY_FILE/);
    assert.throws(() => readGeminiApiKey({ keyFile: path.join(dir, 'nonexistent.key') }), /不存在/);
    const dedicatedKey = path.join(dir, 'podcast.key');
    fs.writeFileSync(dedicatedKey, 'secret-podcast-key-123\n', { mode: 0o600 });
    assert.equal(readGeminiApiKey({ keyFile: dedicatedKey }), 'secret-podcast-key-123');
    assert.equal(redactKey('failed with secret-podcast-key-123 here', 'secret-podcast-key-123'), 'failed with [REDACTED] here');

    // 2. 坏 JSON 写稿响应：在 JSON.parse 之前就按真实 usageMetadata 入账并写失败费用日志
    const budget = createBudgetGuard({ dir, weeklyResearchLimit: 2, monthlyCapUsd: 20 });
    await assert.rejects(() => generateScript({
      apiKey: 'secret-podcast-key-123',
      sourceText: 'sample source',
      episodeId: 'ep-bad-json',
      budget,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{not valid json!!!' }] } }],
          usageMetadata: { promptTokenCount: 100_000, candidatesTokenCount: 10_000 },
        }),
      }),
    }), /已入账/);
    assert.equal(budget.snapshot().monthSpentUsd, 0.45);
    const logLines = fs.readFileSync(budget.costLogFile, 'utf8').trim().split('\n');
    assert.ok(logLines[0].includes('status=failed_parse') && logLines[0].includes('total=$0.4500'));

    // 3. Deep Research：完成但服务端无用量字段 → 按保守下限入账，不记 0
    const drDir1 = tmp();
    try {
      const b1 = createBudgetGuard({ dir: drDir1, weeklyResearchLimit: 2, monthlyCapUsd: 50 });
      const drOk = await runDeepResearch({
        apiKey: 'secret-key',
        prompt: 'test',
        budget: b1,
        pollMs: 1,
        fetchFn: async (_url, init) => {
          if (init.method === 'POST') return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'int-1', status: 'in_progress' }) };
          return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'int-1', status: 'completed', outputs: [{ text: '报告正文' }] }) };
        },
      });
      assert.ok(drOk.cost.usd >= CONSERVATIVE_DR_NO_USAGE_FLOOR_USD);
      assert.ok(b1.snapshot().monthSpentUsd >= CONSERVATIVE_DR_NO_USAGE_FLOOR_USD);
    } finally {
      fs.rmSync(drDir1, { recursive: true, force: true });
    }

    // 4. Deep Research：等待超时 → 保留保守预扣金额不归零
    const drDir2 = tmp();
    try {
      const b2 = createBudgetGuard({ dir: drDir2, weeklyResearchLimit: 2, monthlyCapUsd: 50 });
      await assert.rejects(() => runDeepResearch({
        apiKey: 'secret-key',
        prompt: 'test',
        budget: b2,
        pollMs: 5,
        maxWaitMs: 12,
        maxRetries: 0,
        fetchFn: async (_url, init) => {
          if (init.method === 'POST') return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'int-timeout', status: 'in_progress' }) };
          return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'int-timeout', status: 'in_progress' }) };
        },
      }), /等待超时/);
      assert.equal(b2.snapshot().monthSpentUsd, CONSERVATIVE_DR_PRECHARGE_USD);
    } finally {
      fs.rmSync(drDir2, { recursive: true, force: true });
    }

    // 5. 文件锁死锁自动恢复 + 周限与月限
    const lockDir = tmp();
    try {
      const staleLock = path.join(lockDir, 'budget.lock');
      fs.writeFileSync(staleLock, JSON.stringify({ pid: 99999999, at: 0 }));
      const got = withFileLock(staleLock, () => 'recovered');
      assert.equal(got, 'recovered');
      assert.equal(fs.existsSync(staleLock), false);

      const b3 = createBudgetGuard({ dir: lockDir, weeklyResearchLimit: 2, monthlyCapUsd: 10 });
      const wed = new Date('2026-12-09T09:00:00+08:00');
      const fri = new Date('2026-12-11T06:00:00+08:00');
      const nextMon = new Date('2026-12-14T06:00:00+08:00');
      assert.equal(beijingWeekKey(wed), beijingWeekKey(fri));
      assert.notEqual(beijingWeekKey(wed), beijingWeekKey(nextMon));
      b3.reserveResearchAttempt({ estimatedUsd: 1.0, now: wed });
      b3.reserveResearchAttempt({ estimatedUsd: 1.0, now: fri });
      assert.throws(() => b3.reserveResearchAttempt({ estimatedUsd: 1.0, now: fri }), { code: 'PODCAST_RESEARCH_WEEKLY_CAP' });
      assert.doesNotThrow(() => b3.assertDeepResearchAllowed(nextMon));
      b3.addSpend(8.5, nextMon);
      assert.throws(() => b3.assertMonthlyBudget(nextMon), { code: 'PODCAST_MONTHLY_CAP' });
      assert.throws(() => b3.assertDeepResearchAllowed(nextMon), { code: 'PODCAST_MONTHLY_CAP' });
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }

    // 6. 恢复旧断言：runDeepResearch 失败最多重试一次且不突破每周 2 次上限
    const retryDir = tmp();
    try {
      const b4 = createBudgetGuard({ dir: retryDir, weeklyResearchLimit: 2, monthlyCapUsd: 90 });
      let calls = 0;
      const fakeFetch = async () => {
        calls += 1;
        return { ok: false, status: 500, text: async () => 'upstream error' };
      };
      await assert.rejects(
        () => runDeepResearch({ apiKey: 'test-key', prompt: 'test', budget: b4, fetchFn: fakeFetch, maxRetries: 1, pollMs: 1 }),
        /Deep Research 发起失败/,
      );
      assert.equal(calls, 2);
      await assert.rejects(
        () => runDeepResearch({ apiKey: 'test-key', prompt: 'test', budget: b4, fetchFn: fakeFetch, maxRetries: 1, pollMs: 1 }),
        { code: 'PODCAST_RESEARCH_WEEKLY_CAP' },
      );
      assert.equal(calls, 2);
    } finally {
      fs.rmSync(retryDir, { recursive: true, force: true });
    }

    // 7. 跨进程并发抢锁测试：5 个独立子进程并发争抢每周 2 次 Deep Research 名额，必须恰好放行 2 次
    const concDir = tmp();
    try {
      const workerCode = `
        import { createBudgetGuard } from './server/podcast-budget.js';
        const b = createBudgetGuard({ dir: process.argv[1], weeklyResearchLimit: 2, monthlyCapUsd: 90 });
        try {
          b.reserveResearchAttempt({ estimatedUsd: 1.0, now: new Date('2026-12-09T10:00:00+08:00') });
          console.log('OK');
        } catch (e) {
          console.log(e.code || 'ERR');
        }
      `;
      const { spawn } = await import('node:child_process');
      const results = await Promise.all(Array.from({ length: 5 }, () => new Promise((resolve) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode, concDir], {
          cwd: path.resolve(import.meta.dirname, '..'),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.on('close', () => resolve(out.trim()));
      })));
      assert.equal(results.filter((r) => r === 'OK').length, 2);
      assert.equal(results.filter((r) => r === 'PODCAST_RESEARCH_WEEKLY_CAP').length, 3);
      const persisted = JSON.parse(fs.readFileSync(path.join(concDir, 'budget.json'), 'utf8'));
      const wk = beijingWeekKey(new Date('2026-12-09T10:00:00+08:00'));
      assert.equal(persisted.weeklyResearch[wk].length, 2);
    } finally {
      fs.rmSync(concDir, { recursive: true, force: true });
    }

    const c = estimateCost('gemini-4-neon', { promptTokenCount: 100_000, candidatesTokenCount: 10_000 });
    assert.equal(c.usd, 0.45);
  } finally {
    if (prevKeyFile === undefined) delete process.env.GEMINI_API_KEY_FILE;
    else process.env.GEMINI_API_KEY_FILE = prevKeyFile;
    if (prevEnvKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevEnvKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--input 严格白名单红线：拦案件目录与符号链接逃逸、拦 DNS 私网解析与重定向跳内网，放行收件目录公开文件', async () => {
  const dir = tmp();
  try {
    const inbox = path.join(dir, 'podcasts', 'inbox');
    const caseDir = path.join(dir, 'Documents', '某案件');
    fs.mkdirSync(inbox, { recursive: true });
    fs.mkdirSync(caseDir, { recursive: true });

    const casePdf = path.join(caseDir, '证据.pdf');
    fs.writeFileSync(casePdf, '机密案件证据');
    const pubMd = path.join(inbox, 'public-report.md');
    fs.writeFileSync(pubMd, '# 公开报告\n\n这是公开可分享的研究内容。');
    const escapeLink = path.join(inbox, 'innocent.md');
    fs.symlinkSync(casePdf, escapeLink);

    // 案件目录文件被拒
    assert.throws(() => assertPublicFilePath(casePdf, { inboxDir: inbox }), /红线拦截/);
    // 符号链接逃逸到收件目录外被拒
    assert.throws(() => assertPublicFilePath(escapeLink, { inboxDir: inbox }), /红线拦截/);
    // 专用收件目录内的真实公开文件放行
    assert.equal(assertPublicFilePath(pubMd, { inboxDir: inbox }), fs.realpathSync(pubMd));

    // URL 字面内网校验
    const lanIp = ['192', '168', '1', '10'].join('.');
    const cgnatIp = ['100', '87', '31', '125'].join('.');
    const tailnetUrl = `https://node.${['ts', 'net'].join('.')}/secret`;
    assert.throws(() => assertPublicUrl('http://localhost:8080'), /红线拦截/);
    assert.throws(() => assertPublicUrl(`http://${lanIp}/doc`), /红线拦截/);
    assert.throws(() => assertPublicUrl(`http://${cgnatIp}:8080/v1/health`), /红线拦截/);
    assert.throws(() => assertPublicUrl(tailnetUrl), /红线拦截/);

    // DNS 解析到私网 IP 被拒
    await assert.rejects(() => assertPublicUrlResolved('https://rebind.example.com/a', {
      lookupFn: async () => [{ address: lanIp, family: 4 }],
    }), /解析到私有\/内网 IP/);
    await assert.rejects(() => assertPublicUrlResolved('https://v6rebind.example.com/a', {
      lookupFn: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
    }), /解析到私有\/内网 IP/);

    // 公开网址 302 重定向到内网被拒
    await assert.rejects(() => fetchPublicUrl('https://public.example.com/start', {
      lookupFn: async (host) => (host === 'public.example.com' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]),
      fetchFn: async () => ({
        status: 302,
        ok: false,
        headers: { get: (k) => (k.toLowerCase() === 'location' ? `http://${lanIp}/internal` : null) },
      }),
    }), /红线拦截/);

    // 公开网址正常 302 跳到另一公开网址放行
    let hops = 0;
    const okFetch = await fetchPublicUrl('https://public.example.com/start', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (url) => {
        hops += 1;
        if (url.endsWith('/start')) {
          return { status: 302, ok: false, headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://public2.example.com/final' : null) } };
        }
        return { status: 200, ok: true, text: async () => '<html><body>ok</body></html>' };
      },
    });
    assert.equal(hops, 2);
    assert.equal(okFetch.finalUrl, 'https://public2.example.com/final');

    const parsed = htmlToText('<html><head><title>测试文章</title><script>bad()</script></head><body><h1>标题</h1><p>正文内容。</p></body></html>');
    assert.equal(parsed.title, '测试文章');
    assert.ok(parsed.text.includes('正文内容') && !parsed.text.includes('bad()'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('给 DJ 让路与 waitForPc5090 重试/超时：DJ 活跃时不抢 5090，空闲后拉起成功', async () => {
  const dir = tmp();
  try {
    fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
    const nowMs = 1_700_000_000_000;
    fs.writeFileSync(path.join(dir, 'cache', 'playback.json'), JSON.stringify({
      playing: true,
      deviceName: 'iPhone Safari',
      updatedAt: nowMs - 60_000, // 1 分钟前仍在播
    }));
    const active = await checkDjActivity({ dataDir: dir, statusUrl: '', now: () => nowMs });
    assert.equal(active.active, true);
    assert.match(active.reason, /DJ 正在播放/);

    // 超过 10 分钟前记录算过期不拦截
    const stale = await checkDjActivity({ dataDir: dir, statusUrl: '', now: () => nowMs + 12 * 60_000 });
    assert.equal(stale.active, false);

    // /api/status 报 tts.lane=busy 时同样让路
    const busyLane = await checkDjActivity({
      dataDir: dir,
      statusUrl: 'http://dj.local/api/status',
      now: () => nowMs + 12 * 60_000,
      fetchFn: async () => ({ ok: true, json: async () => ({ generating: false, tts: { lane: { state: 'busy' } } }) }),
    });
    assert.equal(busyLane.active, true);

    // waitForPc5090：DJ 持续活跃时不调 gpuctl，到期后返回 ready:false（触发退回 Gemini TTS）
    let gpuctlCalls = 0;
    let fakeNow = 0;
    const yielded = await waitForPc5090({
      cfg: { baseUrl: 'http://tts.test' },
      maxWaitMs: 120,
      pollMs: 50,
      djCheckFn: async () => ({ active: true, reason: 'DJ 正在播放' }),
      runGpuctlFn: async () => { gpuctlCalls += 1; },
      sleepFn: async (ms) => { fakeNow += ms; },
      now: () => fakeNow,
    });
    assert.equal(yielded.ready, false);
    assert.equal(gpuctlCalls, 0);
    assert.match(yielded.reason, /给 DJ 让路/);

    // waitForPc5090：DJ 空闲、5090 初次 down -> 调 gpuctl -> 变 up 返回 ready:true
    let laneCalls = 0;
    let fakeNow2 = 0;
    const woken = await waitForPc5090({
      cfg: { baseUrl: 'http://tts.test' },
      maxWaitMs: 60_000,
      pollMs: 1000,
      djCheckFn: async () => ({ active: false }),
      ensureTunnelFn: async () => {},
      laneStateFn: async () => { laneCalls += 1; return laneCalls >= 2 ? 'up' : 'down'; },
      runGpuctlFn: async () => { gpuctlCalls += 1; },
      sleepFn: async (ms) => { fakeNow2 += ms; },
      now: () => fakeNow2,
    });
    assert.equal(woken.ready, true);
    assert.equal(gpuctlCalls, 1);

    // 章内让路：DJ 中途活跃 2 次后空闲，yieldToDjIfBusy 等待 2 轮后放行
    let midChecks = 0;
    const midRes = await yieldToDjIfBusy({
      djCheckFn: async () => { midChecks += 1; return midChecks <= 2 ? { active: true, reason: 'DJ 中途开播' } : { active: false }; },
      maxChecks: 5,
      waitMs: 1,
      sleepFn: async () => {},
    });
    assert.equal(midRes.yielded, true);
    assert.equal(midRes.checks, 2);
    assert.equal(Boolean(midRes.stillBusy), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('音色严格白名单、文稿标准化、切块与播放器辅助函数', async () => {
  // 排除名单为空时直接拒绝运行
  await assert.rejects(() => resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: 'host_b',
    excludeVoices: [],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'host_b'] }) }),
  }), { code: 'PODCAST_EXCLUDE_LIST_EMPTY' });

  // 双人模式不给 voiceB 绝不自动从 5090 列表挑选
  await assert.rejects(() => resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: '',
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice', 'host_b'] }) }),
  }), { code: 'PODCAST_VOICE_MISSING' });

  // 显式 singleHost: true + 非空排除名单时通过；若 voiceA 不在列表里则抛错，绝不静默换用列表第一个
  const one = await resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: '',
    singleHost: true,
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice'] }) }),
  });
  assert.equal(one.singleHost, true);
  assert.deepEqual(one.voices, ['claudio']);

  await assert.rejects(() => resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    singleHost: true,
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['other_voice'] }) }),
  }), { code: 'PODCAST_VOICE_MISSING' });

  // /v1/references/list 不可用时绝不盲放行
  await assert.rejects(() => resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: 'gemini:Orus',
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: false, status: 503 }),
  }), { code: 'PODCAST_VOICE_MISSING' });

  // 双人 5090 白名单：显式配置两个合法音色时通过
  const explicitHost = await resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: 'host_c',
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice', 'host_b', 'host_c'] }) }),
  });
  assert.equal(explicitHost.singleHost, false);
  assert.deepEqual(explicitHost.voices, ['claudio', 'host_c']);

  // 显式指定了被排除音色时直接报错中止，绝不自动替换成列表里的其他音色
  await assert.rejects(() => resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: 'owner_voice',
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice', 'host_c'] }) }),
  }), { code: 'PODCAST_VOICE_EXCLUDED' });

  // 外置 profile.json 支持持久化音色配置（voiceA / voiceB / exclude）
  const profDir = tmp();
  try {
    fs.writeFileSync(path.join(profDir, 'profile.json'), JSON.stringify({
      audience: '测试听众',
      voices: { voiceA: 'claudio', voiceB: 'host_c', exclude: ['owner_voice'] },
    }));
    const loadedProf = loadPodcastProfile({ dir: profDir });
    assert.equal(loadedProf.voices.voiceA, 'claudio');
    assert.equal(loadedProf.voices.voiceB, 'host_c');
    assert.deepEqual(loadedProf.voices.exclude, ['owner_voice']);
  } finally {
    fs.rmSync(profDir, { recursive: true, force: true });
  }

  const chunks = chunkTurnsForGemini([
    { speaker: 'A', text: '甲'.repeat(400) },
    { speaker: 'B', text: '乙'.repeat(400) },
    { speaker: 'A', text: '丙'.repeat(200) },
  ], 700);
  assert.equal(chunks.length, 2);

  const normalized = normalizeScriptPayload({
    title: '测试知识期',
    summary: '摘'.repeat(160),
    chapters: [{ title: '第一章', approxStartSec: 0, turns: [{ speaker: 'A', text: '你好' }, { speaker: 'B', text: '欢迎' }] }],
    glossary: Array.from({ length: 10 }, (_, i) => ({ term: `词${i}`, en: `Term ${i}`, definition: '释义' })),
    sources: [{ title: '合法', authors: 'A. Author', year: 2024, url: 'https://example.com/a', readScope: 'fulltext' }, { title: '非法', url: 'javascript:void(0)' }],
  }, { kind: 'knowledge' });
  assert.ok([...normalized.summary].length <= 150);
  assert.equal(normalized.glossary[0].en, 'Term 0');
  assert.equal(normalized.sources.length, 1);
  assert.equal(normalized.sources[0].year, 2024);

  assert.equal(formatClock(0), '00:00');
  assert.equal(formatClock(125), '02:05');
  assert.equal(formatClock(3661), '1:01:01');
  assert.equal(formatDurationLabel(960), '16 分钟');
  assert.equal(activeChapterIndex([{ startSec: 0 }, { startSec: 120 }, { startSec: 300 }], 150), 1);

  // 重配后的音频链接带版本号避免客户端缓存旧音频
  const rvDir = tmp();
  try {
    const rvStore = createPodcastStore({ dir: rvDir });
    const fakeMp3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00' + 'C'.repeat(512));
    const savedRv = rvStore.saveEpisode(makeSampleEpisode({ revoicedAt: '2026-12-10T07:00:00.000Z' }), fakeMp3, { strictKnowledge: true });
    assert.equal(savedRv.audioUrl, '/api/podcasts/2026-12-09-ai-01/audio?v=2026-12-10T07%3A00%3A00.000Z');
  } finally {
    fs.rmSync(rvDir, { recursive: true, force: true });
  }
});

test('混合配音（5090 claudio + gemini:Orus）：解析、端到端 PCM 拼接与预算入账、失败严格不回退、巡检告警日志', async () => {
  // 1. parseGeminiVoiceSpec 解析
  assert.equal(parseGeminiVoiceSpec('gemini:Orus'), 'Orus');
  assert.equal(parseGeminiVoiceSpec('  GEMINI:Charon '), 'Charon');
  assert.equal(parseGeminiVoiceSpec('host_b'), '');
  assert.equal(parseGeminiVoiceSpec(''), '');

  // 2. resolvePc5090Voices 混合模式：锁死组合，voiceA 缺失或被排除时直接报错、绝不换用其他 5090 音色
  const hybrid = await resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: 'gemini:Orus',
    excludeVoices: ['owner_voice', 'host_old'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice', 'host_old'] }) }),
  });
  assert.equal(hybrid.hybrid, true);
  assert.equal(hybrid.singleHost, false);
  assert.equal(hybrid.voiceA, 'claudio');
  assert.equal(hybrid.voiceB, 'gemini:Orus');
  assert.equal(hybrid.geminiVoiceB, 'Orus');
  assert.deepEqual(hybrid.voices, ['claudio', 'gemini:Orus']);

  await assert.rejects(() => resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: 'gemini:Orus',
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['owner_voice', 'host_b'] }) }),
  }), { code: 'PODCAST_VOICE_MISSING' });

  await assert.rejects(() => resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'owner_voice',
    voiceB: 'gemini:Orus',
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice'] }) }),
  }), { code: 'PODCAST_VOICE_EXCLUDED' });

  // 3. 巡检失败告警日志：按北京时间写 HH:MM 听讲配音 问题 <原因> 且权限 0600
  const alertDir = path.join(tmp(), 'simo-morning');
  try {
    const fixedNow = new Date('2026-12-10T15:05:00.000Z'); // 北京时间 23:05
    const res = appendMorningAlert({
      message: 'Orus 合成失败\nHTTP 500\t重试耗尽',
      dir: alertDir,
      now: fixedNow,
    });
    assert.equal(path.basename(res.file), '2026-12-10.log');
    assert.equal(res.line, '23:05 听讲配音 问题 Orus 合成失败 HTTP 500 重试耗尽');
    assert.equal(fs.readFileSync(res.file, 'utf8'), `${res.line}\n`);
    assert.equal(fs.statSync(res.file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(path.dirname(alertDir), { recursive: true, force: true });
  }

  // 4. 端到端合成与严格不回退断言（需要本机 ffmpeg）
  const ffmpegBin = findBinary('ffmpeg', 'FFMPEG_BIN');
  assert.ok(ffmpegBin, '测试环境应有 ffmpeg');
  const dir = tmp();
  const prevVoiceA = process.env.PODCAST_VOICE_A;
  const prevVoiceB = process.env.PODCAST_VOICE_B;
  const prevExcl = process.env.PODCAST_EXCLUDE_VOICES;
  delete process.env.PODCAST_VOICE_A;
  delete process.env.PODCAST_VOICE_B;
  delete process.env.PODCAST_EXCLUDE_VOICES;
  try {
    // 构造真实可解码的 0.5 秒 MP3（模拟 5090 Speaker A）和 0.5 秒 24kHz s16le 无头原始 PCM（模拟 Gemini Orus Speaker B）
    const { execFileSync } = await import('node:child_process');
    const sampleMp3Path = path.join(dir, 'sample-a.mp3');
    execFileSync(ffmpegBin, [
      '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6',
      '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k',
      sampleMp3Path,
    ]);
    const sampleMp3Buf = fs.readFileSync(sampleMp3Path);
    const samplePcmBuf = Buffer.alloc(24000 * 2 * 0.6); // 0.6s 24kHz 16-bit mono PCM (no RIFF header)
    for (let i = 0; i < samplePcmBuf.length / 2; i += 1) {
      samplePcmBuf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / 24000) * 6000), i * 2);
    }

    const chapters = [
      {
        title: '第一章 测试',
        turns: [
          { speaker: 'A', text: '第一主播开场。' },
          { speaker: 'B', text: '第二主播接话。' },
        ],
      },
      {
        title: '第二章 展开',
        turns: [
          { speaker: 'A', text: '继续追问。' },
          { speaker: 'B', text: '拆解机制。' },
        ],
      },
    ];

    const budget = createBudgetGuard({ dir, monthlyCapUsd: 90 });
    const pcCalls = [];
    const gemCalls = [];
    const outPath = path.join(dir, 'ep-hybrid.mp3');

    const res = await synthesizeEpisodeAudio({
      chapters,
      outputPath: outPath,
      workDir: path.join(dir, 'work-ok'),
      dataDir: dir,
      ttsMode: 'auto',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: 'gemini:Orus', exclude: ['owner_voice', 'host_old'] },
      geminiApiKey: 'test-key-hybrid',
      budget,
      djCheckFn: async () => ({ active: false }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url, init = {}) => {
        if (String(url).endsWith('/v1/references/list')) {
          return { ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice', 'host_old'] }) };
        }
        if (String(url).endsWith('/v1/tts')) {
          const body = JSON.parse(init.body);
          pcCalls.push(body);
          return { ok: true, arrayBuffer: async () => sampleMp3Buf };
        }
        if (String(url).includes(':generateContent')) {
          const body = JSON.parse(init.body);
          gemCalls.push(body);
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              candidates: [{
                content: {
                  parts: [{
                    inlineData: {
                      mimeType: 'audio/L16;codec=pcm;rate=24000',
                      data: samplePcmBuf.toString('base64'),
                    },
                  }],
                },
              }],
              usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 2000 },
            }),
          };
        }
        throw new Error(`unexpected url: ${url}`);
      },
    });

    assert.equal(res.ttsProvider, 'pc5090+gemini-3.8-flash-tts');
    assert.deepEqual(res.voices, ['claudio', 'gemini:Orus']);
    assert.equal(pcCalls.length, 2);
    assert.ok(pcCalls.every((c) => c.reference_id === 'claudio'));
    assert.equal(gemCalls.length, 2);
    assert.ok(gemCalls.every((c) => c.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName === 'Orus'));
    assert.ok(gemCalls.every((c) => !c.generationConfig?.speechConfig?.multiSpeakerVoiceConfig));
    assert.equal(fs.existsSync(outPath), true);
    assert.ok(res.durationSec >= 2);
    assert.equal(res.chapters.length, 2);
    assert.equal(res.chapters[0].startSec, 0);
    assert.ok(res.chapters[1].startSec >= 1);
    assert.ok(res.ttsUsd > 0 && res.ttsUsd < 1);
    assert.equal(budget.snapshot().monthSpentUsd, res.ttsUsd);

    // 5. 失败分支 1：缺少 Gemini key -> 立刻报错，不调 5090、不回退
    let pcTouched = 0;
    await assert.rejects(() => synthesizeEpisodeAudio({
      chapters,
      outputPath: path.join(dir, 'ep-nokey.mp3'),
      workDir: path.join(dir, 'work-nokey'),
      dataDir: dir,
      ttsMode: 'auto',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: 'gemini:Orus', exclude: ['owner_voice'] },
      geminiApiKey: '',
      budget,
      waitForPc5090Fn: async () => { pcTouched += 1; return { ready: true }; },
      sleepFn: async () => {},
    }), { code: 'PODCAST_GEMINI_KEY_MISSING' });
    assert.equal(pcTouched, 0);

    // 6. 失败分支 2：5090 不可用 -> 直接报错 PODCAST_PC5090_UNAVAILABLE，绝不偷偷换成 Gemini 双人组合
    let gemFallbackCalls = 0;
    await assert.rejects(() => synthesizeEpisodeAudio({
      chapters,
      outputPath: path.join(dir, 'ep-no5090.mp3'),
      workDir: path.join(dir, 'work-no5090'),
      dataDir: dir,
      ttsMode: 'auto',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: 'gemini:Orus', exclude: ['owner_voice'] },
      geminiApiKey: 'test-key-hybrid',
      budget,
      waitForPc5090Fn: async () => ({ ready: false, reason: '5090 offline' }),
      sleepFn: async () => {},
      fetchFn: async () => { gemFallbackCalls += 1; throw new Error('should not be called'); },
    }), { code: 'PODCAST_PC5090_UNAVAILABLE' });
    assert.equal(gemFallbackCalls, 0);

    // 7. 失败分支 3：Orus 合成 HTTP 500 -> 重试后报错 PODCAST_GEMINI_VOICE_FAILED，绝不回退到任何 5090 音色
    const pcVoicesCalledOnFail = [];
    let orusAttempts = 0;
    await assert.rejects(() => synthesizeEpisodeAudio({
      chapters: [chapters[0]],
      outputPath: path.join(dir, 'ep-orus-fail.mp3'),
      workDir: path.join(dir, 'work-orus-fail'),
      dataDir: dir,
      ttsMode: 'auto',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: 'gemini:Orus', exclude: ['owner_voice', 'host_old'] },
      geminiApiKey: 'test-key-hybrid',
      budget,
      djCheckFn: async () => ({ active: false }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url, init = {}) => {
        if (String(url).endsWith('/v1/references/list')) {
          return { ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice', 'host_old'] }) };
        }
        if (String(url).endsWith('/v1/tts')) {
          pcVoicesCalledOnFail.push(JSON.parse(init.body).reference_id);
          return { ok: true, arrayBuffer: async () => sampleMp3Buf };
        }
        if (String(url).includes(':generateContent')) {
          orusAttempts += 1;
          return { ok: false, status: 500, text: async () => 'upstream 500' };
        }
        throw new Error(`unexpected url: ${url}`);
      },
    }), { code: 'PODCAST_GEMINI_VOICE_FAILED' });
    assert.equal(orusAttempts, 3);
    assert.deepEqual(pcVoicesCalledOnFail, ['claudio']);

    // 8. 失败分支 4：单期 TTS 费用超过 maxEpisodeTtsUsd 上限 -> 立刻中止 PODCAST_EPISODE_TTS_CAP
    await assert.rejects(() => synthesizeEpisodeAudio({
      chapters,
      outputPath: path.join(dir, 'ep-cap.mp3'),
      workDir: path.join(dir, 'work-cap'),
      dataDir: dir,
      ttsMode: 'auto',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: 'gemini:Orus', exclude: ['owner_voice'] },
      maxEpisodeTtsUsd: 0.01,
      geminiApiKey: 'test-key-hybrid',
      budget,
      djCheckFn: async () => ({ active: false }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url) => {
        if (String(url).endsWith('/v1/references/list')) {
          return { ok: true, json: async () => ({ reference_ids: ['claudio'] }) };
        }
        if (String(url).endsWith('/v1/tts')) {
          return { ok: true, arrayBuffer: async () => sampleMp3Buf };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: samplePcmBuf.toString('base64') } }] } }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 2000 }, // ~$0.018 > $0.01 cap
          }),
        };
      },
    }), { code: 'PODCAST_EPISODE_TTS_CAP' });
  } finally {
    if (prevVoiceA === undefined) delete process.env.PODCAST_VOICE_A;
    else process.env.PODCAST_VOICE_A = prevVoiceA;
    if (prevVoiceB === undefined) delete process.env.PODCAST_VOICE_B;
    else process.env.PODCAST_VOICE_B = prevVoiceB;
    if (prevExcl === undefined) delete process.env.PODCAST_EXCLUDE_VOICES;
    else process.env.PODCAST_EXCLUDE_VOICES = prevExcl;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('写稿提示词与轻量安全网检查：仅盯客户名与具体案号（外加外置词表），放行个人场景并脱敏汇总', () => {
  const prompt = buildScriptPrompt({
    sourceText: 'sample academic paper',
    domain: 'AI',
    topicTitle: '梯度下降与反向传播',
    whyUseful: '理解参数更新与过拟合',
  });
  assert.match(prompt, /律师\s*\/\s*法律人/);
  assert.match(prompt, /公开内容边界/);
  assert.match(prompt, /我们律所/);
  assert.match(prompt, /具体客户名称/);
  assert.match(prompt, /私事/);

  // 轻量内置规则只保留客户与未公开案件 + 具体案号
  assert.deepEqual(BUILTIN_CONTENT_RULES.map((r) => r.id), ['client-case-private', 'court-case-number']);

  const dir = tmp();
  try {
    const blocklistFile = path.join(dir, 'content-blocklist.txt');
    fs.writeFileSync(blocklistFile, [
      '# 私有客户词表测试',
      '客户名:蓝海示例科技',
      '客户名:星海示例集团',
      '单', // 少于 2 字自动忽略
    ].join('\n'), { mode: 0o600 });

    const loaded = loadContentBlocklist({ dir });
    assert.equal(loaded.exists, true);
    assert.equal(loaded.entries.length, 2);

    // 1. 不含客户名与案号的稿件（哪怕提及个人工作/本地设备/律所泛称）-> 通过
    const cleanEp = makeSampleEpisode({
      summary: '拆解梯度下降与反向传播原理，结合本地推理盒子与律所日常场景讲清模型微调的成本边界。',
      publicPublish: true,
    });
    const cleanScript = {
      id: cleanEp.id,
      title: cleanEp.title,
      chapters: [
        {
          title: '怎么用到工作与决策里',
          turns: [
            { speaker: 'A', text: '在法律实务中，我们律所和自己做的软件都会思考要不要拿历史文档做微调。' },
            { speaker: 'B', text: '从反向传播的底层规律看，数据质量和评估标准比盲目堆样本重要得多。' },
          ],
        },
      ],
    };
    const okScan = scanPodcastContent({ episode: cleanEp, script: cleanScript, dir });
    assert.equal(okScan.passed, true);
    assert.equal(okScan.hits.length, 0);
    assert.equal(okScan.blocklistCount, 2);

    // 2. 命中内置规则（具体案号、在办/未公开客户案件）+ 外置客户名
    const dirtyEp = makeSampleEpisode({
      summary: '复盘一起在办案件的检索策略。',
    });
    const dirtyScript = {
      id: dirtyEp.id,
      title: dirtyEp.title,
      chapters: [
        {
          title: '第四章',
          turns: [
            { speaker: 'A', text: '我们在（2026）沪01民终1234号里查过类似材料，涉及蓝海示例科技的合同争议。' },
            { speaker: 'B', text: '未公开案件和客户卷宗绝不能原样念出来。' },
          ],
        },
      ],
    };
    const badScan = scanPodcastContent({ episode: dirtyEp, script: dirtyScript, dir });
    assert.equal(badScan.passed, false);
    assert.ok(badScan.categories.includes('具体案号'));
    assert.ok(badScan.categories.includes('客户与未公开案件'));
    assert.ok(badScan.categories.includes('客户名'));

    // 脱敏汇总只含分类与字段位置，绝不把客户名/案号原文写进汇总
    const summary = summarizeContentHits(badScan.hits);
    assert.ok(!summary.includes('蓝海示例科技'));
    assert.ok(!summary.includes('1234'));
    assert.match(summary, /命中/);

    // 3. brief.json 安全网检查同样生效
    const dirtyBrief = scanBriefContent({
      brief: { pitch: '测试底稿', verifiedFacts: [{ fact: '涉及星海示例集团与（2026）京01民初99号', quote: 'x' }] },
      dir,
    });
    assert.equal(dirtyBrief.passed, false);
    assert.ok(dirtyBrief.categories.includes('具体案号'));
    assert.ok(dirtyBrief.categories.includes('客户名'));
    assert.equal(scanBriefContent({ brief: { pitch: '神经网络梯度下降原理' }, dir }).passed, true);

    // 4. 预告安全网扫描
    assert.equal(scanUpcomingTopic({ title: 'Transformer 与长合同阅读', why: '理解注意力机制与上下文窗口开销' }, { dir }).passed, true);
    assert.equal(scanUpcomingTopic({ title: '蓝海示例科技争议复盘', why: '复盘（2026）沪01民终1234号' }, { dir }).passed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('公用版只读接入每周听讲：沿用邀请鉴权、8099 只读脱敏、未过审拦截、Range 206、复用现有限流(429)、禁试音与写入(404)', async () => {
  const dir = tmp();
  const pubDir = tmp();
  try {
    const store = createPodcastStore({ dir });
    const fakeMp3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00' + 'M'.repeat(4096));

    // 1. 已通过内容检查的公开期（带敏感私有字段 cost / ttsProvider / voices / scriptFile，公用版必须剥离）
    store.saveEpisode(makeSampleEpisode({
      id: '2026-12-10-ai-01',
      date: '2026-12-10',
      title: '神经网络怎么学：面向法律人的微调底层原理',
      summary: '拆解梯度下降与反向传播，帮律师与法律团队理清模型微调的数据质量、算力成本与评估框架。',
      publicPublish: true,
      cost: { currency: 'USD', totalUsd: 0.38, breakdown: { researchUsd: 0, scriptUsd: 0.3, ttsUsd: 0.08 } },
      ttsProvider: 'pc5090+gemini-3.8-flash-tts',
      voices: ['claudio', 'gemini:Orus'],
      revoicedAt: '2026-12-10T08:00:00.000Z',
    }), fakeMp3, {
      script: {
        id: '2026-12-10-ai-01',
        title: '神经网络怎么学：面向法律人的微调底层原理',
        chapters: [{ title: '第一章', turns: [{ speaker: 'A', text: '面向广大法律人的公开音频课程，讲清梯度下降。' }] }],
      },
      strictKnowledge: true,
    });
    store.saveProgress('2026-12-10-ai-01', { positionSec: 120, playbackRate: 1.25 });

    // 2. 未显式设 publicPublish=false 的期数在单源模式下同样对受邀听众可见
    store.saveEpisode(makeSampleEpisode({
      id: '2026-12-09-legacy',
      date: '2026-12-09',
      title: '单源常规节目',
    }), fakeMp3, { strictKnowledge: true });

    // 3. 显式标记 publicPublish=false 的期数隐藏（个人版可见，公用版 404）；含案号用于 --check 告警测试
    store.saveEpisode(makeSampleEpisode({
      id: '2026-12-09-blocked',
      date: '2026-12-09',
      title: '手动隐藏期数',
      summary: '复盘（2026）沪01民终1234号在办案件的检索思路。',
      publicPublish: false,
    }), fakeMp3, { strictKnowledge: true });

    // 4. 即使个人目录存在试音包，公用版也不得暴露
    const audDir = path.join(dir, 'audition');
    fs.mkdirSync(audDir, { recursive: true });
    fs.writeFileSync(path.join(audDir, 'fish-01.mp3'), fakeMp3);
    fs.writeFileSync(path.join(audDir, 'audition.json'), JSON.stringify({
      title: '试音',
      items: [{ id: 'fish-01', name: '候选1', audioFile: 'fish-01.mp3' }],
    }));

    // 5. 课程表预告：一条干净、一条含敏感词
    store.topicQueue.add({ domain: 'AI', title: 'Transformer 与长合同阅读', why: '理解注意力机制与上下文窗口显存开销' });
    store.topicQueue.add({ domain: 'AI', title: 'SFT 指令微调', why: '避免拿十年归档文书盲目做全量微调' });
    store.topicQueue.add({ domain: '心理', title: '锚定效应与谈判心理', why: '看清第一报价如何影响谈判空间' });

    // 6. 起个人版 8099 本机回环服务 + 公用版远程客户端
    const slotServer = startSlotServer('127.0.0.1:0', {
      grant: () => ({ ok: true }),
      cool: () => {},
      podcasts: store,
    });
    await new Promise((r) => (slotServer.listening ? r() : slotServer.once('listening', r)));
    const slotBase = `http://127.0.0.1:${slotServer.address().port}`;
    const remotePodcasts = createRemotePodcastClient(slotBase);

    const members = createMemberStore({ root: path.join(pubDir, 'members'), vaultKey: parseVaultKey('33'.repeat(32)) });
    let consumeCalls = 0;
    const hub = {
      verify: async (token) => {
        if (token === 'valid-dev-token') {
          return {
            device_id: 'dev_1',
            member: { id: 'mem_00000001', name: '林律', remaining: 50, daily_total: 50, devices: 1, max_devices: 3, expires: '2027-01-01' },
          };
        }
        throw Object.assign(new Error('invalid'), { status: 403, reason: 'invalid' });
      },
      consume: async () => { consumeCalls += 1; return { remaining: 49 }; },
      forget: () => {},
    };
    const ncm = { search: async () => [], resolve: async () => null };
    const brain = { ask: async () => ({ say: '', play: [] }), gate: { full: false } };

    const { app } = createPublicApp({
      hub,
      ncm,
      brain,
      members,
      webRoot: path.resolve(import.meta.dirname, '../web'),
      cookieSecure: false,
      podcasts: remotePodcasts,
    });
    const pubServer = http.createServer(app);
    await new Promise((r) => pubServer.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${pubServer.address().port}`;
    const authHeaders = { Cookie: 'dj_dev=valid-dev-token' };

    try {
      // 8099 上非 /guest/podcasts 的 GET 依旧 403
      assert.equal((await fetch(`${slotBase}/slot`, { method: 'GET' })).status, 403);

      // /api/mode 下发 podcasts: true
      const modeRes = await (await fetch(`${base}/api/mode`)).json();
      assert.equal(modeRes.mode, 'public');
      assert.equal(modeRes.features.podcasts, true);

      // 未登录访问听讲接口一律 401（不另开口子）
      assert.equal((await fetch(`${base}/api/podcasts`)).status, 401);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-10-ai-01`)).status, 401);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-10-ai-01/audio`)).status, 401);

      // 已登录读列表：单源模式下可见全部未隐藏期数（2 期），不含试音、不含 cost/ttsProvider/voices/progress
      const listRes = await fetch(`${base}/api/podcasts`, { headers: authHeaders });
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.ok, true);
      assert.equal(listJson.episodes.length, 2);
      assert.equal(listJson.episodes[0].id, '2026-12-10-ai-01');
      assert.equal(listJson.episodes[1].id, '2026-12-09-legacy');
      assert.equal('audition' in listJson, false);
      assert.equal('cost' in listJson.episodes[0], false);
      assert.equal('ttsProvider' in listJson.episodes[0], false);
      assert.equal('voices' in listJson.episodes[0], false);
      assert.equal('progress' in listJson.episodes[0], false);
      assert.deepEqual(listJson.upcoming.map((u) => u.title), ['Transformer 与长合同阅读', 'SFT 指令微调']);

      // 已登录读详情：有章节/名词卡/论文/带版本音频地址，无私有字段
      const detailRes = await fetch(`${base}/api/podcasts/2026-12-10-ai-01`, { headers: authHeaders });
      assert.equal(detailRes.status, 200);
      const detailJson = await detailRes.json();
      assert.equal(detailJson.episode.chapters.length, 5);
      assert.equal(detailJson.episode.glossary.length, 12);
      assert.equal(detailJson.episode.sources.length, 2);
      assert.equal(detailJson.episode.audioUrl, '/api/podcasts/2026-12-10-ai-01/audio?v=2026-12-10T08%3A00%3A00.000Z');
      assert.equal('cost' in detailJson.episode, false);
      assert.equal('ttsProvider' in detailJson.episode, false);
      assert.equal('voices' in detailJson.episode, false);
      assert.equal('progress' in detailJson.episode, false);
      assert.equal('scriptFile' in detailJson.episode, false);

      // 显式隐藏（publicPublish=false）/ 越权路径均 404
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-09-blocked`, { headers: authHeaders })).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-09-blocked/audio`, { headers: authHeaders })).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/..%2Fprogress`, { headers: authHeaders })).status, 404);

      // 试音、写入进度、生成/管理入口一律 404
      assert.equal((await fetch(`${base}/api/podcasts/audition/fish-01/audio`, { headers: authHeaders })).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-10-ai-01/progress`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: 50 }),
      })).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/generate`, { method: 'POST', headers: authHeaders })).status, 404);

      // 音频流：完整 200 + Safari 首包探测 Range 206 + 越界 416 + HEAD
      const fullAudio = await fetch(`${base}/api/podcasts/2026-12-10-ai-01/audio`, { headers: authHeaders });
      assert.equal(fullAudio.status, 200);
      assert.equal(fullAudio.headers.get('accept-ranges'), 'bytes');
      assert.equal(fullAudio.headers.get('content-type'), 'audio/mpeg');
      assert.equal(Buffer.from(await fullAudio.arrayBuffer()).length, fakeMp3.length);

      const probe206 = await fetch(`${base}/api/podcasts/2026-12-10-ai-01/audio`, {
        headers: { ...authHeaders, Range: 'bytes=0-1' },
      });
      assert.equal(probe206.status, 206);
      assert.equal(probe206.headers.get('content-range'), `bytes 0-1/${fakeMp3.length}`);
      assert.equal(Buffer.from(await probe206.arrayBuffer()).length, 2);

      const badRange = await fetch(`${base}/api/podcasts/2026-12-10-ai-01/audio`, {
        headers: { ...authHeaders, Range: 'bytes=999999-' },
      });
      assert.equal(badRange.status, 416);

      const headRes = await fetch(`${base}/api/podcasts/2026-12-10-ai-01/audio`, {
        method: 'HEAD',
        headers: authHeaders,
      });
      assert.equal(headRes.status, 200);
      assert.equal(Number(headRes.headers.get('content-length')), fakeMp3.length);

      // 零额外额度/费用消耗
      assert.equal(consumeCalls, 0);

      // 轻量安全网：词表命中时仅告警，不阻断公用版读取与音频播放
      fs.writeFileSync(path.join(dir, 'content-blocklist.txt'), '客户名:公开音频课程\n', { mode: 0o600 });
      const afterBlockList = await (await fetch(`${base}/api/podcasts`, { headers: authHeaders })).json();
      assert.equal(afterBlockList.episodes.length, 2);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-10-ai-01`, { headers: authHeaders })).status, 200);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-10-ai-01/audio`, { headers: authHeaders })).status, 200);
      fs.rmSync(path.join(dir, 'content-blocklist.txt'), { force: true });
    } finally {
      pubServer.close();
      slotServer.close();
    }

    // 7. 并发流限流（复用 media.js maxStreams=3）：第 4 路并发听讲音频返回 429
    const slowReleases = [];
    const slowPodcasts = {
      listPublic: async () => ({ episodes: [], upcoming: [] }),
      getPublic: async () => null,
      openAudio: async (_id, { signal }) => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(64));
            slowReleases.push(() => { try { controller.close(); } catch { /* ignore */ } });
            signal?.addEventListener('abort', () => { try { controller.close(); } catch { /* ignore */ } }, { once: true });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes' },
        });
      },
    };
    const { app: limitApp } = createPublicApp({
      hub,
      ncm,
      brain,
      members,
      webRoot: path.resolve(import.meta.dirname, '../web'),
      cookieSecure: false,
      podcasts: slowPodcasts,
    });
    const limitServer = http.createServer(limitApp);
    await new Promise((r) => limitServer.listen(0, '127.0.0.1', r));
    const limitBase = `http://127.0.0.1:${limitServer.address().port}`;
    const controllers = [new AbortController(), new AbortController(), new AbortController()];
    try {
      const opened = await Promise.all(controllers.map((c) => fetch(`${limitBase}/api/podcasts/2026-12-10-ai-01/audio`, {
        headers: authHeaders,
        signal: c.signal,
      })));
      assert.deepEqual(opened.map((r) => r.status), [200, 200, 200]);
      const fourth = await fetch(`${limitBase}/api/podcasts/2026-12-10-ai-01/audio`, { headers: authHeaders });
      assert.equal(fourth.status, 429);
    } finally {
      for (const c of controllers) c.abort();
      for (const rel of slowReleases) rel();
      limitServer.close();
    }

    // 8. parseByteRange 边界用例 & 本地 store 直连流式播放 & --check CLI & 前端联动源码检查
    const { app: localApp } = createPublicApp({
      hub,
      ncm,
      brain,
      members,
      webRoot: path.resolve(import.meta.dirname, '../web'),
      cookieSecure: false,
      podcasts: store,
    });
    const localServer = http.createServer(localApp);
    await new Promise((r) => localServer.listen(0, '127.0.0.1', r));
    const localBase = `http://127.0.0.1:${localServer.address().port}`;
    try {
      const lList = await (await fetch(`${localBase}/api/podcasts`, { headers: authHeaders })).json();
      assert.equal(lList.episodes.length, 2);
      const l206 = await fetch(`${localBase}/api/podcasts/2026-12-10-ai-01/audio`, {
        headers: { ...authHeaders, Range: 'bytes=0-3' },
      });
      assert.equal(l206.status, 206);
      assert.equal(l206.headers.get('content-range'), `bytes 0-3/${fakeMp3.length}`);
      assert.equal(Buffer.from(await l206.arrayBuffer()).length, 4);
      assert.equal((await fetch(`${localBase}/api/podcasts/2026-12-10-ai-01/audio`, {
        headers: { ...authHeaders, Range: 'bytes=999999-' },
      })).status, 416);
    } finally {
      localServer.close();
    }

    // --check 离线复检命令：干净期返回 0，敏感期返回 2
    const dataRootForCli = tmp();
    try {
      fs.cpSync(dir, path.join(dataRootForCli, 'podcasts'), { recursive: true });
      const { spawnSync } = await import('node:child_process');
      const scriptPath = path.resolve(import.meta.dirname, '../scripts/generate-podcast.mjs');
      const okCli = spawnSync(process.execPath, [scriptPath, '--check', '2026-12-10-ai-01', '--data-dir', dataRootForCli], { encoding: 'utf8' });
      assert.equal(okCli.status, 0, okCli.stderr);
      assert.equal(JSON.parse(okCli.stdout).passed, true);
      const badCli = spawnSync(process.execPath, [scriptPath, '--check', '2026-12-09-blocked', '--data-dir', dataRootForCli], { encoding: 'utf8' });
      assert.equal(badCli.status, 2, badCli.stderr);
      assert.equal(JSON.parse(badCli.stdout).passed, false);
    } finally {
      fs.rmSync(dataRootForCli, { recursive: true, force: true });
    }

    assert.deepEqual(parseByteRange('', 100), { ok: true, partial: false, start: 0, end: 99 });
    assert.deepEqual(parseByteRange('bytes=0-1', 100), { ok: true, partial: true, start: 0, end: 1 });
    assert.deepEqual(parseByteRange('bytes=90-', 100), { ok: true, partial: true, start: 90, end: 99 });
    assert.deepEqual(parseByteRange('bytes=-10', 100), { ok: true, partial: true, start: 90, end: 99 });
    assert.equal(parseByteRange('bytes=100-', 100).ok, false);
    assert.equal(parseByteRange('bytes=50-10', 100).ok, false);

    const publicJs = fs.readFileSync(path.resolve(import.meta.dirname, '../web/public.js'), 'utf8');
    assert.match(publicJs, /claudio:podcast-play/);
    assert.match(publicJs, /claudio:dj-play/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(pubDir, { recursive: true, force: true });
  }
});

test('代码引文核对与三档 readScope：区分 metadata_only、丢弃编造引文/仅题录挂载、管线回填 readScope 与 sources、二级调研分档', () => {
  assert.equal(inferFallbackReadScope({ abstract: '' }), 'metadata_only');
  assert.equal(inferFallbackReadScope({ abstract: 'Too short' }), 'metadata_only');
  assert.equal(inferFallbackReadScope({ abstract: 'A substantial abstract describing backpropagation error gradients in neural networks.' }), 'abstract_only');

  const sourceRecords = buildSourceRecords({
    papers: [
      {
        title: 'Learning representations by back-propagating errors',
        authors: ['David E. Rumelhart', 'Geoffrey E. Hinton', 'Ronald J. Williams'],
        year: 1986,
        url: 'https://doi.org/10.1038/323533a0',
        readScope: 'metadata_only',
        abstract: '',
      },
      {
        title: 'Deep learning',
        authors: ['Yann LeCun', 'Yoshua Bengio', 'Geoffrey E. Hinton'],
        year: 2015,
        url: 'https://doi.org/10.1038/nature14539',
        readScope: 'fulltext',
        fullText: 'By the late 1990s this system was reading over 10% of all the cheques in the United States. In practice, poor local minima are rarely a problem with large networks.',
      },
      {
        title: 'SGD Survey',
        authors: ['Y. Tian'],
        year: 2023,
        url: 'https://example.org/sgd-2023',
        readScope: 'abstract_only',
        abstract: 'Stochastic gradient descent remains the workhorse optimization algorithm for training modern deep neural networks.',
      },
    ],
    deepResearchReport: 'A secondary synthesis notes that practical training pipelines frequently combine momentum with cosine schedules.',
  });

  assert.equal(sourceRecords.length, 4);
  assert.equal(sourceRecords[0].readScope, 'metadata_only');
  assert.equal(sourceRecords[1].readScope, 'fulltext');
  assert.equal(sourceRecords[2].readScope, 'abstract_only');
  assert.equal(sourceRecords[3].sourceType, 'secondary');
  assert.equal(sourceRecords[3].readScope, 'secondary');

  assert.equal(verifyQuoteInSourceText('By the late 1990s this system was reading over 10% of all the cheques in the United States.', sourceRecords[1].fullText).ok, true);
  assert.equal(verifyQuoteInSourceText('This fabricated sentence never appeared in the source text.', sourceRecords[1].fullText).ok, false);

  const { brief, droppedFacts } = verifyDigestFacts({
    pitch: '测试底稿',
    verifiedFacts: [
      {
        fact: '九十年代末神经网络读取全美超过 10% 支票',
        sourceIndex: 2,
        readScope: 'abstract_only', // 故意错填，代码应回填为 fulltext
        quote: 'By the late 1990s this system was reading over 10% of all the cheques in the United States.',
      },
      {
        fact: '编造的事实（原文搜不到）',
        sourceIndex: 2,
        quote: 'Only three samples are needed to converge every network perfectly.',
      },
      {
        fact: '企图给 metadata_only 论文挂事实',
        sourceIndex: 1,
        quote: 'Learning representations by back-propagating errors',
      },
      {
        fact: '摘要里找不到的引文企图挂到 abstract_only 论文',
        sourceIndex: 3,
        quote: 'This paragraph only existed in the locked PDF body, not the abstract.',
      },
      {
        fact: 'SGD 是现代深度网络主力优化算法',
        sourceIndex: 3,
        quote: 'Stochastic gradient descent remains the workhorse optimization algorithm for training modern deep neural networks.',
      },
      {
        fact: '二级调研提到动量与余弦调度',
        sourceIndex: 4,
        quote: 'practical training pipelines frequently combine momentum with cosine schedules',
      },
    ],
    sources: [{ title: '模型伪造文献', url: 'https://fake.example.com/nope' }],
  }, sourceRecords);

  assert.equal(brief.verifiedFacts.length, 3);
  assert.equal(droppedFacts.length, 3);
  assert.ok(droppedFacts.some((d) => d.reason === 'quote_not_found'));
  assert.ok(droppedFacts.some((d) => d.reason === 'metadata_only_no_facts'));
  assert.ok(droppedFacts.some((d) => d.reason === 'quote_not_in_abstract'));
  assert.equal(brief.verifiedFacts[0].readScope, 'fulltext');
  assert.equal(brief.verifiedFacts[2].sourceType, 'secondary');
  assert.equal(brief.verifiedFacts[2].readScope, 'secondary');
  // sources 严格由管线回填，不含模型伪造文献与二级调研
  assert.equal(brief.sources.length, 3);
  assert.ok(!brief.sources.some((s) => s.url.includes('fake.example.com')));
  assert.equal(brief.sources[0].readScope, 'metadata_only');
});

test('写后低温度事实复核（factCheckScript / runFactCheckGate）：坏 JSON 立刻入账、有错重写一次、仍错中止', async () => {
  const dir = tmp();
  try {
    const budget = createBudgetGuard({ dir, monthlyCapUsd: 20 });
    const sampleScript = {
      title: '测试成稿',
      summary: '一条简明提要。',
      chapters: [{ title: '第一章', turns: [{ speaker: 'A', text: '神经网络在九十年代末读了超过 10% 支票。' }] }],
      glossary: Array.from({ length: 10 }, (_, i) => ({ term: `词${i}`, en: `Term ${i}`, definition: '释义' })),
      sources: [{ title: 'Deep learning', url: 'https://doi.org/10.1038/nature14539', readScope: 'fulltext' }],
    };

    // 1. 复核提示词包含核心 5 类事实检查
    const fcPrompt = buildFactCheckPrompt({ sourceText: 'paper text', script: sampleScript });
    assert.match(fcPrompt, /unsupported_fact/);
    assert.match(fcPrompt, /invented_emotion_or_drama/);
    assert.match(fcPrompt, /false_attribution/);

    // 2. 坏 JSON 复核响应：HTTP 200 后在 JSON.parse 前即入账并记 failed_factcheck_parse
    await assert.rejects(() => factCheckScript({
      apiKey: 'secret-key',
      sourceText: 'paper text',
      script: sampleScript,
      episodeId: 'ep-fc-bad',
      budget,
      fetchFn: async (_url, init) => {
        assert.equal(JSON.parse(init.body).generationConfig.temperature, 0.1);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{invalid json' }] } }],
            usageMetadata: { promptTokenCount: 10_000, candidatesTokenCount: 500 },
          }),
        };
      },
    }), /已入账/);
    assert.ok(budget.snapshot().monthSpentUsd > 0);
    assert.match(fs.readFileSync(budget.costLogFile, 'utf8'), /status=failed_factcheck_parse/);

    // 3. runFactCheckGate：首次复核报错 -> 带反馈重写一次 -> 二次复核通过
    let writeCount = 0;
    let seenFeedback = '';
    let fcCount = 0;
    const gateOk = await runFactCheckGate({
      apiKey: 'secret-key',
      sourceText: 'paper text',
      budget,
      writeFn: async ({ feedback }) => {
        writeCount += 1;
        seenFeedback = feedback;
        return { script: sampleScript, cost: { usd: 0.1 } };
      },
      fetchFn: async () => {
        fcCount += 1;
        const payload = fcCount === 1
          ? { passed: false, issues: [{ severity: 'error', type: 'invented_emotion_or_drama', excerpt: '判了死刑', reason: '原文无此说法', fix: '改为基本没人碰了' }] }
          : { passed: true, issues: [] };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
            usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 200 },
          }),
        };
      },
    });
    assert.equal(writeCount, 2);
    assert.equal(fcCount, 2);
    assert.match(seenFeedback, /判了死刑/);
    assert.equal(gateOk.factCheck.passed, true);

    // 4. runFactCheckGate：重写后复核仍不通过 -> 抛 PODCAST_FACTCHECK_FAILED 中止
    await assert.rejects(() => runFactCheckGate({
      apiKey: 'secret-key',
      sourceText: 'paper text',
      budget,
      writeFn: async () => ({ script: sampleScript, cost: { usd: 0.1 } }),
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ passed: false, issues: [{ severity: 'error', type: 'false_attribution', excerpt: '论文比作调音台', reason: '原文只写了旋钮' }] }) }] } }],
          usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 200 },
        }),
      }),
    }), { code: 'PODCAST_FACTCHECK_FAILED' });

    // 5. normalizeScriptPayload 优先使用管线注入的 injectedSources（不采用模型伪造的 sources）
    const injected = normalizeScriptPayload({
      title: '测试注入文献',
      summary: '一段摘要。',
      chapters: [{ title: '第一章', turns: [{ speaker: 'A', text: '台词' }] }],
      glossary: Array.from({ length: 10 }, (_, i) => ({ term: `词${i}`, en: `T${i}`, definition: '释义' })),
      sources: '模型错写成字符串',
    }, {
      kind: 'knowledge',
      injectedSources: [{ title: 'Deep learning', url: 'https://doi.org/10.1038/nature14539', readScope: 'metadata_only' }],
    });
    assert.equal(injected.sources.length, 1);
    assert.equal(injected.sources[0].readScope, 'metadata_only');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('synthesizeEpisodeAudio 严格音色白名单：排除名单为空拒绝运行、5090 不可用不静默换音色、独立 runDir 防临时片段覆盖', async () => {
  const dir = tmp();
  const prevVoiceA = process.env.PODCAST_VOICE_A;
  const prevVoiceB = process.env.PODCAST_VOICE_B;
  const prevExcl = process.env.PODCAST_EXCLUDE_VOICES;
  delete process.env.PODCAST_VOICE_A;
  delete process.env.PODCAST_VOICE_B;
  delete process.env.PODCAST_EXCLUDE_VOICES;
  try {
    const chapters = [{ title: '第一章', turns: [{ speaker: 'A', text: '测试第一句。' }] }];

    // 1. 排除名单为空 -> 立刻抛 PODCAST_EXCLUDE_LIST_EMPTY，不碰 5090
    let waited = 0;
    await assert.rejects(() => synthesizeEpisodeAudio({
      chapters,
      outputPath: path.join(dir, 'no-excl.mp3'),
      workDir: path.join(dir, 'w1'),
      dataDir: dir,
      singleHost: true,
      voiceConfig: { voiceA: 'claudio', voiceB: '', exclude: [] },
      waitForPc5090Fn: async () => { waited += 1; return { ready: true }; },
    }), { code: 'PODCAST_EXCLUDE_LIST_EMPTY' });
    assert.equal(waited, 0);

    // 2. 纯 5090 单人模式：5090 不可用时抛 PODCAST_PC5090_UNAVAILABLE，绝不静默切 Gemini 音色
    let gemCalled = 0;
    await assert.rejects(() => synthesizeEpisodeAudio({
      chapters,
      outputPath: path.join(dir, 'no-5090.mp3'),
      workDir: path.join(dir, 'w2'),
      dataDir: dir,
      singleHost: true,
      voiceConfig: { voiceA: 'claudio', voiceB: '', exclude: ['owner_voice'] },
      geminiApiKey: 'test-key',
      waitForPc5090Fn: async () => ({ ready: false, reason: '5090 offline' }),
      fetchFn: async () => { gemCalled += 1; throw new Error('should not fallback'); },
    }), { code: 'PODCAST_PC5090_UNAVAILABLE' });
    assert.equal(gemCalled, 0);

    // 3. 连续两次合成使用同一个父 workDir，各自独占不同 runDir
    const ffmpegBin = findBinary('ffmpeg', 'FFMPEG_BIN');
    assert.ok(ffmpegBin);
    const { execFileSync } = await import('node:child_process');
    const sampleMp3Path = path.join(dir, 'sample.mp3');
    execFileSync(ffmpegBin, [
      '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4',
      '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k',
      sampleMp3Path,
    ]);
    const sampleMp3Buf = fs.readFileSync(sampleMp3Path);
    const sharedWork = path.join(dir, 'shared');
    const runOne = (out) => synthesizeEpisodeAudio({
      chapters,
      outputPath: path.join(dir, out),
      workDir: sharedWork,
      dataDir: dir,
      singleHost: true,
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: '', exclude: ['owner_voice'] },
      djCheckFn: async () => ({ active: false }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url) => {
        if (String(url).endsWith('/v1/references/list')) {
          return { ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice'] }) };
        }
        return { ok: true, arrayBuffer: async () => sampleMp3Buf };
      },
    });
    const r1 = await runOne('one.mp3');
    const r2 = await runOne('two.mp3');
    assert.notEqual(r1.runDir, r2.runDir);
    assert.deepEqual(r1.voices, ['claudio']);
  } finally {
    if (prevVoiceA === undefined) delete process.env.PODCAST_VOICE_A;
    else process.env.PODCAST_VOICE_A = prevVoiceA;
    if (prevVoiceB === undefined) delete process.env.PODCAST_VOICE_B;
    else process.env.PODCAST_VOICE_B = prevVoiceB;
    if (prevExcl === undefined) delete process.env.PODCAST_EXCLUDE_VOICES;
    else process.env.PODCAST_EXCLUDE_VOICES = prevExcl;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================
// 听讲 v3 测试（对应实施清单第 1–12 项）
// ===========================

test('v3 钉住来源（fetchPinnedSources / gatherTopicPapers）：PDF 与网页均成 fulltext、pinnedOnly 不查学术库、取不到降 metadata_only、私网被拒', async () => {
  const dir = tmp();
  try {
    const longBody = 'This is a verified experimental sentence describing staged learning mechanisms. '.repeat(35);
    const fakePdfBytes = Buffer.from(`%PDF-1.4\n${'0'.repeat(3000)}`);
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const fetchedUrls = [];

    const mockFetch = async (url) => {
      fetchedUrls.push(String(url));
      if (String(url).endsWith('.pdf')) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/pdf' : null) },
          arrayBuffer: async () => fakePdfBytes,
        };
      }
      if (String(url).includes('interview')) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
          arrayBuffer: async () => Buffer.from(`<html><head><title>Interview</title></head><body><p>${longBody}</p></body></html>`, 'utf8'),
        };
      }
      if (String(url).includes('missing')) {
        return { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const pinned = await fetchPinnedSources([
      { url: 'https://example.org/paper.pdf', kind: 'paper', title: 'Sample Paper', authors: 'A. Author', year: 2024 },
      { url: 'https://example.org/interview', kind: 'background', title: 'Author Interview', authors: 'A. Author', year: 2025 },
      { url: 'https://example.org/missing', kind: 'paper', title: 'Missing Paper', authors: 'B. Author', year: 2020 },
    ], {
      workDir: dir,
      fetchFn: mockFetch,
      lookupFn: publicLookup,
      extractPdfFn: () => `hyphen-\nated word. ${longBody}`,
    });

    assert.equal(pinned.length, 3);
    assert.equal(pinned[0].readScope, 'fulltext');
    assert.equal(pinned[0].pinned, true);
    assert.equal(pinned[0].kind, 'paper');
    assert.equal(pinned[0].role, 'pinned');
    assert.ok(pinned[0].searchableText.includes('hyphenated word'));
    assert.equal(pinned[1].readScope, 'fulltext');
    assert.equal(pinned[1].kind, 'background');
    assert.equal(pinned[2].readScope, 'metadata_only');

    // 背景史料格式化带明确类型标注
    const recs = buildSourceRecords({ papers: pinned });
    const formatted = formatSourceRecordsForPrompt(recs);
    assert.match(formatted, /类型：背景史料（本人自述或官方文件，不是论文）/);

    // pinnedOnly=true 时不请求 OpenAlex / Semantic Scholar / arXiv，且无 seminalHint 也不报错
    fetchedUrls.length = 0;
    const onlyPinned = await gatherTopicPapers({
      domain: 'AI',
      title: '测试钉住题',
      seminalHint: 'Nonexistent 1999 Paper',
      pinnedOnly: true,
      pinnedSources: [{ url: 'https://example.org/interview', kind: 'background', title: 'Author Interview', year: 2025 }],
    }, {
      workDir: dir,
      fetchFn: mockFetch,
      lookupFn: publicLookup,
    });
    assert.equal(onlyPinned.length, 1);
    assert.equal(onlyPinned[0].readScope, 'fulltext');
    assert.ok(fetchedUrls.every((u) => !u.includes('openalex.org') && !u.includes('semanticscholar.org') && !u.includes('arxiv.org')));

    // 私网地址直接拒绝抛错，不降级成 metadata_only
    await assert.rejects(() => fetchPinnedSources([
      { url: 'http://127.0.0.1/secret.pdf', kind: 'paper', title: 'Internal' },
    ], { workDir: dir, fetchFn: mockFetch, lookupFn: publicLookup }), /红线拦截/);
    await assert.rejects(() => fetchPinnedSources([
      { url: 'https://private.example.org/doc', kind: 'background', title: 'Rebind' },
    ], {
      workDir: dir,
      fetchFn: mockFetch,
      lookupFn: async () => [{ address: ['192', '168', '1', '10'].join('.'), family: 4 }],
    }), /红线拦截/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v3 全文不截断：原句在第 50,000 字符之后，verifyDigestFacts 依然命中', () => {
  const filler = 'Background methodology text repeated cleanly for testing length boundaries. '.repeat(750); // ~57,000 chars
  const tailQuote = 'Received 25 February; accepted 1 May 2015 in the final appendix section.';
  const fullBody = `${filler}\n\n${tailQuote}`;
  assert.ok(fullBody.indexOf(tailQuote) > 50_000);

  const records = buildSourceRecords({
    papers: [{
      title: 'Long Review Paper',
      authors: ['A. Author'],
      year: 2015,
      url: 'https://example.org/long-paper',
      readScope: 'fulltext',
      fullText: fullBody.slice(0, 45_000),
      searchableText: fullBody,
    }],
  });
  const { brief, droppedFacts } = verifyDigestFacts({
    facts: [{ id: 'f33', fact: '论文于 2015 年 5 月被接收。', quote: tailQuote, sourceIndex: 1 }],
    quotes: [],
  }, records);
  assert.equal(droppedFacts.length, 0);
  assert.equal(brief.facts.length, 1);
  assert.equal(brief.facts[0].id, 'f33');
});

test('v3 消化比对扩到四个数组与底稿过薄中止（verifyDigestFacts / assertBriefUsable）', async () => {
  const records = buildSourceRecords({
    papers: [
      {
        title: 'Primary Fulltext Paper',
        authors: ['A. Researcher'],
        year: 2024,
        url: 'https://example.org/primary',
        readScope: 'fulltext',
        fullText: [
          'The adjustable weights act like physical knobs controlling every output score.',
          'Controlled experiments show modest gains under narrow laboratory conditions.',
          'The core finding is that staged checks catch upstream errors before drafting.',
        ].join(' '),
      },
      {
        title: 'Metadata Only Citation',
        authors: ['B. Historical'],
        year: 1974,
        url: 'https://example.org/meta-only',
        readScope: 'metadata_only',
        abstract: '',
      },
    ],
    deepResearchReport: 'Secondary synthesis mentions that many teams adopt modular checks in production.',
  });

  const { brief, droppedFacts, droppedQuotes, droppedMetaphors, droppedLimits } = verifyDigestFacts({
    form: 'biography',
    formFallback: 'question',
    formReason: '缺少当事人自述',
    facts: [
      { id: 'f1', fact: '分步检查在起草前拦住上游错误。', quote: 'The core finding is that staged checks catch upstream errors before drafting.', sourceIndex: 1 },
      { id: 'f_bad', fact: '编造事实', quote: 'This fabricated quote does not exist anywhere in the text.', sourceIndex: 1 },
    ],
    quotes: [
      { id: 'q1', who: '作者', quote: 'The core finding is that staged checks catch upstream errors before drafting.', zh: '核心发现是分步检查能在起草前拦住上游错误。', sourceIndex: 1 },
      { id: 'q_fake', who: '作者', quote: 'Fabricated quote that never appeared in the source paper.', zh: '编造的原话。', sourceIndex: 1 },
      { id: 'q_meta', who: '早期作者', quote: 'Metadata Only Citation title text', zh: '题录不能出引文。', sourceIndex: 2 },
      { id: 'q_sec', who: '调研', quote: 'Secondary synthesis mentions that many teams adopt modular checks in production.', zh: '二手梳理不能出引文。', sourceIndex: 3 },
    ],
    sourceMetaphors: [
      { what: '旋钮', quote: 'The adjustable weights act like physical knobs controlling every output score.', sourceIndex: 1 },
      { what: '编造比方', quote: 'A giant mixing board with glowing red faders.', sourceIndex: 1 },
    ],
    limits: [
      { limit: '仅限实验室窄条件', quote: 'Controlled experiments show modest gains under narrow laboratory conditions.', sourceIndex: 1 },
      { limit: '编造边界', quote: 'The authors claimed it fails completely in winter.', sourceIndex: 1 },
    ],
    spine: [
      { step: '第一步', factIds: ['f1'] },
      { step: '被丢光的一步', factIds: ['f_bad'] },
    ],
  }, records);

  assert.equal(brief.form, 'question');
  assert.equal(brief.facts.length, 1);
  assert.equal(droppedFacts.length, 1);
  assert.equal(brief.quotes.length, 1);
  assert.equal(droppedQuotes.length, 3);
  assert.ok(droppedQuotes.some((q) => q.reason === 'quote_not_found'));
  assert.ok(droppedQuotes.some((q) => q.reason === 'metadata_only_no_facts'));
  assert.ok(droppedQuotes.some((q) => q.reason === 'secondary_source_forbidden'));
  assert.equal(brief.sourceMetaphors.length, 1);
  assert.equal(droppedMetaphors.length, 1);
  assert.equal(brief.limits.length, 1);
  assert.equal(droppedLimits.length, 1);

  // 底稿只剩 10 条事实时抛出 PODCAST_BRIEF_TOO_THIN，且不调用写稿
  let writeCalled = 0;
  const thinBrief = {
    facts: Array.from({ length: 10 }, (_, i) => ({ id: `f${i + 1}`, fact: 'x', quote: 'y' })),
    quotes: [{ id: 'q1', zh: '一' }, { id: 'q2', zh: '二' }],
    spine: [{ step: '一步', factIds: ['f1'] }],
  };
  assert.throws(() => {
    assertBriefUsable(thinBrief, { quoteMode: 'voice' });
    writeCalled += 1;
  }, { code: 'PODCAST_BRIEF_TOO_THIN' });
  assert.equal(writeCalled, 0);

  // spine 某一步事实丢光也抛 PODCAST_BRIEF_TOO_THIN
  const brokenSpine = {
    facts: Array.from({ length: 16 }, (_, i) => ({ id: `f${i + 1}`, fact: 'x', quote: 'y' })),
    quotes: [{ id: 'q1', zh: '一' }, { id: 'q2', zh: '二' }],
    spine: [{ step: '有事实', factIds: ['f1'] }, { step: '全丢光', factIds: [] }],
  };
  assert.throws(() => assertBriefUsable(brokenSpine, { quoteMode: 'voice' }), { code: 'PODCAST_BRIEF_TOO_THIN' });

  // generateDigest 温度 0.2 且坏 JSON 照实入账
  const dir = tmp();
  try {
    const budget = createBudgetGuard({ dir, monthlyCapUsd: 20 });
    await assert.rejects(() => generateDigest({
      apiKey: 'secret-key',
      domain: 'AI',
      topicTitle: '测试',
      mechanism: '机制',
      form: 'question',
      sourceText: 'material',
      budget,
      fetchFn: async (_u, init) => {
        const genCfg = JSON.parse(init.body).generationConfig;
        assert.equal(genCfg.temperature, 0.2);
        assert.equal(genCfg.maxOutputTokens, 65536);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{bad' }] } }],
            usageMetadata: { promptTokenCount: 10_000, candidatesTokenCount: 500 },
          }),
        };
      },
    }), /已入账/);
    assert.ok(budget.snapshot().monthSpentUsd > 0);

    // 思考片段（thought=true）被跳过，不污染 JSON；全部 token 耗尽在思考导致正文为空时报错带 finishReason 与 thoughts 诊断
    assert.equal(
      extractCandidateText({
        candidates: [{
          content: {
            parts: [
              { thought: true, text: '先想一下结构' },
              { text: '{"question":"q"}' },
            ],
          },
        }],
      }),
      '{"question":"q"}',
    );
    await assert.rejects(() => generateDigest({
      apiKey: 'secret-key',
      domain: '管理',
      topicTitle: '空响应诊断',
      mechanism: '机制',
      form: 'case',
      sourceText: 'material',
      budget,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ thought: true, text: 'thinking...' }] } }],
          usageMetadata: { promptTokenCount: 18110, thoughtsTokenCount: 16384, candidatesTokenCount: 0 },
        }),
      }),
    }), /finishReason=MAX_TOKENS.*thoughts=16384/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v3 normalizeScriptPayload：保留 v3 轮次元数据、滤非法 kind、4 张名词卡不抛错、缺省保持旧行为', () => {
  const raw = {
    form: 'question',
    title: '测试标题',
    summary: '简明摘要。',
    chapters: [{
      title: '第一章',
      turns: [
        { speaker: 'A', text: '冷开场。', kind: 'hook', factIds: ['f1'], pause: 'beat' },
        { speaker: 'A', text: '非法标记测试。', kind: 'invented_kind', pause: 'huge' },
        { speaker: 'B', text: '原文引文。', quoteId: 'q1' },
      ],
    }],
    glossary: Array.from({ length: 4 }, (_, i) => ({ term: `词${i}`, en: `Term ${i}`, definition: '解释' })),
    carry: { oneLine: '一句', recapQuestion: '回问', recapAnswer: '答案', roadQuestion: '路上想' },
    sources: [{ title: '伪造来源', url: 'https://fake.example.org/x' }],
  };

  const v3 = normalizeScriptPayload(raw, {
    kind: 'knowledge',
    formatVersion: 3,
    injectedSources: [{ title: '真实来源', url: 'https://example.org/real', readScope: 'fulltext', kind: 'background' }],
  });
  assert.equal(v3.formatVersion, 3);
  assert.equal(v3.chapters[0].turns[0].kind, 'hook');
  assert.deepEqual(v3.chapters[0].turns[0].factIds, ['f1']);
  assert.equal(v3.chapters[0].turns[0].pause, 'beat');
  assert.equal('kind' in v3.chapters[0].turns[1], false);
  assert.equal('pause' in v3.chapters[0].turns[1], false);
  assert.equal(v3.chapters[0].turns[2].quoteId, 'q1');
  assert.equal(v3.glossary.length, 4);
  assert.equal(v3.carry.oneLine, '一句');
  assert.equal(v3.sources.length, 1);
  assert.equal(v3.sources[0].kind, 'background');

  // 少于 2 张名词卡只给 warnings 不抛错
  const fewV3 = normalizeScriptPayload({ ...raw, glossary: raw.glossary.slice(0, 1) }, { kind: 'knowledge', formatVersion: 3 });
  assert.ok(Array.isArray(fewV3.warnings) && fewV3.warnings.length > 0);

  // formatVersion 缺省时保持旧行为：少于 10 张名词卡抛错，且轮次只留 speaker + text
  assert.throws(() => normalizeScriptPayload(raw, { kind: 'knowledge' }), /名词卡数量不足/);
  const legacy = normalizeScriptPayload({
    ...raw,
    glossary: Array.from({ length: 10 }, (_, i) => ({ term: `词${i}`, en: `T${i}`, definition: '释义' })),
  }, { kind: 'knowledge' });
  assert.deepEqual(Object.keys(legacy.chapters[0].turns[0]).sort(), ['speaker', 'text']);
});

test('v3 文稿检查（lintScript）：中性合成短稿 0 错误、逐条拦截 L2/L4/L5/L7/L8/L9/L10、旧样稿过不了 L5', () => {
  const fxPath = path.resolve(import.meta.dirname, 'fixtures/podcast-v3-fixture.json');
  const fx = JSON.parse(fs.readFileSync(fxPath, 'utf8'));
  const clone = () => JSON.parse(JSON.stringify(fx.script));
  const baseOpts = { minChars: 500, maxChars: 800, profileTerms: ['示例职业', '示例设备'] };

  // 6. 好稿 0 错误
  const okRes = lintScript(fx.script, fx.brief, baseOpts);
  assert.equal(okRes.ok, true, `合成夹具应 0 错误，实际：${okRes.errors.join(' | ')}`);
  assert.equal(okRes.errors.length, 0);

  // 7. 逐条拦
  // L2: 40 字长句
  const sL2 = clone();
  sL2.chapters[0].turns[2].text = '这是一个故意写得很长很长而且中间没有任何标点断句用来专门触发三十二字长句红线拦截规则的示例句子。';
  assert.ok(lintScript(sL2, fx.brief, baseOpts).errors.some((e) => e.startsWith('L2')));

  // L4a: B 轮改一个字
  const sL4a = clone();
  sL4a.chapters[0].turns[6].text = '把提取和表达分开，能减少错误在各阶段之间传播。';
  assert.ok(lintScript(sL4a, fx.brief, baseOpts).errors.some((e) => e.startsWith('L4')));

  // L4b: B 轮没有 quoteId
  const sL4b = clone();
  delete sL4b.chapters[0].turns[6].quoteId;
  assert.ok(lintScript(sL4b, fx.brief, baseOpts).errors.some((e) => e.startsWith('L4')));

  // L4c: 两条 B 相邻
  const sL4c = clone();
  sL4c.chapters[0].turns.splice(7, 0, { speaker: 'B', text: fx.brief.quotes[1].zh, quoteId: 'q2' });
  assert.ok(lintScript(sL4c, fx.brief, baseOpts).errors.some((e) => e.includes('相邻')));

  // L5: 大家好 / 下一期 / 你最近
  for (const badWord of ['大家好，来看一下。', '下一期我们再聊。', '你最近也在想这事。']) {
    const sL5 = clone();
    sL5.chapters[1].turns[1].text = badWord;
    assert.ok(lintScript(sL5, fx.brief, baseOpts).errors.some((e) => e.startsWith('L5')), `应拦 L5：${badWord}`);
  }

  // L7: 非 profile 轮次出现「你」+ 画像关键词
  const sL7 = clone();
  sL7.chapters[1].turns[1].text = '你在做示例职业的工作时也会遇到这个现象。';
  assert.ok(lintScript(sL7, fx.brief, baseOpts).errors.some((e) => e.startsWith('L7')));

  // L8a: 「论文说」没挂事实
  const sL8a = clone();
  sL8a.chapters[1].turns[1] = { speaker: 'A', text: '论文说这样拆分就能把全部问题解决。' };
  assert.ok(lintScript(sL8a, fx.brief, baseOpts).errors.some((e) => e.startsWith('L8')));

  // L8b: 「打个比方」没标 metaphor
  const sL8b = clone();
  delete sL8b.chapters[1].turns[3].kind;
  assert.ok(lintScript(sL8b, fx.brief, baseOpts).errors.some((e) => e.startsWith('L8')));

  // L9: 缺 road
  const sL9 = clone();
  sL9.chapters[3].turns = sL9.chapters[3].turns.filter((t) => t.kind !== 'road');
  assert.ok(lintScript(sL9, fx.brief, baseOpts).errors.some((e) => e.startsWith('L9')));

  // L10: inference 没明说
  const sL10 = clone();
  sL10.chapters[3].turns[0].text = '日常审阅长稿时，把核事实和改文风拆成两趟最稳妥。';
  assert.ok(lintScript(sL10, fx.brief, baseOpts).errors.some((e) => e.startsWith('L10')));

  // 8. 旧样稿点名句子（「判了死刑」「全慌了」）过不了 L5
  const sOld = clone();
  sOld.chapters[1].turns[1].text = '学术圈集体给它判了死刑，最聪明的一帮学者算完账全慌了。';
  const oldRes = lintScript(sOld, fx.brief, baseOpts);
  assert.equal(oldRes.ok, false);
  assert.ok(oldRes.errors.some((e) => e.startsWith('L5') && e.includes('夸大')));
  assert.match(formatLintFeedback(oldRes), /文稿检查/);
});

test('v3 runQualityGate：lint 重写过关、复核重写过关、三次仍不过抛 PODCAST_QUALITY_FAILED 且全量入账', async () => {
  const fx = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/podcast-v3-fixture.json'), 'utf8'));
  const lintOpts = { minChars: 500, maxChars: 800, profileTerms: ['示例职业'] };
  const badLintScript = JSON.parse(JSON.stringify(fx.script));
  badLintScript.chapters[1].turns[1].text = '大家好，欢迎收听今天的节目。';

  const dir = tmp();
  try {
    // 1. lint 不过 → 重写一次 → 过，复核首过
    const b1 = createBudgetGuard({ dir: path.join(dir, 'b1'), monthlyCapUsd: 20 });
    let w1 = 0;
    let seenLintFeedback = '';
    const r1 = await runQualityGate({
      apiKey: 'test-key',
      brief: fx.brief,
      lintOpts,
      budget: b1,
      writeFn: async ({ feedback }) => {
        w1 += 1;
        seenLintFeedback = feedback;
        b1.addSpend(0.1);
        return { script: w1 === 1 ? badLintScript : fx.script, cost: { usd: 0.1 } };
      },
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ passed: true, issues: [] }) }] } }],
          usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 200 },
        }),
      }),
    });
    assert.equal(w1, 2);
    assert.match(seenLintFeedback, /L5/);
    assert.equal(r1.lint.ok, true);
    assert.equal(r1.factCheck.passed, true);
    assert.ok(b1.snapshot().monthSpentUsd > 0.2);

    // 2. 复核不过 → 重写 → 过
    const b2 = createBudgetGuard({ dir: path.join(dir, 'b2'), monthlyCapUsd: 20 });
    let w2 = 0;
    let fc2 = 0;
    const r2 = await runQualityGate({
      apiKey: 'test-key',
      brief: fx.brief,
      lintOpts,
      budget: b2,
      writeFn: async () => {
        w2 += 1;
        b2.addSpend(0.1);
        return { script: fx.script, cost: { usd: 0.1 } };
      },
      fetchFn: async () => {
        fc2 += 1;
        const payload = fc2 === 1
          ? { passed: false, issues: [{ severity: 'error', type: 'quote_altered', excerpt: 'x', reason: '引文改字', fix: '恢复原译' }] }
          : { passed: true, issues: [] };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
            usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 200 },
          }),
        };
      },
    });
    assert.equal(w2, 2);
    assert.equal(fc2, 2);
    assert.equal(r2.factCheck.passed, true);

    // 3. 三次都不过（第 1 次 lint 错 → 第 2 次过 lint 但复核错 → 第 3 次复核仍错）→ 抛 PODCAST_QUALITY_FAILED，写稿最多 3 次且全入账
    const b3 = createBudgetGuard({ dir: path.join(dir, 'b3'), monthlyCapUsd: 20 });
    let w3 = 0;
    await assert.rejects(() => runQualityGate({
      apiKey: 'test-key',
      brief: fx.brief,
      lintOpts,
      budget: b3,
      writeFn: async () => {
        w3 += 1;
        b3.addSpend(0.1);
        return { script: w3 === 1 ? badLintScript : fx.script, cost: { usd: 0.1 } };
      },
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ passed: false, issues: [{ severity: 'error', type: 'unsupported_fact', excerpt: 'x', reason: '无依据' }] }) }] } }],
          usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 200 },
        }),
      }),
    }), { code: 'PODCAST_QUALITY_FAILED' });
    assert.equal(w3, 3);
    assert.ok(b3.snapshot().monthSpentUsd > 0.3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v3 质量闸门 L8 比方超限定向删减、仍不过降告警、重写最多 2 次、硬检查绝不放宽', async () => {
  const fx = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/podcast-v3-fixture.json'), 'utf8'));
  const clone = () => JSON.parse(JSON.stringify(fx.script));
  const lintOpts = { minChars: 500, maxChars: 800, profileTerms: ['示例职业'] };
  const okFcFetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ passed: true, issues: [] }) }] } }],
      usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 200 },
    }),
  });

  // 1. 单轮里同时含「打个比方」和「就像」按 1 处算，不再被误计为 2 处
  const baseLint = lintScript(fx.script, fx.brief, lintOpts);
  assert.equal(baseLint.ok, true);
  assert.equal(baseLint.stats.ownMetaphors, 1);
  assert.equal(baseLint.softErrors.length, 0);

  // 2. 造一份仅 L8 主讲比方 3 处超限的稿（其余全部合格）
  const makeThreeMetaphors = () => {
    const s = clone();
    s.chapters[0].turns[2].text = '表面上看，一口气写完省时省力。这就像抄近路，结果却拉开了差距。';
    s.chapters[2].turns[2].text = '任务越长，拆开核对的优势越明显。看起来像是多了一步，其实当场拦住了错。';
    return s;
  };
  const softOnlyScript = makeThreeMetaphors();
  const softLint = lintScript(softOnlyScript, fx.brief, lintOpts);
  assert.equal(softLint.ok, false);
  assert.equal(softLint.errors.length, 1);
  assert.match(softLint.errors[0], /L8 主讲自己的比方 3 处 > 2/);
  assert.match(softLint.errors[0], /1\.3.*2\.4.*3\.3/);
  assert.equal(isOnlySoftLintErrors(softLint), true);
  const targetedFb = formatTargetedLintFeedback(softLint);
  assert.match(targetedFb, /定向修改清单/);
  assert.match(targetedFb, /\[1\.3\]/);
  assert.match(targetedFb, /\[2\.4\]/);
  assert.match(targetedFb, /\[3\.3\]/);

  // 3. 混有硬错误（事实/引文/来源/比方未标 kind=metaphor）时，isOnlySoftLintErrors 为 false 且 downgradeSoftLintErrors 不放行
  const mixedFactErr = makeThreeMetaphors();
  mixedFactErr.chapters[1].turns[1] = { speaker: 'A', text: '论文说这样拆分就能把全部问题解决。' };
  const mixedFactLint = lintScript(mixedFactErr, fx.brief, lintOpts);
  assert.equal(isOnlySoftLintErrors(mixedFactLint), false);
  assert.equal(downgradeSoftLintErrors(mixedFactLint).ok, false);

  const mixedQuoteErr = makeThreeMetaphors();
  mixedQuoteErr.chapters[0].turns[6].text = '把提取和表达分开，能减少错误在各阶段传播。';
  const mixedQuoteLint = lintScript(mixedQuoteErr, fx.brief, lintOpts);
  assert.equal(isOnlySoftLintErrors(mixedQuoteLint), false);
  assert.equal(downgradeSoftLintErrors(mixedQuoteLint).ok, false);

  const mixedTagErr = makeThreeMetaphors();
  delete mixedTagErr.chapters[1].turns[3].kind;
  const mixedTagLint = lintScript(mixedTagErr, fx.brief, lintOpts);
  assert.equal(isOnlySoftLintErrors(mixedTagLint), false);
  assert.equal(downgradeSoftLintErrors(mixedTagLint).ok, false);

  const dir = tmp();
  try {
    // 4. 仅 L8 比方超限 → 先按清单定向修改（mode='targeted' + 传上一稿）→ 删减后通过
    const b1 = createBudgetGuard({ dir: path.join(dir, 'b1'), monthlyCapUsd: 20 });
    const calls1 = [];
    const r1 = await runQualityGate({
      apiKey: 'test-key',
      brief: fx.brief,
      lintOpts,
      budget: b1,
      writeFn: async ({ feedback, previousScript, mode }) => {
        calls1.push({ mode, hasPrev: Boolean(previousScript), feedback });
        b1.addSpend(0.1);
        return { script: calls1.length === 1 ? softOnlyScript : fx.script, cost: { usd: 0.1 } };
      },
      fetchFn: okFcFetch,
    });
    assert.equal(r1.attempts, 2);
    assert.equal(r1.rewritesUsed, 1);
    assert.equal(calls1[0].mode, 'draft');
    assert.equal(calls1[1].mode, 'targeted');
    assert.equal(calls1[1].hasPrev, true);
    assert.match(calls1[1].feedback, /定向修改清单/);
    assert.equal(r1.lint.ok, true);
    assert.equal((r1.lint.downgradedErrors || []).length, 0);

    // 5. 定向修改后仍只剩 L8 比方超限 → 降为告警放行并继续走严格事实复核
    const b2 = createBudgetGuard({ dir: path.join(dir, 'b2'), monthlyCapUsd: 20 });
    const calls2 = [];
    let fc2 = 0;
    const progress2 = [];
    const r2 = await runQualityGate({
      apiKey: 'test-key',
      brief: fx.brief,
      lintOpts,
      budget: b2,
      onProgress: (m) => progress2.push(m),
      writeFn: async ({ mode }) => {
        calls2.push(mode);
        b2.addSpend(0.1);
        return { script: softOnlyScript, cost: { usd: 0.1 } };
      },
      fetchFn: async () => {
        fc2 += 1;
        return okFcFetch();
      },
    });
    assert.deepEqual(calls2, ['draft', 'targeted']);
    assert.equal(r2.attempts, 2);
    assert.equal(r2.rewritesUsed, 1);
    assert.equal(fc2, 1);
    assert.equal(r2.lint.ok, true);
    assert.equal(r2.lint.downgradedErrors.length, 1);
    assert.ok(r2.lint.warnings.some((w) => w.includes('L8 降级告警')));
    assert.ok(progress2.some((m) => m.includes('降为告警放行')));

    // 6. L8 降级放行后若事实复核不通过，仍用剩余修改次数重写；仍不过必须中止（事实复核绝不放宽）
    const b3 = createBudgetGuard({ dir: path.join(dir, 'b3'), monthlyCapUsd: 20 });
    const calls3 = [];
    await assert.rejects(() => runQualityGate({
      apiKey: 'test-key',
      brief: fx.brief,
      lintOpts,
      budget: b3,
      writeFn: async ({ mode }) => {
        calls3.push(mode);
        b3.addSpend(0.1);
        return { script: softOnlyScript, cost: { usd: 0.1 } };
      },
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ passed: false, issues: [{ severity: 'error', type: 'unsupported_fact', excerpt: 'x', reason: '底稿无此数字' }] }) }] } }],
          usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 200 },
        }),
      }),
    }), (err) => err.code === 'PODCAST_QUALITY_FAILED' && err.stage === 'factcheck');
    assert.deepEqual(calls3, ['draft', 'targeted', 'factcheck']);

    // 7. 硬性文稿检查允许最多重写 2 次（第 2 次重写过关则成功）
    const b4 = createBudgetGuard({ dir: path.join(dir, 'b4'), monthlyCapUsd: 20 });
    const badL5 = clone();
    badL5.chapters[1].turns[1].text = '大家好，欢迎收听今天的节目。';
    const badL2 = clone();
    badL2.chapters[0].turns[1].text = '这是一个故意写得很长很长而且中间没有任何标点断句用来专门触发三十二字长句红线拦截规则的示例句子。';
    const calls4 = [];
    const r4 = await runQualityGate({
      apiKey: 'test-key',
      brief: fx.brief,
      lintOpts,
      budget: b4,
      writeFn: async ({ mode }) => {
        calls4.push(mode);
        b4.addSpend(0.1);
        if (calls4.length === 1) return { script: badL5, cost: { usd: 0.1 } };
        if (calls4.length === 2) return { script: badL2, cost: { usd: 0.1 } };
        return { script: fx.script, cost: { usd: 0.1 } };
      },
      fetchFn: okFcFetch,
    });
    assert.deepEqual(calls4, ['draft', 'rewrite', 'rewrite']);
    assert.equal(r4.attempts, 3);
    assert.equal(r4.rewritesUsed, 2);
    assert.equal(r4.lint.ok, true);

    // 8. 事实/引文/来源类硬检查（如 L8 论文说没挂事实 + L4 引文改字）重写 2 次仍不过时绝不降级，必须抛 PODCAST_QUALITY_FAILED
    for (const [label, badScript] of [
      ['L8 论文说没挂事实', mixedFactErr],
      ['L4 原文声改字', mixedQuoteErr],
      ['L8 比方未标 metaphor', mixedTagErr],
    ]) {
      const bx = createBudgetGuard({ dir: path.join(dir, `hard-${label}`), monthlyCapUsd: 20 });
      const modes = [];
      await assert.rejects(() => runQualityGate({
        apiKey: 'test-key',
        brief: fx.brief,
        lintOpts,
        budget: bx,
        writeFn: async ({ mode }) => {
          modes.push(mode);
          bx.addSpend(0.1);
          return { script: badScript, cost: { usd: 0.1 } };
        },
        fetchFn: okFcFetch,
      }), (err) => err.code === 'PODCAST_QUALITY_FAILED' && err.stage === 'lint', `${label} 不得降级放行`);
      assert.deepEqual(modes, ['draft', 'rewrite', 'rewrite'], `${label} 应走满 2 次重写后中止`);
    }

    // 9. generateScript 的 targeted 定向修改模式：走局部编辑提示词（低温度 0.2、不重发整份底稿、剥离 sources）
    const b5 = createBudgetGuard({ dir: path.join(dir, 'b5'), monthlyCapUsd: 20 });
    let capturedReq = null;
    const prevWithSources = { ...softOnlyScript, sources: fx.brief.sources };
    const genRes = await generateScript({
      apiKey: 'test-key',
      brief: fx.brief,
      previousScript: prevWithSources,
      editMode: 'targeted',
      factCheckFeedback: targetedFb,
      injectedSources: fx.brief.sources,
      formatVersion: 3,
      budget: b5,
      fetchFn: async (_url, opts) => {
        capturedReq = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(fx.script) }] } }],
            usageMetadata: { promptTokenCount: 3000, candidatesTokenCount: 2500 },
          }),
        };
      },
    });
    assert.equal(capturedReq.generationConfig.temperature, 0.2);
    const sentPrompt = capturedReq.contents[0].parts[0].text;
    assert.match(sentPrompt, /待定向修改的当前成稿 JSON/);
    assert.match(sentPrompt, /定向修改清单/);
    assert.equal(sentPrompt.includes('=== 底稿 ==='), false);
    assert.equal(sentPrompt.includes('https://example.org/papers/stepwise-2024'), false);
    assert.equal(genRes.script.sources.length, 2);
    assert.match(buildTargetedScriptEditPrompt({ script: softOnlyScript, feedback: targetedFb }), /严禁改动任何 speaker="B"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v3 停顿表与引文声开关（gapAfter / quoteVoice / PODCAST_GEMINI_STYLE / 旧格式 0.28s 兼容 / scriptSha256）', async () => {
  // gapAfter 五种情况
  assert.equal(gapAfter({ speaker: 'A', pause: 'beat' }, { speaker: 'A' }), GAPS.beat);
  assert.equal(gapAfter({ speaker: 'A', pause: 'long' }, { speaker: 'A' }), GAPS.long);
  assert.equal(gapAfter({ speaker: 'A' }, { speaker: 'B' }), GAPS.quoteIn);
  assert.equal(gapAfter({ speaker: 'B' }, { speaker: 'A' }), GAPS.quoteOut);
  assert.equal(gapAfter({ speaker: 'A' }, { speaker: 'A' }), GAPS.turn);

  const ffmpegBin = findBinary('ffmpeg', 'FFMPEG_BIN');
  assert.ok(ffmpegBin);
  const dir = tmp();
  const prevStyle = process.env.PODCAST_GEMINI_STYLE;
  const prevVoiceA = process.env.PODCAST_VOICE_A;
  const prevVoiceB = process.env.PODCAST_VOICE_B;
  const prevExcl = process.env.PODCAST_EXCLUDE_VOICES;
  delete process.env.PODCAST_GEMINI_STYLE;
  delete process.env.PODCAST_VOICE_A;
  delete process.env.PODCAST_VOICE_B;
  delete process.env.PODCAST_EXCLUDE_VOICES;

  try {
    const { execFileSync } = await import('node:child_process');
    const sampleMp3Path = path.join(dir, 'sample.mp3');
    execFileSync(ffmpegBin, [
      '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4',
      '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k',
      sampleMp3Path,
    ]);
    const sampleMp3Buf = fs.readFileSync(sampleMp3Path);
    const samplePcmBuf = Buffer.alloc(24000 * 2 * 0.4);
    for (let i = 0; i < samplePcmBuf.length / 2; i += 1) {
      samplePcmBuf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / 24000) * 6000), i * 2);
    }

    const v3Chapters = [{
      title: '第一章',
      turns: [
        { speaker: 'A', text: '主讲引出[sigh]原话。', pause: 'beat' },
        { speaker: 'B', text: '这是核对过的原话。', quoteId: 'q1' },
        { speaker: 'A', text: '主讲接着讲。' },
      ],
    }];

    // 1. quoteVoice=narrator：无需 Gemini key，不发任何 Gemini 请求，B 轮也用主讲音色，且句内标记被剥离
    let gemHits = 0;
    const pcBodies = [];
    const narrRes = await synthesizeEpisodeAudio({
      chapters: v3Chapters,
      outputPath: path.join(dir, 'narr.mp3'),
      workDir: path.join(dir, 'w-narr'),
      dataDir: dir,
      formatVersion: 3,
      quoteVoice: 'narrator',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: 'gemini:Orus', exclude: ['owner_voice'] },
      geminiApiKey: '',
      djCheckFn: async () => ({ active: false }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url, init = {}) => {
        if (String(url).endsWith('/v1/references/list')) {
          return { ok: true, json: async () => ({ reference_ids: ['claudio'] }) };
        }
        if (String(url).endsWith('/v1/tts')) {
          pcBodies.push(JSON.parse(init.body));
          return { ok: true, arrayBuffer: async () => sampleMp3Buf };
        }
        gemHits += 1;
        throw new Error('narrator 模式不应请求 Gemini');
      },
    });
    assert.equal(gemHits, 0);
    assert.equal(pcBodies.length, 3);
    assert.ok(pcBodies.every((b) => b.reference_id === 'claudio'));
    assert.ok(!pcBodies[0].text.includes('[sigh]'));
    assert.equal(narrRes.scriptSha256, computeChaptersSha256(v3Chapters));

    // 2. quoteVoice=voice：默认带 speechMetadata.style；PODCAST_GEMINI_STYLE=0 时不带
    const capturedGemBodies = [];
    const runVoice = async (outName) => synthesizeEpisodeAudio({
      chapters: v3Chapters,
      outputPath: path.join(dir, outName),
      workDir: path.join(dir, `w-${outName}`),
      dataDir: dir,
      formatVersion: 3,
      quoteVoice: 'voice',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: 'gemini:Orus', exclude: ['owner_voice'] },
      geminiApiKey: 'test-key',
      djCheckFn: async () => ({ active: false }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url, init = {}) => {
        if (String(url).endsWith('/v1/references/list')) {
          return { ok: true, json: async () => ({ reference_ids: ['claudio'] }) };
        }
        if (String(url).endsWith('/v1/tts')) {
          return { ok: true, arrayBuffer: async () => sampleMp3Buf };
        }
        if (String(url).includes(':generateContent')) {
          capturedGemBodies.push(JSON.parse(init.body));
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: samplePcmBuf.toString('base64') } }] } }],
              usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 200 },
            }),
          };
        }
        throw new Error(`unexpected ${url}`);
      },
    });

    await runVoice('voice-styled.mp3');
    assert.ok(capturedGemBodies[0].contents[0].parts[0].speechMetadata?.style);

    process.env.PODCAST_GEMINI_STYLE = '0';
    await runVoice('voice-plain.mp3');
    assert.equal(capturedGemBodies[1].contents[0].parts[0].speechMetadata, undefined);

    // 3. 旧格式稿（不传 formatVersion）使用 0.28s 停顿静音文件
    const legacyWork = path.join(dir, 'w-legacy');
    const legacyRes = await synthesizeEpisodeAudio({
      chapters: [{ title: '旧章', turns: [{ speaker: 'A', text: '一' }, { speaker: 'A', text: '二' }] }],
      outputPath: path.join(dir, 'legacy.mp3'),
      workDir: legacyWork,
      dataDir: dir,
      singleHost: true,
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', exclude: ['owner_voice'] },
      djCheckFn: async () => ({ active: false }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url) => {
        if (String(url).endsWith('/v1/references/list')) return { ok: true, json: async () => ({ reference_ids: ['claudio'] }) };
        return { ok: true, arrayBuffer: async () => sampleMp3Buf };
      },
    });
    assert.equal(fs.existsSync(path.join(legacyRes.runDir, 'gap-0_28.mp3')), true);
    assert.equal(fs.existsSync(path.join(legacyRes.runDir, 'gap-0_45.mp3')), false);
  } finally {
    if (prevStyle === undefined) delete process.env.PODCAST_GEMINI_STYLE;
    else process.env.PODCAST_GEMINI_STYLE = prevStyle;
    if (prevVoiceA === undefined) delete process.env.PODCAST_VOICE_A;
    else process.env.PODCAST_VOICE_A = prevVoiceA;
    if (prevVoiceB === undefined) delete process.env.PODCAST_VOICE_B;
    else process.env.PODCAST_VOICE_B = prevVoiceB;
    if (prevExcl === undefined) delete process.env.PODCAST_EXCLUDE_VOICES;
    else process.env.PODCAST_EXCLUDE_VOICES = prevExcl;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v3 课程表（importSeason / nextAfter / appendNextHook / listener.md）', () => {
  const dir = tmp();
  try {
    const q = createTopicQueue({ dir });
    const oldDone = q.add({ domain: 'AI', title: '旧第一期' });
    q.markStatus(oldDone.id, 'done', { episodeId: '2026-12-09-ai-01' });
    q.add({ domain: 'AI', title: '旧待讲题' });

    const res = q.importSeason([
      {
        id: oldDone.id,
        domain: 'AI',
        title: '新第一期标题',
        form: 'question',
        mechanism: '反向传播机制',
        pinnedSources: [{ url: 'https://example.org/p1.pdf', kind: 'paper', title: 'P1', year: 2015 }],
        pinnedOnly: true,
      },
      {
        id: 'mgmt-01',
        domain: '管理',
        title: '第二期管理题',
        form: 'case',
        mechanism: '心理安全机制',
        pinnedSources: [{ url: 'https://example.org/b1', kind: 'background', title: 'B1', year: 2007 }],
        pinnedOnly: true,
        hook: '下一期换个方向，讲管理。',
      },
      {
        id: 'psy-01',
        domain: '心理',
        title: '第三期心理题',
        form: 'biography',
        mechanism: '回归均值',
        pinnedOnly: true,
      },
    ]);

    assert.equal(res.keptDone, 1);
    assert.equal(res.addedPending, 2);
    assert.ok(res.backupFile && fs.existsSync(res.backupFile));
    const list = q.list();
    assert.equal(list.length, 3);
    assert.equal(list[0].id, oldDone.id);
    assert.equal(list[0].status, 'done');
    assert.equal(list[0].episodeId, '2026-12-09-ai-01');
    assert.equal(list[0].pinnedOnly, true);
    assert.equal(list[1].id, 'mgmt-01');
    assert.equal(list[1].status, 'pending');

    // nextAfter 取对
    assert.equal(q.nextAfter(oldDone.id)?.id, 'mgmt-01');
    assert.equal(q.nextAfter('mgmt-01')?.id, 'psy-01');
    assert.equal(q.nextAfter('psy-01'), null);

    // appendNextHook：原样来自 hook；没有 hook 就不追加
    const baseScript = { chapters: [{ title: '末章', turns: [{ speaker: 'A', text: '路上想？', kind: 'road' }] }] };
    const withHook = appendNextHook(baseScript, q.nextAfter(oldDone.id).hook);
    assert.equal(withHook.chapters[0].turns.length, 2);
    assert.equal(withHook.chapters[0].turns[0].pause, 'beat');
    assert.deepEqual(withHook.chapters[0].turns[1], { speaker: 'A', text: '下一期换个方向，讲管理。', kind: 'next' });
    const noHook = appendNextHook(baseScript, q.nextAfter('mgmt-01').hook || '');
    assert.equal(noHook.chapters[0].turns.length, 1);

    // listener.md 解析与关键词抽取
    fs.writeFileSync(path.join(dir, 'listener.md'), '听众画像第一行。\n听众画像第二行。\n关键词：示例职业, 派 AI, 示例设备\n');
    const prof = loadPodcastProfile({ dir });
    assert.equal(prof.listenerBlock, '听众画像第一行。\n听众画像第二行。');
    assert.deepEqual(prof.profileTerms, ['示例职业', '派 AI', '示例设备']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v3 存取（4 张名词卡存盘 / toPublicEpisode 脱敏 / latestCarry 同方向 / clearProgress）', () => {
  const dir = tmp();
  try {
    const store = createPodcastStore({ dir });
    const fakeMp3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00' + 'Z'.repeat(512));
    const v3Glossary = Array.from({ length: 4 }, (_, i) => ({ term: `词${i + 1}`, en: `Term ${i + 1}`, definition: '释义' }));

    const epAi = makeSampleEpisode({
      id: '2026-12-09-ai-01',
      date: '2026-12-09',
      domain: 'AI',
      formatVersion: 3,
      form: 'question',
      quoteVoice: 'voice',
      scriptSha256: 'abc123deadbeef',
      glossary: v3Glossary,
      sources: [{ title: 'Bg', url: 'https://example.org/bg', readScope: 'fulltext', kind: 'background' }],
      carry: {
        oneLine: '带走的一句话',
        recapQuestion: '回问问题',
        recapAnswer: '回问答案',
        roadQuestion: '路上想的问题？',
      },
    });
    const epMgmt = makeSampleEpisode({
      id: '2026-12-12-mgmt-01',
      date: '2026-12-12',
      domain: '管理',
      formatVersion: 3,
      form: 'case',
      glossary: v3Glossary,
      carry: { oneLine: '管理带走一句', recapQuestion: '管理回问', recapAnswer: '管理答案', roadQuestion: '管理路上想？' },
    });

    const saved = store.saveEpisode(epAi, fakeMp3, {
      script: { formatVersion: 3, chapters: [] },
      brief: { formatVersion: 3, facts: [] },
      strictKnowledge: true,
    });
    assert.equal(saved.formatVersion, 3);
    assert.equal(fs.existsSync(path.join(dir, '2026-12-09-ai-01', 'brief.json')), true);
    store.saveEpisode(epMgmt, fakeMp3, { strictKnowledge: true });

    // toPublicEpisode 带 form、carry.oneLine/roadQuestion、sources[].kind，不带 recapAnswer/recapQuestion/scriptSha256/quoteVoice
    const pub = toPublicEpisode(saved);
    assert.equal(pub.form, 'question');
    assert.equal(pub.carry.oneLine, '带走的一句话');
    assert.equal(pub.carry.roadQuestion, '路上想的问题？');
    assert.equal('recapQuestion' in pub.carry, false);
    assert.equal('recapAnswer' in pub.carry, false);
    assert.equal('scriptSha256' in pub, false);
    assert.equal('quoteVoice' in pub, false);
    assert.equal(pub.sources[0].kind, 'background');

    // latestCarry 只取同方向且严格早于 beforeDate
    assert.equal(store.latestCarry('AI', '2026-12-24')?.oneLine, '带走的一句话');
    assert.equal(store.latestCarry('AI', '2026-12-09'), null);
    assert.equal(store.latestCarry('管理', '2026-12-24')?.oneLine, '管理带走一句');
    assert.equal(store.latestCarry('心理', '2026-12-24'), null);

    // clearProgress 清掉进度
    store.saveProgress('2026-12-09-ai-01', { positionSec: 320, playbackRate: 1.25 });
    assert.equal(store.get('2026-12-09-ai-01').progress.positionSec, 320);
    assert.equal(store.clearProgress('2026-12-09-ai-01'), true);
    assert.equal(store.get('2026-12-09-ai-01').progress.positionSec, 0);
    assert.equal(store.clearProgress('2026-12-09-ai-01'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PODCAST_TTS_FALLBACK_MODEL 仅在主模型返回 429/配额错误时触发，音色与白名单不变，非配额错不回退', async () => {
  const dir = tmp();
  const prevFallback = process.env.PODCAST_TTS_FALLBACK_MODEL;
  const prevVoiceA = process.env.PODCAST_VOICE_A;
  const prevVoiceB = process.env.PODCAST_VOICE_B;
  const prevExcl = process.env.PODCAST_EXCLUDE_VOICES;
  try {
    delete process.env.PODCAST_VOICE_A;
    delete process.env.PODCAST_VOICE_B;
    delete process.env.PODCAST_EXCLUDE_VOICES;
    process.env.PODCAST_TTS_FALLBACK_MODEL = 'gemini-3.8-flash-lite-tts';

    const { execFileSync } = await import('node:child_process');
    const ffmpegBin = findBinary('ffmpeg', 'FFMPEG_BIN');
    const sampleMp3Path = path.join(dir, 'sample.mp3');
    execFileSync(ffmpegBin, [
      '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.4',
      '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', sampleMp3Path,
    ]);
    const sampleMp3Buf = fs.readFileSync(sampleMp3Path);
    const samplePcm = Buffer.alloc(24000 * 2 * 0.4);
    for (let i = 0; i < samplePcm.length / 2; i += 1) {
      samplePcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / 24000) * 6000), i * 2);
    }
    const samplePcmB64 = samplePcm.toString('base64');

    const chapters = [{
      title: '章一',
      turns: [
        { speaker: 'A', text: '主讲开场。' },
        { speaker: 'B', text: '第一段引文原话。' },
        { speaker: 'B', text: '第二段引文原话。' },
      ],
    }];

    // 1. 主模型正常时：绝不调回退模型，ttsFallback 为 null
    const normalUrls = [];
    const resNormal = await synthesizeEpisodeAudio({
      chapters,
      outputPath: path.join(dir, 'normal.mp3'),
      workDir: path.join(dir, 'work-normal'),
      dataDir: dir,
      formatVersion: 3,
      quoteVoice: 'voice',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: 'gemini:Orus', exclude: ['owner_voice'] },
      geminiApiKey: 'test-key',
      djCheckFn: async () => ({ active: false }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url) => {
        const u = String(url);
        if (u.endsWith('/v1/references/list')) return { ok: true, json: async () => ({ reference_ids: ['claudio'] }) };
        if (u.endsWith('/v1/tts')) return { ok: true, arrayBuffer: async () => sampleMp3Buf };
        normalUrls.push(u);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ inlineData: { data: samplePcmB64, mimeType: 'audio/L16;rate=24000' } }] } }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 120 },
          }),
        };
      },
    });
    assert.equal(resNormal.ttsProvider, 'pc5090+gemini-3.8-flash-tts');
    assert.equal(resNormal.ttsFallback, null);
    assert.equal(normalUrls.every((u) => u.includes('gemini-3.8-flash-tts:generateContent')), true);
    assert.equal(normalUrls.some((u) => u.includes('flash-lite-tts')), false);

    // 2. 主模型返回 429 配额错时：同音色 Orus 切至回退模型，返回 ttsFallback，且本期后续引文不再重复撞 429
    const fbUrls = [];
    const fbVoices = [];
    const resFb = await synthesizeEpisodeAudio({
      chapters,
      outputPath: path.join(dir, 'fb.mp3'),
      workDir: path.join(dir, 'work-fb'),
      dataDir: dir,
      formatVersion: 3,
      quoteVoice: 'voice',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: 'gemini:Orus', exclude: ['owner_voice'] },
      geminiApiKey: 'test-key',
      djCheckFn: async () => ({ active: false }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url, init) => {
        const u = String(url);
        if (u.endsWith('/v1/references/list')) return { ok: true, json: async () => ({ reference_ids: ['claudio'] }) };
        if (u.endsWith('/v1/tts')) return { ok: true, arrayBuffer: async () => sampleMp3Buf };
        fbUrls.push(u);
        const body = JSON.parse(init.body);
        fbVoices.push(body.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName);
        if (u.includes('gemini-3.8-flash-tts:generateContent')) {
          return {
            ok: false,
            status: 429,
            text: async () => JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ inlineData: { data: samplePcmB64, mimeType: 'audio/L16;rate=24000' } }] } }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 120 },
          }),
        };
      },
    });
    assert.equal(resFb.ttsProvider, 'pc5090+gemini-3.8-flash-lite-tts');
    assert.deepEqual(resFb.voices, ['claudio', 'gemini:Orus']);
    assert.equal(resFb.ttsFallback?.from, 'gemini-3.8-flash-tts');
    assert.equal(resFb.ttsFallback?.to, 'gemini-3.8-flash-lite-tts');
    assert.equal(fbUrls.filter((u) => u.includes('gemini-3.8-flash-tts:generateContent')).length, 1);
    assert.equal(fbUrls.filter((u) => u.includes('gemini-3.8-flash-lite-tts:generateContent')).length, 2);
    assert.deepEqual(fbVoices, ['Orus', 'Orus', 'Orus']);

    // 3. 主模型返回非配额错（500）时：绝不切回退模型，直接报错中止
    const errUrls = [];
    await assert.rejects(() => synthesizeEpisodeAudio({
      chapters,
      outputPath: path.join(dir, 'err500.mp3'),
      workDir: path.join(dir, 'work-500'),
      dataDir: dir,
      formatVersion: 3,
      quoteVoice: 'voice',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', voiceB: 'gemini:Orus', exclude: ['owner_voice'] },
      geminiApiKey: 'test-key',
      djCheckFn: async () => ({ active: false }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url) => {
        const u = String(url);
        if (u.endsWith('/v1/references/list')) return { ok: true, json: async () => ({ reference_ids: ['claudio'] }) };
        if (u.endsWith('/v1/tts')) return { ok: true, arrayBuffer: async () => sampleMp3Buf };
        errUrls.push(u);
        return { ok: false, status: 500, text: async () => 'Internal Server Error' };
      },
    }), /合成失败/);
    assert.equal(errUrls.some((u) => u.includes('flash-lite-tts')), false);
  } finally {
    if (prevFallback === undefined) delete process.env.PODCAST_TTS_FALLBACK_MODEL;
    else process.env.PODCAST_TTS_FALLBACK_MODEL = prevFallback;
    if (prevVoiceA === undefined) delete process.env.PODCAST_VOICE_A;
    else process.env.PODCAST_VOICE_A = prevVoiceA;
    if (prevVoiceB === undefined) delete process.env.PODCAST_VOICE_B;
    else process.env.PODCAST_VOICE_B = prevVoiceB;
    if (prevExcl === undefined) delete process.env.PODCAST_EXCLUDE_VOICES;
    else process.env.PODCAST_EXCLUDE_VOICES = prevExcl;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5090 语音档被其他任务占用时排队等待不失败，且中途 503 重试恢复', async () => {
  const dir = tmp();
  const prevVoiceA = process.env.PODCAST_VOICE_A;
  const prevVoiceB = process.env.PODCAST_VOICE_B;
  const prevExcl = process.env.PODCAST_EXCLUDE_VOICES;
  try {
    delete process.env.PODCAST_VOICE_A;
    delete process.env.PODCAST_VOICE_B;
    delete process.env.PODCAST_EXCLUDE_VOICES;

    // 1. waitForPc5090：外部任务占用 tts 档两次后释放，应等待而非失败或抢拉
    let nowMs = 1000;
    let occCalls = 0;
    let gpuctlCalls = 0;
    const waited = await waitForPc5090({
      cfg: { baseUrl: 'http://127.0.0.1:18081' },
      maxWaitMs: 300_000,
      pollMs: 60_000,
      djCheckFn: async () => ({ active: false }),
      occupancyCheckFn: async () => {
        occCalls += 1;
        return occCalls <= 2
          ? { busy: true, reason: '5090 正被其他任务登记占用（audio-drama）' }
          : { busy: false, reason: '' };
      },
      ensureTunnelFn: async () => {},
      laneStateFn: async () => 'up',
      runGpuctlFn: async () => { gpuctlCalls += 1; },
      sleepFn: async (ms) => { nowMs += ms; },
      now: () => nowMs,
    });
    assert.equal(waited.ready, true);
    assert.equal(occCalls, 3);
    assert.equal(gpuctlCalls, 0);

    // 2. 合成中途 5090 返回 503 两次后恢复：应等待通道就绪并重试成功，不中止整期
    const { execFileSync } = await import('node:child_process');
    const ffmpegBin = findBinary('ffmpeg', 'FFMPEG_BIN');
    const sampleMp3Path = path.join(dir, 'sample.mp3');
    execFileSync(ffmpegBin, [
      '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.4',
      '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', sampleMp3Path,
    ]);
    const sampleMp3Buf = fs.readFileSync(sampleMp3Path);
    let ttsAttempts = 0;
    let rewaitCalls = 0;
    const res = await synthesizeEpisodeAudio({
      chapters: [{ title: '章一', turns: [{ speaker: 'A', text: '测试中途让路恢复。' }] }],
      outputPath: path.join(dir, 'recovered.mp3'),
      workDir: path.join(dir, 'work-rec'),
      dataDir: dir,
      formatVersion: 3,
      quoteVoice: 'narrator',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'claudio', exclude: ['owner_voice'] },
      djCheckFn: async () => ({ active: false }),
      occupancyCheckFn: async () => ({ busy: false, reason: '' }),
      pc5090TurnRetryDelays: [1, 1, 1],
      waitForPc5090Fn: async () => { rewaitCalls += 1; return { ready: true }; },
      sleepFn: async () => {},
      fetchFn: async (url) => {
        if (String(url).endsWith('/v1/references/list')) return { ok: true, json: async () => ({ reference_ids: ['claudio'] }) };
        ttsAttempts += 1;
        if (ttsAttempts <= 2) return { ok: false, status: 503, text: async () => 'lane busy' };
        return { ok: true, arrayBuffer: async () => sampleMp3Buf };
      },
    });
    assert.equal(ttsAttempts, 3);
    assert.equal(rewaitCalls, 2); // 首次进入 + 第 2 次 503 后重新等待通道
    assert.equal(fs.existsSync(res.audioPath), true);
  } finally {
    if (prevVoiceA === undefined) delete process.env.PODCAST_VOICE_A;
    else process.env.PODCAST_VOICE_A = prevVoiceA;
    if (prevVoiceB === undefined) delete process.env.PODCAST_VOICE_B;
    else process.env.PODCAST_VOICE_B = prevVoiceB;
    if (prevExcl === undefined) delete process.env.PODCAST_EXCLUDE_VOICES;
    else process.env.PODCAST_EXCLUDE_VOICES = prevExcl;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5090 Drama 3 本地双声部参数（temperature/top_p、默认从容说书 lead、标点归一化与长轮切分、降级告警）', async () => {
  // 1. 纯文本规范与切分
  assert.equal(normalizePc5090Text('先留个钩子，'), '先留个钩子。');
  assert.equal(normalizePc5090Text('论文原文这样写：'), '论文原文这样写。');
  assert.equal(normalizePc5090Text('故事停在这里——'), '故事停在这里。');
  assert.equal(normalizePc5090Text('“好消息，”'), '“好消息。”');
  assert.equal(normalizePc5090Text('主讲[warm]轻松地说。'), '主讲轻松地说。');

  assert.equal(resolvePc5090Lead(), DEFAULT_PC5090_LEAD);
  assert.equal(resolvePc5090Lead(''), '');
  assert.equal(resolvePc5090Lead('none'), '');
  assert.equal(resolvePc5090Lead('0'), '');
  assert.equal(resolvePc5090Lead('[warm]'), '[warm]');

  const shortPieces = splitTextForPc5090('这是一段不超过上限的短话。', 48);
  assert.deepEqual(shortPieces, ['这是一段不超过上限的短话。']);

  const longTurn = '一九五七年那台机器刚接通电源的时候，实验室里没有人敢打包票它能认出两张完全不同的卡片。结果不过半个小时，它靠着反复调旋钮，真把整组样本分开了，大家才意识到这套思路走得通。';
  const longPieces = splitTextForPc5090(longTurn, 48);
  assert.ok(longPieces.length >= 2, `期望长轮被切分，实际 ${longPieces.length}`);
  assert.ok(longPieces.every((p) => !/[,，:：;；—–-]$/.test(p)));

  // 2. 双 5090 音色端到端合成：无需 Gemini key、按角色传 temperature/top_p、默认不塞 lead、长轮切分、响应头降级记告警
  const dir = tmp();
  const savedEnv = {
    PODCAST_VOICE_A: process.env.PODCAST_VOICE_A,
    PODCAST_VOICE_B: process.env.PODCAST_VOICE_B,
    PODCAST_EXCLUDE_VOICES: process.env.PODCAST_EXCLUDE_VOICES,
    PODCAST_PC5090_LEAD: process.env.PODCAST_PC5090_LEAD,
    PODCAST_PC5090_TEMPERATURE: process.env.PODCAST_PC5090_TEMPERATURE,
    PODCAST_PC5090_TOP_P: process.env.PODCAST_PC5090_TOP_P,
  };
  for (const k of Object.keys(savedEnv)) delete process.env[k];

  try {
    const { execFileSync } = await import('node:child_process');
    const ffmpegBin = findBinary('ffmpeg', 'FFMPEG_BIN');
    const sampleMp3Path = path.join(dir, 'sample.mp3');
    execFileSync(ffmpegBin, [
      '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=0.4',
      '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', sampleMp3Path,
    ]);
    const sampleMp3Buf = fs.readFileSync(sampleMp3Path);

    const reqBodies = [];
    const logs = [];
    const res = await synthesizeEpisodeAudio({
      chapters: [{
        title: '第一章',
        turns: [
          { speaker: 'A', text: '先看个反常现象，' },
          { speaker: 'B', text: '原文如是记载：' },
          { speaker: 'A', text: longTurn },
        ],
      }],
      outputPath: path.join(dir, 'dual-5090.mp3'),
      workDir: path.join(dir, 'work-dual'),
      dataDir: dir,
      formatVersion: 3,
      quoteVoice: 'voice',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'pod-f3', voiceB: 'pod-m6', exclude: ['owner_voice'] },
      geminiApiKey: '',
      djCheckFn: async () => ({ active: false }),
      occupancyCheckFn: async () => ({ busy: false, reason: '' }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      onProgress: (msg) => logs.push(msg),
      fetchFn: async (url, init = {}) => {
        if (String(url).endsWith('/v1/references/list')) {
          return { ok: true, json: async () => ({ reference_ids: ['pod-f3', 'pod-m6'] }) };
        }
        if (String(url).endsWith('/v1/tts')) {
          const body = JSON.parse(init.body);
          reqBodies.push(body);
          const degraded = reqBodies.length === 1;
          return {
            ok: true,
            headers: {
              get: (h) => {
                if (h.toLowerCase() === 'x-tts-degraded') return degraded ? '1' : '0';
                if (h.toLowerCase() === 'x-tts-engine') return degraded ? 's2pro' : 'drama3-int4';
                return null;
              },
            },
            arrayBuffer: async () => sampleMp3Buf,
          };
        }
        throw new Error(`不应请求外部接口: ${url}`);
      },
    });

    assert.equal(res.ttsProvider, 'pc5090');
    assert.deepEqual(res.voices, ['pod-f3', 'pod-m6']);
    assert.equal(res.ttsUsd, 0);
    assert.equal(fs.existsSync(res.audioPath), true);
    assert.equal(fs.existsSync(path.join(res.runDir, 'gap-0_16.mp3')), true);

    assert.ok(reqBodies.length >= 4, `第 3 轮应被切分，实际共 ${reqBodies.length} 次合成`);
    assert.equal(reqBodies[0].reference_id, 'pod-f3');
    assert.equal(reqBodies[0].text, `${DEFAULT_PC5090_LEAD} 先看个反常现象。`);
    assert.equal(reqBodies[0].temperature, DEFAULT_PC5090_TEMPERATURE);
    assert.equal(reqBodies[0].top_p, DEFAULT_PC5090_TOP_P);

    assert.equal(reqBodies[1].reference_id, 'pod-m6');
    assert.equal(reqBodies[1].text, `${DEFAULT_PC5090_LEAD} 原文如是记载。`);
    assert.equal(reqBodies[1].temperature, DEFAULT_PC5090_QUOTE_TEMPERATURE);
    assert.equal(reqBodies[1].top_p, DEFAULT_PC5090_QUOTE_TOP_P);

    assert.ok(logs.some((m) => m.includes('降级状态') && m.includes('s2pro')));

    // 3. 环境变量覆盖 lead 与采样参数生效，设为 none 时置空
    process.env.PODCAST_PC5090_LEAD = '[gentle]';
    process.env.PODCAST_PC5090_TEMPERATURE = '0.82';
    process.env.PODCAST_PC5090_TOP_P = '0.88';
    const overrideBodies = [];
    await synthesizeEpisodeAudio({
      chapters: [{ title: '章一', turns: [{ speaker: 'A', text: '测试覆盖。' }] }],
      outputPath: path.join(dir, 'override.mp3'),
      workDir: path.join(dir, 'work-override'),
      dataDir: dir,
      formatVersion: 3,
      quoteVoice: 'narrator',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'pod-f3', exclude: ['owner_voice'] },
      djCheckFn: async () => ({ active: false }),
      occupancyCheckFn: async () => ({ busy: false, reason: '' }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url, init = {}) => {
        if (String(url).endsWith('/v1/references/list')) return { ok: true, json: async () => ({ reference_ids: ['pod-f3'] }) };
        overrideBodies.push(JSON.parse(init.body));
        return { ok: true, arrayBuffer: async () => sampleMp3Buf };
      },
    });
    assert.equal(overrideBodies[0].text, '[gentle] 测试覆盖。');
    assert.equal(overrideBodies[0].temperature, 0.82);
    assert.equal(overrideBodies[0].top_p, 0.88);

    process.env.PODCAST_PC5090_LEAD = 'none';
    const noLeadBodies = [];
    await synthesizeEpisodeAudio({
      chapters: [{ title: '章一', turns: [{ speaker: 'A', text: '关闭提示。' }] }],
      outputPath: path.join(dir, 'nolead.mp3'),
      workDir: path.join(dir, 'work-nolead'),
      dataDir: dir,
      formatVersion: 3,
      quoteVoice: 'narrator',
      pc5090Cfg: { baseUrl: 'http://tts.test' },
      voiceConfig: { voiceA: 'pod-f3', exclude: ['owner_voice'] },
      djCheckFn: async () => ({ active: false }),
      occupancyCheckFn: async () => ({ busy: false, reason: '' }),
      waitForPc5090Fn: async () => ({ ready: true }),
      sleepFn: async () => {},
      fetchFn: async (url, init = {}) => {
        if (String(url).endsWith('/v1/references/list')) return { ok: true, json: async () => ({ reference_ids: ['pod-f3'] }) };
        noLeadBodies.push(JSON.parse(init.body));
        return { ok: true, arrayBuffer: async () => sampleMp3Buf };
      },
    });
    assert.equal(noLeadBodies[0].text, '关闭提示。');
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C1 拦截未核对出处声明（L5 禁词 + L10 移除通行的说法/没有核对 + 提示词封堵，不误伤合法 scope）', () => {
  const brief = {
    form: 'question',
    sources: [{ index: 1, title: 'Deep learning', url: 'https://example.org/dl', readScope: 'abstract_only' }],
    facts: [{ id: 'f1', fact: '发表于 2015 年', quote: 'accepted 1 May 2015', sourceIndex: 1 }],
    quotes: [
      { id: 'q1', quote: 'Original one.', zh: '原文一。', sourceIndex: 1 },
      { id: 'q2', quote: 'Original two.', zh: '原文二。', sourceIndex: 1 },
    ],
  };
  const fillerA = '这件事不复杂。一步步往下算。结果很清楚。每次调一点。慢慢就准了。误差会变小。方向也很稳。旋钮跟着转。再看下一批。重复很多次。';
  const makeScript = (turnText, kind = 'inference') => ({
    formatVersion: 3,
    title: '测试标题',
    summary: '测试提要。',
    chapters: [
      {
        title: '第一章',
        turns: [
          { speaker: 'A', text: '今天聊一堂 AI 基础课，讲清模型出错后怎么自己调准。平时用模型时，我们常好奇它怎么越学越准。听完这一期，你能带走看懂训练机制的实用直觉。', kind: 'intro', pause: 'beat' },
          { speaker: 'A', text: '开头有个反常现象，为什么会这样？', kind: 'hook', pause: 'beat' },
          { speaker: 'A', text: '今天只追这一个问题：它怎么知道该改哪儿？', kind: 'question', pause: 'beat' },
          { speaker: 'B', text: '原文一。', quoteId: 'q1' },
          ...Array.from({ length: 18 }, () => ({ speaker: 'A', text: fillerA })),
          { speaker: 'A', text: '这一章先说清：模型不是瞎改，背后有一套往回找错的办法。', kind: 'chapter_wrap' },
        ],
      },
      {
        title: '第二章',
        turns: [
          { speaker: 'A', text: '顺带交个底，这几篇我都没读到原文，今天不讲它们的内容。', kind: 'scope', pause: 'beat' },
          { speaker: 'B', text: '原文二。', quoteId: 'q2' },
          ...Array.from({ length: 18 }, () => ({ speaker: 'A', text: fillerA })),
          { speaker: 'A', text: '这一章讲清了：每一步调多少，要靠误差往回一层层传。', kind: 'chapter_wrap' },
        ],
      },
      {
        title: '第三章',
        turns: [
          { speaker: 'A', text: '还有一条边界得说清。', kind: 'limits', pause: 'beat' },
          { speaker: 'A', text: turnText, kind, factIds: ['f1'] },
          ...Array.from({ length: 18 }, () => ({ speaker: 'A', text: fillerA })),
          { speaker: 'A', text: '这一章收住一件事：边界必须看清，不能夸大结论。', kind: 'chapter_wrap' },
        ],
      },
      {
        title: '第四章',
        turns: [
          { speaker: 'A', text: '带走一句话：出错后往回算账再微调。', kind: 'takeaway', pause: 'beat' },
          { speaker: 'A', text: '留个问题：你的经验有多少是靠试错拧出来的？', kind: 'road' },
        ],
      },
    ],
    glossary: [
      { term: '权重', en: 'Weights', definition: '可调参数。' },
      { term: '梯度', en: 'Gradient', definition: '误差变化方向。' },
      { term: '反向传播', en: 'Backpropagation', definition: '从后往前算梯度。' },
    ],
    carry: {
      oneLine: '出错后往回算账再微调。',
      recapQuestion: '机器怎么知道改哪儿？',
      recapAnswer: '用反向传播算梯度。',
      roadQuestion: '你的经验有多少是靠试错拧出来的？',
    },
  });

  // 1. 第 1 期真实原句必须被 L5 与 L10 同时拦下
  const badEp1 = lintScript(
    makeScript('第三，它写在二〇一五年。今天的大模型也走神经网络这条路，这是通行的说法。这一句我没有核对出处，先标在这儿。', 'inference'),
    brief,
    { quoteMode: 'voice', hasPrevCarry: false },
  );
  assert.equal(badEp1.ok, false);
  assert.ok(badEp1.errors.some((e) => e.includes('L5 未核对出处')));
  assert.ok(badEp1.errors.some((e) => e.includes('L10 inference')));

  // 2. 其他变体（「未核实」「没查证」）一律拦下
  for (const phrase of ['这句话我未经核实，姑且一说。', '这条消息没查证，先放这儿。', '下面这句没核对过。']) {
    const r = lintScript(makeScript(phrase, 'limits'), brief, { quoteMode: 'voice', hasPrevCarry: false });
    assert.ok(r.errors.some((e) => e.includes('L5 未核对出处')), `应拦截：${phrase}`);
  }

  // 3. 删掉未核对句子并保留合法 scope（「没读到原文」）后 0 错误通过
  const clean = lintScript(
    makeScript('第三，它写在二〇一五年。这篇讲的，只是二〇一五年以前的路。', 'limits'),
    brief,
    { quoteMode: 'voice', hasPrevCarry: false },
  );
  assert.equal(clean.ok, true, `干净稿件不应报错：${clean.errors.join('；')}`);

  // 4. 写稿与事实复核提示词明确禁止未核实声明
  const writePrompt = buildStoryScriptPrompt({ brief, domain: 'AI' });
  assert.match(writePrompt, /没核对出处/);
  const checkPrompt = buildFactCheckPrompt({ brief, script: makeScript('干净句。', 'limits') });
  assert.match(checkPrompt, /没核对出处/);
});

test('B1 进度条精细调速、取消区与章节吸附（web/scrubber.js）', () => {
  assert.deepEqual(computeScrubSpeed(10), { speed: 1, precision: 'normal', cancelled: false });
  assert.deepEqual(computeScrubSpeed(60), { speed: 0.5, precision: 'half', cancelled: false });
  assert.deepEqual(computeScrubSpeed(130), { speed: 0.25, precision: 'quarter', cancelled: false });
  assert.deepEqual(computeScrubSpeed(250), { speed: 0, precision: 'cancel', cancelled: true });

  const chapters = [
    { title: '一', startSec: 0 },
    { title: '二', startSec: 68 },
    { title: '三', startSec: 187 },
  ];
  assert.equal(snapToChapter(69.2, chapters).sec, 68);
  assert.equal(snapToChapter(69.2, chapters).snapped, true);
  assert.equal(snapToChapter(72, chapters).snapped, false);
  assert.equal(snapToChapter(69.2, chapters, { allowSnap: false }).snapped, false);

  // 普通横向拖动：按位置线性映射并吸附到章节
  const s1 = computeScrubStep({
    rawSec: 0, clientX: 60, lastX: 50, startY: 500, clientY: 502,
    trackLeft: 0, trackWidth: 200, duration: 600, chapters,
  });
  assert.equal(s1.precision, 'normal');
  assert.equal(s1.cancelled, false);
  assert.equal(s1.sec, 180);

  // 上滑进入半速精细调：增量按 0.5× 慢走
  const s2 = computeScrubStep({
    rawSec: 180, clientX: 80, lastX: 60, startY: 500, clientY: 440,
    trackLeft: 0, trackWidth: 200, duration: 600, fineActive: true, chapters,
  });
  assert.equal(s2.precision, 'half');
  assert.equal(s2.rawSec, 210); // (20/200)*600*0.5 = +30s

  // 偏出取消区：标 cancelled=true，不推进 rawSec
  const s3 = computeScrubStep({
    rawSec: 210, clientX: 120, lastX: 80, startY: 500, clientY: 220,
    trackLeft: 0, trackWidth: 200, duration: 600, fineActive: true, chapters,
  });
  assert.equal(s3.cancelled, true);
  assert.equal(s3.rawSec, 210);
});

test('B6/B7/B9 期刊出处与原文时间戳提取、重配进度按比例换算、慢速档与失败提示（公用版隔离）', async () => {
  const dir = tmp();
  try {
    const store = createPodcastStore({ dir });
    const fakeMp3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00' + 'Q'.repeat(1024));
    const ep = makeSampleEpisode({
      id: '2026-12-09-ai-01',
      durationSec: 767,
      formatVersion: 3,
      revoicedAt: '2026-12-10T12:00:00.000Z',
      glossary: Array.from({ length: 4 }, (_, i) => ({ term: `词${i + 1}`, en: `Term ${i + 1}`, definition: '释义' })),
      sources: [{
        title: 'Deep learning',
        authors: 'Yann LeCun, Yoshua Bengio, Geoffrey Hinton',
        journal: 'Nature',
        volume: '521',
        pages: '436–444',
        year: 2015,
        url: 'https://www.nature.com/articles/nature14539',
        readScope: 'fulltext',
        kind: 'paper',
      }],
      chapters: [
        { title: '第一章', startSec: 0 },
        { title: '第二章', startSec: 120 },
      ],
    });
    const script = {
      id: ep.id,
      chapters: [
        {
          title: '第一章',
          startSec: 0,
          turns: [
            { speaker: 'A', text: '开场引言。', startSec: 0 },
            { speaker: 'B', text: '九十年代末被放弃。', quoteId: 'q1', startSec: 26.4 },
            { speaker: 'A', text: '我打个比方，这不是论文的话。', kind: 'metaphor', startSec: 50.2 },
          ],
        },
        {
          title: '第二章',
          startSec: 120,
          turns: [
            { speaker: 'A', text: '下面是我的推论。', kind: 'inference', startSec: 145 },
          ],
        },
      ],
    };
    const brief = {
      quotes: [{ id: 'q1', quote: 'In the late 1990s, neural nets were forsaken.', zh: '九十年代末被放弃。', who: 'LeCun 2015', sourceIndex: 1 }],
    };

    // 1. 提取原文中英对照与主讲自己的话（精确使用 turn.startSec），且公用版不泄露私有字段
    store.saveEpisode(ep, fakeMp3, { script, brief, strictKnowledge: true });
    const loaded = store.get(ep.id);
    assert.equal(loaded.quotes.length, 1);
    assert.equal(loaded.quotes[0].startSec, 26.4);
    assert.match(loaded.quotes[0].quote, /late 1990s/);
    assert.equal(loaded.hostNotes.length, 2);
    const pub = store.getPublic(ep.id);
    assert.equal(pub.sources[0].journal, 'Nature');
    assert.equal(pub.sources[0].volume, '521');
    assert.equal(pub.sources[0].pages, '436–444');
    assert.equal(pub.quotes[0].startSec, 26.4);
    assert.equal('scriptFile' in pub, false);
    assert.equal('cost' in pub, false);

    // 2. 慢速 0.85× 合法；重配音（767s → 622s）按比例换算进度并记录新 audioVersion
    const savedProg = store.saveProgress(ep.id, { positionSec: 383.5, playbackRate: 0.85 });
    assert.equal(savedProg.playbackRate, 0.85);
    const rescaled = store.rescaleProgress(ep.id, 767, 622, '2026-12-11T12:19:11.000Z');
    assert.equal(rescaled.rescaledNotice, true);
    assert.equal(rescaled.audioVersion, '2026-12-11T12:19:11.000Z');
    assert.ok(Math.abs(rescaled.positionSec - 311) <= 1, `换算后应约 311s，实际 ${rescaled.positionSec}`);

    // 3. 客户端 mergeProgress：服务端有新版本换算进度时不被旧版本 localStorage 覆盖；公用版/离线态自动本地换算
    const mergedPersonal = mergeProgress(
      rescaled,
      { positionSec: 500, finished: false, playbackRate: 1, audioVersion: '2026-12-10T12:00:00.000Z', updatedAt: '2099-01-01T00:00:00.000Z' },
      { durationSec: 622, revoicedAt: '2026-12-11T12:19:11.000Z' },
    );
    assert.equal(mergedPersonal.positionSec, rescaled.positionSec);
    const mergedPublic = mergeProgress(
      null,
      { positionSec: 383.5, durationSec: 767, finished: false, playbackRate: 0.85, audioVersion: '2026-12-10T12:00:00.000Z', updatedAt: '2026-12-11T08:00:00.000Z' },
      { durationSec: 622, revoicedAt: '2026-12-11T12:19:11.000Z' },
    );
    assert.equal(mergedPublic.rescaledNotice, true);
    assert.ok(Math.abs(mergedPublic.positionSec - 311) <= 1);

    // 4. B9 lastRunFailure：跳过 revoice 读出未恢复的失败；公用版 listPublic 不暴露
    fs.writeFileSync(path.join(dir, 'cost.log'), [
      '2026-12-10\tid=2026-12-10-mgmt-01\tkind=digest\tstatus=failed_digest_empty\ttts=-\tdur=0s\tresearch=$0\tscript=$0.3\ttts_usd=$0\ttotal=$0.3\tmonth_total=$2/$90\ttitle=越好的团队，报上来的错越多',
      '2026-12-11\tid=2026-12-09-ai-01\tkind=knowledge\tstatus=revoice\ttts=pc5090\tdur=622s\tresearch=$0\tscript=$0\ttts_usd=$0\ttotal=$0\tmonth_total=$2/$90\ttitle=答错了',
    ].join('\n') + '\n');
    const failInfo = store.lastRunFailure();
    assert.equal(failInfo?.episodeId, '2026-12-10-mgmt-01');
    assert.equal(failInfo?.title, '越好的团队，报上来的错越多');

    // 5. 中文日期、剩余时长与出处引用格式化
    assert.equal(formatCnDate('2026-12-09', 2026), '12 月 9 日');
    assert.equal(formatCnDate('2025-12-09', 2026), '2025 年 12 月 9 日');
    assert.equal(formatRemainingClock(471), '剩 7 分 51 秒');
    assert.equal(formatRemainingMinutes(471), '8 分钟');
    assert.deepEqual(formatSourceCitationParts(ep.sources[0]), {
      authors: 'Yann LeCun, Yoshua Bengio, Geoffrey Hinton',
      journal: 'Nature',
      volPages: '521, 436–444',
      citation: '',
      year: '2015',
    });

    // 6. 无 turn.startSec 时也能按章节与停顿估算原句时间戳
    const est = extractEpisodeAnnotations({
      meta: ep,
      script: {
        chapters: [{
          title: '第一章',
          turns: [
            { speaker: 'A', text: '一'.repeat(60) },
            { speaker: 'B', text: '九十年代末被放弃。', quoteId: 'q1' },
            { speaker: 'A', text: '二'.repeat(60) },
          ],
        }],
      },
      brief,
    });
    assert.equal(est.quotes.length, 1);
    assert.ok(est.quotes[0].startSec > 20 && est.quotes[0].startSec < 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('朗读断句与气口处理（podcast-prosody）：去引号中点、不拆顿号不留残段、保留[pause]剔<slow>、严格逐字校验', async () => {
  // 1. 清洗引号、外文人名中点、拆错的「把」字逗号、非法标签 <slow>，并保留合法 [pause]
  const raw = '丹尼尔·卡尼曼发现，很多人怕“被拉去受审”，就把用药错误，悄悄瞒在心里。<slow>别急</slow>，[pause]先听完这个例子。';
  const cleaned = prepareSpokenTextForDrama3(raw);
  assert.equal(/[“”"「」『』·<>]/.test(cleaned), false, `不应残留引号/中点/非法标签：${cleaned}`);
  assert.ok(cleaned.includes('丹尼尔卡尼曼'), cleaned);
  assert.ok(cleaned.includes('怕被拉去受审'), cleaned);
  assert.ok(cleaned.includes('把用药错误悄悄瞒在心里'), cleaned);
  assert.ok(cleaned.includes('[pause]'), cleaned);
  assert.equal(validateProsodyText(raw, cleaned).ok, true);

  // 2. 单句 ≤74 字（含顿号列举）整句不硬切，绝不在顿号处断开变句号
  const single57 = '在这个团队里，如果我把一个失误摊开来说，或者提一个不成熟的疑问，大家会不会让我难堪、排斥我或者惩罚我。';
  const chunks57 = splitSpokenTextForDrama3(single57);
  assert.equal(chunks57.length, 1, `57 字单句应整句送检，实际：${JSON.stringify(chunks57)}`);
  assert.ok(chunks57[0].includes('难堪、排斥我或者惩罚我'), chunks57[0]);

  // 3. 多句超 64 字时只在句末均衡切分，不留 10 字以内残段
  const multi = '第一句话把背景交代清楚，让听众知道这件事发生在医院病房里。第二句话解释为什么报表上的错反而更多，因为大家敢报了。第三句话收住这一段的重点。';
  const multiChunks = splitSpokenTextForDrama3(multi, { maxChars: 64 });
  assert.equal(multiChunks.length, 2, `应均衡拆成 2 段，实际：${JSON.stringify(multiChunks)}`);
  assert.ok(multiChunks.every((c) => c.length >= 20), `不应留短残段：${JSON.stringify(multiChunks)}`);

  // 4. 逐字校验拦住任意改字/漏字/加字，允许标点调整与 [pause]
  assert.equal(validateProsodyText('假如你带团队。碰上有人报错。', '假如你带团队，[pause]碰上有人报错。').ok, true);
  assert.equal(validateProsodyText('假如你带团队。', '假如你带着团队。').ok, false);
  assert.equal(validateProsodyText('假如你带团队。', '假如带团队。').ok, false);

  // 5. 模型辅助标注：逐字一致的采用模型结果，改字的一律回退确定性规则
  const script = {
    chapters: [{
      title: '一',
      turns: [
        { speaker: 'A', text: '假如你带团队。碰上有人报错。' },
        { speaker: 'A', text: '把用药错误，悄悄瞒在心里。' },
        { speaker: 'B', text: '原文不改。', quoteId: 'q1' },
      ],
    }],
  };
  const annotated = await annotateScriptProsody({
    apiKey: 'test-key',
    chapters: script.chapters,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                items: [
                  { id: '0.0', ttsText: '假如你带团队，[pause]碰上有人报错。' },
                  { id: '0.1', ttsText: '把用药失误悄悄瞒在心里。' }, // 擅改「错误」为「失误」，必须回退
                ],
              }),
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 100 },
      }),
    }),
  });
  assert.equal(annotated.chapters[0].turns[0].ttsText, '假如你带团队， [pause] 碰上有人报错。');
  assert.equal(annotated.chapters[0].turns[1].ttsText, '把用药错误悄悄瞒在心里。');
  assert.equal(annotated.chapters[0].turns[2].ttsText, undefined);
  assert.equal(annotated.stats.modelAccepted, 1);
  assert.equal(annotated.stats.modelRejected, 1);
});

test('听讲新版质量闸门（L5 统计行话 / L6 导语与领域点题 / L11 概念上限 / L14 章末小结）与 5090 本地配音强制分工', async () => {
  const fx = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/podcast-v3-fixture.json'), 'utf8'));
  const clone = () => JSON.parse(JSON.stringify(fx.script));
  const baseOpts = { minChars: 500, maxChars: 900, domain: 'AI', profileTerms: ['示例职业'] };

  // 1. 合法新版夹具含 domain='AI' 0 错误通过
  const okRes = lintScript(fx.script, fx.brief, baseOpts);
  assert.equal(okRes.ok, true, `应 0 错误，实际：${okRes.errors.join(' | ')}`);

  // 2. L6：缺少 intro、或 intro 漏点领域大类、或缺少 hook 均拦截
  const sNoIntro = clone();
  sNoIntro.chapters[0].turns.shift();
  assert.ok(lintScript(sNoIntro, fx.brief, baseOpts).errors.some((e) => e.startsWith('L6')));

  const sWrongDomain = clone();
  assert.ok(lintScript(sWrongDomain, fx.brief, { ...baseOpts, domain: '管理' }).errors.some((e) => e.startsWith('L6') && e.includes('管理')));

  // 3. L5：未翻译的统计学术行话拦截
  const sJargon = clone();
  sJargon.chapters[1].turns[1].text = '论文用回归模型跑了中介作用，结果显著正相关。';
  assert.ok(lintScript(sJargon, fx.brief, baseOpts).errors.some((e) => e.startsWith('L5') && e.includes('统计黑话')));

  // 4. L11：名词卡统一上限（2–5 张，5 张给软告警、6 张硬拦截）
  const sFiveTerms = clone();
  sFiveTerms.glossary.push({ term: '阶段隔离', en: 'Stage Five', definition: '第五张名词卡。' });
  const fiveRes = lintScript(sFiveTerms, fx.brief, baseOpts);
  assert.equal(fiveRes.ok, true, `5 张名词卡应兼容通过，实际：${fiveRes.errors.join(' | ')}`);
  assert.ok(fiveRes.warnings.some((w) => w.startsWith('L11')));

  const sTooManyTerms = clone();
  sTooManyTerms.glossary.push(
    { term: '多余概念一', en: 'Extra One', definition: '第五张。' },
    { term: '多余概念二', en: 'Extra Two', definition: '超出统一上限。' },
  );
  assert.ok(lintScript(sTooManyTerms, fx.brief, baseOpts).errors.some((e) => e.startsWith('L11')));

  // 5. L14：非末章缺 chapter_wrap 拦截
  const sNoWrap = clone();
  sNoWrap.chapters[1].turns.pop();
  assert.ok(lintScript(sNoWrap, fx.brief, baseOpts).errors.some((e) => e.startsWith('L14') && e.includes('第 2 章')));

  // 6. enforceLocal5090=true 严格禁止成片走云端 Gemini TTS
  const dir = tmp();
  try {
    await assert.rejects(() => synthesizeEpisodeAudio({
      chapters: fx.script.chapters,
      workDir: dir,
      outputPath: path.join(dir, 'out.m4a'),
      ttsMode: 'gemini',
      voiceConfig: { voiceA: 'pod-f3', voiceB: 'pod-m6', exclude: ['demo_exclude'] },
      enforceLocal5090: true,
    }), { code: 'PODCAST_CLOUD_TTS_DISABLED' });

    await assert.rejects(() => synthesizeEpisodeAudio({
      chapters: fx.script.chapters,
      workDir: dir,
      outputPath: path.join(dir, 'out2.m4a'),
      ttsMode: 'pc5090',
      voiceConfig: { voiceA: 'pod-f3', voiceB: 'gemini:Orus', exclude: ['demo_exclude'] },
      enforceLocal5090: true,
    }), { code: 'PODCAST_CLOUD_TTS_DISABLED' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('克制声音设计与混音管线（podcast-sound）：素材索引加载、时间线规划、自动闪避混音与 1 分钟对照导出', () => {
  const dir = tmp();
  try {
    const libDir = path.join(dir, 'sound-lib');
    fs.mkdirSync(path.join(libDir, 'music'), { recursive: true });
    fs.mkdirSync(path.join(libDir, 'sfx'), { recursive: true });

    // 生成极短纯合成正弦/粉噪 WAV 夹具（完全本地合成，不引任何真实素材）
    const mkTone = (out, durSec, freq) => {
      execFileSync('ffmpeg', [
        '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-t', String(durSec),
        '-i', `sine=frequency=${freq}:sample_rate=44100`,
        '-ar', '44100', '-ac', '2',
        '-af', 'volume=0.18',
        '-c:a', 'pcm_s16le', out,
      ], { stdio: 'pipe' });
    };
    const introFile = path.join(libDir, 'music', 'intro.wav');
    const transFile = path.join(libDir, 'music', 'trans.wav');
    const bedFile = path.join(libDir, 'music', 'bed_warm.wav');
    const outroFile = path.join(libDir, 'music', 'outro.wav');
    const sfxPaper = path.join(libDir, 'sfx', 'paper.wav');
    const sfxMeeting = path.join(libDir, 'sfx', 'meeting.wav');
    mkTone(introFile, 12, 330);
    mkTone(transFile, 4, 440);
    mkTone(bedFile, 20, 220);
    mkTone(outroFile, 12, 294);
    mkTone(sfxPaper, 1.5, 880);
    mkTone(sfxMeeting, 4.0, 180);

    fs.writeFileSync(path.join(libDir, 'index.json'), JSON.stringify({
      version: 1,
      items: [
        { file: 'music/intro.wav', category: 'music', subType: 'intro', tags: { mood: ['温暖'], scene: ['片头'] }, durationSec: 12, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: false },
        { file: 'music/trans.wav', category: 'music', subType: 'transition', tags: { mood: ['克制'], scene: ['转场'] }, durationSec: 4, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: false },
        { file: 'music/bed_warm.wav', category: 'music', subType: 'bed', tags: { mood: ['温暖', '故事'], scene: ['故事铺底'] }, durationSec: 20, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: true },
        { file: 'music/outro.wav', category: 'music', subType: 'outro', tags: { mood: ['余韵'], scene: ['片尾'] }, durationSec: 12, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: false },
        { file: 'sfx/paper.wav', category: 'sfx', subType: 'action', tags: { mood: ['安静'], scene: ['翻纸', '报表'] }, durationSec: 1.5, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: false },
        { file: 'sfx/meeting.wav', category: 'sfx', subType: 'action', tags: { mood: ['临场'], scene: ['会议室', '办公室'] }, durationSec: 4.0, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: false },
      ],
    }, null, 2));

    const lib = loadSoundLibrary(libDir);
    assert.equal(lib.music.length, 4);
    assert.equal(lib.sfx.length, 2);

    const chapters = [
      {
        title: '一',
        turns: [
          { speaker: 'A', text: '开场导语。', kind: 'intro' },
          { speaker: 'A', text: '打开报表一看，数字不对劲。', kind: 'hook' },
          { speaker: 'B', text: '报表原话不该叠音效。', quoteId: 'q1' },
        ],
      },
      {
        title: '二',
        turns: [
          { speaker: 'A', text: '会议室里没人说话。' },
          { speaker: 'A', text: '带走一句话。', kind: 'takeaway' },
        ],
      },
    ];
    const chapterTimestamps = [
      { title: '一', startSec: 0 },
      { title: '二', startSec: 85 },
    ];
    const turnTimings = [
      [0, 25, 55],
      [85, 115],
    ];
    const plan = planEpisodeSoundDesign({
      chapters,
      chapterTimestamps,
      turnTimings,
      durationSec: 130,
      domain: '管理',
      form: 'case',
      library: lib,
    });
    assert.ok(plan);
    assert.ok(plan.introLeadSec > 0);
    assert.ok(plan.musicCues.some((c) => c.role === 'intro'));
    assert.ok(plan.musicCues.some((c) => c.role === 'transition_ch2'));
    assert.ok(plan.musicCues.some((c) => c.role === 'outro'));
    assert.ok(plan.musicCues.some((c) => c.role.startsWith('bed_')));
    assert.ok(plan.sfxCues.length >= 1 && plan.sfxCues.length <= 4);
    assert.equal(plan.sfxCues.some((c) => c.triggerText.includes('原话')), false, 'B 轮原文声绝不叠加音效');

    // 用短干声（32 秒）实测完整 ffmpeg 混音 + 1 分钟（截短 15 秒）对照导出
    const dryWav = path.join(dir, 'dry.wav');
    mkTone(dryWav, 32, 260);
    const shortPlan = planEpisodeSoundDesign({
      chapters: [
        { title: '一', turns: [{ speaker: 'A', text: '导语。', kind: 'intro' }, { speaker: 'A', text: '翻开报表。', kind: 'hook' }] },
        { title: '二', turns: [{ speaker: 'A', text: '会议室里。' }, { speaker: 'A', text: '带走。', kind: 'takeaway' }] },
      ],
      chapterTimestamps: [{ title: '一', startSec: 0 }, { title: '二', startSec: 18 }],
      turnTimings: [[0, 6], [18, 26]],
      durationSec: 32,
      library: lib,
    });
    const outM4a = path.join(dir, 'mixed.m4a');
    const rendered = renderSoundDesignMix({
      dryVoicePath: dryWav,
      outputPath: outM4a,
      plan: shortPlan,
      workDir: dir,
      ffmpegBin: 'ffmpeg',
      format: 'm4a',
    });
    assert.ok(fs.existsSync(outM4a) && fs.statSync(outM4a).size > 10000);
    assert.ok(rendered.mixSummary.finalLoudness);
    assert.ok(rendered.mixSummary.finalLoudness.integratedLufs <= -14 && rendered.mixSummary.finalLoudness.integratedLufs >= -18);
    assert.ok(rendered.mixSummary.finalLoudness.truePeakDb <= -1.0);

    const cmpDir = path.join(dir, 'compare');
    const cmp = exportBgmCompareClips({
      dryVoicePath: dryWav,
      mixedPath: outM4a,
      outDir: cmpDir,
      introLeadSec: shortPlan.introLeadSec,
      durationSec: 12,
      ffmpegBin: 'ffmpeg',
      format: 'm4a',
    });
    assert.ok(fs.existsSync(cmp.noBgmPath) && fs.statSync(cmp.noBgmPath).size > 5000);
    assert.ok(fs.existsSync(cmp.withBgmPath) && fs.statSync(cmp.withBgmPath).size > 5000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('声音设计 P0 回归：修好 adelay+atrim 后跨相关偏移约 1.8s、片尾余韵约 3.8s、音效对齐触发词', () => {
  const dir = tmp();
  try {
    const libDir = path.join(dir, 'sound-lib');
    fs.mkdirSync(path.join(libDir, 'music'), { recursive: true });
    fs.mkdirSync(path.join(libDir, 'sfx'), { recursive: true });

    const mkTone = (out, durSec, freq, channels = 2) => {
      execFileSync('ffmpeg', [
        '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-t', String(durSec),
        '-i', `sine=frequency=${freq}:sample_rate=44100`,
        '-ar', '44100', '-ac', String(channels),
        '-af', 'volume=0.18',
        '-c:a', 'pcm_s16le', out,
      ], { stdio: 'pipe' });
    };
    mkTone(path.join(libDir, 'music', 'intro.wav'), 12, 310);
    mkTone(path.join(libDir, 'music', 'trans.wav'), 4, 440);
    mkTone(path.join(libDir, 'music', 'bed_warm.wav'), 20, 210);
    mkTone(path.join(libDir, 'music', 'outro.wav'), 15, 294);
    mkTone(path.join(libDir, 'sfx', 'paper.wav'), 1.2, 3400);

    fs.writeFileSync(path.join(libDir, 'index.json'), JSON.stringify({
      version: 1,
      items: [
        { file: 'music/intro.wav', category: 'music', subType: 'intro', tags: { mood: ['温暖'], scene: ['片头'] }, durationSec: 12, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: false },
        { file: 'music/trans.wav', category: 'music', subType: 'transition', tags: { mood: ['克制'], scene: ['转场'] }, durationSec: 4, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: false },
        { file: 'music/bed_warm.wav', category: 'music', subType: 'bed', tags: { mood: ['温暖', '故事'], scene: ['故事铺底'] }, durationSec: 20, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: true },
        { file: 'music/outro.wav', category: 'music', subType: 'outro', tags: { mood: ['余韵'], scene: ['片尾'] }, durationSec: 15, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: false },
        { file: 'sfx/paper.wav', category: 'sfx', subType: 'action', tags: { mood: ['安静'], scene: ['翻纸', '报表'] }, durationSec: 1.2, source: { service: 'test', model: 'sine' }, prompt: '', createdAt: '2026-12-14', loopable: false },
      ],
    }, null, 2));

    // 生成 45s 非周期单声道人声干轨夹具（与真实 voice-dry.wav 一致为 mono），在已知秒点放置脉冲段：
    // 0.0-1.6s（开场导语）、6.0-8.5s、14.0-15.4s、22.0-25.5s（触发翻页音效的轮次）、33.0-36.0s、41.5-45.0s（末句）
    const dryDurSec = 45;
    const drySr = 44100;
    const totalSamples = dryDurSec * drySr;
    const pcm = Buffer.alloc(totalSamples * 2);
    const bursts = [
      [0.0, 1.6, 520],
      [6.0, 8.5, 610],
      [14.0, 15.4, 480],
      [22.0, 25.5, 700],
      [33.0, 36.0, 560],
      [41.5, 45.0, 640],
    ];
    for (const [t0, t1, freq] of bursts) {
      const i0 = Math.floor(t0 * drySr);
      const i1 = Math.min(totalSamples, Math.floor(t1 * drySr));
      for (let i = i0; i < i1; i += 1) {
        const tt = i / drySr;
        // 叠加双频调制确保跨相关包络尖锐唯一
        const env = 0.7 + 0.3 * Math.sin(2 * Math.PI * 3.5 * (tt - t0));
        const val = Math.round(0.28 * env * Math.sin(2 * Math.PI * freq * tt) * 32767);
        pcm.writeInt16LE(val, i * 2);
      }
    }
    const dryRaw = path.join(dir, 'dry.s16');
    const dryWav = path.join(dir, 'dry.wav');
    fs.writeFileSync(dryRaw, pcm);
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-y',
      '-f', 's16le', '-ar', String(drySr), '-ac', '1', '-i', dryRaw,
      '-c:a', 'pcm_s16le', dryWav,
    ], { stdio: 'pipe' });

    const lib = loadSoundLibrary(libDir);
    const triggerTurnRawSec = 22.0;
    const plan = planEpisodeSoundDesign({
      chapters: [
        {
          title: '一',
          turns: [
            { speaker: 'A', text: '开场导语。', kind: 'intro' },
            { speaker: 'A', text: '打开报表一看，数字不对劲。', kind: 'hook' },
          ],
        },
        {
          title: '二',
          turns: [
            { speaker: 'A', text: '展开机制。' },
            { speaker: 'A', text: '带走一句话。', kind: 'takeaway' },
          ],
        },
      ],
      chapterTimestamps: [{ title: '一', startSec: 0 }, { title: '二', startSec: 32 }],
      turnTimings: [[0, triggerTurnRawSec], [32, 39]],
      durationSec: dryDurSec,
      domain: '管理',
      form: 'case',
      library: lib,
    });
    assert.equal(plan.introLeadSec, 1.8);
    assert.equal(plan.sfxCues.length, 1);
    assert.equal(plan.sfxCues[0].role, 'sfx_paper');
    // 新默认：音效对齐到触发句起播前停顿处（-0.18s），动作音效电平落在 -13 ~ -15 dB
    assert.equal(plan.sfxCues[0].startSec, Number((triggerTurnRawSec + plan.introLeadSec - DEFAULT_MIX_PARAMS.sfxLeadSec).toFixed(2)));
    assert.ok(plan.sfxCues[0].gainDb <= -13 && plan.sfxCues[0].gainDb >= -15, `动作音效电平应在 -13~-15 dB，实际 ${plan.sfxCues[0].gainDb}`);
    // 新默认：铺底 -17.5 dB / 淡出 3.0s / 浅缓侧链 / 人声 EQ / 停顿放宽
    assert.equal(DEFAULT_MIX_PARAMS.bedGainDb, -17.5);
    assert.equal(DEFAULT_MIX_PARAMS.bedFadeOutSec, 3.0);
    assert.equal(DEFAULT_MIX_PARAMS.duckThreshold, 0.055);
    assert.equal(DEFAULT_MIX_PARAMS.duckRatio, 1.7);
    assert.equal(DEFAULT_MIX_PARAMS.duckAttackMs, 35);
    assert.equal(DEFAULT_MIX_PARAMS.duckReleaseMs, 1000);
    assert.equal(DEFAULT_MIX_PARAMS.voiceDeMudDb, -1.5);
    assert.equal(DEFAULT_MIX_PARAMS.voicePresenceDb, 1.8);
    assert.ok(GAPS.quoteIn >= 0.65 && GAPS.quoteIn <= 0.7 && GAPS.quoteOut >= 0.65 && GAPS.quoteOut <= 0.7);
    assert.ok(GAPS.chapter >= 1.6 && GAPS.chapter <= 1.8);

    const outM4a = path.join(dir, 'mixed.m4a');
    const rendered = renderSoundDesignMix({
      dryVoicePath: dryWav,
      outputPath: outM4a,
      plan,
      workDir: dir,
      ffmpegBin: 'ffmpeg',
      format: 'm4a',
    });

    // 解码为 8kHz 单声道 Float32 做快速包络跨相关与能量实测
    const decodeMono8k = (filePath) => {
      const buf = execFileSync('ffmpeg', [
        '-loglevel', 'error', '-i', filePath,
        '-ar', '8000', '-ac', '1', '-f', 'f32le', 'pipe:1',
      ], { maxBuffer: 64 * 1024 * 1024 });
      return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
    };
    const env10ms = (samples) => {
      const hop = 80; // 10ms @ 8kHz
      const n = Math.floor(samples.length / hop);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i += 1) {
        let sum = 0;
        const off = i * hop;
        for (let j = 0; j < hop; j += 1) {
          const v = samples[off + j];
          sum += v * v;
        }
        out[i] = Math.sqrt(sum / hop);
      }
      return out;
    };

    const dryEnv = env10ms(decodeMono8k(dryWav));
    const mixSamples = decodeMono8k(outM4a);
    const mixEnv = env10ms(mixSamples);
    const voiceEnv = env10ms(decodeMono8k(rendered.voiceStem));
    const sfxEnv = env10ms(decodeMono8k(rendered.sfxStem));

    // 1. 跨相关偏移实测（干声 vs 终混成品 .m4a）：必须在 1.8s ± 0.08s
    let bestLag = 0;
    let bestCorr = -Infinity;
    for (let lag = 0; lag <= 350; lag += 1) {
      const len = Math.min(dryEnv.length, mixEnv.length - lag);
      if (len < 100) break;
      let dot = 0;
      let na = 0;
      let nb = 0;
      for (let i = 0; i < len; i += 1) {
        const a = dryEnv[i];
        const b = mixEnv[i + lag];
        dot += a * b;
        na += a * a;
        nb += b * b;
      }
      const c = dot / (Math.sqrt(na * nb) + 1e-12);
      if (c > bestCorr) {
        bestCorr = c;
        bestLag = lag;
      }
    }
    const measuredShiftSec = bestLag * 0.01;
    assert.ok(
      Math.abs(measuredShiftSec - 1.8) <= 0.08 && bestCorr >= 0.85,
      `终混成品相对干声的跨相关偏移应约 1.8s（实测 ${measuredShiftSec.toFixed(2)}s，corr=${bestCorr.toFixed(3)}）`,
    );

    // 2. 片尾余韵实测约 3.8s：总时长 = 45 + 1.8 + 3.8 = 50.6s，末句在 ~46.8s 结束，余韵段仍有片尾乐
    const mixDurSec = mixSamples.length / 8000;
    assert.ok(
      Math.abs(mixDurSec - (dryDurSec + 1.8 + 3.8)) <= 0.25,
      `成片总时长应含 1.8s 片头 + 3.8s 片尾余韵（预期 50.6s，实测 ${mixDurSec.toFixed(2)}s）`,
    );
    let lastVoiceFrame = -1;
    for (let i = voiceEnv.length - 1; i >= 0; i -= 1) {
      if (voiceEnv[i] > 0.015) {
        lastVoiceFrame = i;
        break;
      }
    }
    const tailAfterVoiceSec = mixDurSec - (lastVoiceFrame * 0.01);
    assert.ok(
      Math.abs(tailAfterVoiceSec - 3.8) <= 0.25,
      `人声末句后片尾余韵应约 3.8s（实测 ${tailAfterVoiceSec.toFixed(2)}s）`,
    );
    // 余韵段 [lastVoice + 0.4s .. mixDur - 0.6s] 应有明显片尾音乐电平（>-36 dBFS）
    const tailStart = Math.min(mixEnv.length - 1, lastVoiceFrame + 40);
    const tailEnd = Math.max(tailStart + 1, mixEnv.length - 60);
    let tailSumSq = 0;
    for (let i = tailStart; i < tailEnd; i += 1) tailSumSq += mixEnv[i] * mixEnv[i];
    const tailDb = 20 * Math.log10(Math.sqrt(tailSumSq / (tailEnd - tailStart)) + 1e-12);
    assert.ok(tailDb > -36, `片尾 3.8s 余韵段应有可听音乐（实测 ${tailDb.toFixed(1)} dBFS）`);

    // 3. 音效对齐句前停顿实测：触发轮在 voiceStem 中起声点应约 22.0 + 1.8 = 23.8s，音效起声点应提前约 0.18s 落在句前停顿处
    let triggerVoiceOnset = -1;
    for (let i = 2000; i < Math.min(voiceEnv.length, 2600); i += 1) {
      if (voiceEnv[i] > 0.015) {
        triggerVoiceOnset = i * 0.01;
        break;
      }
    }
    let sfxOnset = -1;
    for (let i = 0; i < sfxEnv.length; i += 1) {
      if (sfxEnv[i] > 0.004) {
        sfxOnset = i * 0.01;
        break;
      }
    }
    assert.ok(
      Math.abs(triggerVoiceOnset - (triggerTurnRawSec + 1.8)) <= 0.1,
      `触发轮在 voiceStem 中起声点应约 23.8s（实测 ${triggerVoiceOnset.toFixed(2)}s）`,
    );
    assert.ok(
      Math.abs((triggerVoiceOnset - sfxOnset) - DEFAULT_MIX_PARAMS.sfxLeadSec) <= 0.12,
      `音效起声应对齐句前停顿（提前约 ${DEFAULT_MIX_PARAMS.sfxLeadSec}s，实测 voice=${triggerVoiceOnset.toFixed(2)}s，sfx=${sfxOnset.toFixed(2)}s）`,
    );
    // 4. 停顿处保持真安静、不垫空气底噪：无 BGM 区间 [18.0s .. 21.0s] 内终混成品应保持静音（<-65 dBFS）
    let quietSumSq = 0;
    for (let i = 1800; i < 2100; i += 1) quietSumSq += mixEnv[i] * mixEnv[i];
    const quietDb = 20 * Math.log10(Math.sqrt(quietSumSq / 300) + 1e-12);
    assert.ok(quietDb < -65, `无音乐停顿处应保持真安静、不垫空气底噪（实测 ${quietDb.toFixed(1)} dBFS）`);
    assert.equal(rendered.mixSummary.params.voiceEq, '250Hz -1.5dB / 3200Hz +1.8dB');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('评审回归 1&3&4：单字边界不再劈词、数字串逐字保真、合成前统一校验 ttsText 回退', () => {
  // 1. 必须改 #3：反例单测（绝不能在 上/后/下/中/时/里 等单字边界把词劈开）
  const mustNotSplit = [
    ['那位研究者在一家上市本地医院做了整整三年调查', '上，市'],
    ['这个结论到后来被很多别的研究反复验证过好几次', '后，来'],
    ['护士们在自己的下午班结束前发现了这个问题隐患', '下，午'],
    ['这些团队的中层干部在会上根本不敢轻易开口表态', '中，层'],
    ['他从很小很小时候就一直在默默观察周围人的反应', '时，候'],
    ['商学院荣休教授克里斯·阿吉里斯更直接点破了关键', '克里，斯'],
  ];
  for (const [sentence, forbiddenSplit] of mustNotSplit) {
    const out = prepareSpokenTextForDrama3(sentence);
    assert.equal(out.includes(forbiddenSplit), false, `不应劈词「${forbiddenSplit}」，实际：${out}`);
  }
  // 合法多字边界仍正常补逗
  const multiBoundary = prepareSpokenTextForDrama3('在这个团队里面大家其实都愿意把真实想法说出来');
  assert.ok(multiBoundary.includes('，'), `多字边界应能补逗：${multiBoundary}`);

  // 2. 必须改 #4：逐字校验保住数字两侧的 . : / - , 、，拦住任意改数字/拆合数字
  assert.deepEqual(extractNumericTokens('比例从3.5%涨到12%，10:30开会，第1、2章'), ['3.5', '12', '10:30', '1、2']);
  const badNumericPairs = [
    ['比例从3.5%涨到12%', '比例从35%涨到12%'],
    ['10:30开会', '1030开会'],
    ['有12个人', '有1、2个人'],
    ['比例是3/4', '比例是34'],
    ['日期是2026-12-14', '日期是20261214'],
    ['大约1,200人参加', '大约1200人参加'],
    ['有12个人', '有1 2个人'],
    ['有12个人', '有1[pause]2个人'],
  ];
  for (const [orig, cand] of badNumericPairs) {
    const res = validateProsodyText(orig, cand);
    assert.equal(res.ok, false, `改数字必须拦截：${orig} -> ${cand}`);
    assert.equal(res.reason, 'number_mismatch');
  }
  // 合法标点与 [pause] 不改数字时正常通过
  assert.equal(
    validateProsodyText('比例从3.5%涨到12%。下午10:30开会。', '比例从3.5%涨到12%，[pause]下午10:30开会。').ok,
    true,
  );

  // 3. 建议改 #1：resolveValidatedSpokenText 与 normalizeScriptPayload 统一拦截不合格 ttsText 并回退原 text
  let fallbackReason = '';
  assert.equal(
    resolveValidatedSpokenText(
      { text: '比例从3.5%涨到12%。', ttsText: '比例从35%涨到12%。' },
      { onFallback: (r) => { fallbackReason = r; } },
    ),
    '比例从3.5%涨到12%。',
  );
  assert.equal(fallbackReason, 'number_mismatch');
  assert.equal(
    resolveValidatedSpokenText({ text: '比例从3.5%涨到12%。', ttsText: '比例从3.5%涨到12%，[pause]' }),
    '比例从3.5%涨到12%，[pause]',
  );

  const norm = normalizeScriptPayload({
    form: 'question',
    title: '校验测试',
    summary: '校验 ttsText 过滤。',
    chapters: [{
      title: '第一章',
      turns: [
        { speaker: 'A', text: '比例从3.5%涨到12%。', ttsText: '比例从35%涨到12%。' },
        { speaker: 'A', text: '先停一下再说。', ttsText: '先停一下，[pause]再说。' },
      ],
    }],
    glossary: [
      { term: '概念一', en: 'Concept 1', definition: '解释一' },
      { term: '概念二', en: 'Concept 2', definition: '解释二' },
    ],
  }, { kind: 'knowledge', formatVersion: 3 });
  assert.equal('ttsText' in norm.chapters[0].turns[0], false, '改数字的 ttsText 必须在 normalize 阶段丢弃');
  assert.equal(norm.chapters[0].turns[1].ttsText, '先停一下，[pause]再说。');
});

test('评审回归 2：混音/素材库/对照导出各自兜底退回纯人声，且合成入口校验 ttsText', async () => {
  const dir = tmp();
  try {
    // 合成一段 4 秒本地正弦 MP3 当作 mock 5090 响应（4 轮合计 ≥ 16 秒，触发声音设计分支）
    const mockMp3Path = path.join(dir, 'mock-turn.mp3');
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-t', '4.2',
      '-i', 'sine=frequency=320:sample_rate=44100',
      '-ar', '44100', '-ac', '1',
      '-c:a', 'libmp3lame', '-b:a', '64k',
      mockMp3Path,
    ], { stdio: 'pipe' });
    const mockMp3Buf = fs.readFileSync(mockMp3Path);

    const chapters = [
      {
        title: '第一章',
        turns: [
          // 故意放一条改数字的非法 ttsText，验证合成前会被回退到原文 text
          { speaker: 'A', text: '比例从3.5%涨到12%。', ttsText: '比例从35%涨到12%。', kind: 'intro' },
          { speaker: 'A', text: '打开报表一看，数字不对劲。', kind: 'hook' },
        ],
      },
      {
        title: '第二章',
        turns: [
          { speaker: 'A', text: '大家在会议室里讨论原因。' },
          { speaker: 'A', text: '最后带走一句话。', kind: 'takeaway' },
        ],
      },
    ];

    const sentTexts = [];
    const mockFetch = async (url, init) => {
      if (String(url).includes('/v1/tts')) {
        const body = JSON.parse(String(init?.body || '{}'));
        sentTexts.push(body.text || '');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'audio/mpeg' }),
          arrayBuffer: async () => mockMp3Buf.buffer.slice(mockMp3Buf.byteOffset, mockMp3Buf.byteOffset + mockMp3Buf.byteLength),
        };
      }
      return { ok: true, status: 200, json: async () => ({ reference_ids: ['pod-f3', 'pod-m6'] }) };
    };
    const readyWait = async () => ({ ready: true, voices: ['pod-f3', 'pod-m6'] });

    // Case A：素材库 index.json 损坏（{bad）→ 不抛错，退回纯人声出片、无 soundDesign、时间戳未偏移
    const badJsonLib = path.join(dir, 'lib-bad-json');
    fs.mkdirSync(badJsonLib, { recursive: true });
    fs.writeFileSync(path.join(badJsonLib, 'index.json'), '{bad');
    const outA = path.join(dir, 'out-a.m4a');
    const logsA = [];
    const resA = await synthesizeEpisodeAudio({
      chapters,
      workDir: path.join(dir, 'work-a'),
      dataDir: dir,
      outputPath: outA,
      formatVersion: 3,
      ttsMode: 'pc5090',
      soundDesign: true,
      soundLibDir: badJsonLib,
      voiceConfig: { voiceA: 'pod-f3', voiceB: 'pod-m6', exclude: ['demo_exclude'] },
      djCheckFn: async () => ({ busy: false }),
      occupancyCheckFn: async () => ({ busy: false }),
      waitForPc5090Fn: readyWait,
      fetchFn: mockFetch,
      onProgress: (m) => logsA.push(m),
    });
    assert.ok(fs.existsSync(outA) && fs.statSync(outA).size > 10000);
    assert.equal('soundDesign' in resA, false, '素材库损坏回退纯人声不应带 soundDesign');
    assert.ok(logsA.some((m) => m.includes('素材库加载失败')));
    assert.ok(sentTexts.some((t) => t.includes('3.5%')), '非法 ttsText 必须回退到含 3.5% 的原文');
    assert.equal(sentTexts.some((t) => t.includes('35%')), false, '改数字的 35% 绝不能送给 5090');

    // Case B：index.json 合法但音频文件损坏（写文本冒充 mp3）→ 混音失败自动退回纯人声、时间戳回退未偏移
    const badAudioLib = path.join(dir, 'lib-bad-audio');
    fs.mkdirSync(path.join(badAudioLib, 'music'), { recursive: true });
    fs.writeFileSync(path.join(badAudioLib, 'music', 'intro.mp3'), 'not valid audio bytes');
    fs.writeFileSync(path.join(badAudioLib, 'index.json'), JSON.stringify({
      version: 1,
      items: [{
        file: 'music/intro.mp3',
        category: 'music',
        subType: 'intro',
        tags: { mood: ['温暖'], scene: ['片头'] },
        durationSec: 12,
        source: { service: 'test', model: 'bad' },
        prompt: '',
        createdAt: '2026-12-14',
        loopable: false,
      }],
    }));
    const outB = path.join(dir, 'out-b.m4a');
    const logsB = [];
    const resB = await synthesizeEpisodeAudio({
      chapters,
      workDir: path.join(dir, 'work-b'),
      dataDir: dir,
      outputPath: outB,
      formatVersion: 3,
      ttsMode: 'pc5090',
      soundDesign: true,
      soundLibDir: badAudioLib,
      voiceConfig: { voiceA: 'pod-f3', voiceB: 'pod-m6', exclude: ['demo_exclude'] },
      djCheckFn: async () => ({ busy: false }),
      occupancyCheckFn: async () => ({ busy: false }),
      waitForPc5090Fn: readyWait,
      fetchFn: mockFetch,
      onProgress: (m) => logsB.push(m),
    });
    assert.ok(fs.existsSync(outB) && fs.statSync(outB).size > 10000);
    assert.equal('soundDesign' in resB, false, '混音失败回退纯人声不应带 soundDesign');
    assert.equal(resB.turnTimings[0][0], 0, '回退纯人声后首轮时间戳应还原为 0，不留 introLeadSec 偏移');
    assert.ok(logsB.some((m) => m.includes('声音设计混音失败')));

    // Case C：主混音成功但导出对照目录非法（落在普通文件之下）→ 只记日志，主混音仍正常返回
    const goodLib = path.join(dir, 'lib-good');
    fs.mkdirSync(path.join(goodLib, 'music'), { recursive: true });
    fs.copyFileSync(mockMp3Path, path.join(goodLib, 'music', 'intro.mp3'));
    fs.writeFileSync(path.join(goodLib, 'index.json'), JSON.stringify({
      version: 1,
      items: [{
        file: 'music/intro.mp3',
        category: 'music',
        subType: 'intro',
        tags: { mood: ['温暖'], scene: ['片头'] },
        durationSec: 4.2,
        source: { service: 'test', model: 'sine' },
        prompt: '',
        createdAt: '2026-12-14',
        loopable: false,
      }],
    }));
    const blockerFile = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'file');
    const outC = path.join(dir, 'out-c.m4a');
    const logsC = [];
    const resC = await synthesizeEpisodeAudio({
      chapters,
      workDir: path.join(dir, 'work-c'),
      dataDir: dir,
      outputPath: outC,
      formatVersion: 3,
      ttsMode: 'pc5090',
      soundDesign: true,
      soundLibDir: goodLib,
      exportCompareDir: path.join(blockerFile, 'sub'),
      voiceConfig: { voiceA: 'pod-f3', voiceB: 'pod-m6', exclude: ['demo_exclude'] },
      djCheckFn: async () => ({ busy: false }),
      occupancyCheckFn: async () => ({ busy: false }),
      waitForPc5090Fn: readyWait,
      fetchFn: mockFetch,
      onProgress: (m) => logsC.push(m),
    });
    assert.ok(fs.existsSync(outC) && fs.statSync(outC).size > 10000);
    assert.ok(resC.soundDesign, '对照导出失败不应抹掉已成功的主混音');
    assert.equal('compareClips' in resC, false);
    assert.ok(logsC.some((m) => m.includes('导出 1 分钟有无 BGM 对照音频失败')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('评审回归 1&建议2/3/6：私有标志不被安全网覆盖、--allow-cloud-tts-demo 禁覆盖强制私有、revoice 默认关声音设计、名词卡上限三处统一', () => {
  const dir = tmp();
  try {
    // 1. 必须改 #1：applyPrePublishContentCheck 绝不覆盖 episode.publicPublish
    const privateEp = { id: '2026-12-14-demo-v2', title: '私有对比期', summary: '测试', publicPublish: false };
    applyPrePublishContentCheck({
      episode: privateEp,
      script: { chapters: [{ title: '一', turns: [{ speaker: 'A', text: '干净台词。' }] }] },
      podcastsDir: dir,
      writeAlert: false,
    });
    assert.equal(privateEp.publicPublish, false, 'applyPrePublishContentCheck 不得把 false 改回 true');
    assert.equal(privateEp.contentCheck?.passed, true);

    // revoice 保留原值并支持 --private
    assert.equal(resolvePublicPublishFlag({ isRevoice: true, existingPublicPublish: false }), false);
    assert.equal(resolvePublicPublishFlag({ isRevoice: true, existingPublicPublish: true }), true);
    assert.equal(resolvePublicPublishFlag({ isRevoice: true, existingPublicPublish: true, privateOnly: true }), false);
    assert.equal(resolvePublicPublishFlag({ isRevoice: false, privateOnly: false }), true);
    assert.equal(resolvePublicPublishFlag({ isRevoice: false, privateOnly: true }), false);

    // 2. 建议改 #2：--allow-cloud-tts-demo 强制私有且不能覆盖已有期或用于 --revoice
    assert.equal(resolvePublicPublishFlag({ isRevoice: false, allowCloudTtsDemo: true }), false);
    assert.throws(
      () => assertCloudDemoTargetSafe({ allowCloudTtsDemo: true, isRevoice: true, episodeId: '2026-12-14-ep1', exists: true }),
      { code: 'PODCAST_CLOUD_DEMO_OVERWRITE' },
    );
    assert.throws(
      () => assertCloudDemoTargetSafe({ allowCloudTtsDemo: true, isRevoice: false, episodeId: '2026-12-14-ep1', exists: true }),
      { code: 'PODCAST_CLOUD_DEMO_OVERWRITE' },
    );
    assert.doesNotThrow(
      () => assertCloudDemoTargetSafe({ allowCloudTtsDemo: true, isRevoice: false, episodeId: '2026-12-14-demo-new', exists: false }),
    );

    // 3. 建议改 #3：--revoice 旧期默认关闭声音设计，显式 --sound-design 才开启
    assert.equal(resolveRevoiceSoundDesign(parseGenerateArgs(['--revoice', '2026-12-09-ai-01'])), false);
    assert.equal(resolveRevoiceSoundDesign(parseGenerateArgs(['--revoice', '2026-12-09-ai-01', '--sound-design'])), true);
    assert.equal(resolveRevoiceSoundDesign(parseGenerateArgs(['--revoice', '2026-12-09-ai-01', '--sound-design', '--no-sound-design'])), false);
    assert.equal(parseGenerateArgs(['--revoice', '2026-12-09-ai-01', '--private']).privateOnly, true);

    // 4. 建议改 #6：名词卡上下限三处统一（V3_GLOSSARY_MIN=2, V3_GLOSSARY_MAX=5，兼容旧期 5 张、拒绝 6 张）
    assert.equal(V3_GLOSSARY_MIN, 2);
    assert.equal(V3_GLOSSARY_MAX, 5);
    const makeEp = (n) => ({
      id: '2026-12-14-glossary-test',
      date: '2026-12-14',
      kind: 'knowledge',
      formatVersion: 3,
      title: '名词卡上限测试',
      summary: '测试三处统一上限。',
      durationSec: 600,
      chapters: [{ title: '第一章', startSec: 0 }],
      glossary: Array.from({ length: n }, (_, i) => ({ term: `词${i}`, en: `Term ${i}`, definition: '解释' })),
      sources: [{ title: '来源', url: 'https://example.org/s1' }],
    });
    assert.equal(validateEpisode(makeEp(5), { strictKnowledge: true }).ok, true);
    assert.equal(validateEpisode(makeEp(6), { strictKnowledge: true }).ok, false);
    assert.equal(validateEpisode(makeEp(1), { strictKnowledge: true }).ok, false);

    const normSix = normalizeScriptPayload({
      form: 'question',
      title: '名词卡截断',
      summary: '测试截断到统一上限。',
      chapters: [{ title: '一', turns: [{ speaker: 'A', text: '测试。' }] }],
      glossary: Array.from({ length: 7 }, (_, i) => ({ term: `词${i}`, en: `T${i}`, definition: '解释' })),
    }, { kind: 'knowledge', formatVersion: 3 });
    assert.equal(normSix.glossary.length, V3_GLOSSARY_MAX);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
