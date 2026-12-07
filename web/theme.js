// 首屏前按上次选的深浅色上色（单独成文件：公用版的 CSP 不放行内联脚本）
try { const t = localStorage.getItem('claudio-theme'); if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; } catch { /* 读不到就用默认深色 */ }
// 外屏侧边系统栏（iPhone Duo）和状态栏跟着深浅色走：theme-color 随 data-theme 改
try {
  const paint = () => {
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) { meta = document.createElement('meta'); meta.name = 'theme-color'; document.head.append(meta); }
    meta.content = document.documentElement.dataset.theme === 'light' ? '#f3f2ee' : '#08090c';
  };
  paint();
  new MutationObserver(paint).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
} catch { /* 老浏览器没有就算了 */ }
