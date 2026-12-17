/*
 * SF Kanban Priority Colors: shared configuration & presets.
 * Loaded in content scripts, popup UI, and (via Node) unit tests.
 */
((globalScope) => {
  'use strict';

  const PRIORITY_KEYS = ['P1', 'P2', 'P3', 'P4', 'R1', 'R2', 'R3'];

  const PRIORITY_RANK = {
    P1: 1,
    P2: 2,
    P3: 3,
    P4: 4,
    R1: 5,
    R2: 6,
    R3: 7,
  };

  const PRESETS = {
    default: {
      label: 'Default',
      colors: {
        P1: '#dc2626',
        P2: '#f97316',
        P3: '#facc15',
        P4: '#3b82f6',
        R1: '#3b82f6',
        R2: '#3b82f6',
        R3: '#3b82f6',
      },
      tintPercent: 22,
      accentWidthPx: 6,
    },
    colorblind: {
      label: 'Colorblind',
      // Okabe-Ito inspired palette distinguishable across red-green & blue-yellow CVD.
      colors: {
        P1: '#d55e00', // vermilion
        P2: '#e69f00', // amber-orange
        P3: '#56b4e9', // sky blue
        P4: '#009e73', // bluish green
        R1: '#0072b2', // deep blue
        R2: '#0072b2',
        R3: '#cc79a7', // reddish purple
      },
      tintPercent: 24,
      accentWidthPx: 7,
    },
    subtle: {
      label: 'Subtle',
      colors: {
        P1: '#dc2626',
        P2: '#f97316',
        P3: '#eab308',
        P4: '#3b82f6',
        R1: '#3b82f6',
        R2: '#3b82f6',
        R3: '#3b82f6',
      },
      tintPercent: 11,
      accentWidthPx: 4,
    },
    highContrast: {
      label: 'High Contrast',
      colors: {
        P1: '#b91c1c',
        P2: '#ea580c',
        P3: '#ca8a04',
        P4: '#1d4ed8',
        R1: '#1d4ed8',
        R2: '#1d4ed8',
        R3: '#1d4ed8',
      },
      tintPercent: 32,
      accentWidthPx: 8,
    },
  };

  const SOUND_OPTIONS = [
    { id: 'chime', label: 'Gentle Chime' },
    { id: 'urgent', label: 'Urgent Alert' },
    { id: 'ping', label: 'Sonar Ping' },
    { id: 'radar', label: 'Soft Triple' },
  ];

  const REFRESH_INTERVAL_OPTIONS = [
    { sec: 60, label: 'Every 60 sec' },
    { sec: 90, label: 'Every 90 sec' },
    { sec: 120, label: 'Every 2 min' },
    { sec: 180, label: 'Every 3 min' },
  ];

  const DEFAULT_SETTINGS = {
    enabled: true,
    preset: 'default',
    colors: { ...PRESETS.default.colors },
    tintPercent: PRESETS.default.tintPercent,
    accentWidthPx: PRESETS.default.accentWidthPx,
    darkModeAuto: true,
    focusPriorities: [],
    alerts: {
      enabled: true,
      priorities: ['P1', 'P2'],
      soundEnabled: true,
      sound: 'chime',
      volume: 0.7,
      pulseEnabled: true,
      pulseDurationSec: 30, // 15 | 30 | 60 | 0 (0 = until clicked)
      autoRefreshEnabled: true,
      autoRefreshIntervalSec: 90, // 60 | 90 | 120 | 180
      desktopNotification: false,
    },
    keywords: [
      { word: 'Escalated', color: '#e11d48', enabled: false },
      { word: 'Unassigned', color: '#9333ea', enabled: false },
    ],
    customCardSelector: '',
    debug: false,
  };

  const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
  const SOUND_IDS = new Set(SOUND_OPTIONS.map((s) => s.id));
  const VALID_DURATIONS = new Set([0, 15, 30, 60]);
  const VALID_REFRESH_INTERVALS = new Set(REFRESH_INTERVAL_OPTIONS.map((o) => o.sec));

  function clamp(num, min, max, fallback) {
    const n = Number(num);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function sanitizeHex(val, fallback) {
    return typeof val === 'string' && HEX_COLOR_RE.test(val.trim()) ? val.trim().toLowerCase() : fallback;
  }

  function sanitizeKeywords(list) {
    if (!Array.isArray(list)) {
      return DEFAULT_SETTINGS.keywords.map((k) => ({ ...k }));
    }
    const seen = new Set();
    const out = [];
    for (const item of list) {
      if (!item || typeof item.word !== 'string') continue;
      const word = item.word.trim().slice(0, 40);
      if (!word) continue;
      const key = word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        word,
        color: sanitizeHex(item.color, '#e11d48'),
        enabled: Boolean(item.enabled),
      });
      if (out.length >= 12) break;
    }
    return out;
  }

  function mergeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const rawColors = src.colors && typeof src.colors === 'object' ? src.colors : {};
    const colors = {};
    for (const k of PRIORITY_KEYS) {
      colors[k] = sanitizeHex(rawColors[k], DEFAULT_SETTINGS.colors[k]);
    }

    const rawAlerts = src.alerts && typeof src.alerts === 'object' ? src.alerts : {};
    const rawAlertPriorities = Array.isArray(rawAlerts.priorities)
      ? rawAlerts.priorities.filter((p) => PRIORITY_KEYS.includes(p))
      : DEFAULT_SETTINGS.alerts.priorities;

    const durationRaw = Number(rawAlerts.pulseDurationSec);
    const pulseDurationSec = VALID_DURATIONS.has(durationRaw)
      ? durationRaw
      : DEFAULT_SETTINGS.alerts.pulseDurationSec;

    const refreshRaw = Number(rawAlerts.autoRefreshIntervalSec);
    const autoRefreshIntervalSec = VALID_REFRESH_INTERVALS.has(refreshRaw)
      ? refreshRaw
      : DEFAULT_SETTINGS.alerts.autoRefreshIntervalSec;

    const focusPriorities = Array.isArray(src.focusPriorities)
      ? [...new Set(src.focusPriorities.filter((p) => PRIORITY_KEYS.includes(p)))]
      : [];

    const preset = typeof src.preset === 'string' && (src.preset === 'custom' || PRESETS[src.preset])
      ? src.preset
      : 'default';

    return {
      enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_SETTINGS.enabled,
      preset,
      colors,
      tintPercent: Math.round(clamp(src.tintPercent, 0, 50, DEFAULT_SETTINGS.tintPercent)),
      accentWidthPx: Math.round(clamp(src.accentWidthPx, 0, 12, DEFAULT_SETTINGS.accentWidthPx)),
      darkModeAuto: typeof src.darkModeAuto === 'boolean' ? src.darkModeAuto : DEFAULT_SETTINGS.darkModeAuto,
      focusPriorities,
      alerts: {
        enabled: typeof rawAlerts.enabled === 'boolean' ? rawAlerts.enabled : DEFAULT_SETTINGS.alerts.enabled,
        priorities: [...new Set(rawAlertPriorities)],
        soundEnabled: typeof rawAlerts.soundEnabled === 'boolean' ? rawAlerts.soundEnabled : DEFAULT_SETTINGS.alerts.soundEnabled,
        sound: SOUND_IDS.has(rawAlerts.sound) ? rawAlerts.sound : DEFAULT_SETTINGS.alerts.sound,
        volume: Math.round(clamp(rawAlerts.volume, 0, 1, DEFAULT_SETTINGS.alerts.volume) * 100) / 100,
        pulseEnabled: typeof rawAlerts.pulseEnabled === 'boolean' ? rawAlerts.pulseEnabled : DEFAULT_SETTINGS.alerts.pulseEnabled,
        pulseDurationSec,
        autoRefreshEnabled: typeof rawAlerts.autoRefreshEnabled === 'boolean'
          ? rawAlerts.autoRefreshEnabled
          : DEFAULT_SETTINGS.alerts.autoRefreshEnabled,
        autoRefreshIntervalSec,
        desktopNotification: typeof rawAlerts.desktopNotification === 'boolean'
          ? rawAlerts.desktopNotification
          : DEFAULT_SETTINGS.alerts.desktopNotification,
      },
      keywords: sanitizeKeywords(src.keywords),
      customCardSelector: typeof src.customCardSelector === 'string' ? src.customCardSelector.trim().slice(0, 200) : '',
      debug: typeof src.debug === 'boolean' ? src.debug : DEFAULT_SETTINGS.debug,
    };
  }

  function applyPreset(settings, presetKey) {
    const p = PRESETS[presetKey];
    if (!p) return mergeSettings(settings);
    return mergeSettings({
      ...settings,
      preset: presetKey,
      colors: { ...p.colors },
      tintPercent: p.tintPercent,
      accentWidthPx: p.accentWidthPx,
    });
  }

  // Matches "P3", "P3 - Medium", "R2 - Critical", etc. Rejects subjects like "P1 outage at Ogden".
  const TOKEN_REGEX = /^(P[1-4]|R[1-3])(?:\s*[-–:]\s*[A-Za-z]+(?:\s[A-Za-z]+)?)?$/i;

  function parseRgb(cssColor) {
    if (!cssColor || typeof cssColor !== 'string') return null;
    const m = cssColor.match(/rgba?\(([^)]+)\)/i);
    if (!m) return null;
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.slice(0, 3).some(Number.isNaN)) return null;
    const a = parts.length >= 4 && Number.isFinite(parts[3]) ? parts[3] : 1;
    return { r: parts[0], g: parts[1], b: parts[2], a };
  }

  // Relative luminance (0 = black, 1 = white) for dark-mode detection.
  function relativeLuminance(rgb) {
    if (!rgb) return 1;
    const toLinear = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
  }

  function parseHex(hex) {
    if (typeof hex !== 'string') return null;
    const m = hex.trim().match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (!m) return null;
    return {
      r: parseInt(m[1], 16),
      g: parseInt(m[2], 16),
      b: parseInt(m[3], 16),
      a: 1,
    };
  }

  // Mixes a hex color at `percent`% over `baseCssColor` (or 'transparent').
  // Uses native CSS color-mix() when supported; falls back to pure-JS sRGB rgba()
  // for engines still implementing CSS Color 5 (e.g. Ladybird/LibWeb).
  function mixColor(hexColor, percent, baseCssColor = 'transparent', useColorMix = true) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    const base = baseCssColor || 'transparent';
    if (useColorMix) {
      return `color-mix(in srgb, ${hexColor} ${pct}%, ${base})`;
    }

    const fg = parseHex(hexColor) || { r: 59, g: 130, b: 246, a: 1 };
    const p = pct / 100;
    const bg = base === 'transparent' ? null : (parseRgb(base) || parseHex(base));

    if (!bg || bg.a <= 0) {
      return `rgba(${fg.r}, ${fg.g}, ${fg.b}, ${Number(p.toFixed(3))})`;
    }

    const bgA = Math.max(0, Math.min(1, bg.a));
    const outA = p + (1 - p) * bgA;
    if (outA <= 0) return 'transparent';
    const r = Math.round((fg.r * p + bg.r * (1 - p) * bgA) / outA);
    const g = Math.round((fg.g * p + bg.g * (1 - p) * bgA) / outA);
    const b = Math.round((fg.b * p + bg.b * (1 - p) * bgA) / outA);
    return outA >= 0.999
      ? `rgb(${r}, ${g}, ${b})`
      : `rgba(${r}, ${g}, ${b}, ${Number(outA.toFixed(3))})`;
  }

  // W3C WebExtensions (`browser`) with Chromium (`chrome`) fallback.
  function getExtApi() {
    if (typeof globalScope.browser !== 'undefined' && globalScope.browser) return globalScope.browser;
    if (typeof globalScope.chrome !== 'undefined' && globalScope.chrome) return globalScope.chrome;
    return null;
  }

  // Prefers storage.sync; gracefully falls back to storage.local for browsers without cloud sync.
  function getStorageBackend() {
    const ext = getExtApi();
    if (!ext || !ext.storage) return { area: null, areaName: null };
    if (ext.storage.sync) return { area: ext.storage.sync, areaName: 'sync' };
    if (ext.storage.local) return { area: ext.storage.local, areaName: 'local' };
    return { area: null, areaName: null };
  }

  function storageGet(key) {
    const { area } = getStorageBackend();
    if (!area || typeof area.get !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        // Promise-returning W3C browser.* or modern chrome.*
        if (typeof globalScope.browser !== 'undefined' && area === globalScope.browser?.storage?.sync ||
            typeof globalScope.browser !== 'undefined' && area === globalScope.browser?.storage?.local) {
          Promise.resolve(area.get(key))
            .then((res) => resolve(res ? res[key] : null))
            .catch(() => resolve(null));
          return;
        }
        const maybePromise = area.get(key, (res) => {
          const ext = getExtApi();
          if (ext?.runtime?.lastError) return resolve(null);
          resolve(res ? res[key] : null);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then((res) => resolve(res ? res[key] : null)).catch(() => resolve(null));
        }
      } catch (_) {
        resolve(null);
      }
    });
  }

  function storageSet(key, value) {
    const { area } = getStorageBackend();
    if (!area || typeof area.set !== 'function') return Promise.resolve(false);
    return new Promise((resolve) => {
      try {
        if (typeof globalScope.browser !== 'undefined' && (area === globalScope.browser?.storage?.sync || area === globalScope.browser?.storage?.local)) {
          Promise.resolve(area.set({ [key]: value }))
            .then(() => resolve(true))
            .catch(() => resolve(false));
          return;
        }
        const maybePromise = area.set({ [key]: value }, () => {
          const ext = getExtApi();
          resolve(!ext?.runtime?.lastError);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(() => resolve(true)).catch(() => resolve(false));
        }
      } catch (_) {
        resolve(false);
      }
    });
  }

  // Determines whether a card transition should trigger an incoming alert.
  function shouldAlertCard(cardId, priorityKey, knownPriorities, alertPriorities) {
    if (!cardId || !priorityKey) return false;
    if (!Array.isArray(alertPriorities) || !alertPriorities.includes(priorityKey)) return false;
    if (!knownPriorities.has(cardId)) return true; // brand-new card
    const prevKey = knownPriorities.get(cardId);
    if (prevKey === priorityKey) return false; // unchanged
    // Escalated into an alert priority (or escalated to a higher priority like P2 -> P1)
    const prevRank = PRIORITY_RANK[prevKey] || 99;
    const newRank = PRIORITY_RANK[priorityKey] || 99;
    return newRank < prevRank;
  }

  // Computes next auto-refresh delay in ms with small random jitter so teammates don't poll in lockstep.
  // Always >= 60s so browser.alarms / chrome.alarms never clamps below minimum period.
  function computeRefreshDelayMs(intervalSec, rand = Math.random) {
    const raw = Number(intervalSec);
    const baseSec = VALID_REFRESH_INTERVALS.has(raw) ? raw : DEFAULT_SETTINGS.alerts.autoRefreshIntervalSec;
    const r = Math.max(0, Math.min(1, Number(rand()) || 0));
    const jitterSec = baseSec <= 60 ? r * 10 : -5 + r * 15;
    return Math.max(60000, Math.round((baseSec + jitterSec) * 1000));
  }

  // Formats title & message for an OS desktop notification given sorted alert items ({ key, summary, escalated }).
  function formatAlertNotification(items) {
    const list = Array.isArray(items) ? items.filter(Boolean) : [];
    if (list.length === 0) {
      return {
        title: 'Incoming Salesforce Ticket',
        message: 'A high-priority ticket appeared on your Kanban board.',
        priority: 'P1',
      };
    }

    const top = list[0];
    const topPrio = top.key || 'P1';
    const uniqPrios = [...new Set(list.map((i) => i.key).filter(Boolean))];
    const title = list.length === 1
      ? `${top.escalated ? 'Escalated' : 'Incoming'} ${topPrio} Ticket`
      : `${list.length} Incoming ${uniqPrios.join('/')} Tickets`;

    const primarySnippet = typeof top.summary === 'string' && top.summary.trim()
      ? top.summary.trim().slice(0, 120)
      : `New ${topPrio} ticket on your Salesforce Kanban board.`;

    const message = list.length === 1
      ? primarySnippet
      : `${primarySnippet} (+${list.length - 1} more)`;

    return { title, message, priority: topPrio };
  }

  const api = {
    STORAGE_KEY: 'sfprioSettings',
    PRIORITY_KEYS,
    PRIORITY_RANK,
    PRESETS,
    SOUND_OPTIONS,
    REFRESH_INTERVAL_OPTIONS,
    DEFAULT_SETTINGS,
    TOKEN_REGEX,
    mergeSettings,
    applyPreset,
    parseRgb,
    parseHex,
    relativeLuminance,
    mixColor,
    shouldAlertCard,
    computeRefreshDelayMs,
    formatAlertNotification,
    getExtApi,
    getStorageBackend,
    storageGet,
    storageSet,
  };

  globalScope.SFPRIO_CONFIG = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
