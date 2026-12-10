// 每周听讲测试：个人版入口与接口（含下期预告）、公用版完全隔离（404）、JSON 结构校验（含英文原名）、
// 课程表与外置个人画像、学术论文硬校验与冷门预印本过滤、预算文件锁与坏 JSON / DR 入账、
// 专用 key 不静默回退与脱敏、白名单 --input（含符号链接/DNS/重定向拦截）、DJ 让路与 5090 等待重试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

import { createPodcastStore, mountPodcastRoutes, validateEpisode } from '../server/podcasts.js';
import {
  loadContentBlocklist,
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
  buildScriptPrompt,
  generateScript,
  normalizeScriptPayload,
  readGeminiApiKey,
  redactKey,
  runDeepResearch,
} from '../server/podcast-gemini.js';
import {
  assertPublicFilePath,
  assertPublicUrl,
  assertPublicUrlResolved,
  fetchPublicUrl,
  htmlToText,
} from '../server/podcast-input.js';
import {
  isStronglyOnTopic,
  mergePaperCandidates,
  parseArxivAtom,
  reconstructOpenAlexAbstract,
  selectCorePapers,
} from '../server/podcast-papers.js';
import {
  createTopicQueue,
  DEFAULT_AI_TOPICS,
  interleaveByDomain,
  loadPodcastProfile,
} from '../server/podcast-topics.js';
import {
  checkDjActivity,
  chunkTurnsForGemini,
  findBinary,
  parseGeminiVoiceSpec,
  resolvePc5090Voices,
  synthesizeEpisodeAudio,
  waitForPc5090,
  yieldToDjIfBusy,
} from '../server/podcast-tts.js';
import { createPublicApp } from '../server/public/app.js';
import { createMemberStore, parseVaultKey } from '../server/public/members.js';
import { activeChapterIndex, formatClock, formatDurationLabel } from '../web/podcasts.js';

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
  assert.match(html, /class="nb-pill hidden"[^>]*data-cap="podcasts"[^>]*id="podcastBtn"/);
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

test('音色选择、文稿标准化、切块与播放器辅助函数', async () => {
  const two = await resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: '',
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'host_b'] }) }),
  });
  assert.equal(two.singleHost, false);
  assert.deepEqual(two.voices, ['claudio', 'host_b']);

  const one = await resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: '',
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio'] }) }),
  });
  assert.equal(one.singleHost, true);
  assert.deepEqual(one.voices, ['claudio']);

  // 排除指定音色（如听众本人声音），自动挑下一个可用非排除音色；显式指定第二主播时按配置生效
  const skipExcluded = await resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: '',
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice', 'host_b', 'host_c'] }) }),
  });
  assert.equal(skipExcluded.singleHost, false);
  assert.notEqual(skipExcluded.voiceB, 'owner_voice');
  assert.deepEqual(skipExcluded.voices, ['claudio', 'host_b']);

  const explicitHost = await resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: 'host_c',
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice', 'host_b', 'host_c'] }) }),
  });
  assert.deepEqual(explicitHost.voices, ['claudio', 'host_c']);

  const rejectExcludedEvenIfSet = await resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: 'owner_voice',
    excludeVoices: ['owner_voice'],
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'owner_voice', 'host_c'] }) }),
  });
  assert.deepEqual(rejectExcludedEvenIfSet.voices, ['claudio', 'host_c']);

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

test('写稿提示词与上线前内容检查：通用法律人视角、拦截内部业务/律所名/客户名/私事并脱敏汇总', () => {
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

  const dir = tmp();
  try {
    const blocklistFile = path.join(dir, 'content-blocklist.txt');
    fs.writeFileSync(blocklistFile, [
      '# 私有敏感词表测试',
      '律所名:星辰示例律所',
      '客户名:蓝海示例科技',
      '个人产品:内部看板测试名',
      '单', // 少于 2 字自动忽略
    ].join('\n'), { mode: 0o600 });

    const loaded = loadContentBlocklist({ dir });
    assert.equal(loaded.exists, true);
    assert.equal(loaded.entries.length, 3);

    // 1. 干净通用法律人稿件 -> 通过
    const cleanEp = makeSampleEpisode({
      summary: '拆解梯度下降与反向传播原理，帮助律师与法律团队在合同审查和文书辅助场景里评估微调与知识库检索的成本边界。',
      publicPublish: true,
    });
    const cleanScript = {
      id: cleanEp.id,
      title: cleanEp.title,
      chapters: [
        {
          title: '怎么用到工作与决策里',
          turns: [
            { speaker: 'A', text: '在法律实务中，不少律师团队和很多大型律师事务所会思考要不要拿历史合同范本做微调，还是先搭检索增强。' },
            { speaker: 'B', text: '从反向传播的底层规律看，数据质量和评估标准比盲目堆样本重要得多。' },
          ],
        },
      ],
    };
    const okScan = scanPodcastContent({ episode: cleanEp, script: cleanScript, dir });
    assert.equal(okScan.passed, true);
    assert.equal(okScan.hits.length, 0);
    assert.equal(okScan.blocklistCount, 3);

    // 2. 命中内置规则：简介提「律所十年」、台词提「我们律所」「所里」「具体案号」「个人私事」「业余写代码」
    const dirtyEp = makeSampleEpisode({
      summary: '结合律所十年文书归档场景讲模型微调，帮所里避开踩坑。',
    });
    const dirtyScript = {
      id: dirtyEp.id,
      title: dirtyEp.title,
      chapters: [
        {
          title: '第四章',
          turns: [
            { speaker: 'A', text: '我们律所在办案件（2026）沪01民终1234号里遇到过长文档问题，我太太也常听。' },
            { speaker: 'B', text: '而且我在家里盒子和业余写代码时也测过，蓝海示例科技和星辰示例律所的合作项目里用过内部看板测试名。' },
            { speaker: 'A', text: '星河示范律师事务所也有类似讨论。' },
          ],
        },
      ],
    };
    const badScan = scanPodcastContent({ episode: dirtyEp, script: dirtyScript, dir });
    assert.equal(badScan.passed, false);
    assert.ok(badScan.categories.includes('律所内部业务'));
    assert.ok(badScan.categories.includes('律所内部指代'));
    assert.ok(badScan.categories.includes('具体律所名'));
    assert.ok(badScan.categories.includes('具体案号'));
    assert.ok(badScan.categories.includes('个人私事与家人'));
    assert.ok(badScan.categories.includes('私有产品与内部部署'));
    assert.ok(badScan.categories.includes('律所名'));
    assert.ok(badScan.categories.includes('客户名'));
    assert.ok(badScan.categories.includes('个人产品'));

    // 脱敏汇总只含分类与字段位置，绝不把客户名/律所名原文写进汇总
    const summary = summarizeContentHits(badScan.hits);
    assert.ok(!summary.includes('蓝海示例科技'));
    assert.ok(!summary.includes('星辰示例律所'));
    assert.ok(!summary.includes('内部看板测试名'));
    assert.match(summary, /命中/);

    // 3. 下期预告过滤
    assert.equal(scanUpcomingTopic({ title: 'Transformer 与长合同阅读', why: '理解注意力机制与上下文窗口开销' }, { dir }).passed, true);
    assert.equal(scanUpcomingTopic({ title: 'SFT 指令微调', why: '避免拿十年归档文书盲目做全量微调' }, { dir }).passed, false);
    assert.equal(scanUpcomingTopic({ title: '星辰示例律所案例', why: '分享内部经验' }, { dir }).passed, false);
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

    // 2. 未带 publicPublish 的老期数（默认拒绝，绝不出现在公用版）
    store.saveEpisode(makeSampleEpisode({
      id: '2026-12-09-legacy',
      date: '2026-12-09',
      title: '旧版未复检节目',
    }), fakeMp3, { strictKnowledge: true });

    // 3. publicPublish=false 被内容检查拦截的期数（个人版可见，公用版 404）
    store.saveEpisode(makeSampleEpisode({
      id: '2026-12-09-blocked',
      date: '2026-12-09',
      title: '命中敏感词期数',
      summary: '涉及我们律所内部归档数据的分析。',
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

      // 已登录读列表：只见已过审的 1 期，不含试音、不含 cost/ttsProvider/voices/progress，预告过滤掉含「十年归档」的条目
      const listRes = await fetch(`${base}/api/podcasts`, { headers: authHeaders });
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.ok, true);
      assert.equal(listJson.episodes.length, 1);
      assert.equal(listJson.episodes[0].id, '2026-12-10-ai-01');
      assert.equal('audition' in listJson, false);
      assert.equal('cost' in listJson.episodes[0], false);
      assert.equal('ttsProvider' in listJson.episodes[0], false);
      assert.equal('voices' in listJson.episodes[0], false);
      assert.equal('progress' in listJson.episodes[0], false);
      assert.deepEqual(listJson.upcoming.map((u) => u.title), ['Transformer 与长合同阅读', '锚定效应与谈判心理']);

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

      // 未过审 / 老版未标记 / 越权路径均 404
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-09-legacy`, { headers: authHeaders })).status, 404);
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

      // 实时词表二次防线：后来往 content-blocklist.txt 新增敏感词，已过审期数立刻对公用版下线
      fs.writeFileSync(path.join(dir, 'content-blocklist.txt'), '自定义拦截:公开音频课程\n', { mode: 0o600 });
      const afterBlockList = await (await fetch(`${base}/api/podcasts`, { headers: authHeaders })).json();
      assert.equal(afterBlockList.episodes.length, 0);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-10-ai-01`, { headers: authHeaders })).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-10-ai-01/audio`, { headers: authHeaders })).status, 404);

      // 撤销临时测试词后恢复
      fs.rmSync(path.join(dir, 'content-blocklist.txt'), { force: true });
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-10-ai-01`, { headers: authHeaders })).status, 200);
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
      assert.equal(lList.episodes.length, 1);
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
