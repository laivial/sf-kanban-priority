/*
 * SF Kanban Priority Colors: content script
 *
 * Colors Salesforce Lightning Kanban cards by priority, supports focus filtering,
 * dark-mode adaptation, keyword accents, and monitors incoming/escalated P1/P2
 * tickets with audio alerts + fade-in/out visual pulsing.
 *
 * Cards are found structurally across light DOM and open shadow roots rather than
 * hardcoding fragile Salesforce class names.
 */
(() => {
  'use strict';

  const CFG = globalThis.SFPRIO_CONFIG;
  const AUDIO = globalThis.SFPRIO_AUDIO;
  if (!CFG) return;

  const EXT = CFG.getExtApi();
  const SUPPORTS_COLOR_MIX =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('background-color', 'color-mix(in srgb, #dc2626 22%, white)');

  // ----------------------------------------------------------------- constants
  const SCAN_CONFIG = {
    primaryPathRegex: /^\/lightning\/o\//,
    secondaryPathRegex: /^\/lightning\/(?:r|n|page)\//,

    // Strongest signal first; outermost match within a tier wins.
    // Note: [role="option"] is intentionally omitted so picklist dropdowns are never tinted.
    cardSelectorTiers: [
      '[draggable="true"]',
      'article, [role="article"], [role="listitem"]',
      '[class*="card" i], [class*="tile" i]',
      'li',
    ],

    // Ancestors that disqualify a token from being a Kanban card (list view grids,
    // picklists, menus, column headers).
    nonCardAncestorSelector:
      'table, [role="grid"], [role="treegrid"], [role="listbox"], [role="menu"], ' +
      '[role="menubar"], [role="combobox"], [role="columnheader"], thead, tfoot, select, option',

    // Elements that look like column headers rather than cards when grouped by Priority.
    headerLikeSelector:
      '[role="columnheader"], [role="heading"], [class*="columnHeader" i], [class*="kanbanHeader" i]',

    kanbanContainerSelector: '[class*="kanban" i], [class*="pipeline" i]',

    // Ancestors that disqualify a button from being the Kanban list-view Refresh button.
    refreshExcludeAncestorSelector:
      '[role="dialog"], .slds-modal, .uiModal, ' +
      '[class*="utilityBar" i], .oneUtilityBar, ' +
      '[class*="relatedList" i], [class*="activity" i], [class*="feed" i], [class*="chatter" i], ' +
      '[class*="dashboard" i], [class*="report" i], ' +
      'header.slds-global-header, .oneGlobalHeader, nav[role="navigation"]',

    // Strong Salesforce list-view / Kanban header containers for Refresh button disambiguation.
    refreshHeaderAncestorSelector:
      'force-list-view-manager-header, force-list-view-manager-button-bar, ' +
      'lst-list-view-manager-header, lst-list-view-manager-button-bar, ' +
      'force-list-view-manager, lst-list-view-manager, ' +
      '[class*="listViewManager" i], [class*="forceListView" i], ' +
      '[class*="listViewHeader" i], [class*="kanban" i], [class*="pipeline" i]',

    // Visible overlays/menus that should defer automatic refresh so we never interrupt user flow.
    blockingOverlaySelector:
      '.slds-modal.slds-fade-in-open, ' +
      '[role="dialog"][aria-modal="true"], ' +
      '[role="alertdialog"], ' +
      '.uiModal.open, ' +
      '.slds-dropdown-trigger.slds-is-open, ' +
      '[role="menu"]',

    maxCardHeightPx: 450,
    minFill: 0.5,
    maxClimb: 15,
    minScanGapMs: 400,
    rescanMs: 2000,
    safetySweepMs: 25000,
    hiddenRescanMs: 5000,
    baselineSettleMs: 2500,
    emptyBaselineMs: 3500,
    sessionTtlMs: 10 * 60 * 1000,
    sessionRefreshMs: 3 * 60 * 1000,
    soundCooldownMs: 2500,
    refreshIdleGuardMs: 8000,
    refreshMinGapMs: 12000,
    refreshGraceMs: 8000,
    refreshRetryDelayMs: 12000,
    refreshMaxRetries: 3,
    pulsePeriodMs: 1500,
    pulseFrameIntervalMs: 42, // ~24fps breathing animation cap (saves GPU on 60–120Hz displays)
  };

  // Non-visual subtrees pruned in C++ via NodeFilter.FILTER_REJECT during TreeWalker scans.
  const SKIP_WALK_TAGS = new Set([
    'HEAD', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE',
    'SVG', 'svg', 'IFRAME', 'CANVAS', 'AUDIO', 'VIDEO', 'LINK', 'META', 'TITLE',
  ]);

  // -------------------------------------------------------------------- state
  let settings = CFG.mergeSettings(null);
  let localDebugOverride = false;
  try { localDebugOverride = !!localStorage.getItem('sfprioDebug'); } catch (_) { /* blocked */ }

  const isDebug = () => localDebugOverride || settings.debug;
  const log = (...a) => isDebug() && console.log('%c[sf-prio]', 'color:#f97316;font-weight:bold', ...a);

  // card element -> { key, cardId, target, isDark, keywordColor, origBg, origShadow, ... }
  const state = new WeakMap();
  const painted = new Set();
  const hoveredCards = new WeakSet();
  const hoverWired = new WeakSet();
  const observedRoots = new WeakSet();
  let observedStyleTargets = new WeakSet();
  const resolved = new WeakMap(); // token element -> card element
  const rejected = new WeakMap(); // token element -> domRevision when rejected
  const cardMetaCache = new WeakMap(); // card -> { cardId, keywordColor, domRev, kwSig }

  let compiledKeywords = [];
  let keywordsSig = '';

  // Incoming ticket tracking & pulse animation state
  let currentBoardKey = '';
  let baselineReady = false;
  let baselineTimer = null;
  let knownCardPriorities = new Map(); // cardId -> priorityKey
  let baselineDirty = false;
  let lastSessionSaveAt = 0;
  let lastSoundAt = 0;

  // card element -> { cardId, key, elapsedVisibleMs, durationMs, lastFrameAt, reducedMotion, dismiss }
  const activePulses = new Map();
  // cardId -> { elapsedVisibleMs, durationMs } (preserves pulse if SF replaces DOM node)
  const pendingPulseById = new Map();
  const pulsingTargets = new Set();
  const offscreenPulsingCards = new WeakSet();
  let pulseIntersectionObserver = null;
  let pulseRafId = null;
  let lastPulsePaintAt = 0;
  let reducedMotionTimer = null;

  let domRevision = 1;
  let dirty = true;
  let lastScan = 0;
  let lastFullScanAt = 0;
  let lastScannedUrl = '';
  let lastHiddenScan = 0;
  let scanTimer = null;
  let lastSignature = '';
  let lastBadgeSig = '';
  let lastKnownCounts = {};
  let lastBoardActive = false;
  let lastKanbanVisible = false;

  // Live soft auto-refresh & user-interaction guard state
  let lastUserInteractionAt = 0;
  let pointerDownCount = 0;
  let isDraggingCard = false;
  let dragResetTimer = null;
  let lastRefreshClickAt = 0;
  let lastRefreshStatus = 'idle';
  let lastRefreshReason = '';
  let refreshGraceUntil = 0;
  let deferredRefreshTimer = null;
  let deferredRetryCount = 0;
  let postRefreshScanTimers = [];

  // ------------------------------------------------------------------ helpers
  const hasBox = (r) => r.width > 0 && r.height > 0;

  const parentOf = (node) => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const p = node.parentNode;
    return p && p.nodeType === Node.DOCUMENT_FRAGMENT_NODE && p.host ? p.host : null;
  };

  const childrenOf = (el) => (el.shadowRoot ? [...el.shadowRoot.children, ...el.children] : [...el.children]);

  function closestAcrossShadow(el, selector, maxDepth = 20) {
    for (let a = el, d = 0; a && d < maxDepth; a = parentOf(a), d++) {
      if (a.nodeType === Node.ELEMENT_NODE && a.matches(selector)) return a;
    }
    return null;
  }

  function isOpaque(cssColor) {
    if (!cssColor || cssColor === 'transparent') return false;
    const rgb = CFG.parseRgb(cssColor);
    if (!rgb) return true; // non-rgb color syntax: assume opaque
    return rgb.a > 0;
  }

  function safeMatches(el, selector) {
    if (!selector) return false;
    try {
      return el.matches(selector);
    } catch (_) {
      return false;
    }
  }

  function getActiveTiers() {
    if (settings.customCardSelector) {
      return [settings.customCardSelector, ...SCAN_CONFIG.cardSelectorTiers];
    }
    return SCAN_CONFIG.cardSelectorTiers;
  }

  function getPageMode() {
    const p = location.pathname;
    if (SCAN_CONFIG.primaryPathRegex.test(p)) return 'primary';
    if (SCAN_CONFIG.secondaryPathRegex.test(p)) return 'secondary';
    return 'none';
  }

  // ------------------------------------------------------- DOM token walking
  function acceptWalkNode(node) {
    if (node.nodeType === Node.ELEMENT_NODE && SKIP_WALK_TAGS.has(node.tagName)) {
      return NodeFilter.FILTER_REJECT;
    }
    return NodeFilter.FILTER_ACCEPT;
  }

  function collect(root, tokens, shadowRoots) {
    if (!root) return;
    const walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      acceptWalkNode
    );
    for (let n = walker.currentNode; n; n = walker.nextNode()) {
      if (n.nodeType === Node.TEXT_NODE) {
        const v = n.nodeValue;
        if (!v) continue;
        const len = v.length;
        if (len < 2 || len > 64 || !n.parentElement) continue;
        // Fast zero-allocation prefilter: token must start with P/p/R/r after optional whitespace.
        let i = 0;
        while (i < len && v.charCodeAt(i) <= 32) i++;
        if (i >= len) continue;
        const c = v.charCodeAt(i);
        if (c !== 80 && c !== 112 && c !== 82 && c !== 114) continue;
        const m = CFG.TOKEN_REGEX.exec(v.trim());
        if (m) tokens.push({ el: n.parentElement, key: m[1].toUpperCase() });
      } else if (n.shadowRoot) {
        shadowRoots.push(n.shadowRoot);
        collect(n.shadowRoot, tokens, shadowRoots);
      }
    }
  }

  function countTokensPerAncestor(tokens) {
    const counts = new Map();
    for (const { el } of tokens) {
      for (let a = el, d = 0; a && d <= SCAN_CONFIG.maxClimb + 1; a = parentOf(a), d++) {
        counts.set(a, (counts.get(a) || 0) + 1);
      }
    }
    return counts;
  }

  const measureRange = document.createRange();
  function fill(el, r) {
    if (!hasBox(r)) return 1;
    measureRange.selectNodeContents(el);
    const c = measureRange.getBoundingClientRect();
    if (!hasBox(c)) return 1;
    return (Math.min(c.bottom, r.bottom) - Math.max(c.top, r.top)) / r.height;
  }

  function isColumnHeaderElement(el) {
    if (el.matches('[draggable="true"]')) return false;
    if (el.matches(SCAN_CONFIG.headerLikeSelector)) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/\b(?:column[-_]?header|kanban[-_]?header|pipeline[-_]?header|stage[-_]?header)\b/i.test(cls)) {
      return true;
    }
    return false;
  }

  function findCard(tokenEl, counts, pageMode) {
    if (closestAcrossShadow(tokenEl, SCAN_CONFIG.nonCardAncestorSelector)) {
      return { card: null, via: null, stop: 'non-card-ancestor' };
    }

    const tiers = getActiveTiers();
    const bestByTier = new Array(tiers.length).fill(null);
    let lastOk = null;
    let stop = 'max-climb';
    let a = parentOf(tokenEl);

    for (let d = 0; a && d < SCAN_CONFIG.maxClimb; d++, a = parentOf(a)) {
      if (a === document.body || a === document.documentElement) { stop = 'hit-body'; break; }
      if (a.matches(SCAN_CONFIG.nonCardAncestorSelector)) { stop = 'non-card-ancestor'; break; }
      if ((counts.get(a) || 0) > 1) { stop = 'multi-token'; break; }
      const r = a.getBoundingClientRect();
      if (!hasBox(r)) { stop = 'hidden'; break; }
      if (r.height > SCAN_CONFIG.maxCardHeightPx) { stop = 'too-tall'; break; }
      if (fill(a, r) < SCAN_CONFIG.minFill) { stop = 'sparse'; break; }
      if (isColumnHeaderElement(a)) continue;

      lastOk = a;
      for (let t = 0; t < tiers.length; t++) {
        if (safeMatches(a, tiers[t])) { bestByTier[t] = a; break; }
      }
    }

    // On secondary paths (e.g. Lightning Console /lightning/r/ split view or app pages),
    // only accept strong Kanban signals so record detail cards are never mis-tinted.
    if (pageMode === 'secondary') {
      const strongTierLimit = settings.customCardSelector ? 2 : 1; // custom selector or [draggable="true"]
      for (let t = 0; t < strongTierLimit && t < bestByTier.length; t++) {
        if (bestByTier[t]) return { card: bestByTier[t], via: `tier${t}`, stop };
      }
      const tier = bestByTier.findIndex(Boolean);
      if (tier !== -1 && closestAcrossShadow(bestByTier[tier], SCAN_CONFIG.kanbanContainerSelector)) {
        return { card: bestByTier[tier], via: `kanban-tier${tier}`, stop };
      }
      return { card: null, via: null, stop: 'secondary-non-kanban' };
    }

    const tier = bestByTier.findIndex(Boolean);
    if (tier !== -1) return { card: bestByTier[tier], via: `tier${tier}`, stop };
    if (lastOk && !closestAcrossShadow(lastOk, SCAN_CONFIG.nonCardAncestorSelector)) {
      return { card: lastOk, via: 'fallback', stop };
    }
    return { card: null, via: null, stop };
  }

  function cachedCard(tokenEl, counts) {
    const card = resolved.get(tokenEl);
    if (!card || !card.isConnected || counts.get(card) !== 1) return null;
    for (let a = parentOf(tokenEl), d = 0; a && d < SCAN_CONFIG.maxClimb; a = parentOf(a), d++) {
      if (a === card) return card;
    }
    return null;
  }

  // ------------------------------------------------- card metadata extraction
  const SF_ID_ATTR_RE = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
  const SF_HREF_ID_RE = /\/lightning\/r\/[^/]+\/([a-zA-Z0-9]{15,18})\b|\/([a-zA-Z0-9]{15,18})(?:\/view|\/|$|\?)/;

  function findHrefRecordId(root, depth = 0) {
    if (!root || depth > 4) return null;
    const links = root.querySelectorAll ? root.querySelectorAll('a[href]') : [];
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const m = SF_HREF_ID_RE.exec(href);
      if (m) return m[1] || m[2];
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let n = walker.currentNode; n; n = walker.nextNode()) {
      if (n.shadowRoot) {
        const found = findHrefRecordId(n.shadowRoot, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  function collectText(root, parts = []) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n = walker.currentNode; n; n = walker.nextNode()) {
      if (n.nodeType === Node.TEXT_NODE) {
        const t = n.nodeValue && n.nodeValue.trim();
        if (t) parts.push(t);
      } else if (n.shadowRoot) {
        collectText(n.shadowRoot, parts);
      }
    }
    return parts;
  }

  function extractCardId(card) {
    for (const attr of ['data-recordid', 'data-record-id', 'data-id', 'data-key']) {
      const v = card.getAttribute && card.getAttribute(attr);
      if (v && SF_ID_ATTR_RE.test(v)) return `sf:${v}`;
    }
    const hrefId = findHrefRecordId(card);
    if (hrefId) return `sf:${hrefId}`;

    // Fallback: stable normalized card text excluding priority token values
    const parts = collectText(card).filter((t) => !CFG.TOKEN_REGEX.test(t));
    const norm = parts.join('|').replace(/\s+/g, ' ').trim().slice(0, 140);
    return norm ? `txt:${norm}` : null;
  }

  function compileKeywords() {
    const enabled = (settings.keywords || []).filter((k) => k.enabled && k.word);
    compiledKeywords = enabled.map((kw) => {
      const escaped = kw.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return { re: new RegExp(`\\b${escaped}\\b`, 'i'), color: kw.color };
    });
    keywordsSig = enabled.map((kw) => `${kw.word}:${kw.color}`).join('|');
  }

  function matchKeywordColor(card) {
    if (compiledKeywords.length === 0) return null;
    const fullText = collectText(card).join(' ');
    for (const kw of compiledKeywords) {
      if (kw.re.test(fullText)) return kw.color;
    }
    return null;
  }

  function getCardMeta(card) {
    const cached = cardMetaCache.get(card);
    if (cached && cached.domRev === domRevision && cached.kwSig === keywordsSig) {
      return cached;
    }
    // Salesforce sf: record IDs on an existing DOM card are immutable; reuse without re-querying links.
    const cardId = (cached && cached.cardId && cached.cardId.startsWith('sf:'))
      ? cached.cardId
      : extractCardId(card);
    const keywordColor = compiledKeywords.length === 0
      ? null
      : (cached && cached.domRev === domRevision && cached.kwSig === keywordsSig
        ? cached.keywordColor
        : matchKeywordColor(card));
    const entry = { cardId, keywordColor, domRev: domRevision, kwSig: keywordsSig };
    cardMetaCache.set(card, entry);
    return entry;
  }

  // --------------------------------------------------------------- paint logic
  function findPaintTarget(card) {
    let el = card;
    let r0 = el.getBoundingClientRect();
    for (let i = 0; i < 4 && (!hasBox(r0) || getComputedStyle(el).display === 'inline'); i++) {
      const kids = childrenOf(el);
      const next = kids.find((k) => hasBox(k.getBoundingClientRect()));
      if (!next) break;
      el = next;
      r0 = el.getBoundingClientRect();
    }
    if (!hasBox(r0)) return card;
    let target = el;
    for (let i = 0; i < 8; i++) {
      const kids = childrenOf(el);
      let next = null;
      for (const k of kids) {
        const r = k.getBoundingClientRect();
        if (r.width >= r0.width * 0.9 && r.height >= r0.height * 0.85) { next = k; break; }
      }
      if (!next) break;
      el = next;
      if (isOpaque(getComputedStyle(el).backgroundColor)) target = el;
    }
    return target;
  }

  function snapshot(card, key, cardId, keywordColor) {
    const target = findPaintTarget(card);
    const cs = getComputedStyle(target);
    const origRgb = CFG.parseRgb(cs.backgroundColor);
    const isDark = Boolean(origRgb && origRgb.a > 0 && CFG.relativeLuminance(origRgb) < 0.35);

    return {
      key,
      cardId,
      target,
      isDark,
      keywordColor,
      origBg: cs.backgroundColor,
      origShadow: cs.boxShadow,
      inlineBg: target.style.getPropertyValue('background-color'),
      inlineBgPrio: target.style.getPropertyPriority('background-color'),
      inlineShadow: target.style.getPropertyValue('box-shadow'),
      inlineShadowPrio: target.style.getPropertyPriority('box-shadow'),
      inlineOpacity: card.style.getPropertyValue('opacity'),
      inlineOpacityPrio: card.style.getPropertyPriority('opacity'),
      inlineFilter: card.style.getPropertyValue('filter'),
      inlineFilterPrio: card.style.getPropertyPriority('filter'),
      inlineTransition: target.style.getPropertyValue('transition'),
      inlineTransitionPrio: target.style.getPropertyPriority('transition'),
      appliedSig: '',
    };
  }

  function buildStyles(s, opts = {}) {
    const color = settings.colors[s.key] || CFG.DEFAULT_SETTINGS.colors[s.key] || '#3b82f6';
    const base = isOpaque(s.origBg) ? s.origBg : 'transparent';

    let tint = typeof opts.tintOverride === 'number' ? opts.tintOverride : settings.tintPercent;
    if (settings.darkModeAuto && s.isDark && typeof opts.tintOverride !== 'number') {
      // Dark backgrounds absorb low tint percentages; lift slightly and cap bright yellow glare.
      const isYellowish = s.key === 'P3';
      tint = isYellowish ? Math.min(28, tint + 3) : Math.min(46, tint + 7);
    }
    if (opts.hovered && typeof opts.tintOverride !== 'number') {
      tint = Math.min(55, tint + 6);
    }

    const shadows = [];
    if (settings.accentWidthPx > 0) {
      shadows.push(`inset ${settings.accentWidthPx}px 0 0 0 ${color}`);
    }
    if (s.keywordColor) {
      shadows.push(`inset -4px 0 0 0 ${s.keywordColor}`);
    }
    if (opts.glowStrength && opts.glowStrength > 0.01) {
      const g = opts.glowStrength;
      const borderWidth = (1 + g * 1.5).toFixed(1);
      const borderPct = Math.round(35 + g * 65);
      const haloPx = Math.round(4 + g * 14);
      const haloPct = Math.round(15 + g * 45);
      shadows.push(`inset 0 0 0 ${borderWidth}px ${CFG.mixColor(color, borderPct, 'transparent', SUPPORTS_COLOR_MIX)}`);
      shadows.push(`0 0 ${haloPx}px ${CFG.mixColor(color, haloPct, 'transparent', SUPPORTS_COLOR_MIX)}`);
    }
    if (s.origShadow && s.origShadow !== 'none') {
      shadows.push(s.origShadow);
    }

    return {
      bg: CFG.mixColor(color, Math.round(tint), base, SUPPORTS_COLOR_MIX),
      shadow: shadows.length > 0 ? shadows.join(', ') : 'none',
    };
  }

  function wireHover(card) {
    if (hoverWired.has(card)) return;
    hoverWired.add(card);
    card.addEventListener('mouseenter', () => {
      hoveredCards.add(card);
      const s = state.get(card);
      if (s && !activePulses.has(card)) {
        const styled = buildStyles(s, { hovered: true });
        s.target.style.setProperty('background-color', styled.bg, 'important');
        targetStyleMo.takeRecords();
      }
    }, { passive: true });
    card.addEventListener('mouseleave', () => {
      hoveredCards.delete(card);
      const s = state.get(card);
      if (s && !activePulses.has(card)) {
        const styled = buildStyles(s, { hovered: false });
        s.target.style.setProperty('background-color', styled.bg, 'important');
        targetStyleMo.takeRecords();
      }
    }, { passive: true });
  }

  function applyFocusState(card, s) {
    const focus = settings.focusPriorities || [];
    const dimmed = focus.length > 0 && !focus.includes(s.key) && !activePulses.has(card);
    if (dimmed) {
      card.style.setProperty('opacity', '0.32', 'important');
      card.style.setProperty('filter', 'saturate(0.35)', 'important');
      card.dataset.sfprioDimmed = '1';
    } else if (card.dataset.sfprioDimmed) {
      const restore = (prop, val, prio) => (val ? card.style.setProperty(prop, val, prio) : card.style.removeProperty(prop));
      restore('opacity', s.inlineOpacity, s.inlineOpacityPrio);
      restore('filter', s.inlineFilter, s.inlineFilterPrio);
      delete card.dataset.sfprioDimmed;
    }
  }

  function styleSignature(key, keywordColor) {
    const color = settings.colors[key] || '';
    return `${key}|${color}|${settings.tintPercent}|${settings.accentWidthPx}|${settings.darkModeAuto ? 1 : 0}|${keywordColor || ''}|${isDebug() ? 1 : 0}`;
  }

  function apply(card, s) {
    wireHover(card);
    if (!activePulses.has(card)) {
      const styled = buildStyles(s, { hovered: hoveredCards.has(card) });
      s.target.style.setProperty('background-color', styled.bg, 'important');
      s.target.style.setProperty('box-shadow', styled.shadow, 'important');
    }
    if (isDebug()) {
      card.style.setProperty('outline', '2px dashed #d946ef', 'important');
    } else {
      card.style.removeProperty('outline');
    }
    s.appliedSig = styleSignature(s.key, s.keywordColor);
    card.dataset.sfprio = s.key;
    state.set(card, s);
    painted.add(card);
    observePaintTarget(s.target);
    applyFocusState(card, s);
  }

  const stillApplied = (s) =>
    s.target.style.getPropertyPriority('background-color') === 'important' &&
    Boolean(s.target.style.getPropertyValue('background-color'));

  function unpaint(card, preservePendingPulse = false) {
    stopPulse(card, false, !preservePendingPulse);
    const s = state.get(card);
    if (s) {
      const restoreTarget = (prop, val, prio) =>
        (val ? s.target.style.setProperty(prop, val, prio) : s.target.style.removeProperty(prop));
      const restoreCard = (prop, val, prio) =>
        (val ? card.style.setProperty(prop, val, prio) : card.style.removeProperty(prop));

      restoreTarget('background-color', s.inlineBg, s.inlineBgPrio);
      restoreTarget('box-shadow', s.inlineShadow, s.inlineShadowPrio);
      restoreTarget('transition', s.inlineTransition, s.inlineTransitionPrio);
      if (card.dataset.sfprioDimmed) {
        restoreCard('opacity', s.inlineOpacity, s.inlineOpacityPrio);
        restoreCard('filter', s.inlineFilter, s.inlineFilterPrio);
        delete card.dataset.sfprioDimmed;
      }
    }
    card.style.removeProperty('outline');
    delete card.dataset.sfprio;
    delete card.dataset.sfprioAlert;
    state.delete(card);
    painted.delete(card);
  }

  function unpaintAll() {
    const hadPainted = painted.size > 0;
    for (const card of [...painted]) unpaint(card);
    pendingPulseById.clear();
    if (hadPainted) rebuildTargetStyleObserver();
  }

  // ----------------------------------------- incoming alerts & pulse animation
  function sessionKeyFor(boardKey) {
    return `sfprio_known_${boardKey}`;
  }

  function loadSessionBaseline(boardKey) {
    try {
      const raw = sessionStorage.getItem(sessionKeyFor(boardKey));
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.ts !== 'number' || Date.now() - parsed.ts > SCAN_CONFIG.sessionTtlMs) {
        return null;
      }
      if (!Array.isArray(parsed.entries) || parsed.entries.length === 0) return null;
      return new Map(parsed.entries);
    } catch (_) {
      return null;
    }
  }

  function saveSessionBaseline(boardKey, map) {
    try {
      if (!boardKey || map.size === 0) return;
      const entries = [...map.entries()].slice(-400);
      sessionStorage.setItem(sessionKeyFor(boardKey), JSON.stringify({ ts: Date.now(), entries }));
      baselineDirty = false;
      lastSessionSaveAt = Date.now();
    } catch (_) {
      // sessionStorage full or blocked
    }
  }

  function resetBoardBaseline(boardKey) {
    currentBoardKey = boardKey;
    baselineDirty = false;
    lastSessionSaveAt = 0;
    deferredRetryCount = 0;
    lastRefreshStatus = 'idle';
    lastRefreshReason = '';
    clearDeferredRefreshTimer();
    clearPostRefreshScanTimers();
    if (baselineTimer) {
      clearTimeout(baselineTimer);
      baselineTimer = null;
    }
    dismissAllPulses();

    const restored = loadSessionBaseline(boardKey);
    if (restored) {
      knownCardPriorities = restored;
      baselineReady = true;
      log('restored session baseline', restored.size, 'cards for', boardKey);
      return;
    }

    knownCardPriorities = new Map();
    baselineReady = false;
    // Even if the board starts empty, arm monitoring after emptyBaselineMs so the first arriving P1 alerts.
    baselineTimer = setTimeout(() => {
      baselineTimer = null;
      baselineReady = true;
      log('baseline armed (empty/idle settle)', knownCardPriorities.size, 'cards');
    }, SCAN_CONFIG.emptyBaselineMs);
  }

  function markCardsSeenDuringBaseline() {
    if (baselineReady) return;
    // Once first cards appear, settle after baselineSettleMs so progressive column loading doesn't false-alarm.
    if (baselineTimer) clearTimeout(baselineTimer);
    baselineTimer = setTimeout(() => {
      baselineTimer = null;
      baselineReady = true;
      saveSessionBaseline(currentBoardKey, knownCardPriorities);
      log('baseline armed', knownCardPriorities.size, 'cards');
    }, SCAN_CONFIG.baselineSettleMs);
  }

  function playAlertSound(priority) {
    if (!settings.alerts.soundEnabled) return;
    const now = Date.now();
    if (now - lastSoundAt < SCAN_CONFIG.soundCooldownMs) return;
    lastSoundAt = now;

    const payload = {
      type: 'SFPRIO_ALERT_SOUND',
      sound: settings.alerts.sound,
      volume: settings.alerts.volume,
      priority,
    };

    const playFallback = () => {
      if (AUDIO) AUDIO.playAlertSound(payload.sound, payload.volume, payload.priority);
    };

    if (!EXT || !EXT.runtime || typeof EXT.runtime.sendMessage !== 'function') {
      playFallback();
      return;
    }

    try {
      if (typeof globalThis.browser !== 'undefined' && EXT === globalThis.browser) {
        Promise.resolve(EXT.runtime.sendMessage(payload))
          .then((res) => { if (!res || !res.played) playFallback(); })
          .catch(playFallback);
      } else {
        EXT.runtime.sendMessage(payload, (res) => {
          if (EXT.runtime.lastError || !res || !res.played) playFallback();
        });
      }
    } catch (_) {
      playFallback();
    }
  }

  function prefersReducedMotion() {
    return typeof globalThis.matchMedia === 'function' &&
      globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function ensurePulseIntersectionObserver() {
    if (pulseIntersectionObserver || typeof IntersectionObserver === 'undefined') return;
    pulseIntersectionObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          offscreenPulsingCards.delete(entry.target);
        } else {
          offscreenPulsingCards.add(entry.target);
        }
      }
    }, { threshold: 0 });
  }

  function ensureReducedMotionTimer() {
    if (reducedMotionTimer !== null) return;
    reducedMotionTimer = setInterval(() => {
      if (document.hidden) return;
      const finished = [];
      let hasReduced = false;
      for (const [card, entry] of activePulses.entries()) {
        if (!entry.reducedMotion) continue;
        hasReduced = true;
        entry.elapsedVisibleMs += 1000;
        if (entry.cardId) {
          pendingPulseById.set(entry.cardId, {
            elapsedVisibleMs: entry.elapsedVisibleMs,
            durationMs: entry.durationMs,
          });
        }
        if (entry.durationMs > 0 && entry.elapsedVisibleMs >= entry.durationMs) {
          finished.push(card);
        }
      }
      for (const card of finished) stopPulse(card, true);
      if (finished.length > 0) reportCounts(lastKnownCounts, lastBoardActive, true);
      if (!hasReduced && reducedMotionTimer !== null) {
        clearInterval(reducedMotionTimer);
        reducedMotionTimer = null;
      }
    }, 1000);
  }

  function startPulse(card, overrideDurationSec, existingElapsedMs = 0) {
    const s = state.get(card);
    if (!s || !s.target || !s.target.isConnected) return;

    if (activePulses.has(card)) return;

    const sec = typeof overrideDurationSec === 'number'
      ? overrideDurationSec
      : settings.alerts.pulseDurationSec;
    const durationMs = sec > 0 ? sec * 1000 : 0; // 0 = until clicked
    const reduced = prefersReducedMotion();

    const dismiss = () => {
      stopPulse(card, true);
      reportCounts(lastKnownCounts, lastBoardActive, true);
    };
    card.addEventListener('click', dismiss, { capture: true, once: true });

    activePulses.set(card, {
      cardId: s.cardId,
      key: s.key,
      elapsedVisibleMs: existingElapsedMs,
      durationMs,
      lastFrameAt: null,
      reducedMotion: reduced,
      dismiss,
    });
    if (s.cardId) {
      pendingPulseById.set(s.cardId, { elapsedVisibleMs: existingElapsedMs, durationMs });
    }
    pulsingTargets.add(s.target);
    card.dataset.sfprioAlert = '1';
    applyFocusState(card, s); // ensure pulsing alert card is never dimmed

    if (reduced) {
      // Static high-visibility highlight ring without continuous animation frames.
      const staticTint = Math.min(48, settings.tintPercent + 16);
      const styled = buildStyles(s, { tintOverride: staticTint, glowStrength: 0.85 });
      s.target.style.setProperty('background-color', styled.bg, 'important');
      s.target.style.setProperty('box-shadow', styled.shadow, 'important');
      targetStyleMo.takeRecords();
      if (durationMs > 0) ensureReducedMotionTimer();
      return;
    }

    ensurePulseIntersectionObserver();
    if (pulseIntersectionObserver) pulseIntersectionObserver.observe(card);
    ensurePulseLoop();
  }

  function stopPulse(card, restoreSteadyStyle = true, clearPending = true) {
    const entry = activePulses.get(card);
    if (!entry) return;

    card.removeEventListener('click', entry.dismiss, { capture: true });
    if (pulseIntersectionObserver) pulseIntersectionObserver.unobserve(card);
    offscreenPulsingCards.delete(card);
    activePulses.delete(card);
    if (clearPending && entry.cardId) pendingPulseById.delete(entry.cardId);
    delete card.dataset.sfprioAlert;

    const s = state.get(card);
    if (s && s.target) {
      pulsingTargets.delete(s.target);
      if (restoreSteadyStyle && s.target.isConnected) {
        const styled = buildStyles(s, { hovered: hoveredCards.has(card) });
        s.target.style.setProperty('background-color', styled.bg, 'important');
        s.target.style.setProperty('box-shadow', styled.shadow, 'important');
        applyFocusState(card, s);
        targetStyleMo.takeRecords();
      }
    }

    if (activePulses.size === 0) {
      if (pulseRafId !== null) {
        cancelAnimationFrame(pulseRafId);
        pulseRafId = null;
      }
      if (reducedMotionTimer !== null) {
        clearInterval(reducedMotionTimer);
        reducedMotionTimer = null;
      }
    }
  }

  function dismissAllPulses() {
    pendingPulseById.clear();
    for (const card of [...activePulses.keys()]) {
      stopPulse(card, true);
    }
    reportCounts(lastKnownCounts, lastBoardActive, true);
  }

  function ensurePulseLoop() {
    if (pulseRafId !== null || activePulses.size === 0 || document.hidden) return;
    let hasAnimated = false;
    for (const entry of activePulses.values()) {
      if (!entry.reducedMotion) { hasAnimated = true; break; }
    }
    if (!hasAnimated) return;
    lastPulsePaintAt = 0;
    pulseRafId = requestAnimationFrame(stepPulses);
  }

  function stepPulses(now) {
    pulseRafId = null;
    if (activePulses.size === 0 || document.hidden) {
      for (const entry of activePulses.values()) entry.lastFrameAt = null;
      return;
    }

    const shouldPaint = (now - lastPulsePaintAt) >= SCAN_CONFIG.pulseFrameIntervalMs;
    if (shouldPaint) lastPulsePaintAt = now;

    const finished = [];
    const baseTint = settings.tintPercent;
    const minTint = Math.max(4, Math.round(baseTint * 0.25));
    const maxTint = Math.min(62, Math.max(baseTint + 32, 48));
    let hasAnimated = false;

    for (const [card, entry] of activePulses.entries()) {
      if (entry.reducedMotion) continue;
      const s = state.get(card);
      if (!s || !card.isConnected || !s.target.isConnected) {
        activePulses.delete(card);
        if (pulseIntersectionObserver) pulseIntersectionObserver.unobserve(card);
        offscreenPulsingCards.delete(card);
        if (s && s.target) pulsingTargets.delete(s.target);
        continue;
      }

      hasAnimated = true;
      if (entry.lastFrameAt !== null) {
        const dt = Math.min(120, Math.max(0, now - entry.lastFrameAt));
        entry.elapsedVisibleMs += dt;
      }
      entry.lastFrameAt = now;

      if (entry.cardId) {
        pendingPulseById.set(entry.cardId, {
          elapsedVisibleMs: entry.elapsedVisibleMs,
          durationMs: entry.durationMs,
        });
      }

      if (entry.durationMs > 0 && entry.elapsedVisibleMs >= entry.durationMs) {
        finished.push(card);
        continue;
      }

      // Cap repaints to ~24fps and skip cards currently scrolled out of the viewport.
      if (!shouldPaint || offscreenPulsingCards.has(card)) continue;

      const phase = (entry.elapsedVisibleMs / SCAN_CONFIG.pulsePeriodMs) * Math.PI * 2;
      const wave = 0.5 - 0.5 * Math.cos(phase);
      const tintNow = minTint + (maxTint - minTint) * wave;

      const styled = buildStyles(s, { tintOverride: tintNow, glowStrength: wave });
      s.target.style.setProperty('background-color', styled.bg, 'important');
      s.target.style.setProperty('box-shadow', styled.shadow, 'important');
    }

    if (shouldPaint) targetStyleMo.takeRecords();

    for (const card of finished) {
      stopPulse(card, true);
    }
    if (finished.length > 0) {
      reportCounts(lastKnownCounts, lastBoardActive, true);
    }

    if (hasAnimated && activePulses.size > 0 && !document.hidden) {
      pulseRafId = requestAnimationFrame(stepPulses);
    }
  }

  // ------------------------------------------------ live soft auto-refresh
  const REFRESH_LABEL_RE = /^refresh(?:\s+(?:list|view|board|kanban|records|items))?$/i;

  function forEachDomRoot(visitor, startRoot = document.body || document.documentElement) {
    if (!startRoot) return;
    const queue = [startRoot];
    for (let i = 0; i < queue.length; i++) {
      const curr = queue[i];
      if (visitor(curr) === false) return;
      const walker = document.createTreeWalker(curr, NodeFilter.SHOW_ELEMENT, acceptWalkNode);
      for (let n = walker.currentNode; n; n = walker.nextNode()) {
        if (n.shadowRoot) queue.push(n.shadowRoot);
      }
    }
  }

  function getDeepActiveElement(root = document) {
    let el = root && root.activeElement;
    let depth = 0;
    while (el && el.shadowRoot && el.shadowRoot.activeElement && depth < 12) {
      el = el.shadowRoot.activeElement;
      depth++;
    }
    return el || null;
  }

  function isTypingInField() {
    const el = getDeepActiveElement();
    if (!el) return false;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable) return true;
    const role = el.getAttribute && el.getAttribute('role');
    return role === 'textbox' || role === 'searchbox' || role === 'combobox';
  }

  function hasVisibleBlockingOverlay() {
    let blocked = false;
    forEachDomRoot((root) => {
      if (!root.querySelectorAll) return;
      const nodes = root.querySelectorAll(SCAN_CONFIG.blockingOverlaySelector);
      for (const el of nodes) {
        if (
          el.getAttribute &&
          el.getAttribute('role') === 'menu' &&
          closestAcrossShadow(el, 'header.slds-global-header, .oneGlobalHeader, nav[role="navigation"]', 10)
        ) {
          continue;
        }
        const r = el.getBoundingClientRect();
        if (hasBox(r) && getComputedStyle(el).visibility !== 'hidden') {
          blocked = true;
          return false;
        }
      }
    });
    return blocked;
  }

  function findVisibleKanbanContainer(knownRoots = null) {
    const selector =
      `${SCAN_CONFIG.kanbanContainerSelector}, force-kanban, force-list-view-manager-kanban, lst-kanban, [data-component-id*="kanban" i]`;
    let found = null;
    const inspectRoot = (root) => {
      if (!root || !root.querySelectorAll) return;
      const nodes = root.querySelectorAll(selector);
      for (const el of nodes) {
        if (closestAcrossShadow(el, 'button, [role="button"], [role="menu"], [role="listbox"]', 6)) continue;
        const r = el.getBoundingClientRect();
        if (r.width >= 240 && r.height >= 120 && getComputedStyle(el).visibility !== 'hidden') {
          found = el;
          return false;
        }
      }
    };

    if (Array.isArray(knownRoots)) {
      for (const root of knownRoots) {
        if (inspectRoot(root) === false) break;
      }
      return found;
    }

    forEachDomRoot(inspectRoot);
    return found;
  }

  function getKanbanBounds() {
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    let any = false;

    for (const card of painted) {
      if (!card.isConnected) continue;
      const r = card.getBoundingClientRect();
      if (!hasBox(r)) continue;
      if (r.left < left) left = r.left;
      if (r.top < top) top = r.top;
      if (r.right > right) right = r.right;
      if (r.bottom > bottom) bottom = r.bottom;
      any = true;
    }
    if (any) return { left, top, right, bottom };

    const container = findVisibleKanbanContainer();
    if (!container) return null;
    const r = container.getBoundingClientRect();
    return hasBox(r) ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
  }

  function findKanbanRefreshButton(pageMode) {
    const boardBounds = getKanbanBounds();
    let bestBtn = null;
    let bestScore = -1;

    forEachDomRoot((root) => {
      if (!root.querySelectorAll) return;
      const buttons = root.querySelectorAll('button, [role="button"]');
      for (const el of buttons) {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        const r = el.getBoundingClientRect();
        if (!hasBox(r) || getComputedStyle(el).visibility === 'hidden') continue;
        if (closestAcrossShadow(el, SCAN_CONFIG.refreshExcludeAncestorSelector, 25)) continue;

        const host = el.getRootNode && el.getRootNode().host ? el.getRootNode().host : null;
        const name = (el.getAttribute('name') || '').trim();
        const title = (el.getAttribute('title') || '').trim();
        const aria = (el.getAttribute('aria-label') || '').trim();
        const hostName = host && host.getAttribute ? (host.getAttribute('name') || '').trim() : '';
        const hostTitle = host && host.getAttribute ? (host.getAttribute('title') || '').trim() : '';
        const hostAria = host && host.getAttribute
          ? (host.getAttribute('alternative-text') || host.getAttribute('aria-label') || '').trim()
          : '';
        const hostIcon = host && host.getAttribute ? (host.getAttribute('icon-name') || '').trim() : '';

        const isNameMatch = name === 'refreshButton' || hostName === 'refreshButton';
        const isIconMatch = /(?:^|:)refresh$/i.test(hostIcon);
        let isLabelMatch =
          REFRESH_LABEL_RE.test(title) ||
          REFRESH_LABEL_RE.test(aria) ||
          REFRESH_LABEL_RE.test(hostTitle) ||
          REFRESH_LABEL_RE.test(hostAria);

        if (!isNameMatch && !isLabelMatch && !isIconMatch) {
          const text = (el.textContent || '').trim();
          if (text.length > 0 && text.length < 40 && REFRESH_LABEL_RE.test(text)) {
            isLabelMatch = true;
          } else {
            continue;
          }
        }

        const inListHeader = Boolean(closestAcrossShadow(el, SCAN_CONFIG.refreshHeaderAncestorSelector, 25));

        // On secondary pages (e.g. Split View), require a strong list-view/kanban header signal
        // so we never accidentally click a related-list or record refresh button.
        if (pageMode === 'secondary' && !isNameMatch && !inListHeader) continue;

        let score = 0;
        if (isNameMatch) score += 100;
        if (inListHeader) score += 60;
        if (isIconMatch) score += 25;
        if (isLabelMatch) score += 20;

        if (
          boardBounds &&
          r.top >= 0 &&
          r.bottom <= boardBounds.top + 120 &&
          r.right >= boardBounds.left - 60 &&
          r.left <= boardBounds.right + 60
        ) {
          score += 35;
        }

        if (score >= 60 && score > bestScore) {
          bestScore = score;
          bestBtn = el;
        }
      }
    });

    return bestBtn;
  }

  function clearDeferredRefreshTimer() {
    if (deferredRefreshTimer !== null) {
      clearTimeout(deferredRefreshTimer);
      deferredRefreshTimer = null;
    }
  }

  function clearPostRefreshScanTimers() {
    for (const id of postRefreshScanTimers) clearTimeout(id);
    postRefreshScanTimers = [];
  }

  function schedulePostRefreshScans() {
    clearPostRefreshScanTimers();
    for (const delay of [1500, 3800]) {
      const id = setTimeout(() => {
        postRefreshScanTimers = postRefreshScanTimers.filter((t) => t !== id);
        if (!settings.enabled) return;
        dirty = true;
        scan();
      }, delay);
      postRefreshScanTimers.push(id);
    }
  }

  function triggerSoftRefresh({ manual = false } = {}) {
    if (!settings.enabled) {
      return { ok: false, reason: 'disabled' };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      lastRefreshStatus = 'offline';
      lastRefreshReason = 'offline';
      return { ok: false, reason: 'offline' };
    }

    const pageMode = getPageMode();
    if (pageMode === 'none') {
      return { ok: false, reason: 'not-kanban' };
    }

    const kanbanVisible = painted.size > 0 || Boolean(findVisibleKanbanContainer());
    lastKanbanVisible = kanbanVisible;
    if (!kanbanVisible) {
      lastRefreshStatus = 'not-kanban';
      lastRefreshReason = 'not-kanban';
      return { ok: false, reason: 'not-kanban' };
    }

    if (!manual) {
      if (Date.now() - lastRefreshClickAt < SCAN_CONFIG.refreshMinGapMs) {
        return { ok: false, reason: 'too-soon' };
      }

      let deferReason = '';
      if (isDraggingCard || pointerDownCount > 0) {
        deferReason = 'dragging';
      } else if (isTypingInField()) {
        deferReason = 'typing';
      } else if (hasVisibleBlockingOverlay()) {
        deferReason = 'modal-open';
      } else if (!document.hidden && lastUserInteractionAt > 0 && (Date.now() - lastUserInteractionAt) < SCAN_CONFIG.refreshIdleGuardMs) {
        deferReason = 'user-active';
      }

      if (deferReason) {
        lastRefreshStatus = 'deferred';
        lastRefreshReason = deferReason;
        log('auto-refresh deferred:', deferReason);

        if (!document.hidden && deferredRetryCount < SCAN_CONFIG.refreshMaxRetries && !deferredRefreshTimer) {
          deferredRetryCount++;
          deferredRefreshTimer = setTimeout(() => {
            deferredRefreshTimer = null;
            if (!settings.enabled || !settings.alerts.enabled || !settings.alerts.autoRefreshEnabled) return;
            triggerSoftRefresh({ manual: false });
          }, SCAN_CONFIG.refreshRetryDelayMs);
        }
        reportCounts(lastKnownCounts, lastBoardActive, true);
        return { ok: false, deferred: true, reason: deferReason };
      }
    }

    const btn = findKanbanRefreshButton(pageMode);
    if (!btn) {
      lastRefreshStatus = 'no-button';
      lastRefreshReason = 'no-button';
      log('auto-refresh: Kanban Refresh button not found');
      reportCounts(lastKnownCounts, lastBoardActive, true);
      return { ok: false, reason: 'no-button' };
    }

    const prevActive = document.activeElement;
    btn.click();
    if (!manual && prevActive === document.body && document.activeElement === btn && typeof btn.blur === 'function') {
      try { btn.blur(); } catch (_) { /* ignore */ }
    }

    deferredRetryCount = 0;
    clearDeferredRefreshTimer();
    lastRefreshClickAt = Date.now();
    lastRefreshStatus = 'ok';
    lastRefreshReason = '';
    refreshGraceUntil = performance.now() + SCAN_CONFIG.refreshGraceMs;
    lastHiddenScan = 0; // Lift background scan throttle briefly so newly arrived cards alert immediately
    schedulePostRefreshScans();
    reportCounts(lastKnownCounts, lastBoardActive, true);
    log(manual ? 'manual soft-refresh clicked' : 'auto-refresh clicked', btn);
    return { ok: true, refreshedAt: lastRefreshClickAt };
  }

  function extractCardSummary(card) {
    const parts = collectText(card)
      .filter((t) => !CFG.TOKEN_REGEX.test(t))
      .map((t) => t.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const unique = [];
    const seenText = new Set();
    for (const p of parts) {
      const k = p.toLowerCase();
      if (seenText.has(k)) continue;
      seenText.add(k);
      unique.push(p);
      if (unique.length >= 3) break;
    }
    return unique.join(' · ').slice(0, 120);
  }

  function sendDesktopNotification(alertItems) {
    if (!settings.alerts.desktopNotification) return;
    if (!EXT || !EXT.runtime || typeof EXT.runtime.sendMessage !== 'function') return;

    const payload = {
      type: 'SFPRIO_DESKTOP_NOTIFY',
      items: alertItems.map((a) => ({
        key: a.key,
        escalated: Boolean(a.escalated),
        summary: extractCardSummary(a.card),
      })),
    };

    try {
      if (typeof globalThis.browser !== 'undefined' && EXT === globalThis.browser) {
        Promise.resolve(EXT.runtime.sendMessage(payload)).catch(() => {});
      } else {
        EXT.runtime.sendMessage(payload, () => { void EXT.runtime.lastError; });
      }
    } catch (_) {
      // Extension context invalidated on reload
    }
  }

  // ------------------------------------------------------- badge / state sync
  function reportCounts(counts, boardActive, force = false) {
    lastKnownCounts = counts;
    lastBoardActive = boardActive;
    const pageMode = getPageMode();
    const sig =
      `${settings.enabled ? 1 : 0}|${boardActive ? 1 : 0}|${lastKanbanVisible ? 1 : 0}|` +
      `${pageMode}|${activePulses.size}|${lastRefreshClickAt}|${lastRefreshStatus}|${JSON.stringify(counts)}`;
    if (!force && sig === lastBadgeSig) return;
    lastBadgeSig = sig;

    if (!EXT || !EXT.runtime || typeof EXT.runtime.sendMessage !== 'function') return;

    const msg = {
      type: 'SFPRIO_COUNTS',
      counts,
      enabled: settings.enabled,
      activePulses: activePulses.size,
      boardActive,
      kanbanVisible: lastKanbanVisible,
      pageMode,
      lastRefreshAt: lastRefreshClickAt,
      lastRefreshStatus,
      lastRefreshReason,
    };

    try {
      if (typeof globalThis.browser !== 'undefined' && EXT === globalThis.browser) {
        Promise.resolve(EXT.runtime.sendMessage(msg)).catch(() => {});
      } else {
        EXT.runtime.sendMessage(msg, () => { void EXT.runtime.lastError; });
      }
    } catch (_) {
      // Extension context invalidated on reload
    }
  }

  // --------------------------------------------------------------------- scan
  function schedule(delayOverride) {
    if (scanTimer) return;
    const minGap = typeof delayOverride === 'number' ? delayOverride : SCAN_CONFIG.minScanGapMs;
    const wait = Math.max(120, minGap - (performance.now() - lastScan));
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, wait);
  }

  function scan() {
    if (document.hidden) {
      // Skip hidden-tab scans completely unless incoming alerts are actively monitoring.
      if (!settings.enabled || !settings.alerts.enabled) return;
      const now = performance.now();
      const hiddenGap = now < refreshGraceUntil ? SCAN_CONFIG.minScanGapMs : SCAN_CONFIG.hiddenRescanMs;
      if (now - lastHiddenScan < hiddenGap) return;
      lastHiddenScan = now;
    }

    const now = performance.now();
    lastScan = now;
    lastFullScanAt = now;
    dirty = false;

    if (!settings.enabled) {
      lastKanbanVisible = false;
      unpaintAll();
      reportCounts({}, false);
      return;
    }

    const pageMode = getPageMode();
    const boardKey = `${location.pathname}${location.search}`;
    lastScannedUrl = boardKey;

    if (pageMode === 'none') {
      lastKanbanVisible = false;
      unpaintAll();
      reportCounts({}, false);
      return;
    }

    if (!currentBoardKey || (pageMode === 'primary' && boardKey !== currentBoardKey)) {
      resetBoardBaseline(boardKey);
    }

    // 1. Collect priority tokens across light DOM (body only) & open shadow roots.
    const tokens = [];
    const shadowRoots = [];
    collect(document.body || document.documentElement, tokens, shadowRoots);
    for (const sr of shadowRoots) observe(sr);

    const countsByAncestor = countTokensPerAncestor(tokens);

    // 2. Resolve cards & plan work (pure reads / cache checks).
    const seen = new Set();
    const seenCardsMeta = [];
    const work = [];
    const rejects = [];
    const priorityCounts = {};

    for (const t of tokens) {
      let card = cachedCard(t.el, countsByAncestor);
      let via = 'cache';
      if (!card) {
        if (rejected.get(t.el) === domRevision) continue;
        const res = findCard(t.el, countsByAncestor, pageMode);
        if (!res.card) {
          rejected.set(t.el, domRevision);
          rejects.push({ token: t.key, el: t.el, stop: res.stop });
          continue;
        }
        ({ card, via } = res);
        resolved.set(t.el, card);
      }

      if (seen.has(card)) continue;
      seen.add(card);

      priorityCounts[t.key] = (priorityCounts[t.key] || 0) + 1;
      const { cardId, keywordColor } = getCardMeta(card);
      seenCardsMeta.push({ card, key: t.key, cardId });

      const prev = state.get(card);
      const expectedSig = styleSignature(t.key, keywordColor);
      if (
        prev &&
        prev.appliedSig === expectedSig &&
        prev.target.isConnected &&
        stillApplied(prev)
      ) {
        prev.cardId = cardId;
        applyFocusState(card, prev);
        continue;
      }

      work.push({ card, key: t.key, cardId, keywordColor, via, prev });
    }

    // 3. Batched unpaint writes for cards needing re-measurement (prevents layout thrash).
    let unpaintedAny = false;
    for (const w of work) {
      if (w.prev) {
        if (w.prev.target.isConnected && stillApplied(w.prev)) {
          unpaint(w.card, true);
          unpaintedAny = true;
        } else {
          stopPulse(w.card, false, false);
          state.delete(w.card);
          painted.delete(w.card);
          unpaintedAny = true;
        }
      }
    }

    // 4. Batched DOM measurement reads.
    const snaps = work.map((w) => snapshot(w.card, w.key, w.cardId, w.keywordColor));

    // 5. Batched DOM style writes.
    work.forEach((w, i) => apply(w.card, Object.assign(snaps[i], { via: w.via })));

    // Clean up cards that disappeared from the board (keep pending pulse briefly in case SF remounts).
    for (const card of [...painted]) {
      if (!seen.has(card)) {
        unpaint(card, true);
        unpaintedAny = true;
      }
    }
    if (unpaintedAny) rebuildTargetStyleObserver();

    // Discard style mutation records generated by our own inline style writes.
    targetStyleMo.takeRecords();

    // 6. Incoming ticket monitoring (new P1/P2 arrivals & escalations).
    if (seenCardsMeta.length > 0) {
      if (!baselineReady) {
        for (const item of seenCardsMeta) {
          if (item.cardId && knownCardPriorities.get(item.cardId) !== item.key) {
            knownCardPriorities.set(item.cardId, item.key);
            baselineDirty = true;
          }
        }
        markCardsSeenDuringBaseline();
      } else {
        const newlyAlerted = [];
        for (const item of seenCardsMeta) {
          if (!item.cardId) continue;

          // Re-attach pulse if Salesforce re-rendered a currently pulsing card element
          if (pendingPulseById.has(item.cardId) && !activePulses.has(item.card) && settings.alerts.pulseEnabled) {
            const p = pendingPulseById.get(item.cardId);
            const durSec = p.durationMs > 0 ? p.durationMs / 1000 : 0;
            startPulse(item.card, durSec, p.elapsedVisibleMs);
          }

          if (
            settings.alerts.enabled &&
            CFG.shouldAlertCard(item.cardId, item.key, knownCardPriorities, settings.alerts.priorities)
          ) {
            newlyAlerted.push({
              ...item,
              escalated: knownCardPriorities.has(item.cardId),
            });
          }
          if (knownCardPriorities.get(item.cardId) !== item.key) {
            knownCardPriorities.set(item.cardId, item.key);
            baselineDirty = true;
          }
        }

        if (baselineDirty || (Date.now() - lastSessionSaveAt >= SCAN_CONFIG.sessionRefreshMs)) {
          saveSessionBaseline(currentBoardKey, knownCardPriorities);
        }

        if (newlyAlerted.length > 0) {
          log('incoming/escalated alert cards:', newlyAlerted.map((a) => `${a.key}(${a.cardId})`));
          newlyAlerted.sort((a, b) => (CFG.PRIORITY_RANK[a.key] || 99) - (CFG.PRIORITY_RANK[b.key] || 99));
          playAlertSound(newlyAlerted[0].key);
          sendDesktopNotification(newlyAlerted);

          if (settings.alerts.pulseEnabled) {
            for (const item of newlyAlerted) {
              startPulse(item.card);
            }
          }
        }
      }
    }

    const rootNode = document.body || document.documentElement;
    lastKanbanVisible = seen.size > 0 || Boolean(findVisibleKanbanContainer([rootNode, ...shadowRoots]));
    reportCounts(priorityCounts, lastKanbanVisible || pageMode === 'primary');

    if (isDebug()) {
      const sig = `${tokens.length}/${seen.size}/${rejects.length}/${activePulses.size}`;
      if (sig !== lastSignature) {
        lastSignature = sig;
        console.groupCollapsed(
          `[sf-prio] tokens=${tokens.length} cards=${seen.size} rejected=${rejects.length} ` +
          `pulses=${activePulses.size} shadowRoots=${shadowRoots.length} mode=${pageMode}`
        );
        for (const card of seen) {
          const s = state.get(card);
          console.log(s?.key, `(${s?.via})`, s?.cardId, card, '-> painted', s?.target);
        }
        for (const r of rejects) console.warn('rejected', r.token, `(${r.stop})`, r.el);
        console.groupEnd();
      }
    }
  }

  // ----------------------------------------------------------------- observe
  // Structural observer only (no document-wide style attribute noise from tooltips/scrollbars).
  const mo = new MutationObserver(() => {
    domRevision++;
    dirty = true;
    schedule();
  });

  // Dedicated style observer attached ONLY to currently painted card targets.
  const targetStyleMo = new MutationObserver((records) => {
    for (const r of records) {
      if (pulsingTargets.has(r.target)) continue;
      dirty = true;
      schedule();
      return;
    }
  });

  function observe(root) {
    if (!root || observedRoots.has(root)) return;
    observedRoots.add(root);
    mo.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  function observePaintTarget(target) {
    if (!target || observedStyleTargets.has(target)) return;
    observedStyleTargets.add(target);
    targetStyleMo.observe(target, { attributes: true, attributeFilter: ['style'] });
  }

  function rebuildTargetStyleObserver() {
    targetStyleMo.disconnect();
    observedStyleTargets = new WeakSet();
    for (const card of painted) {
      const s = state.get(card);
      if (s && s.target && s.target.isConnected) {
        observePaintTarget(s.target);
      }
    }
  }

  // Lightweight 2s heartbeat: skips full DOM scans when idle; checks URL + painted integrity in <0.1ms.
  function heartbeat() {
    if (!settings.enabled) return;
    if (document.hidden && !settings.alerts.enabled) return;

    const urlNow = `${location.pathname}${location.search}`;
    if (urlNow !== lastScannedUrl) {
      dirty = true;
      schedule(50);
      return;
    }

    for (const card of painted) {
      const s = state.get(card);
      if (!card.isConnected || !s || !s.target.isConnected || !stillApplied(s)) {
        dirty = true;
        schedule(50);
        return;
      }
    }

    const sweepGap = document.hidden
      ? Math.max(SCAN_CONFIG.hiddenRescanMs, 15000)
      : SCAN_CONFIG.safetySweepMs;
    if (dirty || (performance.now() - lastFullScanAt) >= sweepGap) {
      dirty = true;
      schedule();
    }
  }

  // ------------------------------------------------ storage & runtime wiring
  function applyNewSettings(raw) {
    const prevSelector = settings.customCardSelector;
    settings = CFG.mergeSettings(raw);
    compileKeywords();

    if (prevSelector !== settings.customCardSelector) {
      domRevision++;
    }
    if (!settings.enabled || !settings.alerts.enabled || !settings.alerts.pulseEnabled) {
      dismissAllPulses();
    }
    if (!settings.enabled || !settings.alerts.enabled || !settings.alerts.autoRefreshEnabled) {
      clearDeferredRefreshTimer();
    }
    dirty = true;
    schedule(50);
  }

  function loadSettings() {
    const { areaName } = CFG.getStorageBackend();
    CFG.storageGet(CFG.STORAGE_KEY).then((saved) => {
      if (saved) settings = CFG.mergeSettings(saved);
      compileKeywords();
      dirty = true;
      schedule(50);
    });

    if (EXT && EXT.storage && EXT.storage.onChanged) {
      EXT.storage.onChanged.addListener((changes, area) => {
        if ((!areaName || area === areaName) && changes[CFG.STORAGE_KEY]) {
          applyNewSettings(changes[CFG.STORAGE_KEY].newValue);
        }
      });
    }
  }

  if (EXT && EXT.runtime && EXT.runtime.onMessage) {
    EXT.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return false;

      if (msg.type === 'SFPRIO_QUERY_STATE') {
        sendResponse({
          counts: lastKnownCounts,
          activePulses: activePulses.size,
          boardActive: lastBoardActive,
          kanbanVisible: lastKanbanVisible,
          pageMode: getPageMode(),
          enabled: settings.enabled,
          baselineReady,
          lastRefreshAt: lastRefreshClickAt,
          lastRefreshStatus,
          lastRefreshReason,
        });
        return false;
      }

      if (msg.type === 'SFPRIO_AUTO_REFRESH') {
        sendResponse(triggerSoftRefresh({ manual: false }));
        return false;
      }

      if (msg.type === 'SFPRIO_REFRESH_NOW') {
        sendResponse(triggerSoftRefresh({ manual: true }));
        return false;
      }

      if (msg.type === 'SFPRIO_DISMISS_PULSES') {
        dismissAllPulses();
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'SFPRIO_TEST_PULSE') {
        // Pick the highest-priority visible painted card to demonstrate the fade-in/out pulse.
        const candidates = [...painted]
          .filter((c) => c.isConnected && state.has(c))
          .sort((a, b) => {
            const ka = state.get(a)?.key;
            const kb = state.get(b)?.key;
            return (CFG.PRIORITY_RANK[ka] || 99) - (CFG.PRIORITY_RANK[kb] || 99);
          });

        if (candidates.length === 0) {
          sendResponse({ ok: false, reason: 'no-cards' });
          return false;
        }
        const targetCard = candidates[0];
        const key = state.get(targetCard)?.key || 'P1';
        stopPulse(targetCard, true);
        startPulse(targetCard, 10);
        try { targetCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (_) { /* noop */ }
        reportCounts(lastKnownCounts, lastBoardActive, true);
        sendResponse({ ok: true, key });
        return false;
      }

      return false;
    });
  }

  // Unlock fallback in-page Web Audio context on first user gesture
  const unlockOnce = () => {
    if (AUDIO) AUDIO.unlockAudio();
  };
  window.addEventListener('pointerdown', unlockOnce, { capture: true, passive: true, once: true });
  window.addEventListener('keydown', unlockOnce, { capture: true, passive: true, once: true });

  // Lightweight user-activity tracking so auto-refresh never interrupts typing, dragging, or clicks.
  const markInteraction = () => {
    lastUserInteractionAt = Date.now();
  };
  window.addEventListener('pointerdown', () => {
    pointerDownCount++;
    lastUserInteractionAt = Date.now();
  }, { capture: true, passive: true });
  window.addEventListener('pointerup', () => {
    pointerDownCount = 0;
    lastUserInteractionAt = Date.now();
  }, { capture: true, passive: true });
  window.addEventListener('pointercancel', () => {
    pointerDownCount = 0;
  }, { capture: true, passive: true });
  window.addEventListener('keydown', markInteraction, { capture: true, passive: true });
  window.addEventListener('input', markInteraction, { capture: true, passive: true });
  window.addEventListener('wheel', markInteraction, { capture: true, passive: true });
  window.addEventListener('dragstart', () => {
    isDraggingCard = true;
    lastUserInteractionAt = Date.now();
    if (dragResetTimer) clearTimeout(dragResetTimer);
    dragResetTimer = setTimeout(() => {
      dragResetTimer = null;
      isDraggingCard = false;
    }, 15000);
  }, { capture: true, passive: true });
  const endDrag = () => {
    isDraggingCard = false;
    pointerDownCount = 0;
    if (dragResetTimer) {
      clearTimeout(dragResetTimer);
      dragResetTimer = null;
    }
    lastUserInteractionAt = Date.now();
  };
  window.addEventListener('dragend', endDrag, { capture: true, passive: true });
  window.addEventListener('drop', endDrag, { capture: true, passive: true });
  window.addEventListener('blur', () => {
    pointerDownCount = 0;
    isDraggingCard = false;
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      ensurePulseLoop();
      dirty = true;
      schedule(50);
    }
  });

  window.addEventListener('popstate', () => { dirty = true; schedule(100); });
  window.addEventListener('hashchange', () => { dirty = true; schedule(100); });

  compileKeywords();
  observe(document.body || document.documentElement);
  setInterval(heartbeat, SCAN_CONFIG.rescanMs);
  loadSettings();
  log('loaded', location.href);
})();
