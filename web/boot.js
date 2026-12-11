// 先问服务端这是哪一版、开了哪些功能，再决定显示哪些控件、加载哪个播放引擎。
// 界面（index.html / styles.css / ui.js / lyrics.js / window-mode.js）两版同一份；播放引擎两个：
// 个人版 app.js（后台备节目、两路交叉淡入、口播、接力）、公用版 public.js（单个 <audio> 顺序放）。
// 带 data-cap 的控件默认藏着，对应功能开着才露出来，没有的功能不会先闪一下。
const VERSION = 67;
// 只有服务明确回 404（老的个人版服务，还没有这个接口）才按个人版全开。别的失败（隧道 502、超时、断网）
// 不猜：停在启动画面，退避重试——猜错了会让公用版的朋友看到老板的设置和按钮。
const PERSONAL = {
  mode: 'personal',
  features: { settings: true, dislike: true, prev: true, stop: true, outputs: true, sleep: true, voice: true, meter: true, webFonts: true, drive: true, driveSync: true, podcasts: true },
};

async function loadMode() {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await fetch('/api/mode', { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout?.(5000) });
      if (res.status === 404) return PERSONAL;
      if (res.ok) {
        const data = await res.json();
        if (data?.mode === 'personal' || data?.mode === 'public') return data;
      }
    } catch { /* 下面重试 */ }
    await new Promise((r) => setTimeout(r, Math.min(10_000, 1000 * 2 ** attempt)));
  }
}

const cfg = await loadMode();
const features = cfg.features || {};
// 个人版的「最近听过 / 队列」是网页自己存的（side.js），不用服务端开关
if (cfg.mode === 'personal') features.history = true;
globalThis.claudioMode = cfg; // 播放引擎要读聊天模式的背景音量等配置
document.body.classList.add(`mode-${cfg.mode}`);
for (const node of document.querySelectorAll('[data-cap]')) node.classList.toggle('hidden', !features[node.dataset.cap]);
// 设置 / 账号面板角落的版本（部署时的提交短号），老服务没有就不显示
for (const node of document.querySelectorAll('[data-version]')) {
  node.textContent = cfg.version ? `Claudio ${cfg.version}` : '';
  node.title = '版本';
  node.classList.toggle('hidden', !cfg.version);
}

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

// 驾驶模式（两版共用，只管界面；三个大键转给播放引擎原来的按钮）
if (features.drive) {
  import(`./drive.js?v=${VERSION}`).then(({ initDrive }) => initDrive({ features })).catch(() => {});
}

// 好友互荐（两版共用）：要在播放引擎之前装好，引擎换歌时发的 claudio:now 才接得到
if (features.friends) {
  await import(`./friends.js?v=${VERSION}`).then(({ initFriends }) => initFriends({ mode: cfg.mode, plaza: Boolean(features.plaza) })).catch(() => {});
}

if (cfg.mode === 'public') {
  await import(`./public.js?v=${VERSION}`);
} else {
  document.getElementById('loading').classList.add('hidden');
  document.getElementById('app').classList.remove('hidden');
  await import(`./app.js?v=${VERSION}`);
}
