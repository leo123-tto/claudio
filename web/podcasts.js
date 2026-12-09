// 每周听讲播放器与页内面板（只个人版加载；公用版 boot.js 不会加载本模块）。
// 独立 <audio> 元素，支持 iOS 锁屏 Media Session；播放时发 claudio:podcast-play 暂停 DJ，播完不自动接歌。
const STORAGE_KEY = 'claudio-podcast-progress';
const RATES = [1, 1.25, 1.5];

export function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function formatDurationLabel(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s} 秒`;
  const m = Math.round(s / 60);
  return `${m} 分钟`;
}

export function activeChapterIndex(chapters, currentTime) {
  if (!Array.isArray(chapters) || !chapters.length) return -1;
  const t = Number(currentTime) || 0;
  let active = 0;
  for (let i = 0; i < chapters.length; i += 1) {
    if (t >= (Number(chapters[i]?.startSec) || 0) - 0.3) active = i;
  }
  return active;
}

function readLocalProgress() {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function writeLocalProgress(id, entry) {
  try {
    const all = readLocalProgress();
    all[id] = entry;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch { /* 存储满时忽略 */ }
}

function mergeProgress(serverProg, localProg) {
  const s = serverProg || {};
  const l = localProg || {};
  const st = Date.parse(s.updatedAt || '') || 0;
  const lt = Date.parse(l.updatedAt || '') || 0;
  const pick = lt > st ? l : s;
  return {
    positionSec: Number(pick.positionSec) || 0,
    finished: Boolean(pick.finished),
    playbackRate: RATES.includes(Number(pick.playbackRate)) ? Number(pick.playbackRate) : 1,
    updatedAt: pick.updatedAt || '',
  };
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); }
  catch { return ''; }
}

function providerLabel(ep) {
  if (!ep?.ttsProvider) return '每周听讲';
  if (ep.ttsProvider === 'pc5090') return ep.voices?.length > 1 ? '5090 · 双主播' : '5090 · 单主播';
  return 'Gemini TTS · 双主播';
}

export function initPodcasts() {
  const btn = document.getElementById('podcastBtn');
  if (!btn) return null;

  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('webkit-playsinline', '');

  let root = null;
  let episodes = [];
  let upcoming = [];
  let current = null;
  let view = 'list'; // 'list' | 'detail'
  let playbackRate = 1;
  let lastSavedAt = 0;
  let dragging = false;

  const isWide = () => window.matchMedia('(min-width: 820px) and (min-aspect-ratio: 5/4)').matches;

  function updateEntryBadge() {
    const playing = Boolean(current && !audio.paused && !audio.ended);
    btn.classList.toggle('podcast-live', playing);
  }

  function installMediaSession() {
    if (!current || !navigator.mediaSession) return;
    try {
      if (globalThis.MediaMetadata) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: current.title || '每周听讲',
          artist: current.domain ? `Claudio · 听讲 · ${current.domain}` : 'Claudio · 每周听讲',
          album: current.date || '学知识',
          artwork: [{ src: `${location.origin}/mascot.png`, sizes: '512x512', type: 'image/png' }],
        });
      }
      navigator.mediaSession.playbackState = !audio.paused && !audio.ended ? 'playing' : 'paused';
      if (navigator.mediaSession.setActionHandler) {
        const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* 旧 WebKit */ } };
        set('play', () => playCurrent());
        set('pause', () => pauseCurrent());
        set('seekbackward', (d) => seekBy(-(d?.seekOffset || 15)));
        set('seekforward', (d) => seekBy(d?.seekOffset || 30));
        set('seekto', (d) => { if (Number.isFinite(d?.seekTime)) seekTo(d.seekTime); });
        set('nexttrack', null);
        set('previoustrack', null);
      }
    } catch { /* 不影响播放 */ }
  }

  function syncPositionState() {
    if (!current || !navigator.mediaSession?.setPositionState) return;
    const duration = Number(audio.duration) || Number(current.durationSec) || 0;
    if (!Number.isFinite(duration) || duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: audio.playbackRate || 1,
        position: Math.min(duration, Math.max(0, Number(audio.currentTime) || 0)),
      });
    } catch { /* ignore */ }
  }

  function persistProgress({ force = false, finished = false, beacon = false } = {}) {
    if (!current) return;
    const now = Date.now();
    if (!force && now - lastSavedAt < 5000) return;
    lastSavedAt = now;
    const dur = Number(audio.duration) || Number(current.durationSec) || 0;
    const pos = finished && dur > 0 ? Math.round(dur) : Math.round((Number(audio.currentTime) || 0) * 10) / 10;
    const isFinished = Boolean(finished) || (dur > 10 && pos >= dur - 5);
    const entry = {
      positionSec: pos,
      finished: isFinished,
      playbackRate,
      updatedAt: new Date().toISOString(),
    };
    current.progress = entry;
    const inList = episodes.find((e) => e.id === current.id);
    if (inList) inList.progress = entry;
    writeLocalProgress(current.id, entry);

    const url = `/api/podcasts/${encodeURIComponent(current.id)}/progress`;
    const payload = JSON.stringify(entry);
    if (beacon && navigator.sendBeacon) {
      try {
        navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
        return;
      } catch { /* fallback fetch */ }
    }
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload }).catch(() => {});
  }

  async function playCurrent() {
    if (!current) return;
    window.dispatchEvent(new CustomEvent('claudio:podcast-play', { detail: { id: current.id } }));
    const dur = Number(audio.duration) || Number(current.durationSec) || 0;
    if (audio.ended || (dur > 5 && audio.currentTime >= dur - 2)) {
      audio.currentTime = 0;
    }
    audio.playbackRate = playbackRate;
    try {
      await audio.play();
      installMediaSession();
      syncPositionState();
      paintPlayerState();
    } catch (error) {
      setStatus(error?.message ? `播放失败：${error.message}` : '浏览器阻止了播放，请再点一下');
    }
  }

  function pauseCurrent({ silent = false } = {}) {
    if (!audio.paused) audio.pause();
    persistProgress({ force: true });
    if (!silent) {
      if (navigator.mediaSession && current) {
        try { navigator.mediaSession.playbackState = 'paused'; } catch { /* ignore */ }
      }
    }
    paintPlayerState();
  }

  function seekTo(sec) {
    if (!current) return;
    const dur = Number(audio.duration) || Number(current.durationSec) || 0;
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, sec) : sec);
    try { audio.currentTime = clamped; } catch { /* wait metadata */ }
    syncPositionState();
    paintProgressUI();
    persistProgress({ force: true });
  }

  function seekBy(deltaSec) {
    seekTo((Number(audio.currentTime) || 0) + deltaSec);
  }

  function setRate(rate) {
    if (!RATES.includes(rate)) return;
    playbackRate = rate;
    audio.playbackRate = rate;
    syncPositionState();
    persistProgress({ force: true });
    paintPlayerState();
  }

  function setStatus(msg) {
    const node = root?.querySelector('#podStatus');
    if (node) node.textContent = msg || '';
  }

  function paintProgressUI() {
    if (!root || !current) return;
    const dur = Number(audio.duration) || Number(current.durationSec) || 0;
    const cur = Number(audio.currentTime) || 0;
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    const fill = root.querySelector('#podBarFill');
    const curEl = root.querySelector('#podCurTime');
    const durEl = root.querySelector('#podDurTime');
    if (fill) fill.style.width = `${pct.toFixed(2)}%`;
    if (curEl) curEl.textContent = formatClock(cur);
    if (durEl) durEl.textContent = formatClock(dur);

    const chIdx = activeChapterIndex(current.chapters, cur);
    root.querySelectorAll('.pod-chapter-btn').forEach((el, idx) => {
      el.classList.toggle('on', idx === chIdx);
    });
  }

  function paintPlayerState() {
    updateEntryBadge();
    if (!root) return;
    const playBtn = root.querySelector('#podPlayBtn');
    const isPlaying = Boolean(current && !audio.paused && !audio.ended);
    if (playBtn) {
      playBtn.classList.toggle('playing', isPlaying);
      playBtn.setAttribute('aria-label', isPlaying ? '暂停' : '播放');
    }
    root.querySelectorAll('.pod-rate').forEach((el) => {
      el.setAttribute('aria-checked', String(Number(el.dataset.rate) === playbackRate));
    });
    paintProgressUI();
  }

  function buildShell() {
    const el = document.createElement('div');
    el.className = 'pod-backdrop hidden';
    el.id = 'podcastBackdrop';
    el.innerHTML = `
      <section class="pod-shell" role="dialog" aria-modal="true" aria-label="每周听讲">
        <header class="pod-head">
          <button class="pod-back hidden" id="podBack" type="button">‹ 全部期数</button>
          <h2 class="pod-head-title" id="podHeadTitle">每周听讲</h2>
          <span class="pod-head-sub" id="podHeadSub">AI · 心理 · 管理 · 金融</span>
          <button class="icon-btn" id="podClose" type="button" aria-label="关闭" title="关闭"><svg class="ico"><use href="#i-close"/></svg></button>
        </header>
        <div class="pod-body" id="podBody"></div>
      </section>
    `;
    document.body.append(el);
    el.addEventListener('click', (event) => {
      if (event.target === el || event.target.closest('#podClose')) close();
    });
    el.querySelector('#podBack').addEventListener('click', () => {
      view = 'list';
      render();
    });
    return el;
  }

  async function loadList() {
    const res = await fetch('/api/podcasts', { cache: 'no-store' });
    if (!res.ok) throw new Error('暂时拉不到听讲列表');
    const data = await res.json();
    const localMap = readLocalProgress();
    episodes = (data.episodes || []).map((ep) => ({
      ...ep,
      progress: mergeProgress(ep.progress, localMap[ep.id]),
    }));
    upcoming = Array.isArray(data.upcoming) ? data.upcoming : [];
  }

  function buildUpcomingCard() {
    if (!upcoming.length) return null;
    const box = document.createElement('section');
    box.className = 'pod-upcoming';
    box.innerHTML = '<div class="pod-sec-head"><h3>下一期预告</h3><span>周四 / 周六夜里更新</span></div>';
    const ul = document.createElement('ul');
    ul.className = 'pod-upcoming-list';
    for (const item of upcoming) {
      const li = document.createElement('li');
      li.className = 'pod-upcoming-item';
      const row = document.createElement('div');
      row.className = 'pod-upcoming-row';
      if (item.domain) {
        const dom = document.createElement('span');
        dom.className = 'pod-domain';
        dom.textContent = item.domain;
        row.append(dom);
      }
      const title = document.createElement('span');
      title.className = 'pod-upcoming-title';
      title.textContent = item.title;
      row.append(title);
      li.append(row);
      if (item.why) {
        const why = document.createElement('p');
        why.className = 'pod-upcoming-why';
        why.textContent = item.why;
        li.append(why);
      }
      ul.append(li);
    }
    box.append(ul);
    return box;
  }

  async function selectEpisode(id, { autoOpenDetail = true } = {}) {
    if (current && current.id === id) {
      if (autoOpenDetail) { view = 'detail'; render(); }
      return;
    }
    const wasPlaying = !audio.paused && !audio.ended;
    if (current) persistProgress({ force: true });
    if (wasPlaying) audio.pause();

    const res = await fetch(`/api/podcasts/${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('打不开这一期听讲');
    const data = await res.json();
    const ep = data.episode;
    const merged = mergeProgress(ep.progress, readLocalProgress()[ep.id]);
    ep.progress = merged;
    current = ep;
    playbackRate = merged.playbackRate || 1;

    audio.src = ep.audioUrl;
    audio.playbackRate = playbackRate;
    const startAt = merged.finished ? 0 : Math.max(0, merged.positionSec || 0);
    const applyStart = () => {
      if (startAt > 0 && Number.isFinite(audio.duration) && startAt < audio.duration - 2) {
        try { audio.currentTime = startAt; } catch { /* ignore */ }
      }
      audio.playbackRate = playbackRate;
      paintProgressUI();
    };
    if (audio.readyState >= 1) applyStart();
    else audio.addEventListener('loadedmetadata', applyStart, { once: true });

    if (autoOpenDetail) view = 'detail';
    render();
    paintPlayerState();
  }

  function renderList(body) {
    body.classList.remove('is-detail');
    root.querySelector('#podBack').classList.add('hidden');
    root.querySelector('#podHeadTitle').textContent = '每周听讲';
    root.querySelector('#podHeadSub').textContent = episodes.length ? `共 ${episodes.length} 期` : 'AI · 心理 · 管理 · 金融';

    const frag = [];
    const upCard = buildUpcomingCard();
    if (upCard) {
      const upWrap = document.createElement('div');
      upWrap.className = 'pod-upcoming-wrap';
      upWrap.append(upCard);
      frag.push(upWrap);
    }

    if (!episodes.length) {
      const empty = document.createElement('p');
      empty.className = 'pod-empty';
      empty.textContent = '还没有听讲节目。每周四、周六夜里会自动按课程表生成最新一期论文精读听讲。';
      frag.push(empty);
      body.replaceChildren(...frag);
      return;
    }

    const ul = document.createElement('ul');
    ul.className = 'pod-list';
    for (const ep of episodes) {
      const li = document.createElement('li');
      const card = document.createElement('button');
      card.type = 'button';
      const isCur = current?.id === ep.id;
      const isPlaying = isCur && !audio.paused && !audio.ended;
      card.className = `pod-item${isCur ? ' active' : ''}`;

      const top = document.createElement('div');
      top.className = 'pod-item-top';
      if (ep.domain) {
        const dom = document.createElement('span');
        dom.className = 'pod-domain';
        dom.textContent = ep.domain;
        top.append(dom);
      }
      const d = document.createElement('span');
      d.className = 'pod-date';
      d.textContent = ep.date;
      const dur = document.createElement('span');
      dur.className = 'pod-dur';
      dur.textContent = formatDurationLabel(ep.durationSec);
      const badge = document.createElement('span');
      if (isPlaying) {
        badge.className = 'pod-badge playing';
        badge.textContent = '正在听';
      } else if (ep.progress?.finished) {
        badge.className = 'pod-badge done';
        badge.textContent = '已听完';
      } else if ((ep.progress?.positionSec || 0) >= 15) {
        badge.className = 'pod-badge';
        badge.textContent = `听到 ${formatClock(ep.progress.positionSec)}`;
      } else {
        badge.className = 'pod-badge';
        badge.textContent = '未听';
      }
      top.append(d, dur, badge);

      const title = document.createElement('div');
      title.className = 'pod-item-title';
      title.textContent = ep.title;

      const sum = document.createElement('p');
      sum.className = 'pod-item-summary';
      sum.textContent = ep.summary;

      const meta = document.createElement('div');
      meta.className = 'pod-item-meta';
      meta.textContent = `${ep.chapterCount || 0} 个章节 · ${ep.glossaryCount || 0} 张名词卡`;

      card.append(top, title, sum, meta);
      card.addEventListener('click', () => selectEpisode(ep.id, { autoOpenDetail: true }).catch((e) => setStatus(e.message)));
      li.append(card);
      ul.append(li);
    }
    frag.push(ul);
    body.replaceChildren(...frag);
  }

  function renderDetail(body) {
    if (!current) { renderList(body); return; }
    body.classList.add('is-detail');
    const backBtn = root.querySelector('#podBack');
    backBtn.classList.toggle('hidden', episodes.length <= 1 && isWide());
    root.querySelector('#podHeadTitle').textContent = '每周听讲';
    root.querySelector('#podHeadSub').textContent = current.date;

    const wrap = document.createElement('div');
    wrap.className = 'pod-detail';

    const left = document.createElement('div');
    left.className = 'pod-col-left';

    // 宽屏快捷切期条
    if (episodes.length > 1) {
      const switcher = document.createElement('div');
      switcher.className = 'pod-switcher';
      for (const ep of episodes) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `pod-switch-chip${ep.id === current.id ? ' on' : ''}`;
        chip.textContent = `${ep.date} · ${ep.title}`;
        chip.addEventListener('click', () => selectEpisode(ep.id, { autoOpenDetail: true }).catch(() => {}));
        switcher.append(chip);
      }
      left.append(switcher);
    }

    // 播放器卡（动态文案全部走 textContent，不拼 innerHTML）
    const player = document.createElement('section');
    player.className = 'pod-player';
    const kicker = document.createElement('div');
    kicker.className = 'pod-ep-kicker';
    if (current.domain) {
      const domSpan = document.createElement('span');
      domSpan.className = 'pod-domain';
      domSpan.textContent = current.domain;
      kicker.append(domSpan);
    }
    for (const [idx, text] of [current.date, formatDurationLabel(current.durationSec), providerLabel(current)].entries()) {
      if (idx > 0) {
        const dot = document.createElement('span');
        dot.textContent = '·';
        kicker.append(dot);
      }
      const sp = document.createElement('span');
      sp.textContent = text;
      kicker.append(sp);
    }
    const epTitleEl = document.createElement('h3');
    epTitleEl.className = 'pod-ep-title';
    epTitleEl.id = 'podEpTitle';
    epTitleEl.textContent = current.title;

    const progWrap = document.createElement('div');
    progWrap.className = 'pod-progress';
    progWrap.innerHTML = `
      <span class="pod-time" id="podCurTime">00:00</span>
      <div class="pod-bar" id="podBar" role="slider" aria-label="播放进度" tabindex="0">
        <div class="pod-bar-track"><div class="pod-bar-fill" id="podBarFill"></div></div>
      </div>
      <span class="pod-time dur" id="podDurTime"></span>
    `;
    progWrap.querySelector('#podDurTime').textContent = formatClock(current.durationSec);

    const ctrlWrap = document.createElement('div');
    ctrlWrap.className = 'pod-controls';
    ctrlWrap.innerHTML = `
      <button class="pod-jump" id="podBack15" type="button" aria-label="后退 15 秒">-15s</button>
      <button class="pod-play" id="podPlayBtn" type="button" aria-label="播放">
        <svg class="ico ico-play"><use href="#i-play"/></svg>
        <svg class="ico ico-pause"><use href="#i-pause"/></svg>
      </button>
      <button class="pod-jump" id="podFwd30" type="button" aria-label="前进 30 秒">+30s</button>
      <div class="pod-rates" role="radiogroup" aria-label="倍速">
        ${RATES.map((r) => `<button class="pod-rate" type="button" role="radio" data-rate="${r}" aria-checked="${r === playbackRate}">${r}×</button>`).join('')}
      </div>
    `;

    const statusP = document.createElement('p');
    statusP.className = 'pod-status';
    statusP.id = 'podStatus';
    statusP.setAttribute('role', 'status');

    player.append(kicker, epTitleEl, progWrap, ctrlWrap, statusP);
    player.querySelector('#podPlayBtn').addEventListener('click', () => {
      if (audio.paused || audio.ended) playCurrent();
      else pauseCurrent();
    });
    player.querySelector('#podBack15').addEventListener('click', () => seekBy(-15));
    player.querySelector('#podFwd30').addEventListener('click', () => seekBy(30));
    player.querySelectorAll('.pod-rate').forEach((b) => {
      b.addEventListener('click', () => setRate(Number(b.dataset.rate)));
    });

    const bar = player.querySelector('#podBar');
    const seekFromEvent = (ev) => {
      const rect = bar.getBoundingClientRect();
      if (!rect.width) return;
      const frac = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
      const dur = Number(audio.duration) || Number(current.durationSec) || 0;
      if (dur > 0) seekTo(dur * frac);
    };
    bar.addEventListener('pointerdown', (ev) => {
      dragging = true;
      bar.setPointerCapture?.(ev.pointerId);
      seekFromEvent(ev);
    });
    bar.addEventListener('pointermove', (ev) => { if (dragging) seekFromEvent(ev); });
    bar.addEventListener('pointerup', () => { dragging = false; });
    bar.addEventListener('pointercancel', () => { dragging = false; });

    left.append(player);

    // 中文提要（放左栏播放器下方，宽屏下常驻可读；窄屏也在最前面）
    const sumSec = document.createElement('section');
    sumSec.className = 'pod-sec';
    const sumHead = document.createElement('div');
    sumHead.className = 'pod-sec-head';
    sumHead.innerHTML = '<h3>本期提要</h3>';
    const sumP = document.createElement('p');
    sumP.className = 'pod-summary';
    sumP.textContent = current.summary;
    sumSec.append(sumHead, sumP);
    left.append(sumSec);

    // 下一期预告（放左栏提要下方，方便随时看下两期题目、想换一眼可见）
    const upDetail = buildUpcomingCard();
    if (upDetail) left.append(upDetail);

    // 右栏：章节 + 名词卡 + 来源
    const right = document.createElement('div');
    right.className = 'pod-col-right';

    // 1. 章节
    const chSec = document.createElement('section');
    chSec.className = 'pod-sec';
    chSec.innerHTML = `<div class="pod-sec-head"><h3>章节目录</h3><span>${current.chapters.length} 章 · 点按跳转</span></div>`;
    const chList = document.createElement('ol');
    chList.className = 'pod-chapters';
    for (const ch of current.chapters) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pod-chapter-btn';
      const t = document.createElement('span');
      t.className = 'pod-ch-time';
      t.textContent = formatClock(ch.startSec);
      const tt = document.createElement('span');
      tt.className = 'pod-ch-title';
      tt.textContent = ch.title;
      b.append(t, tt);
      if (ch.summary) {
        const sub = document.createElement('span');
        sub.className = 'pod-ch-sub';
        sub.textContent = ch.summary;
        b.append(sub);
      }
      b.addEventListener('click', () => {
        seekTo(ch.startSec);
        playCurrent();
      });
      li.append(b);
      chList.append(li);
    }
    chSec.append(chList);
    right.append(chSec);

    // 2. 概念名词卡（中文 + 英文原名 + 大白话解释）
    if (current.glossary?.length) {
      const glSec = document.createElement('section');
      glSec.className = 'pod-sec';
      glSec.innerHTML = `<div class="pod-sec-head"><h3>概念名词卡</h3><span>${current.glossary.length} 个词条</span></div>`;
      const grid = document.createElement('div');
      grid.className = 'pod-glossary';
      for (const item of current.glossary) {
        const card = document.createElement('article');
        card.className = 'pod-term-card';
        const name = document.createElement('div');
        name.className = 'pod-term-name';
        name.textContent = item.term;
        card.append(name);
        if (item.en) {
          const en = document.createElement('div');
          en.className = 'pod-term-en';
          en.textContent = item.en;
          card.append(en);
        }
        const def = document.createElement('p');
        def.className = 'pod-term-def';
        def.textContent = item.definition;
        card.append(def);
        grid.append(card);
      }
      glSec.append(grid);
      right.append(glSec);
    }

    // 3. 论文与参考来源清单（标题、作者、年份、全文/仅摘要、链接）
    if (current.sources?.length) {
      const srcSec = document.createElement('section');
      srcSec.className = 'pod-sec';
      srcSec.innerHTML = `<div class="pod-sec-head"><h3>论文与来源清单</h3><span>${current.sources.length} 篇</span></div>`;
      const sl = document.createElement('ul');
      sl.className = 'pod-sources';
      for (const src of current.sources) {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.className = 'pod-source-link';
        a.href = src.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        const label = document.createElement('span');
        label.className = 'pod-source-title';
        label.textContent = src.title;
        const meta = document.createElement('span');
        meta.className = 'pod-source-meta';
        const metaParts = [src.authors, src.year ? String(src.year) : ''].filter(Boolean);
        if (metaParts.length) {
          const auth = document.createElement('span');
          auth.textContent = metaParts.join(' · ');
          meta.append(auth);
        }
        if (src.readScope === 'fulltext' || src.readScope === 'abstract_only') {
          const sc = document.createElement('span');
          sc.className = `pod-source-scope${src.readScope === 'abstract_only' ? ' abstract' : ''}`;
          sc.textContent = src.readScope === 'fulltext' ? '已读全文' : '仅读摘要';
          meta.append(sc);
        }
        const host = document.createElement('span');
        host.className = 'pod-source-host';
        host.textContent = hostOf(src.url);
        meta.append(host);
        a.append(label, meta);
        li.append(a);
        sl.append(li);
      }
      srcSec.append(sl);
      right.append(srcSec);
    }

    wrap.append(left, right);
    body.replaceChildren(wrap);
    paintPlayerState();
  }

  function render() {
    if (!root) return;
    const body = root.querySelector('#podBody');
    if (view === 'detail' && current) renderDetail(body);
    else renderList(body);
  }

  async function open() {
    root ||= buildShell();
    root.classList.remove('hidden');
    try {
      await loadList();
      if (!current && episodes.length && isWide()) {
        await selectEpisode(episodes[0].id, { autoOpenDetail: true });
        return;
      }
      if (current && !audio.paused && !audio.ended) view = 'detail';
      render();
    } catch (error) {
      const body = root.querySelector('#podBody');
      const p = document.createElement('p');
      p.className = 'pod-empty';
      p.textContent = error?.message || '加载失败，请稍后重试';
      body.replaceChildren(p);
    }
  }

  function close() {
    root?.classList.add('hidden');
  }

  // 音频事件：进度、播完（不自动接歌）、出错
  audio.addEventListener('timeupdate', () => {
    if (!dragging) paintProgressUI();
    if (!audio.paused && !audio.ended) {
      persistProgress();
      syncPositionState();
    }
  });
  audio.addEventListener('play', () => {
    installMediaSession();
    paintPlayerState();
    setStatus('');
  });
  audio.addEventListener('pause', () => {
    paintPlayerState();
  });
  audio.addEventListener('ended', () => {
    persistProgress({ force: true, finished: true });
    paintPlayerState();
    setStatus('本期已听完');
    // 明确不触发 DJ 恢复播放（听完不自动接歌）
  });
  audio.addEventListener('error', () => {
    setStatus('音频加载出错，请稍后重试');
    paintPlayerState();
  });

  // 如果听众主动切回 DJ 播放，暂停听讲，避免两路声音打架
  window.addEventListener('claudio:dj-play', () => {
    if (!audio.paused) pauseCurrent({ silent: true });
  });
  window.addEventListener('pagehide', () => persistProgress({ force: true, beacon: true }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistProgress({ force: true });
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && root && !root.classList.contains('hidden')) close();
  });

  btn.addEventListener('click', () => open());

  return { open, close, selectEpisode, playCurrent, pauseCurrent };
}
