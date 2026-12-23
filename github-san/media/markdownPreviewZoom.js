(function () {
  var STORAGE_KEY = 'githubSan.mdPreviewZoomDelta';
  var MIN_PX = 8;
  var MAX_PX = 72;
  var STEP_PX = 2;
  var hudTimer = null;

  function parsePx(raw) {
    if (!raw) return null;
    var n = parseFloat(String(raw).trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function readBasePx() {
    var root = document.documentElement;
    var inlineVal = root && root.style ? parsePx(root.style.getPropertyValue('--markdown-font-size')) : null;
    if (inlineVal !== null) return inlineVal;
    if (typeof getComputedStyle === 'function') {
      if (root) {
        var rootComp =
          parsePx(getComputedStyle(root).getPropertyValue('--markdown-font-size')) ||
          parsePx(getComputedStyle(root).fontSize);
        if (rootComp !== null) return rootComp;
      }
      if (document.body) {
        var bodyComp = parsePx(getComputedStyle(document.body).fontSize);
        if (bodyComp !== null) return bodyComp;
      }
    }
    return 14;
  }

  var basePx = readBasePx();
  var deltaPx = 0;

  function loadStoredDelta() {
    try {
      var raw = window.localStorage && window.localStorage.getItem(STORAGE_KEY);
      if (raw !== null && raw !== '') {
        var parsed = parseFloat(raw);
        if (Number.isFinite(parsed)) return parsed;
      }
    } catch (_) {
      // Optional storage probe in restricted webview contexts.
    }
    return 0;
  }

  function saveStoredDelta(val) {
    try {
      if (!window.localStorage) return;
      if (val === 0) window.localStorage.removeItem(STORAGE_KEY);
      else window.localStorage.setItem(STORAGE_KEY, String(val));
    } catch (_) {
      // Optional storage probe in restricted webview contexts.
    }
  }

  function clampTarget(target) {
    return Math.min(MAX_PX, Math.max(MIN_PX, Math.round(target)));
  }

  function showHud(px) {
    if (!document.body || typeof document.createElement !== 'function') return;
    var hud = document.getElementById('github-san-zoom-hud');
    if (!hud) {
      hud = document.createElement('div');
      hud.id = 'github-san-zoom-hud';
      hud.style.position = 'fixed';
      hud.style.right = '14px';
      hud.style.bottom = '14px';
      hud.style.zIndex = '9999';
      hud.style.padding = '4px 9px';
      hud.style.borderRadius = '4px';
      hud.style.fontSize = '12px';
      hud.style.fontFamily = 'var(--vscode-font-family, sans-serif)';
      hud.style.background = 'var(--vscode-editorWidget-background, rgba(30, 30, 30, 0.85))';
      hud.style.color = 'var(--vscode-editorWidget-foreground, #ffffff)';
      hud.style.border = '1px solid var(--vscode-editorWidget-border, rgba(128, 128, 128, 0.4))';
      hud.style.pointerEvents = 'none';
      hud.style.transition = 'opacity 150ms ease';
      document.body.appendChild(hud);
    }
    hud.textContent = px + 'px';
    hud.style.opacity = '1';
    if (hudTimer) clearTimeout(hudTimer);
    hudTimer = setTimeout(function () {
      if (hud) hud.style.opacity = '0';
    }, 900);
  }

  function applyDelta(nextDelta, show) {
    var clamped = clampTarget(basePx + nextDelta);
    deltaPx = clamped - basePx;
    if (document.documentElement && document.documentElement.style) {
      document.documentElement.style.setProperty('--markdown-font-size', clamped + 'px');
    }
    saveStoredDelta(deltaPx);
    if (show) showHud(clamped);
  }

  deltaPx = loadStoredDelta();
  if (deltaPx !== 0) {
    applyDelta(deltaPx, false);
  }

  window.addEventListener(
    'wheel',
    function (ev) {
      if (!ev || !(ev.ctrlKey || ev.metaKey) || !ev.deltaY) return;
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      var step = ev.deltaY < 0 ? STEP_PX : -STEP_PX;
      applyDelta(deltaPx + step, true);
    },
    { passive: false, capture: true },
  );

  window.addEventListener(
    'keydown',
    function (ev) {
      if (!ev || !(ev.ctrlKey || ev.metaKey) || ev.altKey || ev.shiftKey) return;
      if (ev.key === '0') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        applyDelta(0, true);
      } else if (ev.key === '=' || ev.key === '+') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        applyDelta(deltaPx + STEP_PX, true);
      } else if (ev.key === '-') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        applyDelta(deltaPx - STEP_PX, true);
      }
    },
    { capture: true },
  );
})();
