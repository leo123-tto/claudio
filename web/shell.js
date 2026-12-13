// 顶栏三入口外壳（音乐 · 听讲 · 有声剧）与二级页返回文案同步（两版共用）。
// 三页均为一级页，共用统一播放器 .transport；切换入口只换页面视图，不中断另一路声音。
export const TAB_LABELS = { music: '音乐', talk: '听讲', drama: '有声剧' };
export const LIB_LABELS = { music: '队列与最近听过', talk: '全部期数', drama: '剧集与人物' };

export function normalizeTab(tab) {
  return tab === 'talk' || tab === 'drama' ? tab : 'music';
}

export function tabLabel(tab) {
  return TAB_LABELS[normalizeTab(tab)];
}

export function libLabel(tab) {
  return LIB_LABELS[normalizeTab(tab)];
}

// 当前是否有盖在主页面之上的二级浮层（用于 Esc 分层返回，避免一次关掉两层）
export function hasHigherOverlay(doc = document) {
  return Boolean(
    doc.querySelector?.('.sheet-backdrop:not(.hidden), .sleep-backdrop:not(.hidden), .nb-drawer-backdrop:not(.hidden), #drive:not(.hidden)'),
  );
}

export function initShell({ doc = document, win = window } = {}) {
  const musicBtn = doc.getElementById('musicTabBtn');
  const podcastBtn = doc.getElementById('podcastBtn');
  const dramaBtn = doc.getElementById('dramaBtn');
  const historyBtn = doc.getElementById('historyBtn');
  const topbar = doc.querySelector('.topbar');

  let activeTab = 'music';

  function syncTopbarHeight() {
    if (!topbar || !doc.documentElement?.style) return;
    const rect = topbar.getBoundingClientRect?.();
    if (rect && rect.bottom > 0) {
      doc.documentElement.style.setProperty('--topbar-bottom', `${Math.ceil(rect.bottom)}px`);
    }
  }

  function emitTabChange() {
    try {
      if (typeof CustomEvent === 'function') {
        win?.dispatchEvent?.(new CustomEvent('claudio:tab-change', { detail: { tab: activeTab } }));
      }
    } catch { /* 测试环境无 CustomEvent */ }
  }

  function paintTabs() {
    const map = [
      ['music', musicBtn],
      ['talk', podcastBtn],
      ['drama', dramaBtn],
    ];
    for (const [id, node] of map) {
      if (!node) continue;
      node.setAttribute('aria-current', id === activeTab ? 'page' : 'false');
    }
    if (historyBtn) {
      const lbl = libLabel(activeTab);
      historyBtn.setAttribute('aria-label', lbl);
      historyBtn.title = lbl;
    }
    if (doc.body) {
      doc.body.dataset.tab = activeTab;
      doc.body.classList.toggle('tab-music', activeTab === 'music');
      doc.body.classList.toggle('tab-talk', activeTab === 'talk');
      doc.body.classList.toggle('tab-drama', activeTab === 'drama');
    }
    syncTopbarHeight();
    emitTabChange();
  }

  function setTab(next) {
    activeTab = normalizeTab(next);
    paintTabs();
    return activeTab;
  }

  function onPanelOpen(which) {
    const target = normalizeTab(which);
    if (target === 'talk') globalThis.claudioDrama?.close?.({ silentTab: true });
    else if (target === 'drama') globalThis.claudioPodcast?.close?.({ silentTab: true });
    setTab(target);
  }

  function onPanelClose(which) {
    if (activeTab === normalizeTab(which)) setTab('music');
  }

  function syncBackLabel(container, overrideLabel = '') {
    if (!container) return;
    const label = overrideLabel || tabLabel(activeTab);
    for (const node of container.querySelectorAll?.('[data-back-label]') || []) {
      node.textContent = label;
    }
    const backBtn = container.querySelector?.('.back-btn');
    if (backBtn) backBtn.setAttribute('aria-label', `返回${label}`);
  }

  musicBtn?.addEventListener('click', () => {
    globalThis.claudioPodcast?.close?.({ silentTab: true });
    globalThis.claudioDrama?.close?.({ silentTab: true });
    setTab('music');
  });

  podcastBtn?.addEventListener('click', () => {
    globalThis.claudioDrama?.close?.({ silentTab: true });
    setTab('talk');
    globalThis.claudioPodcast?.open?.();
  });

  dramaBtn?.addEventListener('click', () => {
    globalThis.claudioPodcast?.close?.({ silentTab: true });
    setTab('drama');
    globalThis.claudioDrama?.open?.();
  });

  historyBtn?.addEventListener('click', () => {
    if (activeTab === 'talk') {
      globalThis.claudioPodcast?.openList?.();
    } else if (activeTab === 'drama') {
      globalThis.claudioDrama?.openCatalog?.();
    } else {
      globalThis.claudioMusicLib?.toggle?.();
    }
  });

  if (doc.body?.dataset?.tab) {
    activeTab = normalizeTab(doc.body.dataset.tab);
  }
  paintTabs();

  win?.addEventListener?.('resize', syncTopbarHeight);
  win?.addEventListener?.('orientationchange', syncTopbarHeight);
  if (topbar && typeof win?.ResizeObserver === 'function') {
    new win.ResizeObserver(syncTopbarHeight).observe(topbar);
  }

  return {
    getTab: () => activeTab,
    getTabLabel: () => tabLabel(activeTab),
    setTab,
    onPanelOpen,
    onPanelClose,
    syncBackLabel,
    syncTopbarHeight,
    hasHigherOverlay: () => hasHigherOverlay(doc),
  };
}
