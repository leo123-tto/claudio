import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  THEME_STORAGE_KEY,
  normalizeThemePref,
  resolveEffectiveTheme,
  brainDotStatus,
  voiceDotStatus,
  formatLibSummary,
  isBrainDirty,
  isVoiceDirty,
  buildBrainPatch,
  buildBrainCredsPatch,
  buildVoicePatch,
  buildVoiceCredsPatch,
  resolveSettingsBack,
  mergeSettingPatches,
  createHomePatchQueue,
  mergeFreshAccount,
} from '../web/settings-model.js';
import { DEFAULT_SETTINGS, mergeSettings } from '../server/settings.js';

test('外观主题偏好与跟随系统（auto）解析', () => {
  assert.equal(THEME_STORAGE_KEY, 'claudio-theme');
  assert.equal(normalizeThemePref('dark'), 'dark');
  assert.equal(normalizeThemePref('light'), 'light');
  assert.equal(normalizeThemePref('auto'), 'auto');
  assert.equal(normalizeThemePref(''), 'dark');
  assert.equal(normalizeThemePref(null), 'dark');

  assert.equal(resolveEffectiveTheme('dark', true), 'dark');
  assert.equal(resolveEffectiveTheme('light', false), 'light');
  assert.equal(resolveEffectiveTheme('auto', true), 'light');
  assert.equal(resolveEffectiveTheme('auto', false), 'dark');
});

test('theme.js 运行时：深色 / 浅色 / 跟随系统在系统切换时即时生效并同步 theme-color', () => {
  const src = readFileSync(new URL('../web/theme.js', import.meta.url), 'utf8');

  function runTheme({ stored = null, systemLight = false } = {}) {
    const store = new Map(stored == null ? [] : [['claudio-theme', stored]]);
    let matches = systemLight;
    const mqListeners = [];
    const dispatched = [];
    const meta = { name: 'theme-color', content: '' };
    const docEl = { dataset: { theme: 'dark' } };
    const win = {
      matchMedia(query) {
        assert.equal(query, '(prefers-color-scheme: light)');
        return {
          get matches() { return matches; },
          addEventListener(type, fn) { if (type === 'change') mqListeners.push(fn); },
        };
      },
      dispatchEvent(ev) { dispatched.push(ev); },
    };
    const doc = {
      documentElement: docEl,
      head: { append() {} },
      querySelector(sel) { return sel === 'meta[name="theme-color"]' ? meta : null; },
      createElement() { return meta; },
    };
    const ctx = vm.createContext({
      window: win,
      document: doc,
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
      },
      CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      MutationObserver: class { observe() {} },
    });
    new vm.Script(src, { filename: 'theme.js' }).runInContext(ctx);
    return {
      win, docEl, meta, store, dispatched,
      flipSystem(nextLight) {
        matches = nextLight;
        for (const fn of mqListeners) fn({ matches });
      },
    };
  }

  // auto 在浅色系统下立即可见为 light
  const lightAuto = runTheme({ stored: 'auto', systemLight: true });
  assert.equal(lightAuto.docEl.dataset.theme, 'light');
  assert.equal(lightAuto.meta.content, '#f3f2ee');

  // 系统切到深色 → 即时变为 dark 并派发事件
  lightAuto.flipSystem(false);
  assert.equal(lightAuto.docEl.dataset.theme, 'dark');
  assert.equal(lightAuto.meta.content, '#08090c');
  assert.equal(lightAuto.dispatched.at(-1)?.detail?.theme, 'dark');
  assert.equal(lightAuto.dispatched.at(-1)?.detail?.pref, 'auto');

  // 手动锁死浅色 → 系统切深色也不动
  lightAuto.win.claudioTheme.setPref('light');
  assert.equal(lightAuto.store.get('claudio-theme'), 'light');
  assert.equal(lightAuto.docEl.dataset.theme, 'light');
  lightAuto.flipSystem(false);
  assert.equal(lightAuto.docEl.dataset.theme, 'light');

  // 切回跟随系统 → 立刻跟当前深色系统一致，再切浅色系统立即变浅色
  lightAuto.win.claudioTheme.setPref('auto');
  assert.equal(lightAuto.store.get('claudio-theme'), 'auto');
  assert.equal(lightAuto.docEl.dataset.theme, 'dark');
  lightAuto.flipSystem(true);
  assert.equal(lightAuto.docEl.dataset.theme, 'light');
  assert.equal(lightAuto.meta.content, '#f3f2ee');
});

test('大脑与语音状态点、曲库摘要映射', () => {
  assert.equal(brainDotStatus('local', { local: true }), 'ok');
  assert.equal(brainDotStatus('deepseek', { deepseek: false }), 'offline');
  assert.equal(brainDotStatus('local', {}), 'unknown');

  assert.equal(voiceDotStatus({ provider: 'pc5090', laneState: 'ready' }), 'ok');
  assert.equal(voiceDotStatus({ provider: 'pc5090', laneState: 'busy' }), 'ok');
  assert.equal(voiceDotStatus({ provider: 'pc5090', laneState: 'starting' }), 'starting');
  assert.equal(voiceDotStatus({ provider: 'pc5090', laneState: 'ready', degraded: true }), 'starting');
  assert.equal(voiceDotStatus({ provider: 'pc5090', laneState: 'offline' }), 'offline');
  assert.equal(voiceDotStatus({ provider: 'pc5090', laneState: 'error' }), 'offline');
  assert.equal(voiceDotStatus({ provider: 'pc5090', laneState: 'ready', cooldown: true }), 'offline');
  assert.equal(voiceDotStatus({ provider: 'fish', fishReady: true }), 'ok');
  assert.equal(voiceDotStatus({ provider: 'fish', fishReady: false }), 'offline');

  assert.equal(formatLibSummary(248, 3), '248 首 · 不放 3');
  assert.equal(formatLibSummary(248, 0), '248 首 · 不放 0');
  assert.equal(formatLibSummary(248, null), '248 首');
  assert.equal(formatLibSummary(null, 2), '不放 2');
  assert.equal(formatLibSummary(null, null), '—');
});

test('大脑 / 语音子页脏状态检测、未保存返回状态机与服务端 mergeSettings 兼容', () => {
  const saved = {
    ...DEFAULT_SETTINGS,
    llm: {
      provider: 'local',
      models: { local: 'DeepSeek-V4.1-Flash-1017', claude: 'sonnet', deepseek: 'deepseek-flash', gateway: '' },
      local: { baseUrl: 'http://127.0.0.1:8001/v1' },
      gateway: { baseUrl: '' },
    },
    tts: {
      provider: 'pc5090',
      pc5090: { baseUrl: 'http://127.0.0.1:18081', voice: 'claudio' },
      fish: { model: 's1', referenceId: '' },
    },
  };
  const cleanBrain = {
    provider: 'local',
    localBaseUrl: 'http://127.0.0.1:8001/v1',
    localModel: 'DeepSeek-V4.1-Flash-1017',
    claudeModel: 'sonnet',
    deepseekModel: 'deepseek-flash',
    gatewayBaseUrl: '',
    gatewayModel: '',
    localApiKey: '',
    deepseekApiKey: '',
  };
  assert.equal(isBrainDirty(cleanBrain, saved), false);
  assert.equal(isBrainDirty({ ...cleanBrain, provider: 'deepseek' }, saved), true);
  assert.equal(isBrainDirty({ ...cleanBrain, localModel: 'Qwen4-35B' }, saved), true);
  assert.equal(isBrainDirty({ ...cleanBrain, deepseekApiKey: 'sk-test' }, saved), true);
  assert.equal(buildBrainCredsPatch(cleanBrain), null);
  assert.deepEqual(buildBrainCredsPatch({ ...cleanBrain, deepseekApiKey: 'sk-test' }), { deepseekApiKey: 'sk-test' });

  const cleanVoice = {
    provider: 'pc5090',
    pc5090BaseUrl: 'http://127.0.0.1:18081',
    pc5090Voice: 'claudio',
    fishModel: 's1',
    fishVoiceId: '',
    fishApiKey: '',
  };
  assert.equal(isVoiceDirty(cleanVoice, saved), false);
  assert.equal(isVoiceDirty({ ...cleanVoice, provider: 'fish' }, saved), true);
  assert.equal(isVoiceDirty({ ...cleanVoice, fishVoiceId: 'ref-123' }, saved), true);
  assert.equal(isVoiceDirty({ ...cleanVoice, fishApiKey: 'fish-key' }, saved), true);
  assert.equal(buildVoiceCredsPatch(cleanVoice), null);
  assert.deepEqual(buildVoiceCredsPatch({ ...cleanVoice, fishApiKey: 'fish-key' }), { fishApiKey: 'fish-key' });

  // 未保存返回状态机
  assert.equal(resolveSettingsBack({ page: 'home', dirty: false, askOpen: false }), 'close');
  assert.equal(resolveSettingsBack({ page: 'brain', dirty: false, askOpen: false }), 'home');
  assert.equal(resolveSettingsBack({ page: 'brain', dirty: true, askOpen: false }), 'ask');
  assert.equal(resolveSettingsBack({ page: 'voice', dirty: true, askOpen: false }), 'ask');
  assert.equal(resolveSettingsBack({ page: 'lib', dirty: true, askOpen: false }), 'home');
  assert.equal(resolveSettingsBack({ page: 'brain', dirty: true, askOpen: true }), 'dismiss-ask');

  // 每项单字段即点即生效补丁 + 大脑 / 语音子页补丁均能被服务端 mergeSettings 接受并真正生效
  const s1 = mergeSettings(saved, { recommendation: { mode: 'balanced' } });
  assert.equal(s1.recommendation.mode, 'balanced');
  const s2 = mergeSettings(s1, { voice: { talk: 'quiet' } });
  assert.equal(s2.voice.talk, 'quiet');
  const s3 = mergeSettings(s2, { voice: { toneExtension: false } });
  assert.equal(s3.voice.toneExtension, false);
  const s4 = mergeSettings(s3, { playback: { quality: 'lossless' } });
  assert.equal(s4.playback.quality, 'lossless');
  const s5 = mergeSettings(s4, buildBrainPatch({ ...cleanBrain, provider: 'deepseek', deepseekModel: 'deepseek-v4-pro' }));
  assert.equal(s5.llm.provider, 'deepseek');
  assert.equal(s5.llm.models.deepseek, 'deepseek-v4-pro');
  const s6 = mergeSettings(s5, buildVoicePatch({ ...cleanVoice, provider: 'fish', fishModel: 's2-pro', fishVoiceId: 'voice-42' }));
  assert.equal(s6.tts.provider, 'fish');
  assert.equal(s6.tts.fish.model, 's2-pro');
  assert.equal(s6.tts.fish.referenceId, 'voice-42');
});

test('设置页 HTML / CSS 契约：二级页结构、个人版首页无底部保存键、未保存确认、公用版设置全量保留、44px 命中区', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');

  // 个人版设置页：无旧底部全局 saveSettingsBtn，拆出大脑/语音各自保存键和未保存返回确认
  const personal = html.match(/id="settingsBackdrop"([\s\S]*?)id="accountBackdrop"/)?.[1] || '';
  assert.doesNotMatch(personal, /id="saveSettingsBtn"/);
  assert.doesNotMatch(personal, /<use href="#i-close"\/>/);
  assert.match(personal, /id="settingsClose"[\s\S]*?data-back-label/);
  assert.match(personal, /id="settingsSubBack"[\s\S]*?<span>设置<\/span>/);
  assert.match(personal, /data-settings-page="home"/);
  assert.match(personal, /data-settings-page="brain"[\s\S]*?id="saveBrainBtn"/);
  assert.match(personal, /data-settings-page="voice"[\s\S]*?id="saveVoiceBtn"/);
  assert.match(personal, /data-settings-page="lib"[\s\S]*?id="banList"/);
  assert.match(personal, /data-settings-page="memory"[\s\S]*?id="profileSummary"/);
  assert.match(personal, /id="settingsTalkSeg"[\s\S]*?data-value="quiet"[\s\S]*?安静/);
  assert.match(personal, /id="toneExtensionSwitch"[^>]*role="switch"/);
  assert.match(personal, /id="audioQualitySelect"/);
  assert.match(personal, /id="settingsGoNotebook"[^>]*data-nb/);
  assert.match(personal, /id="themeSeg"[\s\S]*?data-value="dark"[\s\S]*?data-value="light"[\s\S]*?data-value="auto"[^>]*>跟随系统/);
  assert.match(personal, /id="settingsUnsavedVeil"[\s\S]*?改动还没保存[\s\S]*?id="settingsAskSave"[\s\S]*?id="settingsAskDiscard"/);
  assert.match(personal, /已设置 ••••[\s\S]*?更换/);
  assert.match(personal, /Anthropic 云端/);
  assert.match(personal, /DeepSeek 云端/);

  // 公用版设置页：二级页样式、无 ×、保留全部条目
  const pub = html.match(/id="accountBackdrop"([\s\S]*?)id="musicLibBackdrop"/)?.[1] || '';
  assert.doesNotMatch(pub, /<use href="#i-close"\/>/);
  for (const id of ['meName', 'talkSeg', 'chatGroup', 'chatSeg', 'adultGroup', 'adultSeg', 'ncmState', 'ncmBtn', 'quotaGroup', 'quotaTag', 'devState', 'pairBtn', 'pairShow', 'pairLinkRow', 'memState', 'memBtn', 'publicThemeSeg', 'logoutBtn']) {
    assert.match(pub, new RegExp(`id="${id}"`), `公用版设置应保留 #${id}`);
  }
  assert.match(pub, /href="\/notebook"[^>]*data-cap="notebook"|data-cap="notebook"[^>]*href="\/notebook"/);
  assert.match(pub, /class="[^"]*\bhidden\b[^"]*"[^>]*href="\/notebook"/);

  // 触控命中区 ≥ 44px 与深浅两色变量
  assert.match(css, /\.set-seg button\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /\.set-switch\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /\.set-backdrop \.btn-line\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /\.set-save-btn\s*\{[^}]*height:\s*48px/);
  assert.match(css, /\[data-theme="light"\][\s\S]*?--sheet-solid:/);
});

test('设置首页串行队列：单在途合并补丁、未完成项不被旧快照刷回、仅回滚最新序号项', async () => {
  assert.deepEqual(
    mergeSettingPatches([
      { recommendation: { mode: 'balanced' } },
      { voice: { talk: 'quiet' } },
      { voice: { toneExtension: false } },
      { recommendation: { mode: 'familiar' } },
    ]),
    { recommendation: { mode: 'familiar' }, voice: { talk: 'quiet', toneExtension: false } },
  );

  const sent = [];
  const applied = [];
  const rolled = [];
  const errors = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const defer = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  const queue = createHomePatchQueue({
    send(patch) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const d = defer();
      sent.push({ patch, ...d });
      return d.promise.finally(() => { inFlight -= 1; });
    },
    onApplied(data, stillPending) {
      applied.push({ data, stillPending: [...stillPending] });
    },
    onError(err, rolledBack) {
      errors.push({ message: err.message, rolledBack });
    },
  });

  // 连续点击：第一项发在途，后面两项排队合并成一次
  const p1 = queue.enqueue({ key: 'recommendation.mode', patch: { recommendation: { mode: 'balanced' } }, rollback: () => rolled.push('rec:balanced') });
  const p2 = queue.enqueue({ key: 'voice.talk', patch: { voice: { talk: 'quiet' } }, rollback: () => rolled.push('talk:quiet') });
  const p3 = queue.enqueue({ key: 'voice.toneExtension', patch: { voice: { toneExtension: false } }, rollback: () => rolled.push('ext:false') });
  const p4 = queue.enqueue({ key: 'recommendation.mode', patch: { recommendation: { mode: 'familiar' } }, rollback: () => rolled.push('rec:familiar') });

  assert.equal(sent.length, 1, '同一时刻只应有一个 PATCH 在途');
  assert.deepEqual(sent[0].patch, { recommendation: { mode: 'balanced' } });
  assert.equal(maxInFlight, 1);

  // 第一发失败：recommendation.mode 已有更新的 familiar 排队，绝不能回滚 rec:balanced
  sent[0].reject(new Error('network'));
  assert.equal(await p1, false);
  assert.deepEqual(rolled, [], '已被新改动覆盖的旧请求失败时不得回滚');
  assert.deepEqual(errors.at(-1).rolledBack, []);

  // 第二发自动合并剩余三项（含最新 familiar）
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].patch, {
    voice: { talk: 'quiet', toneExtension: false },
    recommendation: { mode: 'familiar' },
  });
  sent[1].resolve({ settings: { ok: true } });
  assert.deepEqual(await Promise.all([p2, p3, p4]), [true, true, true]);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(applied.at(-1).stillPending, []);

  // 新一轮：A 正在发时又点了 B，A 先回来时 stillPending 含 B（避免刷新 UI 把 B 刷回旧值），B 失败时只回滚 B
  const q1 = queue.enqueue({ key: 'recommendation.mode', patch: { recommendation: { mode: 'discovery' } }, rollback: () => rolled.push('rec:disc') });
  const q2 = queue.enqueue({ key: 'voice.talk', patch: { voice: { talk: 'chatty' } }, rollback: () => rolled.push('talk:chatty') });
  assert.equal(sent.length, 3);
  sent[2].resolve({ settings: { recommendation: { mode: 'discovery' }, voice: { talk: 'quiet' } } });
  assert.equal(await q1, true);
  assert.deepEqual(applied.at(-1).stillPending, ['voice.talk']);

  assert.equal(sent.length, 4);
  sent[3].reject(new Error('boom'));
  assert.equal(await q2, false);
  assert.deepEqual(rolled, ['talk:chatty'], '仅回滚失败的最新项');
});

test('公用版 /api/me?fresh=1 迟到时不覆盖已修改的口播档、本地语气开关与已清空记忆', () => {
  const current = { name: '小李', talk: 'quiet', adult: true, prefs: [], notesCount: 0, remaining: 10 };
  const staleFresh = { name: '小李', talk: 'normal', adult: false, prefs: ['旧'], notesCount: 3, remaining: 42 };
  const merged = mergeFreshAccount(staleFresh, current, { talk: true, adult: false, memory: true });
  assert.equal(merged.talk, 'quiet', '刚改过的口播档不被迟到响应覆盖');
  assert.equal(merged.adult, false, '未改动字段照常采用最新值');
  assert.equal(merged.remaining, 42);
  assert.equal(merged.notesCount, 0, '刚清空的记忆不被迟到响应恢复');
  assert.deepEqual(merged.prefs, []);
});
