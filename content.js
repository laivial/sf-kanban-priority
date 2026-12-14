/*
 * SF Kanban Priority Colors: content script
 *
 * Colors Salesforce Lightning Kanban cards by the priority value shown on the card.
 *
 * No hardcoded Salesforce class names here, on purpose: Lightning's generated
 * markup changes between releases. Cards are found structurally instead:
 *
 *   1. Walk the DOM (light DOM + every open shadow root) for text nodes whose
 *      entire trimmed text is a priority token (P1-P4, R1-R3).
 *   2. Climb ancestors from each token. Stop at the first ancestor that holds
 *      more than one token (you've left the card and hit the column/board) or
 *      that's taller than any card would be.
 *   3. Among the ancestors that survived, the outermost card-ish element
 *      (draggable / article / li / role=listitem / class contains "card") wins.
 *
 * Painting uses inline styles with !important, so it works across shadow
 * boundaries and beats SLDS stylesheet rules. Nothing touches layout: the
 * accent bar is an inset box-shadow, not a border.
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------- config --
  const CONFIG = {
    colors: {
      P1: '#dc2626', // red
      P2: '#f97316', // orange
      P3: '#facc15', // yellow
      P4: '#3b82f6', // blue
      R1: '#3b82f6',
      R2: '#3b82f6',
      R3: '#3b82f6',
    },

    // How much of the priority color gets mixed into the card's own background.
    tintPercent: 22,

    // Left accent bar width.
    accentWidthPx: 6,

    // A text node must match this after trim. Group 1 is the key into `colors`.
    // Matches "P3", "P3 - Medium", "R2 - Critical" (code plus an optional
    // one- or two-word label), but not a subject line like "P1 outage at Ogden".
    tokenRegex: /^(P[1-4]|R[1-3])(?:\s*[-–:]\s*[A-Za-z]+(?:\s[A-Za-z]+)?)?$/i,

    // Only scan on Lightning object pages (list views / Kanban live here).
    pathRegex: /^\/lightning\/o\//,

    // What a card container can look like, strongest signal first. The first
    // tier with a match wins; within a tier the outermost match wins, so inner
    // matches (field <li>s etc.) don't matter. If you pin down Salesforce's
    // exact card selector, put it first as its own tier.
    cardSelectorTiers: [
      '[draggable="true"]',
      'article, [role="article"], [role="listitem"], [role="option"]',
      '[class*="card" i], [class*="tile" i]',
      'li',
    ],

    // If no tier matches, fall back to the outermost element that passed the
    // guards (skipped inside tables/grids so list view rows are left alone).
    fallbackToLargest: true,

    // Guards that stop the climb before it swallows a column:
    maxCardHeightPx: 450, // anything taller is a column, not a card
    minFill: 0.5,         // content must fill >= 50% of the element's height (a
                          // column holding one card is mostly empty space)
    maxClimb: 15,         // ancestor levels to climb from a token
    minScanGapMs: 400,    // throttle for mutation-triggered rescans
    rescanMs: 2000,       // safety-net rescan interval
  };

  // Debug: in DevTools on the Salesforce tab run
  //   localStorage.sfprioDebug = 1   (then reload)
  // to get outlined cards + a console breakdown. `delete localStorage.sfprioDebug` to stop.
  let DEBUG = false;
  try { DEBUG = !!localStorage.getItem('sfprioDebug'); } catch (_) { /* storage blocked */ }
  const log = (...a) => DEBUG && console.log('%c[sf-prio]', 'color:#f97316;font-weight:bold', ...a);

  // ----------------------------------------------------------------- state --
  // card element -> { key, target, inlineBg, inlineBgPrio, inlineShadow, inlineShadowPrio, origBg, origShadow }
  const state = new WeakMap();
  const painted = new Set();
  const observedRoots = new WeakSet();
  let lastSignature = '';

  // --------------------------------------------------------------- helpers --
  const parentOf = (node) => {
    if (node.parentElement) return node.parentElement;
    const p = node.parentNode;
    return p && p.nodeType === Node.DOCUMENT_FRAGMENT_NODE && p.host ? p.host : null; // hop out of shadow root
  };

  const isOpaque = (cssColor) => {
    if (!cssColor || cssColor === 'transparent') return false;
    const m = cssColor.match(/rgba?\(([^)]+)\)/);
    if (!m) return true; // some other color syntax: assume it paints
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    return parts.length < 4 || parseFloat(parts[3]) > 0;
  };

  // Walk light DOM + open shadow roots, collect priority token text nodes.
  function collect(root, tokens, shadowRoots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n = walker.currentNode; n; n = walker.nextNode()) {
      if (n.nodeType === Node.TEXT_NODE) {
        const v = n.nodeValue;
        if (v.length > 64 || !n.parentElement) continue; // cheap prefilter
        const m = CONFIG.tokenRegex.exec(v.trim());
        if (m) tokens.push({ el: n.parentElement, key: m[1].toUpperCase() });
      } else if (n.shadowRoot) {
        shadowRoots.push(n.shadowRoot);
        collect(n.shadowRoot, tokens, shadowRoots);
      }
    }
  }

  // Map every ancestor (within climb range) to how many tokens it contains.
  function countTokensPerAncestor(tokens) {
    const counts = new Map();
    for (const { el } of tokens) {
      for (let a = el, d = 0; a && d <= CONFIG.maxClimb + 1; a = parentOf(a), d++) {
        counts.set(a, (counts.get(a) || 0) + 1);
      }
    }
    return counts;
  }

  // Fraction of an element's height actually occupied by its contents.
  const range = document.createRange();
  function fill(el, r) {
    if (!hasBox(r)) return 1;
    range.selectNodeContents(el);
    const c = range.getBoundingClientRect();
    if (!hasBox(c)) return 1; // e.g. shadow host whose content lives in the shadow tree
    return (Math.min(c.bottom, r.bottom) - Math.max(c.top, r.top)) / r.height;
  }

  const tierCount = CONFIG.cardSelectorTiers.length;

  function findCard(tokenEl, counts) {
    const bestByTier = new Array(tierCount).fill(null);
    let lastOk = null;
    let stop = 'max-climb';
    let a = parentOf(tokenEl);
    for (let d = 0; a && d < CONFIG.maxClimb; d++, a = parentOf(a)) {
      if (a === document.body || a === document.documentElement) { stop = 'hit-body'; break; }
      if ((counts.get(a) || 0) > 1) { stop = 'multi-token'; break; }
      const r = a.getBoundingClientRect();
      if (r.height > CONFIG.maxCardHeightPx) { stop = 'too-tall'; break; }
      if (fill(a, r) < CONFIG.minFill) { stop = 'sparse'; break; }
      lastOk = a;
      for (let t = 0; t < tierCount; t++) {
        if (a.matches(CONFIG.cardSelectorTiers[t])) { bestByTier[t] = a; break; }
      }
    }
    const tier = bestByTier.findIndex(Boolean);
    if (tier !== -1) return { card: bestByTier[tier], via: `tier${tier}`, stop };
    if (CONFIG.fallbackToLargest && lastOk && !lastOk.closest('table,[role="grid"],[role="treegrid"],[role="row"]')) {
      return { card: lastOk, via: 'fallback', stop };
    }
    return { card: null, via: null, stop };
  }

  // Cheap re-validation of last scan's answer: card still above the token and
  // still holding exactly one token.
  const resolved = new WeakMap(); // token element -> card
  function cachedCard(tokenEl, counts) {
    const card = resolved.get(tokenEl);
    if (!card || !card.isConnected || counts.get(card) !== 1) return null;
    for (let a = parentOf(tokenEl), d = 0; a && d < CONFIG.maxClimb; a = parentOf(a), d++) {
      if (a === card) return card;
    }
    return null;
  }

  // The card element itself may be a transparent wrapper with an opaque white
  // child covering it. Descend through full-bleed children and paint the
  // innermost opaque one so the tint is actually visible.
  const childrenOf = (el) => (el.shadowRoot ? [...el.shadowRoot.children, ...el.children] : [...el.children]);
  const hasBox = (r) => r.width > 0 && r.height > 0;

  function findPaintTarget(card) {
    let el = card;
    let r0 = el.getBoundingClientRect();
    // LWC host elements are often display:inline wrappers with no box of
    // their own; hop down to the first child that actually renders.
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

  function snapshot(card, key) {
    const target = findPaintTarget(card);
    const cs = getComputedStyle(target);
    return {
      key,
      target,
      origBg: cs.backgroundColor,
      origShadow: cs.boxShadow,
      inlineBg: target.style.getPropertyValue('background-color'),
      inlineBgPrio: target.style.getPropertyPriority('background-color'),
      inlineShadow: target.style.getPropertyValue('box-shadow'),
      inlineShadowPrio: target.style.getPropertyPriority('box-shadow'),
    };
  }

  function apply(card, s) {
    const color = CONFIG.colors[s.key];
    const base = isOpaque(s.origBg) ? s.origBg : 'transparent';
    const accent = `inset ${CONFIG.accentWidthPx}px 0 0 0 ${color}`;
    const shadow = s.origShadow && s.origShadow !== 'none' ? `${accent}, ${s.origShadow}` : accent;
    s.target.style.setProperty('background-color', `color-mix(in srgb, ${color} ${CONFIG.tintPercent}%, ${base})`, 'important');
    s.target.style.setProperty('box-shadow', shadow, 'important');
    if (DEBUG) card.style.setProperty('outline', '2px dashed #d946ef', 'important');
    card.dataset.sfprio = s.key; // visible in DevTools
    state.set(card, s);
    painted.add(card);
  }

  // Has Salesforce re-rendered and wiped our inline styles?
  const stillApplied = (s) => s.target.style.getPropertyPriority('background-color') === 'important'
    && s.target.style.getPropertyValue('background-color').includes('color-mix');

  function unpaint(card) {
    const s = state.get(card);
    if (s) {
      const restore = (prop, val, prio) => (val ? s.target.style.setProperty(prop, val, prio) : s.target.style.removeProperty(prop));
      restore('background-color', s.inlineBg, s.inlineBgPrio);
      restore('box-shadow', s.inlineShadow, s.inlineShadowPrio);
    }
    card.style.removeProperty('outline');
    delete card.dataset.sfprio;
    state.delete(card);
    painted.delete(card);
  }

  // ------------------------------------------------------------------ scan --
  let lastScan = 0;
  let timer = null;

  function schedule() {
    if (timer) return;
    const wait = Math.max(150, CONFIG.minScanGapMs - (performance.now() - lastScan));
    timer = setTimeout(() => { timer = null; scan(); }, wait);
  }

  function scan() {
    lastScan = performance.now();

    if (!CONFIG.pathRegex.test(location.pathname)) {
      for (const card of [...painted]) unpaint(card);
      return;
    }

    const tokens = [];
    const shadowRoots = [];
    collect(document.documentElement, tokens, shadowRoots);
    for (const sr of shadowRoots) observe(sr);

    const counts = countTokensPerAncestor(tokens);

    // Read phase: resolve cards + measure before writing anything (avoids layout thrash).
    const work = [];
    const seen = new Set();
    const rejects = [];
    for (const t of tokens) {
      let card = cachedCard(t.el, counts);
      let via = 'cache';
      if (!card) {
        const res = findCard(t.el, counts);
        if (!res.card) { rejects.push({ token: t.key, el: t.el, stop: res.stop }); continue; }
        ({ card, via } = res);
        resolved.set(t.el, card);
      }
      if (seen.has(card)) continue;
      seen.add(card);
      const prev = state.get(card);
      if (prev && prev.key === t.key && prev.target.isConnected && stillApplied(prev)) continue;
      work.push({ card, key: t.key, via, prev });
    }
    const snaps = work.map((w) => {
      if (w.prev) {
        // Priority changed: restore originals before re-measuring.
        // Styles wiped by a re-render: just forget; restoring would clobber Salesforce's fresh inline styles.
        if (w.prev.target.isConnected && stillApplied(w.prev)) unpaint(w.card);
        else { state.delete(w.card); painted.delete(w.card); }
      }
      return snapshot(w.card, w.key);
    });

    // Write phase.
    work.forEach((w, i) => apply(w.card, Object.assign(snaps[i], { via: w.via })));

    // Anything painted last time that isn't a card anymore gets cleaned up.
    for (const card of [...painted]) if (!seen.has(card)) unpaint(card);

    if (DEBUG) {
      const sig = `${tokens.length}/${seen.size}/${rejects.length}`;
      if (sig !== lastSignature) {
        lastSignature = sig;
        console.groupCollapsed(`[sf-prio] tokens=${tokens.length} cards=${seen.size} rejected=${rejects.length} shadowRoots=${shadowRoots.length}`);
        for (const card of seen) {
          const s = state.get(card);
          console.log(s?.key, `(${s?.via})`, card, '-> painted', s?.target);
        }
        for (const r of rejects) console.warn('rejected', r.token, `(${r.stop})`, r.el);
        console.groupEnd();
      }
    }
  }

  // --------------------------------------------------------------- observe --
  const mo = new MutationObserver(schedule);
  function observe(root) {
    if (observedRoots.has(root)) return;
    observedRoots.add(root);
    // style attribute is watched so a re-render that wipes our inline styles gets
    // repainted right away. Our own writes cost one extra no-op scan, not a loop.
    mo.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style'] });
  }

  observe(document.documentElement);
  setInterval(schedule, CONFIG.rescanMs); // safety net for closed shadow roots / missed mutations
  schedule();
  log('loaded', location.href);
})();
