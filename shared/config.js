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

  const api = {
    STORAGE_KEY: 'sfprioSettings',
    PRIORITY_KEYS,
    PRIORITY_RANK,
    PRESETS,
    SOUND_OPTIONS,
    DEFAULT_SETTINGS,
    TOKEN_REGEX,
    mergeSettings,
    applyPreset,
    parseRgb,
    relativeLuminance,
    shouldAlertCard,
  };

  globalScope.SFPRIO_CONFIG = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
