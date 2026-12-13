// 首屏前按上次选的深浅色（支持深色 / 浅色 / 跟随系统 auto）上色
// 单独成文件：公用版的 CSP 不放行内联脚本
(function () {
  var KEY = 'claudio-theme';
  var root = document.documentElement;
  var mq = null;
  try {
    mq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: light)') : null;
  } catch (_) {
    mq = null;
  }

  function normalize(raw) {
    return raw === 'light' || raw === 'auto' ? raw : 'dark';
  }
  function readPref() {
    try { return normalize(localStorage.getItem(KEY)); } catch (_) { return currentPref; }
  }
  function prefersLight() {
    return Boolean(mq && mq.matches);
  }
  function resolve(pref) {
    var clean = normalize(pref);
    if (clean === 'light') return 'light';
    if (clean === 'auto') return prefersLight() ? 'light' : 'dark';
    return 'dark';
  }
  // 外屏侧边系统栏（iPhone Duo）和状态栏跟着深浅色走：theme-color 随 data-theme 改
  function paintMeta(theme) {
    try {
      var meta = document.querySelector('meta[name="theme-color"]');
      if (!meta) {
        meta = document.createElement('meta');
        meta.name = 'theme-color';
        document.head.append(meta);
      }
      meta.content = theme === 'light' ? '#f3f2ee' : '#08090c';
    } catch (_) {}
  }
  function emit(pref, theme) {
    try {
      if (typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('claudio:theme-change', { detail: { pref: pref, theme: theme } }));
      }
    } catch (_) {}
  }

  var currentPref = 'dark';
  currentPref = readPref();
  var initialTheme = resolve(currentPref);
  root.dataset.theme = initialTheme;
  paintMeta(initialTheme);

  function setPref(pref, opts) {
    var nextPref = normalize(pref);
    currentPref = nextPref;
    if (!opts || opts.persist !== false) {
      try { localStorage.setItem(KEY, nextPref); } catch (_) {}
    }
    var nextTheme = resolve(nextPref);
    var changed = root.dataset.theme !== nextTheme;
    var commit = function () {
      root.dataset.theme = nextTheme;
      paintMeta(nextTheme);
      emit(nextPref, nextTheme);
    };
    if (opts && opts.transition && changed && typeof document.startViewTransition === 'function') {
      document.startViewTransition(commit);
    } else {
      commit();
    }
    return nextTheme;
  }

  var onSystemChange = function () {
    var pref = readPref();
    if (pref !== 'auto' && currentPref !== 'auto') return;
    currentPref = 'auto';
    var nextTheme = resolve('auto');
    if (root.dataset.theme === nextTheme) return;
    root.dataset.theme = nextTheme;
    paintMeta(nextTheme);
    emit('auto', nextTheme);
  };
  try {
    if (mq && typeof mq.addEventListener === 'function') mq.addEventListener('change', onSystemChange);
    else if (mq && typeof mq.addListener === 'function') mq.addListener(onSystemChange);
  } catch (_) {}

  try {
    if (typeof MutationObserver === 'function') {
      new MutationObserver(function () { paintMeta(root.dataset.theme); })
        .observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    }
  } catch (_) {}

  window.claudioTheme = {
    getPref: readPref,
    getTheme: function () { return root.dataset.theme === 'light' ? 'light' : 'dark'; },
    setPref: setPref,
    resolve: resolve,
  };
})();
