// 每周听讲播放器与页内面板（两版共用；公用版只读收听，不展示试音、不上报进度）。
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

function episodeBadgeNumber(ep, index, total) {
  const m = String(ep?.id || '').match(/(\d+)$/);
  if (m) return m[1].padStart(2, '0');
  return String(Math.max(1, total - index)).padStart(2, '0');
}

function progressRatio(ep) {
  const dur = Number(ep?.durationSec) || 0;
  if (dur <= 0) return 0;
  if (ep?.progress?.finished) return 1;
  return Math.min(1, Math.max(0, (Number(ep?.progress?.positionSec) || 0) / dur));
}

function buildCoverArt(ep, { size = 'detail', num = '01', playing = false } = {}) {
  const art = document.createElement('div');
  art.className = `pod-art ${size}${playing ? ' playing' : ''}`;
  if (ep?.domain) art.dataset.domain = ep.domain;
  art.setAttribute('aria-hidden', 'true');

  const top = document.createElement('div');
  top.className = 'pod-art-top';
  const mark = document.createElement('span');
  mark.className = 'pod-art-mark';
  mark.textContent = 'EP';
  const dot = document.createElement('i');
  dot.className = 'pod-art-dot';
  top.append(mark, dot);

  const foot = document.createElement('div');
  foot.className = 'pod-art-foot';
  const numEl = document.createElement('span');
  numEl.className = 'pod-art-num';
  numEl.textContent = num;
  const bars = document.createElement('span');
  bars.className = 'pod-art-bars';
  bars.innerHTML = '<i></i><i></i><i></i><i></i>';
  foot.append(numEl, bars);

  art.append(top, foot);
  return art;
}

export function initPodcasts({ readOnly = globalThis.claudioMode?.mode === 'public' } = {}) {
  const btn = document.getElementById('podcastBtn');
  if (!btn) return null;

  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('webkit-playsinline', '');

  const audAudio = document.createElement('audio');
  audAudio.preload = 'none';
  audAudio.setAttribute('playsinline', '');
  audAudio.setAttribute('webkit-playsinline', '');

  let root = null;
  let episodes = [];
  let upcoming = [];
  let audition = null;
  let current = null;
  let activeAuditionId = '';
  let view = 'list'; // 'list' | 'detail' | 'audition'
  let activeTab = 'chapters'; // 'chapters' | 'glossary' | 'sources' | 'upcoming'
  let playbackRate = 1;
  let lastSavedAt = 0;
  let dragging = false;

  function updateEntryBadge() {
    const epPlaying = Boolean(current && !audio.paused && !audio.ended);
    const audPlaying = Boolean(activeAuditionId && !audAudio.paused && !audAudio.ended);
    btn.classList.toggle('podcast-live', epPlaying || audPlaying);
  }

  function stopAudition({ reset = false } = {}) {
    if (!audAudio.paused) audAudio.pause();
    if (reset) activeAuditionId = '';
    paintAuditionState();
    updateEntryBadge();
  }

  function installMediaSession() {
    if (!current || !navigator.mediaSession) return;
    try {
      if (globalThis.MediaMetadata) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: current.title || '听讲',
          artist: current.domain ? `Claudio · 听讲 · ${current.domain}` : 'Claudio · 听讲',
          album: current.date || '听讲',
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
    if (readOnly) return;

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
    stopAudition({ reset: true });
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
      setStatus(error?.message ? `播放失败：${error.message}` : '请再点一下开始播放');
    }
  }

  function pauseCurrent({ silent = false } = {}) {
    if (!audio.paused) audio.pause();
    persistProgress({ force: true });
    if (!silent && navigator.mediaSession && current) {
      try { navigator.mediaSession.playbackState = 'paused'; } catch { /* ignore */ }
    }
    paintPlayerState();
  }

  async function toggleAuditionItem(item) {
    if (!item?.audioUrl) return;
    const isSame = activeAuditionId === item.id;
    if (isSame && !audAudio.paused && !audAudio.ended) {
      audAudio.pause();
      paintAuditionState();
      updateEntryBadge();
      return;
    }
    if (!audio.paused) pauseCurrent({ silent: true });
    window.dispatchEvent(new CustomEvent('claudio:podcast-play', { detail: { id: `audition:${item.id}` } }));
    if (!isSame) {
      activeAuditionId = item.id;
      audAudio.src = item.audioUrl;
    } else if (audAudio.ended) {
      audAudio.currentTime = 0;
    }
    try {
      await audAudio.play();
    } catch { /* ignore */ }
    paintAuditionState();
    updateEntryBadge();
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
    const rawCur = Number(audio.currentTime) || 0;
    const cur = (audio.readyState >= 1 || rawCur > 0)
      ? rawCur
      : (current.progress && !current.progress.finished ? Number(current.progress.positionSec) || 0 : 0);
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    const fill = root.querySelector('#podBarFill');
    const curEl = root.querySelector('#podCurTime');
    const durEl = root.querySelector('#podDurTime');
    const nowChEl = root.querySelector('#podNowCh');
    if (fill) fill.style.width = `${pct.toFixed(2)}%`;
    if (curEl) curEl.textContent = formatClock(cur);
    if (durEl) durEl.textContent = formatClock(dur);

    const chIdx = activeChapterIndex(current.chapters, cur);
    if (nowChEl) nowChEl.textContent = chIdx >= 0 ? (current.chapters[chIdx]?.title || '') : '';
    root.querySelectorAll('.pod-chapter-btn').forEach((el, idx) => {
      el.classList.toggle('on', idx === chIdx);
    });
  }

  function paintPlayerState() {
    updateEntryBadge();
    if (!root) return;
    const isPlaying = Boolean(current && !audio.paused && !audio.ended);
    const playBtn = root.querySelector('#podPlayBtn');
    if (playBtn) {
      playBtn.classList.toggle('playing', isPlaying);
      playBtn.setAttribute('aria-label', isPlaying ? '暂停' : '播放');
    }
    const detailArt = root.querySelector('.pod-art.detail');
    if (detailArt) detailArt.classList.toggle('playing', isPlaying);
    root.querySelectorAll('.pod-rate').forEach((el) => {
      el.setAttribute('aria-checked', String(Number(el.dataset.rate) === playbackRate));
    });
    paintProgressUI();
  }

  function paintAuditionState() {
    if (!root) return;
    const playing = Boolean(activeAuditionId && !audAudio.paused && !audAudio.ended);
    const dur = Number(audAudio.duration) || 0;
    const cur = Number(audAudio.currentTime) || 0;
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    root.querySelectorAll('.pod-aud-item').forEach((el) => {
      const id = el.dataset.audId;
      const isThis = id === activeAuditionId;
      el.classList.toggle('playing', isThis && playing);
      const fill = el.querySelector('.pod-aud-prog i');
      if (fill) fill.style.width = isThis ? `${pct.toFixed(1)}%` : '0%';
    });
  }

  function syncShellTheme() {
    const shell = root?.querySelector('.pod-shell');
    if (!shell) return;
    const domain = view === 'detail' ? (current?.domain || '') : (episodes[0]?.domain || '');
    if (domain) shell.dataset.domain = domain;
    else delete shell.dataset.domain;
  }

  function buildShell() {
    const el = document.createElement('div');
    el.className = 'pod-backdrop hidden';
    el.id = 'podcastBackdrop';
    el.innerHTML = `
      <section class="pod-shell" role="dialog" aria-modal="true" aria-label="听讲">
        <header class="pod-head">
          <div class="pod-head-left">
            <button class="pod-back hidden" id="podBack" type="button"><span class="pod-back-arrow" aria-hidden="true">‹</span><span id="podBackLabel">全部期数</span></button>
            <div class="pod-brand" id="podBrand">
              <span class="pod-brand-dot">CLAUDIO</span>
              <h2 class="pod-brand-title" id="podHeadTitle">听讲</h2>
            </div>
          </div>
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
      if (view === 'audition') stopAudition({ reset: true });
      view = 'list';
      render();
    });
    return el;
  }

  async function loadList() {
    const res = await fetch('/api/podcasts', { credentials: 'same-origin', cache: 'no-store' });
    if (res.status === 401) throw new Error('登录已失效，请刷新页面重新进入');
    if (!res.ok) throw new Error('暂时拉不到听讲列表');
    const data = await res.json();
    const localMap = readLocalProgress();
    episodes = (data.episodes || []).map((ep) => ({
      ...ep,
      progress: mergeProgress(ep.progress, localMap[ep.id]),
    }));
    upcoming = Array.isArray(data.upcoming) ? data.upcoming : [];
    audition = !readOnly && data.audition && Array.isArray(data.audition.items) && data.audition.items.length
      ? data.audition
      : null;
  }

  function buildUpcomingList() {
    const ul = document.createElement('ul');
    ul.className = 'pod-upcoming-list';
    for (const [idx, item] of upcoming.entries()) {
      const li = document.createElement('li');
      li.className = 'pod-upcoming-row';

      const num = document.createElement('span');
      num.className = 'pod-upcoming-idx';
      num.textContent = String(idx + 1).padStart(2, '0');

      const body = document.createElement('div');
      body.className = 'pod-upcoming-body';

      const top = document.createElement('div');
      top.className = 'pod-upcoming-top';
      if (item.domain) {
        const dom = document.createElement('span');
        dom.className = 'pod-domain-tag';
        dom.textContent = item.domain;
        top.append(dom);
      }
      const title = document.createElement('span');
      title.className = 'pod-upcoming-title';
      title.textContent = item.title;
      top.append(title);
      body.append(top);

      if (item.why) {
        const why = document.createElement('p');
        why.className = 'pod-upcoming-why';
        why.textContent = item.why;
        body.append(why);
      }
      li.append(num, body);
      ul.append(li);
    }
    return ul;
  }

  async function selectEpisode(id, { autoOpenDetail = true, autoPlay = false } = {}) {
    if (current && current.id === id) {
      if (autoOpenDetail) { view = 'detail'; render(); }
      if (autoPlay) await playCurrent();
      return;
    }
    const wasPlaying = !audio.paused && !audio.ended;
    if (current) persistProgress({ force: true });
    if (wasPlaying) audio.pause();

    const res = await fetch(`/api/podcasts/${encodeURIComponent(id)}`, { credentials: 'same-origin', cache: 'no-store' });
    if (res.status === 401) throw new Error('登录已失效，请刷新页面重新进入');
    if (!res.ok) throw new Error('打不开这一期听讲');
    const data = await res.json();
    const ep = data.episode;
    const merged = mergeProgress(ep.progress, readLocalProgress()[ep.id]);
    ep.progress = merged;
    current = ep;
    playbackRate = merged.playbackRate || 1;
    activeTab = 'chapters';

    audio.src = ep.audioUrl;
    audio.playbackRate = playbackRate;
    setStatus('');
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
    if (autoPlay) await playCurrent();
  }

  function makeStateMark(ep) {
    const isCur = current?.id === ep.id;
    const isPlaying = isCur && !audio.paused && !audio.ended;
    const el = document.createElement('span');
    if (isPlaying) {
      el.className = 'pod-state-mark playing';
      el.textContent = '正在听';
    } else if (ep.progress?.finished) {
      el.className = 'pod-state-mark done';
      el.textContent = '已听完';
    } else if ((ep.progress?.positionSec || 0) >= 15) {
      el.className = 'pod-state-mark';
      el.textContent = `听到 ${formatClock(ep.progress.positionSec)}`;
    } else {
      el.className = 'pod-state-mark';
      el.textContent = '未听';
    }
    return el;
  }

  function renderList(body) {
    body.classList.remove('is-detail', 'is-audition');
    body.classList.add('is-list');
    root.querySelector('#podBack').classList.add('hidden');
    root.querySelector('#podBrand').classList.remove('hidden');
    syncShellTheme();

    const hasRight = Boolean(upcoming.length || audition?.items?.length);
    const wrap = document.createElement('div');
    wrap.className = `pod-list-wrap${hasRight ? ' has-right' : ''}`;

    const leftCol = document.createElement('div');
    leftCol.className = 'pod-list-left';

    if (!episodes.length) {
      const empty = document.createElement('p');
      empty.className = 'pod-empty';
      empty.textContent = '还没有听讲节目。';
      leftCol.append(empty);
    } else {
      // 最新一期：封面感编辑卡（无冗余小方块和重复领域标，标题本身就是封面主体）
      const first = episodes[0];
      const firstIsCur = current?.id === first.id;
      const firstPlaying = firstIsCur && !audio.paused && !audio.ended;
      const firstNum = episodeBadgeNumber(first, 0, episodes.length);

      const hero = document.createElement('article');
      hero.className = `pod-hero${firstIsCur ? ' active' : ''}${firstPlaying ? ' playing' : ''}`;
      if (first.domain) hero.dataset.domain = first.domain;
      hero.setAttribute('tabindex', '0');
      hero.setAttribute('role', 'button');
      hero.setAttribute('aria-label', first.title);

      const wm = document.createElement('span');
      wm.className = 'pod-hero-wm';
      wm.setAttribute('aria-hidden', 'true');
      wm.textContent = firstNum;

      const metaRow = document.createElement('div');
      metaRow.className = 'pod-meta-row';
      if (first.domain) {
        const dom = document.createElement('span');
        dom.className = 'pod-domain-tag';
        dom.textContent = first.domain;
        metaRow.append(dom);
      }
      const dateSpan = document.createElement('span');
      dateSpan.textContent = `${first.date} · ${formatDurationLabel(first.durationSec)}`;
      metaRow.append(dateSpan, makeStateMark(first));

      const title = document.createElement('h3');
      title.className = 'pod-hero-title';
      title.textContent = first.title;

      const summary = document.createElement('p');
      summary.className = 'pod-hero-summary';
      summary.textContent = first.summary;

      const foot = document.createElement('div');
      foot.className = 'pod-hero-foot';

      const playCta = document.createElement('button');
      playCta.type = 'button';
      playCta.className = 'pod-cta-play';
      const ctaLabel = firstPlaying
        ? '暂停'
        : ((first.progress?.positionSec || 0) >= 15 && !first.progress?.finished
          ? `继续 ${formatClock(first.progress.positionSec)}`
          : '收听');
      playCta.innerHTML = `<svg class="ico"><use href="#${firstPlaying ? 'i-pause' : 'i-play'}"/></svg>`;
      const ctaTxt = document.createElement('span');
      ctaTxt.textContent = ctaLabel;
      playCta.append(ctaTxt);
      playCta.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (firstIsCur && !audio.paused && !audio.ended) {
          pauseCurrent();
          renderList(body);
        } else {
          selectEpisode(first.id, { autoOpenDetail: true, autoPlay: true }).catch(() => {});
        }
      });
      foot.append(playCta);

      const ratio = progressRatio(first);
      if (ratio > 0.02 && !first.progress?.finished) {
        const bar = document.createElement('span');
        bar.className = 'pod-mini-prog';
        const inner = document.createElement('i');
        inner.style.width = `${Math.round(ratio * 100)}%`;
        bar.append(inner);
        foot.append(bar);
      }

      hero.append(wm, metaRow, title, summary, foot);
      const openHero = () => selectEpisode(first.id, { autoOpenDetail: true }).catch(() => {});
      hero.addEventListener('click', openHero);
      hero.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openHero(); }
      });
      leftCol.append(hero);

      // 往期列表（仅当多于 1 期）
      if (episodes.length > 1) {
        const sec = document.createElement('section');
        sec.className = 'pod-archive-sec';
        const head = document.createElement('div');
        head.className = 'pod-section-label';
        head.innerHTML = '<h3>往期</h3>';
        const cnt = document.createElement('span');
        cnt.textContent = `${episodes.length - 1}`;
        head.append(cnt);

        const ul = document.createElement('ul');
        ul.className = 'pod-archive';
        for (let i = 1; i < episodes.length; i += 1) {
          const ep = episodes[i];
          const li = document.createElement('li');
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'pod-archive-row';
          const isCur = current?.id === ep.id;
          const isPlaying = isCur && !audio.paused && !audio.ended;

          const miniArt = buildCoverArt(ep, { size: 'sm', num: episodeBadgeNumber(ep, i, episodes.length), playing: isPlaying });
          const info = document.createElement('div');
          info.className = 'pod-archive-main';
          const t = document.createElement('span');
          t.className = 'pod-archive-title';
          t.textContent = ep.title;
          const m = document.createElement('span');
          m.className = 'pod-archive-meta';
          m.textContent = [ep.domain, ep.date, formatDurationLabel(ep.durationSec)].filter(Boolean).join(' · ');
          info.append(t, m);

          row.append(miniArt, info, makeStateMark(ep));
          row.addEventListener('click', () => selectEpisode(ep.id, { autoOpenDetail: true }).catch(() => {}));
          li.append(row);
          ul.append(li);
        }
        sec.append(head, ul);
        leftCol.append(sec);
      }
    }

    wrap.append(leftCol);

    if (hasRight) {
      const rightCol = document.createElement('div');
      rightCol.className = 'pod-list-right';

      if (upcoming.length) {
        const upSec = document.createElement('section');
        const upHead = document.createElement('div');
        upHead.className = 'pod-section-label';
        const h = document.createElement('h3');
        h.textContent = '下期预告';
        upHead.append(h);
        upSec.append(upHead, buildUpcomingList());
        rightCol.append(upSec);
      }

      // 临时试音入口（只在个人版数据目录存在 audition/audition.json 时出现；克制无废话）
      if (audition?.items?.length) {
        const bar = document.createElement('button');
        bar.type = 'button';
        bar.className = 'pod-audition-bar';
        const dot = document.createElement('span');
        dot.className = 'pod-audition-dot';
        const label = document.createElement('span');
        label.className = 'pod-audition-bar-label';
        label.textContent = audition.title || '第二主播试音';
        const cnt = document.createElement('span');
        cnt.className = 'pod-audition-bar-count';
        cnt.textContent = `${audition.items.length} 个候选 ›`;
        bar.append(dot, label, cnt);
        bar.addEventListener('click', () => {
          view = 'audition';
          render();
        });
        rightCol.append(bar);
      }

      wrap.append(rightCol);
    }

    body.replaceChildren(wrap);
  }

  function renderTabPanel(container) {
    if (!current) return;
    if (activeTab === 'chapters') {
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
      container.replaceChildren(chList);
      paintProgressUI();
      return;
    }

    if (activeTab === 'glossary') {
      const grid = document.createElement('div');
      grid.className = 'pod-glossary';
      for (const item of current.glossary || []) {
        const card = document.createElement('article');
        card.className = 'pod-term-card';
        const head = document.createElement('div');
        head.className = 'pod-term-head';
        const name = document.createElement('div');
        name.className = 'pod-term-name';
        name.textContent = item.term;
        head.append(name);
        if (item.en) {
          const en = document.createElement('div');
          en.className = 'pod-term-en';
          en.textContent = item.en;
          head.append(en);
        }
        const def = document.createElement('p');
        def.className = 'pod-term-def';
        def.textContent = item.definition;
        card.append(head, def);
        grid.append(card);
      }
      container.replaceChildren(grid);
      return;
    }

    if (activeTab === 'sources') {
      const sl = document.createElement('ul');
      sl.className = 'pod-sources';
      for (const src of current.sources || []) {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.className = 'pod-source-link';
        a.href = src.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';

        const top = document.createElement('div');
        top.className = 'pod-source-top';
        const label = document.createElement('span');
        label.className = 'pod-source-title';
        label.textContent = src.title;
        const arrow = document.createElement('span');
        arrow.className = 'pod-source-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '↗';
        top.append(label, arrow);

        const meta = document.createElement('span');
        meta.className = 'pod-source-meta';
        const metaParts = [src.authors, src.year ? String(src.year) : ''].filter(Boolean);
        if (metaParts.length) {
          const auth = document.createElement('span');
          auth.textContent = metaParts.join(' · ');
          meta.append(auth);
        }
        const scopeLabel = src.readScope === 'metadata_only'
          ? '仅题录'
          : src.kind === 'background'
            ? '背景史料'
            : src.readScope === 'fulltext'
              ? '全文精读'
              : src.readScope === 'abstract_only'
                ? '仅核摘要'
                : '';
        if (scopeLabel) {
          const sc = document.createElement('span');
          const scopeCls = src.readScope === 'abstract_only' || src.readScope === 'metadata_only'
            ? ' abstract'
            : src.kind === 'background'
              ? ' background'
              : '';
          sc.className = `pod-source-scope${scopeCls}`;
          sc.textContent = scopeLabel;
          meta.append(sc);
        }
        const host = document.createElement('span');
        host.className = 'pod-source-host';
        host.textContent = hostOf(src.url);
        meta.append(host);

        a.append(top, meta);
        li.append(a);
        sl.append(li);
      }
      container.replaceChildren(sl);
      return;
    }

    if (activeTab === 'upcoming') {
      container.replaceChildren(buildUpcomingList());
    }
  }

  function renderDetail(body) {
    if (!current) { renderList(body); return; }
    body.classList.remove('is-list', 'is-audition');
    body.classList.add('is-detail');
    const backBtn = root.querySelector('#podBack');
    backBtn.classList.remove('hidden');
    root.querySelector('#podBackLabel').textContent = '全部期数';
    root.querySelector('#podBrand').classList.add('hidden');
    syncShellTheme();

    const wrap = document.createElement('div');
    wrap.className = 'pod-detail';

    const left = document.createElement('div');
    left.className = 'pod-col-left';

    if (episodes.length > 1) {
      const switcher = document.createElement('div');
      switcher.className = 'pod-switcher';
      for (const ep of episodes) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `pod-switch-chip${ep.id === current.id ? ' on' : ''}`;
        chip.textContent = ep.title;
        chip.addEventListener('click', () => selectEpisode(ep.id, { autoOpenDetail: true }).catch(() => {}));
        switcher.append(chip);
      }
      left.append(switcher);
    }

    const epIdx = Math.max(0, episodes.findIndex((e) => e.id === current.id));
    const epNum = episodeBadgeNumber(current, epIdx, Math.max(1, episodes.length));
    const isPlaying = !audio.paused && !audio.ended;

    // 播控舞台（无冗余灰框与工程词）
    const stage = document.createElement('section');
    stage.className = 'pod-stage';

    const stageHead = document.createElement('div');
    stageHead.className = 'pod-stage-head';
    const art = buildCoverArt(current, { size: 'detail', num: epNum, playing: isPlaying });

    const stageMeta = document.createElement('div');
    stageMeta.className = 'pod-stage-meta';
    const metaRow = document.createElement('div');
    metaRow.className = 'pod-meta-row';
    if (current.domain) {
      const domSpan = document.createElement('span');
      domSpan.className = 'pod-domain-tag';
      domSpan.textContent = current.domain;
      metaRow.append(domSpan);
    }
    const dt = document.createElement('span');
    dt.textContent = `${current.date} · ${formatDurationLabel(current.durationSec)}`;
    metaRow.append(dt);

    const epTitleEl = document.createElement('h3');
    epTitleEl.className = 'pod-ep-title';
    epTitleEl.id = 'podEpTitle';
    epTitleEl.textContent = current.title;

    stageMeta.append(metaRow, epTitleEl);
    stageHead.append(art, stageMeta);

    // 进度条 + 章节刻度
    const progBlock = document.createElement('div');
    progBlock.className = 'pod-progress-block';
    const bar = document.createElement('div');
    bar.className = 'pod-bar';
    bar.id = 'podBar';
    bar.setAttribute('role', 'slider');
    bar.setAttribute('aria-label', '播放进度');
    bar.setAttribute('tabindex', '0');

    const track = document.createElement('div');
    track.className = 'pod-bar-track';
    const fill = document.createElement('div');
    fill.className = 'pod-bar-fill';
    fill.id = 'podBarFill';
    const ticks = document.createElement('div');
    ticks.className = 'pod-bar-ticks';
    const totalSec = Number(current.durationSec) || 0;
    if (totalSec > 0 && Array.isArray(current.chapters)) {
      for (const ch of current.chapters) {
        const s = Number(ch.startSec) || 0;
        if (s <= 0 || s >= totalSec) continue;
        const tk = document.createElement('i');
        tk.style.left = `${((s / totalSec) * 100).toFixed(2)}%`;
        ticks.append(tk);
      }
    }
    track.append(fill, ticks);
    bar.append(track);

    const timeRow = document.createElement('div');
    timeRow.className = 'pod-time-row';
    const curT = document.createElement('span');
    curT.className = 'pod-time';
    curT.id = 'podCurTime';
    curT.textContent = '00:00';
    const nowCh = document.createElement('span');
    nowCh.className = 'pod-now-ch';
    nowCh.id = 'podNowCh';
    const durT = document.createElement('span');
    durT.className = 'pod-time dur';
    durT.id = 'podDurTime';
    durT.textContent = formatClock(current.durationSec);
    timeRow.append(curT, nowCh, durT);

    progBlock.append(bar, timeRow);

    // 播控按钮行
    const ctrlWrap = document.createElement('div');
    ctrlWrap.className = 'pod-controls';
    ctrlWrap.innerHTML = `
      <div class="pod-transport-main">
        <button class="pod-jump" id="podBack15" type="button" aria-label="后退 15 秒">-15s</button>
        <button class="pod-play" id="podPlayBtn" type="button" aria-label="播放">
          <svg class="ico ico-play"><use href="#i-play"/></svg>
          <svg class="ico ico-pause"><use href="#i-pause"/></svg>
        </button>
        <button class="pod-jump" id="podFwd30" type="button" aria-label="前进 30 秒">+30s</button>
      </div>
      <div class="pod-rates" role="radiogroup" aria-label="倍速">
        ${RATES.map((r) => `<button class="pod-rate" type="button" role="radio" data-rate="${r}" aria-checked="${r === playbackRate}">${r}×</button>`).join('')}
      </div>
    `;

    const statusP = document.createElement('p');
    statusP.className = 'pod-status';
    statusP.id = 'podStatus';
    statusP.setAttribute('role', 'status');

    stage.append(stageHead, progBlock, ctrlWrap, statusP);

    stage.querySelector('#podPlayBtn').addEventListener('click', () => {
      if (audio.paused || audio.ended) playCurrent();
      else pauseCurrent();
    });
    stage.querySelector('#podBack15').addEventListener('click', () => seekBy(-15));
    stage.querySelector('#podFwd30').addEventListener('click', () => seekBy(30));
    stage.querySelectorAll('.pod-rate').forEach((b) => {
      b.addEventListener('click', () => setRate(Number(b.dataset.rate)));
    });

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

    left.append(stage);

    // 中文提要（杂志导语排版，常驻在播放器下方）
    if (current.summary) {
      const lead = document.createElement('p');
      lead.className = 'pod-lead';
      lead.textContent = current.summary;
      left.append(lead);
    }

    if (current.carry?.oneLine || current.carry?.roadQuestion) {
      const carryWrap = document.createElement('div');
      carryWrap.className = 'pod-carry';
      if (current.carry.oneLine) {
        const one = document.createElement('p');
        one.className = 'pod-carry-one';
        one.textContent = current.carry.oneLine;
        carryWrap.append(one);
      }
      if (current.carry.roadQuestion) {
        const road = document.createElement('p');
        road.className = 'pod-carry-road';
        road.textContent = current.carry.roadQuestion;
        carryWrap.append(road);
      }
      left.append(carryWrap);
    }

    // 右栏：Apple Podcasts / 小宇宙式清晰分段（章节 · 名词卡 · 论文 · 预告）
    const right = document.createElement('div');
    right.className = 'pod-col-right';

    const tabsSpec = [
      { key: 'chapters', label: '章节', count: current.chapters?.length || 0 },
      ...(current.glossary?.length ? [{ key: 'glossary', label: '名词卡', count: current.glossary.length }] : []),
      ...(current.sources?.length ? [{ key: 'sources', label: '论文', count: current.sources.length }] : []),
      ...(upcoming.length ? [{ key: 'upcoming', label: '预告', count: upcoming.length }] : []),
    ];
    if (!tabsSpec.some((t) => t.key === activeTab)) activeTab = 'chapters';

    const tabBar = document.createElement('div');
    tabBar.className = 'pod-tabs';
    tabBar.setAttribute('role', 'tablist');

    const panel = document.createElement('div');
    panel.className = 'pod-panel';
    panel.setAttribute('role', 'tabpanel');

    for (const tab of tabsSpec) {
      const tb = document.createElement('button');
      tb.type = 'button';
      tb.className = 'pod-tab';
      tb.setAttribute('role', 'tab');
      tb.dataset.tab = tab.key;
      tb.setAttribute('aria-selected', String(tab.key === activeTab));
      const lbl = document.createElement('span');
      lbl.textContent = tab.label;
      tb.append(lbl);
      if (tab.count > 0) {
        const cn = document.createElement('span');
        cn.className = 'pod-tab-n';
        cn.textContent = String(tab.count);
        tb.append(cn);
      }
      tb.addEventListener('click', () => {
        activeTab = tab.key;
        tabBar.querySelectorAll('.pod-tab').forEach((n) => {
          n.setAttribute('aria-selected', String(n.dataset.tab === activeTab));
        });
        renderTabPanel(panel);
      });
      tabBar.append(tb);
    }

    renderTabPanel(panel);
    right.append(tabBar, panel);
    wrap.append(left, right);
    body.replaceChildren(wrap);
    paintPlayerState();
  }

  function renderAudition(body) {
    if (!audition?.items?.length) { view = 'list'; renderList(body); return; }
    body.classList.remove('is-detail', 'is-list');
    body.classList.add('is-audition');
    root.querySelector('#podBack').classList.remove('hidden');
    root.querySelector('#podBackLabel').textContent = '全部期数';
    root.querySelector('#podBrand').classList.add('hidden');
    syncShellTheme();

    const wrap = document.createElement('div');
    wrap.className = 'pod-aud-wrap';

    const leftCol = document.createElement('div');
    leftCol.className = 'pod-aud-left';

    const intro = document.createElement('div');
    intro.className = 'pod-aud-intro';
    const h3 = document.createElement('h3');
    h3.className = 'pod-aud-title';
    h3.textContent = audition.title || '第二主播试音';
    intro.append(h3);
    if (audition.subtitle) {
      const sub = document.createElement('p');
      sub.className = 'pod-aud-sub';
      sub.textContent = audition.subtitle;
      intro.append(sub);
    }
    if (audition.scriptExcerpt) {
      const ex = document.createElement('blockquote');
      ex.className = 'pod-aud-excerpt';
      ex.textContent = audition.scriptExcerpt;
      intro.append(ex);
    }
    leftCol.append(intro);
    if (audition.howToSwitch) {
      const foot = document.createElement('p');
      foot.className = 'pod-aud-foot';
      foot.textContent = audition.howToSwitch;
      leftCol.append(foot);
    }

    const rightCol = document.createElement('div');
    rightCol.className = 'pod-aud-right-col';

    const fishItems = audition.items.filter((x) => !String(x.source).includes('Gemini'));
    const geminiItems = audition.items.filter((x) => String(x.source).includes('Gemini'));

    const buildGroup = (titleText, subText, items) => {
      if (!items.length) return null;
      const sec = document.createElement('section');
      const head = document.createElement('div');
      head.className = 'pod-section-label';
      const h = document.createElement('h3');
      h.textContent = titleText;
      const s = document.createElement('span');
      s.textContent = subText;
      head.append(h, s);

      const ul = document.createElement('ul');
      ul.className = 'pod-aud-list';
      for (const item of items) {
        const li = document.createElement('li');
        li.className = 'pod-aud-item';
        li.dataset.audId = item.id;

        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'pod-aud-play';
        playBtn.setAttribute('aria-label', `试听 ${item.name}`);
        playBtn.innerHTML = '<svg class="ico ico-play"><use href="#i-play"/></svg><svg class="ico ico-pause"><use href="#i-pause"/></svg>';
        playBtn.addEventListener('click', () => toggleAuditionItem(item));

        const main = document.createElement('div');
        main.className = 'pod-aud-main';
        const top = document.createElement('div');
        top.className = 'pod-aud-top';
        const nm = document.createElement('span');
        nm.className = 'pod-aud-name';
        nm.textContent = item.name;
        top.append(nm);
        if (item.style) {
          const st = document.createElement('span');
          st.className = 'pod-aud-style';
          st.textContent = item.style;
          top.append(st);
        }
        main.append(top);
        if (item.note) {
          const nt = document.createElement('p');
          nt.className = 'pod-aud-note';
          nt.textContent = item.note;
          main.append(nt);
        }
        const prog = document.createElement('div');
        prog.className = 'pod-aud-prog';
        prog.append(document.createElement('i'));
        main.append(prog);

        const right = document.createElement('div');
        right.className = 'pod-aud-right';
        const dur = document.createElement('span');
        dur.className = 'pod-aud-dur';
        dur.textContent = formatClock(item.durationSec || 30);
        right.append(dur);
        if (item.url) {
          const a = document.createElement('a');
          a.className = 'pod-aud-ext';
          a.href = item.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = String(item.source).includes('Gemini') ? '文档 ↗' : '原页 ↗';
          right.append(a);
        }

        li.append(playBtn, main, right);
        ul.append(li);
      }
      sec.append(head, ul);
      return sec;
    };

    const g1 = buildGroup('Fish Audio 候选', '5090 Drama 3', fishItems);
    const g2 = buildGroup('Gemini TTS 对照', '云端备选', geminiItems);
    if (g1) rightCol.append(g1);
    if (g2) rightCol.append(g2);

    wrap.append(leftCol, rightCol);
    body.replaceChildren(wrap);
    paintAuditionState();
  }

  function render() {
    if (!root) return;
    const body = root.querySelector('#podBody');
    if (!readOnly && view === 'audition' && audition?.items?.length) renderAudition(body);
    else if (view === 'detail' && current) renderDetail(body);
    else renderList(body);
  }

  async function open() {
    root ||= buildShell();
    root.classList.remove('hidden');
    try {
      await loadList();
      if (current && !audio.paused && !audio.ended) {
        view = 'detail';
      } else if (view !== 'audition') {
        view = 'list';
      }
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
  });
  audio.addEventListener('error', () => {
    setStatus('音频加载出错，请稍后重试');
    paintPlayerState();
  });

  audAudio.addEventListener('timeupdate', paintAuditionState);
  audAudio.addEventListener('play', () => { paintAuditionState(); updateEntryBadge(); });
  audAudio.addEventListener('pause', () => { paintAuditionState(); updateEntryBadge(); });
  audAudio.addEventListener('ended', () => { activeAuditionId = ''; paintAuditionState(); updateEntryBadge(); });

  window.addEventListener('claudio:dj-play', () => {
    if (!audio.paused) pauseCurrent({ silent: true });
    if (!audAudio.paused) stopAudition();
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
