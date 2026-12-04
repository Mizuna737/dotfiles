// ==UserScript==
// @name           zenPywalGlobalBoost
// @description    Applies rubix's wallpaper-derived theme as a global Zen boost to all pages without a domain-specific boost. Live-reloads when rubix re-solves the theme.
// @include        main
// ==/UserScript==

(function () {
  const POLL_MS = 1000;
  const HOME = Services.dirsvc.get("Home", Ci.nsIFile).path;
  // Rubix solves this from the wallpaper it is displaying and rewrites it on
  // every change, including each slideshow step -- so polling it is what makes
  // page tinting follow the desktop.
  const RUBIX_THEME_PATH = HOME + "/.cache/rubix/theme.json";
  const WAL_CONFIG_PATH  = HOME + "/dotfiles/zen/pywalBoost.json";
  const FONT_META_PATH        = HOME + "/.cache/zenPywal/fontMeta.json";
  const DOMAIN_CACHE_PATH     = HOME + "/.cache/zenPywal/domainThemeCache.json";

  // Defaults — overridden by pywalBoost.json if present.
  // contrast  0→1: lower = stronger tint blend
  // saturation 0→1: lower = more vivid accent color
  const DEFAULTS = { contrast: 0.75, saturation: null, invert: true, font: null };

  const { gZenBoostsManager } = ChromeUtils.importESModule(
    "resource:///modules/zen/boosts/ZenBoostsManager.sys.mjs"
  );

  // ── color math ──────────────────────────────────────────────────────────────

  function hueToRgb(p, q, t) {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  }

  function hslToRgb(h, s, l) {
    let r, g, b;
    if (s === 0) {
      r = g = b = l;
    } else {
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      const p = 2 * l - q;
      r = hueToRgb(p, q, h + 1 / 3);
      g = hueToRgb(p, q, h);
      b = hueToRgb(p, q, h - 1 / 3);
    }
    return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
  }

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const l = (mx + mn) / 2;
    if (mx === mn) return [0, 0, l];
    const d = mx - mn;
    const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    let h;
    if (mx === r)      h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else               h = (r - g) / d + 4;
    return [h * 60, s, l];
  }

  function hexToRgb(hex) {
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
  }

  // Pack RGB + contrast into the nscolor uint32 Zen's C++ backend expects.
  // Alpha byte encodes contrast (not opacity) — see nsZenBoostsBackend.cpp.
  function buildNsColor(hueDeg, boostSat, boostBright, boostContrast) {
    const [r, g, b] = hslToRgb(
      hueDeg / 360,
      1 - boostSat,                    // slider is inverted
      0.1 + 0.9 * boostBright          // mapped from [0.1, 1.0]
    );
    const contrastByte = Math.round((1 - boostContrast) * 255);
    return ((contrastByte << 24) | (b << 16) | (g << 8) | r) >>> 0;
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  // Which role drives which axis matters more than it looks.
  //
  // The pywal original read its hue from color6. Rubix's equivalent slot is the
  // cyan ANSI colour, which is solved to hit a contrast target on a fixed hue --
  // it lands within a few degrees of #00e8e8 whatever the wallpaper is, so
  // driving from it would tint every page the same cyan forever. `accent` is
  // the role that actually carries the wallpaper: a vivid colour sampled out of
  // the image, deliberately skipping whatever covers most of it.
  //
  // Brightness comes from `background` rather than from the accent, so pages
  // land at the same darkness as the desktop instead of at the accent's own
  // lightness -- an accent is usually a bright colour, and inheriting its
  // lightness would wash every page out.
  function computeColorsFromTheme(theme) {
    const [hueAccent, satAccent] = rgbToHsl(...hexToRgb(theme.accent.hex));
    const [, , lightBg]          = rgbToHsl(...hexToRgb(theme.background.hex));
    const [hueGlow]              = rgbToHsl(...hexToRgb(theme.glow.hex));

    // cfg.saturation overrides the derived value when set; lower = more vivid
    const boostSat    = cfg.saturation !== null ? cfg.saturation : 1 - satAccent;
    const boostBright = clamp((lightBg - 0.1) / 0.9, 0, 1);
    const delta       = (hueGlow - hueAccent + 360) % 360;
    const nsColor     = buildNsColor(hueAccent, boostSat, boostBright, cfg.contrast);
    return { nsColor, delta };
  }

  async function loadConfig() {
    try {
      const raw = await IOUtils.readUTF8(WAL_CONFIG_PATH);
      const parsed = JSON.parse(raw);
      cfg = {
        contrast:   typeof parsed.contrast   === "number"  ? parsed.contrast   : DEFAULTS.contrast,
        saturation: typeof parsed.saturation === "number"  ? parsed.saturation : DEFAULTS.saturation,
        invert:     typeof parsed.invert     === "boolean" ? parsed.invert     : DEFAULTS.invert,
        font:       typeof parsed.font       === "string"  ? parsed.font       : DEFAULTS.font,
      };
    } catch (_) {
      cfg = { ...DEFAULTS };
    }
  }

  // ── state ────────────────────────────────────────────────────────────────────

  let pywalNsColor  = 0;
  let pywalDelta    = 55;
  let lastMtime     = 0;
  let lastCfgMtime  = 0;
  let cfg           = { ...DEFAULTS };
  let fontCss        = null;
  let appliedFont    = null;

  // eTLD+1 → isLight (bool). Populated by frame script; used to pre-set invert on navigation.
  const domainThemeCache = new Map();
  let saveCacheTimer = null;

  function etld(uri) {
    try { return Services.eTLD.getBaseDomain(uri); } catch (_) { return null; }
  }

  async function loadDomainCache() {
    try {
      const obj = JSON.parse(await IOUtils.readUTF8(DOMAIN_CACHE_PATH));
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === "boolean") domainThemeCache.set(k, v);
      }
    } catch (_) {}
  }

  function scheduleCacheSave() {
    if (saveCacheTimer) clearTimeout(saveCacheTimer);
    saveCacheTimer = setTimeout(async () => {
      saveCacheTimer = null;
      try {
        const obj = Object.fromEntries(domainThemeCache);
        await IOUtils.writeUTF8(DOMAIN_CACHE_PATH, JSON.stringify(obj));
      } catch (_) {}
    }, 2000);
  }

  const NERD_SYMBOLS_LOCAL = "SymbolsNF";

  function buildFontCss(unicodeRange, localName) {
    if (!cfg.font || !unicodeRange) { fontCss = null; return; }
    const src = localName || cfg.font;
    fontCss =
      `@font-face{font-family:"${cfg.font}-wal";src:local("${src}");` +
      `unicode-range:${unicodeRange};}` +
      `@font-face{font-family:"${cfg.font}-wal";src:local("${NERD_SYMBOLS_LOCAL}");` +
      `unicode-range:U+E000-F8FF;}` +
      `body *:not(.google-symbols,gf-load-icon-font,mat-icon,.google-material-icons,` +
      `.material-icons,[class*="icon" i],[class*="symbol" i],` +
      `[aria-hidden="true"],[data-icon-name],i)` +
      `{font-family:"${cfg.font}-wal"!important;}`;
  }

  async function tryApplyFont() {
    try {
      const { font, localName, unicodeRange } = JSON.parse(await IOUtils.readUTF8(FONT_META_PATH));
      if (font === cfg.font && unicodeRange) {
        buildFontCss(unicodeRange, localName);
        appliedFont = cfg.font;
      }
    } catch (_) {}
  }

  // ── apply ────────────────────────────────────────────────────────────────────

  function applyToTab(browser, resetInvert = false) {
    try {
      const uri = browser.currentURI;
      if (!uri || (!uri.schemeIs("http") && !uri.schemeIs("https"))) return;
      const domain = uri.host;
      if (!domain) return;
      const hasBoost = gZenBoostsManager.registeredBoostForDomain(domain);
      browser.messageManager.sendAsyncMessage("zenPywal:font", { css: hasBoost ? "" : (fontCss || "") });
      if (hasBoost) return; // user boost wins for colors
      const bc = browser.browsingContext;
      if (!bc) return;
      bc.zenBoostsData = pywalNsColor;
      bc.zenBoostsComplementaryRotation = pywalDelta;
      if (resetInvert) {
        if (!cfg.invert) {
          bc.isZenBoostsInverted = false;
        } else {
          const base = etld(uri);
          const cached = base !== null ? domainThemeCache.get(base) : undefined;
          // Known domain: pre-set from cache (no flash). Unknown: default false (flash on first visit only).
          bc.isZenBoostsInverted = cached !== undefined ? cached : false;
        }
      } else if (!cfg.invert) {
        bc.isZenBoostsInverted = false;
      }
    } catch (e) {
      // browsing context may be dead (tab closing, etc.)
    }
  }

  function applyToAllTabs() {
    for (const tab of gBrowser.tabs) {
      applyToTab(tab.linkedBrowser, false); // preserve existing invert state
    }
  }

  // ── load pywal colors ────────────────────────────────────────────────────────

  async function loadWalColors() {
    try {
      const raw = await IOUtils.readUTF8(RUBIX_THEME_PATH);
      const { nsColor, delta } = computeColorsFromTheme(JSON.parse(raw));
      pywalNsColor = nsColor;
      pywalDelta   = delta;
    } catch (e) {
      console.warn("[zenPywalGlobalBoost] could not load theme.json:", e.message);
      // Keep last known values; don't zero out on transient read error
    }
  }

  // ── poll for pywal changes ───────────────────────────────────────────────────

  setInterval(async () => {
    try {
      let changed = false;

      const { lastModified: colorsMtime } = await IOUtils.stat(RUBIX_THEME_PATH);
      if (colorsMtime !== lastMtime) { lastMtime = colorsMtime; changed = true; }

      try {
        const { lastModified: cfgMtime } = await IOUtils.stat(WAL_CONFIG_PATH);
        if (cfgMtime !== lastCfgMtime) { lastCfgMtime = cfgMtime; changed = true; }
      } catch (_) {}

      if (changed) {
        await loadConfig();
        await loadWalColors();
        applyToAllTabs();
      }

      if (cfg.font !== appliedFont) {
        fontCss = null;
        appliedFont = null;
        if (cfg.font) {
          await tryApplyFont();
        }
        applyToAllTabs();
      }
    } catch (_) {}
  }, POLL_MS);

  // ── hooks ────────────────────────────────────────────────────────────────────

  gBrowser.addTabsProgressListener({
    onLocationChange(browser, progress, _request, _location, _flags) {
      if (!progress.isTopLevel) return;
      applyToTab(browser, true);
    },
  });

  Services.obs.addObserver(() => {
    applyToAllTabs();
  }, "zen-boosts-update");

  // ── smart invert: detect page luminance from content process ────────────────
  // Frame script fires on DOMContentLoaded, measures background luminance of the
  // root/body element, and messages chrome. Chrome sets isZenBoostsInverted only
  // for light pages (luminance > 0.5). Reset to false happens in applyToTab on
  // each navigation, so dark pages are always corrected back cleanly.

  // ── frame script (runs in content process) ───────────────────────────────────
  // Handles both smart-invert luminance detection and font injection.
  // Font is injected via windowUtils.loadSheet (content-side) because
  // nsIStyleSheetService registered from the parent process doesn't reach
  // content processes.

  const frameScript = `data:application/javascript,${encodeURIComponent(`
(function() {
  if (this._zenPywalInvertInit) return;
  this._zenPywalInvertInit = true;

  let _pendingFontCss = null;

  addMessageListener("zenPywal:font", function(msg) {
    _pendingFontCss = msg.data.css || null;
  });

  addEventListener("DOMContentLoaded", function() {
    if (content.window !== content.window.top) return;
    const doc = content.document;

    function parseBg(el) {
      if (!el) return null;
      const bg = content.getComputedStyle(el).backgroundColor;
      const m = bg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
      if (!m) return null;
      const alpha = bg.match(/rgba\\(.*,\\s*([\\d.]+)\\)/);
      if (alpha && +alpha[1] < 0.05) return null;
      return [+m[1], +m[2], +m[3]];
    }

    const rgb = parseBg(doc.documentElement) || parseBg(doc.body);
    let isLight = true;
    if (rgb) {
      const lum = 0.2126 * (rgb[0] / 255) + 0.7152 * (rgb[1] / 255) + 0.0722 * (rgb[2] / 255);
      isLight = lum > 0.5;
    }
    sendAsyncMessage("zenPywal:pageTheme", { isLight });

    if (_pendingFontCss) {
      try {
        const wu = content.windowUtils;
        const uri = Services.io.newURI("data:text/css;charset=utf-8," + encodeURIComponent(_pendingFontCss));
        wu.loadSheet(uri, wu.AGENT_SHEET);
      } catch (_) {}
    }
  }, false);
})();
`)}`;

  Services.mm.loadFrameScript(frameScript, true);

  Services.mm.addMessageListener("zenPywal:pageTheme", function(msg) {
    if (!cfg.invert) return;
    const browser = msg.target;
    try {
      const uri = browser.currentURI;
      if (!uri || (!uri.schemeIs("http") && !uri.schemeIs("https"))) return;
      if (gZenBoostsManager.registeredBoostForDomain(uri.host)) return;
      const base = etld(uri);
      if (base !== null) {
        domainThemeCache.set(base, msg.data.isLight);
        scheduleCacheSave();
      }
      browser.browsingContext.isZenBoostsInverted = msg.data.isLight;
    } catch (_) {}
  });


  // ── init ─────────────────────────────────────────────────────────────────────

  loadDomainCache().then(() =>
    loadConfig().then(() => loadWalColors()).then(async () => {
      if (cfg.font) await tryApplyFont();
      applyToAllTabs();
    })
  );
})();
