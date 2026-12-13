// 统一播放器控制层（两版共用）：音乐 / 听讲 / 有声剧共用 index.html 里的 .transport。
// 音乐页仍由 app.js / public.js 驱动进度条与五个键；切到听讲或有声剧时，本模块按当前页转接对应 controller。
import { attachScrubber } from './scrubber.js?v=68';

export function formatLongClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function formatLongRemaining(currentSec, durationSec) {
  const dur = Math.max(0, Number(durationSec) || 0);
  if (!(dur > 0)) return '−00:00';
  const rem = Math.max(0, dur - Math.max(0, Number(currentSec) || 0));
  return `−${formatLongClock(rem)}`;
}

export function computeSectionTicks(sections, durationSec) {
  const dur = Number(durationSec) || 0;
  if (!(dur > 0) || !Array.isArray(sections) || !sections.length) return [];
  const out = [];
  for (const s of sections) {
    const start = Number(s?.startSec) || 0;
    if (start <= 0 || start >= dur) continue;
    out.push({
      pct: Math.min(100, Math.max(0, (start / dur) * 100)),
      startSec: start,
      title: String(s?.title || ''),
    });
  }
  return out;
}

// 规则 4 & 5：播放键图标只反映当前页这一路在不在响
export function resolvePlayButtonState({ tab = 'music', musicPlaying = false, talkPlaying = false, dramaPlaying = false } = {}) {
  const playing = tab === 'talk'
    ? Boolean(talkPlaying)
    : (tab === 'drama' ? Boolean(dramaPlaying) : Boolean(musicPlaying));
  return {
    playing,
    label: playing ? '暂停' : '播放',
  };
}

export function activeSectionAt(sections, sec) {
  if (!Array.isArray(sections) || !sections.length) return null;
  const t = Number(sec) || 0;
  let active = sections[0];
  for (let i = 0; i < sections.length; i += 1) {
    if (t >= (Number(sections[i]?.startSec) || 0) - 0.3) active = sections[i];
  }
  return active;
}

export function buildScrubBubbleContent(step, sections, currentSec) {
  if (step?.cancelled) {
    return {
      time: formatLongClock(currentSec),
      sub: '松手取消',
      cancelled: true,
    };
  }
  const sec = Math.max(0, Number(step?.sec) || 0);
  const section = activeSectionAt(sections, sec);
  const fineTag = step?.precision === 'quarter' ? '超精细' : step?.precision === 'half' ? '精细' : '';
  return {
    time: formatLongClock(sec),
    sub: [section?.title || '', fineTag].filter(Boolean).join(' · '),
    cancelled: false,
  };
}

export function initPlayerBar({
  doc = document,
  win = window,
  getTab = () => globalThis.claudioShell?.getTab?.() || doc.body?.dataset?.tab || 'music',
  getPodcastController = () => globalThis.claudioPodcast?.controller || null,
  getDramaController = () => globalThis.claudioDrama?.controller || null,
  refreshMusicBar = () => globalThis.claudioMusicBar?.refresh?.(),
} = {}) {
  const bar = doc.getElementById('bar');
  const barFill = doc.getElementById('barFill');
  const barTicks = doc.getElementById('barTicks');
  const barBubble = doc.getElementById('barBubble');
  const curTime = doc.getElementById('curTime');
  const durTime = doc.getElementById('durTime');
  const playBtn = doc.getElementById('playBtn');
  const speedBtn = doc.getElementById('speedBtn');
  const skipBackBtn = doc.getElementById('skipBackBtn');
  const skipFwdBtn = doc.getElementById('skipFwdBtn');
  const nextSectionBtn = doc.getElementById('nextSectionBtn');
  const statusEl = doc.getElementById('transportStatus');
  const volInput = doc.getElementById('vol');

  let lastTab = getTab();
  let lastTickSig = '';
  let lastStatusSig = '';
  let longScrubber = null;

  function activeLongController() {
    const tab = getTab();
    if (tab === 'talk') return getPodcastController();
    if (tab === 'drama') return getDramaController();
    return null;
  }

  function paintTrackPct(sec, dur) {
    const pct = dur > 0 ? Math.min(100, Math.max(0, (sec / dur) * 100)) : 0;
    if (barFill) barFill.style.width = `${pct.toFixed(2)}%`;
    if (curTime) curTime.textContent = formatLongClock(sec);
    if (durTime) durTime.textContent = formatLongRemaining(sec, dur);
  }

  function paintTicks(sections, durationSec) {
    if (!barTicks) return;
    const ticks = computeSectionTicks(sections, durationSec);
    const sig = ticks.map((t) => t.pct.toFixed(2)).join(',');
    if (sig === lastTickSig) return;
    lastTickSig = sig;
    if (!ticks.length) {
      barTicks.replaceChildren();
      return;
    }
    const nodes = ticks.map((t) => {
      const mark = doc.createElement('i');
      mark.style.left = `${t.pct.toFixed(2)}%`;
      return mark;
    });
    barTicks.replaceChildren(...nodes);
  }

  function paintStatus(state) {
    if (!statusEl) return;
    const msg = String(state?.statusMsg || '');
    const hasErr = Boolean(state?.hasAudioError && msg);
    const sig = `${msg}|${hasErr ? '1' : '0'}`;
    if (sig === lastStatusSig) return;
    lastStatusSig = sig;
    if (!msg) {
      statusEl.replaceChildren();
      statusEl.classList.add('hidden');
      return;
    }
    statusEl.classList.remove('hidden');
    const span = doc.createElement('span');
    span.className = 'transport-status-text';
    span.textContent = msg;
    const kids = [span];
    if (hasErr && typeof state?.retry === 'function') {
      const retry = doc.createElement('button');
      retry.type = 'button';
      retry.className = 'transport-retry-btn';
      retry.textContent = '重试';
      retry.addEventListener('click', () => state.retry());
      kids.push(retry);
    }
    statusEl.replaceChildren(...kids);
  }

  function paintBubble(step, ctrl) {
    if (!barBubble) return;
    const st = ctrl?.getState?.();
    const content = buildScrubBubbleContent(step, st?.sections || [], st?.currentSec || 0);
    barBubble.classList.add('is-rich');
    barBubble.classList.toggle('cancelled', content.cancelled);
    barBubble.style.left = `${Math.min(86, Math.max(14, (Number(step?.frac) || 0) * 100)).toFixed(2)}%`;
    const b = doc.createElement('b');
    b.textContent = content.time;
    const kids = [b];
    if (content.sub) {
      const s = doc.createElement('span');
      s.textContent = content.sub;
      kids.push(s);
    }
    barBubble.replaceChildren(...kids);
    barBubble.classList.remove('hidden');
    const dur = st?.durationSec || 0;
    paintTrackPct(content.cancelled ? (st?.currentSec || 0) : (step?.sec || 0), dur);
  }

  function sync({ tabSwitched = false } = {}) {
    const tab = getTab();
    const switched = tabSwitched || tab !== lastTab;
    lastTab = tab;

    if (tab === 'music') {
      if (switched) {
        paintTicks([], 0);
        paintStatus(null);
        barBubble?.classList.remove('is-rich');
        refreshMusicBar?.();
      }
      if (playBtn) {
        const music = globalThis.claudioMusic;
        const musicOn = Boolean(music?.isPlaying ? music.isPlaying() : doc.body?.classList?.contains('playing'));
        const pb = resolvePlayButtonState({ tab: 'music', musicPlaying: musicOn });
        playBtn.setAttribute('aria-label', pb.label);
        playBtn.title = pb.label;
      }
      return;
    }

    const ctrl = activeLongController();
    const st = ctrl?.getState?.();
    if (!st || !st.ready) {
      paintTicks([], 0);
      paintStatus(st || null);
      if (!longScrubber?.isScrubbing()) {
        if (barFill) barFill.style.width = '0%';
        if (curTime) curTime.textContent = '00:00';
        if (durTime) durTime.textContent = '−00:00';
      }
      if (speedBtn) {
        speedBtn.textContent = '1.0×';
        speedBtn.setAttribute('aria-label', '倍速 1.0×，点一下切换');
      }
      if (nextSectionBtn) {
        const nextLbl = tab === 'drama' ? '下一场' : '下一章';
        nextSectionBtn.setAttribute('aria-label', nextLbl);
        nextSectionBtn.title = nextLbl;
        nextSectionBtn.disabled = true;
        nextSectionBtn.setAttribute('aria-disabled', 'true');
      }
      if (playBtn) {
        playBtn.setAttribute('aria-label', '播放');
        playBtn.title = '播放';
      }
      return;
    }

    paintTicks(st.sections, st.durationSec);
    paintStatus(st);
    if (!longScrubber?.isScrubbing()) {
      paintTrackPct(st.currentSec, st.durationSec);
      const sec = activeSectionAt(st.sections, st.currentSec);
      const ariaText = sec?.title ? `${formatLongClock(st.currentSec)}，${sec.title}` : formatLongClock(st.currentSec);
      longScrubber?.syncAria(st.currentSec, st.durationSec, ariaText);
    }

    if (speedBtn) {
      speedBtn.textContent = st.rateLabel || '1.0×';
      speedBtn.setAttribute('aria-label', `倍速 ${st.rateLabel || '1.0×'}，点一下切换`);
    }
    if (nextSectionBtn) {
      const nextLbl = st.nextLabel || (tab === 'drama' ? '下一场' : '下一章');
      nextSectionBtn.setAttribute('aria-label', nextLbl);
      nextSectionBtn.title = nextLbl;
      const off = !st.hasNextSection;
      nextSectionBtn.disabled = off;
      nextSectionBtn.setAttribute('aria-disabled', String(off));
    }
    if (playBtn) {
      const pb = resolvePlayButtonState({
        tab,
        talkPlaying: tab === 'talk' && st.playing,
        dramaPlaying: tab === 'drama' && st.playing,
      });
      playBtn.setAttribute('aria-label', pb.label);
      playBtn.title = pb.label;
    }
  }

  playBtn?.addEventListener('click', () => {
    const ctrl = activeLongController();
    if (!ctrl) return;
    ctrl.toggle();
  });
  speedBtn?.addEventListener('click', () => {
    activeLongController()?.cycleSpeed?.();
  });
  skipBackBtn?.addEventListener('click', () => {
    activeLongController()?.skipBy?.(-15);
  });
  skipFwdBtn?.addEventListener('click', () => {
    activeLongController()?.skipBy?.(30);
  });
  nextSectionBtn?.addEventListener('click', () => {
    activeLongController()?.nextSection?.();
  });
  function syncLongVolume() {
    if (!volInput) return;
    const v = Math.max(0, Math.min(1, Number(volInput.value) / 100));
    if (!Number.isFinite(v)) return;
    getPodcastController()?.setVolume?.(v);
    getDramaController()?.setVolume?.(v);
  }
  volInput?.addEventListener('input', syncLongVolume);
  syncLongVolume();

  if (bar) {
    longScrubber = attachScrubber(bar, {
      getDuration: () => activeLongController()?.getState?.()?.durationSec || 0,
      getCurrentTime: () => activeLongController()?.getState?.()?.currentSec || 0,
      getChapters: () => activeLongController()?.getState?.()?.sections || [],
      canSeek: () => {
        const ctrl = activeLongController();
        if (!ctrl) return false;
        const st = ctrl.getState?.();
        return Boolean(st?.ready && st.durationSec > 0);
      },
      onScrubStart(step) {
        doc.body?.classList?.add('is-scrubbing');
        bar.classList.add('scrubbing');
        paintBubble(step, activeLongController());
      },
      onScrubMove(step) {
        paintBubble(step, activeLongController());
      },
      onScrubEnd({ committed }) {
        doc.body?.classList?.remove('is-scrubbing');
        bar.classList.remove('scrubbing');
        barBubble?.classList.add('hidden');
        barBubble?.classList.remove('is-rich');
        if (!committed) sync();
      },
      onCommit(sec) {
        activeLongController()?.seek?.(sec);
      },
    });
  }

  const onTabChange = () => sync({ tabSwitched: true });
  const onPlayerState = (event) => {
    const kind = event?.detail?.kind;
    if (!kind || kind === getTab()) sync();
  };
  win?.addEventListener?.('claudio:tab-change', onTabChange);
  win?.addEventListener?.('claudio:player-state', onPlayerState);

  sync({ tabSwitched: true });

  return {
    sync,
    destroy() {
      longScrubber?.destroy();
      win?.removeEventListener?.('claudio:tab-change', onTabChange);
      win?.removeEventListener?.('claudio:player-state', onPlayerState);
    },
  };
}
