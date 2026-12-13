// 驾驶模式（两版共用）：三个入口的工具行都能进，进去后接管「正在响的那一路」（没在响就用当前页那一路）。
// 顶部「‹ 音乐 / ‹ 听讲 / ‹ 有声剧」返回进来时的页；
// 音乐：喜欢 · 播放/暂停 · 下一首 + 「跟 Vera 说」大键（个人版走服务端转写，公用版走浏览器听写→键盘听写）+ 上报 /api/drive；
// 听讲 / 有声剧：−15 · 播放/暂停 · +30，不出现「跟 Vera 说」，不上报 /api/drive。
// 进入时尽量让屏幕常亮（Wake Lock，不支持就算了）；记住上次开没开。
import { resolveActiveSource } from './sleep.js?v=68';

const STORE_KEY = 'claudio-drive';
const SYNC_EVERY = 20 * 60_000; // 服务端记的驾驶状态 2 小时失效，开着就隔一会儿再报

const store = {
  get() { try { return localStorage.getItem(STORE_KEY) === '1'; } catch { return false; } },
  set(on) { try { localStorage.setItem(STORE_KEY, on ? '1' : '0'); } catch { /* 无痕模式等：不记 */ } },
};

// 歌手：个人版的副标题是「歌手 · 年份 · 曲风」，只取歌手
export function artistOf(meta) {
  return String(meta || '').split(' · ')[0].trim();
}

export function speechRecognitionCtor(win = globalThis) {
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

export function resolveDriveTarget(opts = {}) {
  return resolveActiveSource(opts);
}

export function shouldSyncServerDrive({ on = false, target = 'music', driveSync = false } = {}) {
  return Boolean(driveSync && on && target === 'music');
}

export function buildDriveView({ target = 'music', music = null, talk = null, drama = null } = {}) {
  if (target === 'talk') {
    const playing = Boolean(talk?.playing);
    return {
      target: 'talk',
      kicker: String(talk?.kicker || '听讲'),
      title: String(talk?.title || '听讲'),
      playing,
      playLabel: playing ? '暂停' : '播放',
      showMic: false,
      liked: false,
    };
  }
  if (target === 'drama') {
    const playing = Boolean(drama?.playing);
    return {
      target: 'drama',
      kicker: String(drama?.kicker || '有声剧'),
      title: String(drama?.title || '有声剧'),
      playing,
      playLabel: playing ? '暂停' : '播放',
      showMic: false,
      liked: false,
    };
  }
  const playing = Boolean(music?.playing);
  const kicker = music?.kicker !== undefined ? String(music.kicker || '') : artistOf(music?.meta);
  return {
    target: 'music',
    kicker,
    title: String(music?.title || ''),
    playing,
    playLabel: playing ? '暂停' : '播放',
    showMic: true,
    liked: Boolean(music?.liked),
  };
}

export function initDrive({
  features = {},
  doc = document,
  win = window,
  getTab = null,
  getMusic = () => globalThis.claudioMusic || null,
  getPodcast = () => globalThis.claudioPodcast || null,
  getDrama = () => globalThis.claudioDrama || null,
} = {}) {
  const $ = (id) => doc.getElementById(id);
  const root = $('drive');
  if (!root || !features.drive) return null;
  const src = {
    title: $('nowTitle'), meta: $('nowMeta'), quality: $('nowQuality'), fav: $('favBtn'),
    play: $('playBtn'), next: $('nextBtn'), voice: $('voiceBtn'), input: $('moodInput'), send: $('sendBtn'),
    state: $('nowState'), notice: $('notice'),
  };
  const ui = {
    title: $('driveTitle'), artist: $('driveArtist'), status: $('driveStatus'), quality: $('driveQuality'),
    fav: $('driveFav'), back15: $('driveBack15'), play: $('drivePlay'), next: $('driveNext'), fwd30: $('driveFwd30'),
    mic: $('driveMic'), micText: $('driveMicText'),
    type: $('driveType'), typeInput: $('driveInput'),
  };
  let on = false;
  let target = 'music';
  let lastSounding = '';
  let serverDriveOn = false;
  let wakeLock = null;
  let syncTimer = null;
  let recognition = null;
  let statusTimer = null;

  function currentTab() {
    if (typeof getTab === 'function') return getTab();
    return globalThis.claudioShell?.getTab?.() || doc.body?.dataset?.tab || 'music';
  }

  function playingFlags() {
    const music = getMusic();
    const pod = getPodcast();
    const drama = getDrama();
    return {
      musicPlaying: Boolean(music?.isPlaying ? music.isPlaying() : doc.body?.classList?.contains('playing')),
      talkPlaying: Boolean(pod?.isPlaying ? pod.isPlaying() : doc.body?.classList?.contains('podcast-playing')),
      dramaPlaying: Boolean(drama?.isPlaying ? drama.isPlaying() : doc.body?.classList?.contains('drama-playing')),
    };
  }

  function readMusicSnapshot() {
    const m = getMusic()?.getState?.();
    if (m) return m;
    return {
      playing: Boolean(doc.body?.classList?.contains('playing')),
      title: src.title?.textContent || '',
      kicker: artistOf(src.meta?.textContent),
      liked: Boolean(src.fav?.classList?.contains('fav-on')),
    };
  }

  function say(text, { sticky = false } = {}) {
    clearTimeout(statusTimer);
    if (ui.status) ui.status.textContent = text || '';
    if (text && !sticky) statusTimer = setTimeout(() => { if (ui.status) ui.status.textContent = ''; }, 6000);
  }

  // ── 按当前接管的那一路同步画面 ──
  function mirror() {
    const view = buildDriveView({
      target,
      music: target === 'music' ? readMusicSnapshot() : null,
      talk: target === 'talk' ? getPodcast()?.controller?.getState?.() : null,
      drama: target === 'drama' ? getDrama()?.controller?.getState?.() : null,
    });
    if (root.dataset) {
      root.dataset.target = view.target;
      root.dataset.playing = String(view.playing);
    }
    if (on && doc.body?.dataset) {
      doc.body.dataset.driveTarget = view.target;
    }
    if (ui.artist) ui.artist.textContent = view.kicker;
    if (ui.title) ui.title.textContent = view.title;
    if (ui.play) {
      ui.play.setAttribute('aria-label', view.playLabel);
      ui.play.title = view.playLabel;
    }
    if (view.target === 'music') {
      if (ui.quality) {
        ui.quality.textContent = src.quality?.textContent || '';
        ui.quality.classList.toggle('hidden', !src.quality || src.quality.classList.contains('hidden'));
        ui.quality.classList.toggle('lossless', Boolean(src.quality?.classList.contains('lossless')));
      }
      if (ui.fav) {
        ui.fav.classList.toggle('fav-on', view.liked);
        ui.fav.setAttribute('aria-pressed', String(view.liked));
      }
      if (features.voice && src.voice) setListening(src.voice.classList.contains('voice-on'));
    } else if (ui.quality) {
      ui.quality.classList.add('hidden');
    }
  }

  // ── 告诉服务端（个人版只在接管音乐时让口播变短；听讲 / 有声剧开驾驶不改口播）──
  function postServerDrive(flag) {
    if (!features.driveSync || typeof win.fetch !== 'function') return;
    win.fetch('/api/drive', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: flag }),
    }).catch(() => {});
  }

  function syncServerDrive() {
    const want = shouldSyncServerDrive({ on, target, driveSync: Boolean(features.driveSync) });
    clearInterval(syncTimer);
    syncTimer = null;
    if (want) {
      if (!serverDriveOn) {
        serverDriveOn = true;
        postServerDrive(true);
      }
      syncTimer = setInterval(() => {
        if (shouldSyncServerDrive({ on, target, driveSync: Boolean(features.driveSync) })) {
          postServerDrive(true);
        }
      }, SYNC_EVERY);
    } else if (serverDriveOn) {
      serverDriveOn = false;
      postServerDrive(false);
    }
  }

  function setTarget(next) {
    const clean = next === 'talk' || next === 'drama' ? next : 'music';
    if (clean === target) { mirror(); return; }
    target = clean;
    if (target !== 'music') {
      recognition?.abort?.();
      ui.type?.classList?.add('hidden');
    }
    syncServerDrive();
    mirror();
  }

  if (typeof MutationObserver === 'function') {
    const watch = new MutationObserver(() => {
      if (target === 'music' || on) mirror();
    });
    for (const node of [src.title, src.meta, src.quality, src.fav, src.voice].filter(Boolean)) {
      watch.observe(node, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }
    if (doc.body) {
      watch.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
    }
    // 原界面的提示（公用版的浮条、个人版的状态条）只在接管音乐时在这里出一行
    const echo = new MutationObserver(() => {
      if (!on || target !== 'music') return;
      const text = src.notice?.textContent || '';
      if (text) say(text);
    });
    if (src.notice) echo.observe(src.notice, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    if (src.state && features.voice) {
      new MutationObserver(() => {
        const text = src.state.textContent || '';
        if (on && target === 'music' && /没听清|麦克风|识别|听不清/.test(text)) say(text);
      }).observe(src.state, { childList: true, characterData: true, subtree: true });
    }
  }

  win?.addEventListener?.('claudio:player-state', (event) => {
    const kind = event?.detail?.kind;
    if (on && (!kind || kind === target)) mirror();
  });
  win?.addEventListener?.('claudio:dj-play', () => {
    lastSounding = 'music';
    if (on) setTarget('music');
  });
  win?.addEventListener?.('claudio:podcast-play', (event) => {
    if (String(event?.detail?.id || '').startsWith('audition:')) return;
    lastSounding = 'talk';
    if (on) setTarget('talk');
  });
  win?.addEventListener?.('claudio:drama-play', (event) => {
    const k = event?.detail?.kind;
    if (k === 'trailer' || k === 'voice') return;
    lastSounding = 'drama';
    if (on) setTarget('drama');
  });

  // ── 三个大键：按接管的那一路转给对应引擎 ──
  ui.play?.addEventListener('click', () => {
    if (target === 'talk') {
      getPodcast()?.controller?.toggle?.();
    } else if (target === 'drama') {
      getDrama()?.controller?.toggle?.();
    } else {
      const music = getMusic();
      if (music?.toggle) music.toggle();
      else src.play?.click();
    }
    mirror();
  });
  ui.next?.addEventListener('click', () => {
    if (target !== 'music') return;
    const music = getMusic();
    if (music?.next) music.next();
    else src.next?.click();
    say('下一首');
  });
  ui.fav?.addEventListener('click', () => {
    if (target !== 'music') return;
    const music = getMusic();
    if (music?.favorite) music.favorite();
    else src.fav?.click();
  });
  ui.back15?.addEventListener('click', () => {
    if (target === 'talk') {
      getPodcast()?.controller?.skipBy?.(-15);
      say('−15 秒');
    } else if (target === 'drama') {
      getDrama()?.controller?.skipBy?.(-15);
      say('−15 秒');
    }
  });
  ui.fwd30?.addEventListener('click', () => {
    if (target === 'talk') {
      getPodcast()?.controller?.skipBy?.(30);
      say('+30 秒');
    } else if (target === 'drama') {
      getDrama()?.controller?.skipBy?.(30);
      say('+30 秒');
    }
  });

  // ── 说话（只在接管音乐时出现）──
  function setListening(listening) {
    if (!ui.mic) return;
    ui.mic.classList.toggle('on', listening);
    ui.mic.setAttribute('aria-pressed', String(listening));
    if (ui.micText) ui.micText.textContent = listening ? '说完再点一下' : '跟 Vera 说';
    if (listening) say('在听…', { sticky: true });
    else if (ui.status?.textContent === '在听…') say('');
  }
  function submit(text) {
    const clean = String(text || '').trim();
    if (!clean || !src.input || !src.send) return;
    src.input.value = clean;
    src.send.click();
    say(`「${clean}」`);
  }
  function keyboardFallback(hint) {
    ui.type?.classList?.remove('hidden');
    if (ui.typeInput) {
      ui.typeInput.value = '';
      ui.typeInput.focus?.();
    }
    say(hint, { sticky: true });
  }
  ui.type?.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = ui.typeInput?.value || '';
    ui.typeInput?.blur?.();
    ui.type.classList.add('hidden');
    submit(text);
  });
  function browserSpeech() {
    const Ctor = speechRecognitionCtor(win);
    if (!Ctor) return keyboardFallback('这个浏览器不能直接听写：点键盘上的麦克风说，说完点发送');
    if (recognition) { recognition.stop(); return; }
    const rec = new Ctor();
    rec.lang = 'zh-CN';
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    let finalText = '';
    let failed = '';
    rec.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const piece = event.results[i][0]?.transcript || '';
        if (event.results[i].isFinal) finalText += piece; else interim += piece;
      }
      if (interim) say(interim, { sticky: true });
    };
    rec.onerror = (event) => { failed = event.error || 'error'; };
    rec.onend = () => {
      recognition = null;
      setListening(false);
      if (finalText.trim()) return submit(finalText);
      if (['not-allowed', 'service-not-allowed', 'audio-capture', 'network', 'language-not-supported'].includes(failed)) {
        return keyboardFallback('浏览器听写用不了：点键盘上的麦克风说，说完点发送');
      }
      say(failed && failed !== 'aborted' ? '没听清，再点一下说' : '');
    };
    try {
      rec.start();
      recognition = rec;
      setListening(true);
    } catch {
      keyboardFallback('浏览器听写用不了：点键盘上的麦克风说，说完点发送');
    }
  }
  ui.mic?.addEventListener('click', () => {
    if (target !== 'music') return;
    if (features.voice && src.voice) src.voice.click(); // 个人版：原来的录音 → 服务端转写 → 点歌 / 对话
    else browserSpeech();
  });

  // ── 屏幕常亮 ──
  async function holdScreen() {
    if (!on || wakeLock || doc.visibilityState !== 'visible') return;
    try {
      wakeLock = await win.navigator?.wakeLock?.request('screen') || null;
      wakeLock?.addEventListener?.('release', () => { wakeLock = null; });
    } catch { wakeLock = null; } // 不支持、省电模式拒绝：不报错
  }
  function releaseScreen() {
    const lock = wakeLock;
    wakeLock = null;
    lock?.release?.().catch(() => {});
  }
  doc.addEventListener?.('visibilitychange', () => { if (doc.visibilityState === 'visible') holdScreen(); });

  function set(next, { remember = true } = {}) {
    on = Boolean(next);
    if (on) {
      target = resolveDriveTarget({ tab: currentTab(), ...playingFlags(), lastSounding });
    }
    doc.body?.classList?.toggle('drive-on', on);
    if (doc.body?.dataset) {
      if (on) doc.body.dataset.driveTarget = target;
      else delete doc.body.dataset.driveTarget;
    }
    root.classList.toggle('hidden', !on);
    $('driveBtn')?.setAttribute('aria-pressed', String(on));
    if (remember) store.set(on);
    if (on) {
      globalThis.claudioShell?.syncBackLabel?.(root);
      mirror();
      holdScreen();
    } else {
      recognition?.abort?.();
      ui.type?.classList?.add('hidden');
      releaseScreen();
      say('');
    }
    syncServerDrive();
  }

  $('driveBtn')?.addEventListener('click', () => set(!on));
  $('driveExit')?.addEventListener('click', () => set(false));
  doc.addEventListener?.('keydown', (event) => {
    if (!event.defaultPrevented && on && event.key === 'Escape' && doc.activeElement !== ui.typeInput) {
      event.preventDefault();
      set(false);
    }
  });

  mirror();
  if (store.get()) set(true, { remember: false });
  return { set, isOn: () => on, getTarget: () => target, refresh: mirror };
}
