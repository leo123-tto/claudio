// 「Vera 的笔记本」页内抽屉（两版共用）：点笔记本入口不跳页，歌接着放。
// 抽屉里的内容是 /notebook 页面的主体，逻辑还是 notebook.js 那一份；独立打开 /notebook 页面照旧能用。
let drawer = null;
let loading = null;
let notebook = null;

async function build() {
  const html = await (await fetch('/notebook', { credentials: 'same-origin' })).text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const main = doc.querySelector('.nb-main');
  const card = doc.getElementById('nbCard');
  if (!main || !card) throw new Error('笔记本打不开');
  const root = document.createElement('div');
  root.className = 'nb-drawer-backdrop hidden';
  root.innerHTML = '<aside class="nb-drawer" role="dialog" aria-modal="true" aria-label="Vera 的笔记本">'
    + '<header class="nb-drawer-head sheet-head-back">'
    + '<button class="back-btn" data-close type="button" aria-label="返回音乐"><svg class="ico"><use href="#i-back"/></svg><span data-back-label>音乐</span></button>'
    + '<p class="nb-inline" id="nbInline" role="status"></p></header>'
    + '<div class="nb-drawer-body"></div></aside>';
  root.querySelector('.nb-drawer-body').append(main, card);
  document.body.append(root);
  root.addEventListener('click', (event) => {
    if (event.target === root || event.target.closest('[data-close]')) close();
  });
  notebook = await import('./notebook.js?v=68');
  return root;
}

export async function openNotebook() {
  try {
    drawer ||= await (loading ||= build());
  } catch {
    loading = null;
    location.href = '/notebook'; // 抽屉搭不起来就退回整页
    return;
  }
  const fromSettings = Boolean(document.querySelector('#settingsBackdrop:not(.hidden), #accountBackdrop:not(.hidden)'));
  globalThis.claudioShell?.syncBackLabel?.(drawer, fromSettings ? '设置' : '');
  drawer.classList.remove('hidden');
  notebook?.refresh?.();
}

export function close() { drawer?.classList.add('hidden'); }

export function initNotebookDrawer() {
  document.addEventListener('click', (event) => {
    const hit = event.target.closest?.('[data-nb], a[href="/notebook"]');
    if (!hit || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    openNotebook();
  });
  document.addEventListener('keydown', (event) => {
    if (!event.defaultPrevented && event.key === 'Escape' && drawer && !drawer.classList.contains('hidden')) {
      event.preventDefault();
      close();
    }
  });
}
