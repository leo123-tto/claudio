// 先问服务端这是哪一版、开了哪些功能，再决定显示哪些控件、加载哪个播放引擎。
// 界面（index.html / styles.css / ui.js / lyrics.js / window-mode.js）两版同一份；播放引擎两个：
// 个人版 app.js（后台备节目、两路交叉淡入、口播、接力）、公用版 public.js（单个 <audio> 顺序放）。
// 带 data-cap 的控件默认藏着，对应功能开着才露出来，没有的功能不会先闪一下。
const VERSION = 68;
// 只有服务明确回 404（老的个人版服务，还没有这个接口）才按个人版全开。别的失败（隧道 502、超时、断网）
// 不猜：停在启动画面，退避重试——猜错了会让公用版的朋友看到老板的设置和按钮。
const PERSONAL = {
  mode: 'personal',
  features: { settings: true, dislike: true, prev: true, stop: true, outputs: true, sleep: true, voice: true, meter: true, webFonts: true, drive: true, driveSync: true, podcasts: true, drama: true },
};

async function fetchBootOrMode(url, allow404Personal) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout?.(5000) });
      if (allow404Personal && res.status === 404) return PERSONAL;
      if (res.ok) {
        const data = await res.json();
        if (data?.mode === 'personal' || data?.mode === 'public') return data;
      }
    } catch { /* 下面重试 */ }
    await new Promise((r) => setTimeout(r, Math.min(10_000, 1000 * 2 ** attempt)));
  }
}

function applyModeShell(cfg) {
  const features = cfg.features || {};
  // 个人版的「最近听过 / 队列」是网页自己存的（side.js），不用服务端开关
  if (cfg.mode === 'personal') features.history = true;
  // 睡眠定时在网页侧统一控制三路播放（个人版到点额外 POST /api/sleep），两版工具行都提供
  if (!features.dramaOnly && features.sleep === undefined) features.sleep = true;
  globalThis.claudioMode = cfg; // 播放引擎要读聊天模式的背景音量等配置
  document.body.classList.add(`mode-${cfg.mode}`);
  for (const node of document.querySelectorAll('[data-cap]')) node.classList.toggle('hidden', !features[node.dataset.cap]);
  // 设置 / 账号面板角落的版本（部署时的提交短号），老服务没有就不显示
  for (const node of document.querySelectorAll('[data-version]')) {
    node.textContent = cfg.version ? `Claudio ${cfg.version}` : '';
    node.title = '版本';
    node.classList.toggle('hidden', !cfg.version);
  }
  return features;
}

function loadFeatureModules(cfg, features) {
  // 顶栏三入口与二级页返回外壳（两版共用）
  import(`./shell.js?v=${VERSION}`).then(({ initShell }) => {
    globalThis.claudioShell = initShell();
  }).catch(() => {});

  // 统一播放器控制层（音乐 / 听讲 / 有声剧共用 .transport）
  import(`./player-bar.js?v=${VERSION}`).then(({ initPlayerBar }) => {
    globalThis.claudioPlayerBar = initPlayerBar();
  }).catch(() => {});

  // 开合 / 分屏适配：矮屏的对话入口、口播小卡默认收起（两版共用）
  import(`./viewport.js?v=${VERSION}`).then(({ initViewport }) => initViewport()).catch(() => {});

  // 笔记本页内抽屉（两版共用）：点笔记本入口不跳页、不断歌
  if (features.notebook) {
    import(`./notebook-drawer.js?v=${VERSION}`).then(({ initNotebookDrawer }) => initNotebookDrawer()).catch(() => {});
  }

  // 每周听讲（两版共用；公用版只读收听，不开试音、管理与进度上报）
  if (features.podcasts) {
    import(`./podcasts.js?v=${VERSION}`).then(({ initPodcasts }) => {
      globalThis.claudioPodcast = initPodcasts({ readOnly: cfg.mode === 'public' });
    }).catch(() => {});
  }

  // 有声剧（个人版直接挂；公用版由 public.js 在登录后按成员权限决定是否加载）
  if (features.drama) {
    import(`./drama.js?v=${VERSION}`).then(({ initDrama }) => {
      globalThis.claudioDrama = initDrama({ standalone: false });
    }).catch(() => {});
  }

  // 驾驶模式（两版共用，接管正在响的那一路）
  if (features.drive) {
    import(`./drive.js?v=${VERSION}`).then(({ initDrive }) => {
      globalThis.claudioDrive = initDrive({ features });
    }).catch(() => {});
  }

  // 统一睡眠定时（两版共用，三路共用底部小抽屉，跟着正在响的那一路走）
  if (features.sleep) {
    import(`./sleep.js?v=${VERSION}`).then(({ initSleep }) => {
      globalThis.claudioSleep = initSleep({ mode: cfg.mode });
    }).catch(() => {});
  }

  // 好友互荐（两版共用）：并行加载，不阻塞播放引擎首屏；初始化时同步当前正在放的歌
  if (features.friends) {
    import(`./friends.js?v=${VERSION}`).then(({ initFriends }) => initFriends({ mode: cfg.mode, plaza: Boolean(features.plaza) })).catch(() => {});
  }
}

const bootMeta = document.querySelector('meta[name="claudio-boot"]')?.getAttribute('content') || '';

if (bootMeta) {
  // 公用版快路径：并行发合并接口 /api/boot 和预加载的 public.js，彻底压扁串行瀑布流；
  // 辅助功能模块（好友 / 听讲 / 驾驶 / 笔记本抽屉）只在已登录且非只听剧成员时按需并行加载，未登录门口零额外请求。
  const skipClaim = location.pathname === '/join' || location.pathname === '/pair';
  const bootUrl = skipClaim ? `${bootMeta}${bootMeta.includes('?') ? '&' : '?'}skipClaim=1` : bootMeta;
  const bootPromise = fetchBootOrMode(bootUrl, false);
  const publicPromise = import(`./public.js?v=${VERSION}`);

  const cfg = await bootPromise;
  const features = applyModeShell(cfg);
  if (features.drama && features.dramaOnly) {
    document.getElementById('loading').classList.add('hidden');
    document.getElementById('app').classList.add('hidden');
    import(`./sleep.js?v=${VERSION}`).then(({ initSleep }) => {
      globalThis.claudioSleep = initSleep({ mode: cfg.mode });
    }).catch(() => {});
    const { initDrama } = await import(`./drama.js?v=${VERSION}`);
    globalThis.claudioDrama = initDrama({ standalone: true });
  } else {
    let extrasLoaded = false;
    const ensureExtras = () => {
      if (extrasLoaded) return;
      extrasLoaded = true;
      loadFeatureModules(cfg, features);
    };
    if (cfg.auth === 'ok' && !cfg.me?.dramaOnly) ensureExtras();
    window.addEventListener('claudio:authed', ensureExtras, { once: true });

    const publicMod = await publicPromise;
    if (typeof publicMod.startPublic === 'function') publicMod.startPublic(cfg);
  }
} else {
  const cfg = await fetchBootOrMode('/api/mode', true);
  const features = applyModeShell(cfg);

  // 点阵 / 歌词衬线字体从 Google Fonts 拉（带 preconnect 和多字重）；公用版不拉（国内常连不上，CSP 也不放行），走高质量系统字体回落
  if (features.webFonts) {
    for (const [href, cross] of [['https://fonts.googleapis.com', false], ['https://fonts.gstatic.com', true]]) {
      const pre = document.createElement('link');
      pre.rel = 'preconnect';
      pre.href = href;
      if (cross) pre.crossOrigin = 'anonymous';
      document.head.append(pre);
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=Doto:wght@400;600;800&family=Space+Mono:wght@400;700&family=Noto+Serif+SC:wght@400;600;700&family=Noto+Sans+SC:wght@400;500;600&display=swap';
    document.head.append(link);
  }

  // 只听剧模式：直接落到有声剧，不加载电台、听讲与网易云引擎
  if (features.drama && features.dramaOnly) {
    document.getElementById('loading').classList.add('hidden');
    document.getElementById('app').classList.add('hidden');
    import(`./sleep.js?v=${VERSION}`).then(({ initSleep }) => {
      globalThis.claudioSleep = initSleep({ mode: cfg.mode });
    }).catch(() => {});
    const { initDrama } = await import(`./drama.js?v=${VERSION}`);
    globalThis.claudioDrama = initDrama({ standalone: true });
  } else if (cfg.mode === 'public') {
    let extrasLoaded = false;
    const ensureExtras = () => {
      if (extrasLoaded) return;
      extrasLoaded = true;
      loadFeatureModules(cfg, features);
    };
    window.addEventListener('claudio:authed', ensureExtras, { once: true });
    const publicMod = await import(`./public.js?v=${VERSION}`);
    if (typeof publicMod.startPublic === 'function') publicMod.startPublic(null);
  } else {
    loadFeatureModules(cfg, features);
    document.getElementById('loading').classList.add('hidden');
    document.getElementById('app').classList.remove('hidden');
    await import(`./app.js?v=${VERSION}`);
  }
}
