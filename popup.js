/*
 * SF Kanban Priority Colors: toolbar popup controller.
 */
(() => {
  'use strict';

  const CFG = globalThis.SFPRIO_CONFIG;
  const AUDIO = globalThis.SFPRIO_AUDIO;
  const EXT = CFG.getExtApi();
  const USE_PROMISE_API = typeof globalThis.browser !== 'undefined' && EXT === globalThis.browser;

  let settings = CFG.mergeSettings(null);
  let activeTabId = null;
  let hasNotifPerm = false;
  let liveState = {
    counts: {},
    activePulses: 0,
    boardActive: false,
    kanbanVisible: false,
    lastRefreshAt: 0,
    lastRefreshStatus: 'idle',
    lastRefreshReason: '',
    nextRefreshAt: null,
  };
  let toastTimer = null;
  let saveTimer = null;
  let pendingPersist = false;

  const $ = (id) => document.getElementById(id);

  // ----------------------------------------------------------------- helpers
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function flushPersist() {
    if (!pendingPersist) return;
    pendingPersist = false;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    CFG.storageSet(CFG.STORAGE_KEY, settings);
  }

  function saveSettings(next, { debounceMs = 0, skipRender = false } = {}) {
    settings = CFG.mergeSettings(next);
    pendingPersist = true;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (debounceMs > 0) {
      saveTimer = setTimeout(flushPersist, debounceMs);
    } else {
      flushPersist();
    }
    if (!skipRender) render();
  }

  function sendTabMessage(tabId, payload) {
    if (!EXT || !EXT.tabs || typeof EXT.tabs.sendMessage !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        if (USE_PROMISE_API) {
          Promise.resolve(EXT.tabs.sendMessage(tabId, payload))
            .then(resolve)
            .catch(() => resolve(null));
          return;
        }
        EXT.tabs.sendMessage(tabId, payload, (res) => {
          if (EXT.runtime && EXT.runtime.lastError) return resolve(null);
          resolve(res || null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function sendRuntimeMessage(payload) {
    if (!EXT || !EXT.runtime || typeof EXT.runtime.sendMessage !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        if (USE_PROMISE_API) {
          Promise.resolve(EXT.runtime.sendMessage(payload))
            .then(resolve)
            .catch(() => resolve(null));
          return;
        }
        EXT.runtime.sendMessage(payload, (res) => {
          if (EXT.runtime && EXT.runtime.lastError) return resolve(null);
          resolve(res || null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function queryActiveTab() {
    if (!EXT || !EXT.tabs || typeof EXT.tabs.query !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        if (USE_PROMISE_API) {
          Promise.resolve(EXT.tabs.query({ active: true, currentWindow: true }))
            .then((tabs) => resolve(tabs && tabs.length ? tabs[0].id : null))
            .catch(() => resolve(null));
          return;
        }
        EXT.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          if ((EXT.runtime && EXT.runtime.lastError) || !tabs || !tabs.length) return resolve(null);
          resolve(tabs[0].id);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function hasNotificationPermission() {
    if (!EXT || !EXT.permissions || typeof EXT.permissions.contains !== 'function') {
      return Promise.resolve(Boolean(EXT && EXT.notifications));
    }
    return new Promise((resolve) => {
      try {
        if (USE_PROMISE_API) {
          Promise.resolve(EXT.permissions.contains({ permissions: ['notifications'] }))
            .then((ok) => resolve(Boolean(ok)))
            .catch(() => resolve(false));
          return;
        }
        const maybe = EXT.permissions.contains({ permissions: ['notifications'] }, (ok) => {
          if (EXT.runtime && EXT.runtime.lastError) return resolve(false);
          resolve(Boolean(ok));
        });
        if (maybe && typeof maybe.then === 'function') {
          maybe.then((ok) => resolve(Boolean(ok))).catch(() => resolve(false));
        }
      } catch (_) {
        resolve(false);
      }
    });
  }

  // Must be invoked synchronously inside a user-gesture handler for Firefox compatibility.
  function requestNotificationPermission() {
    if (!EXT || !EXT.permissions || typeof EXT.permissions.request !== 'function') {
      return Promise.resolve(Boolean(EXT && EXT.notifications));
    }
    return new Promise((resolve) => {
      try {
        if (USE_PROMISE_API) {
          Promise.resolve(EXT.permissions.request({ permissions: ['notifications'] }))
            .then((ok) => resolve(Boolean(ok)))
            .catch(() => resolve(false));
          return;
        }
        const maybe = EXT.permissions.request({ permissions: ['notifications'] }, (ok) => {
          if (EXT.runtime && EXT.runtime.lastError) return resolve(false);
          resolve(Boolean(ok));
        });
        if (maybe && typeof maybe.then === 'function') {
          maybe.then((ok) => resolve(Boolean(ok))).catch(() => resolve(false));
        }
      } catch (_) {
        resolve(false);
      }
    });
  }

  function formatDurationCompact(sec) {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  }

  function friendlyDeferReason(reason) {
    switch (reason) {
      case 'dragging': return 'dragging card';
      case 'typing': return 'typing';
      case 'modal-open': return 'modal/menu open';
      case 'user-active': return 'interacting';
      default: return 'busy';
    }
  }

  function renderAutoRefreshStatus() {
    const el = $('autoRefreshStatus');
    if (!el) return;

    if (!settings.enabled || !settings.alerts.enabled || !settings.alerts.autoRefreshEnabled) {
      el.textContent = 'Auto-refresh is off. Use Refresh Now anytime, or toggle on to poll automatically.';
      return;
    }

    if (!liveState.kanbanVisible && !liveState.boardActive) {
      el.textContent = 'Open a Salesforce Kanban board to start live auto-refresh. Tip: pin the tab so Chrome keeps it active.';
      return;
    }

    if (liveState.lastRefreshStatus === 'deferred') {
      el.textContent = `Paused (${friendlyDeferReason(liveState.lastRefreshReason)}) · Retrying shortly`;
      return;
    }

    if (liveState.lastRefreshStatus === 'no-button') {
      el.textContent = 'Could not find Salesforce’s Kanban Refresh button on this view.';
      return;
    }

    if (liveState.lastRefreshStatus === 'offline') {
      el.textContent = 'Offline — will resume automatically when connection returns.';
      return;
    }

    const parts = [];
    if (liveState.lastRefreshAt > 0) {
      const agoSec = Math.max(0, Math.round((Date.now() - liveState.lastRefreshAt) / 1000));
      parts.push(agoSec < 5 ? 'Refreshed just now' : `Refreshed ${formatDurationCompact(agoSec)} ago`);
    } else {
      parts.push('Live monitoring active');
    }

    if (liveState.nextRefreshAt && liveState.nextRefreshAt > Date.now()) {
      const inSec = Math.max(1, Math.round((liveState.nextRefreshAt - Date.now()) / 1000));
      parts.push(`Next in ~${formatDurationCompact(inSec)}`);
    }

    el.textContent = parts.join(' · ');
  }

  async function refreshLiveBoard() {
    if (typeof activeTabId !== 'number') {
      renderBoardStrip();
      renderAutoRefreshStatus();
      return;
    }

    const [res, bgRes] = await Promise.all([
      sendTabMessage(activeTabId, { type: 'SFPRIO_QUERY_STATE' }),
      sendRuntimeMessage({ type: 'SFPRIO_GET_TAB_STATE', tabId: activeTabId }),
    ]);

    const nextRefreshAt = bgRes && typeof bgRes.nextRefreshAt === 'number' ? bgRes.nextRefreshAt : null;

    if (res && typeof res === 'object') {
      liveState = {
        counts: res.counts || {},
        activePulses: Number(res.activePulses) || 0,
        boardActive: Boolean(res.boardActive),
        kanbanVisible: Boolean(res.kanbanVisible),
        lastRefreshAt: Number(res.lastRefreshAt) || (bgRes && bgRes.state && Number(bgRes.state.lastRefreshAt)) || 0,
        lastRefreshStatus: typeof res.lastRefreshStatus === 'string'
          ? res.lastRefreshStatus
          : ((bgRes && bgRes.state && bgRes.state.lastRefreshStatus) || 'idle'),
        lastRefreshReason: typeof res.lastRefreshReason === 'string'
          ? res.lastRefreshReason
          : ((bgRes && bgRes.state && bgRes.state.lastRefreshReason) || ''),
        nextRefreshAt,
      };
      renderBoardStrip();
      renderAutoRefreshStatus();
      return;
    }

    if (bgRes && bgRes.state) {
      liveState = {
        counts: bgRes.state.counts || {},
        activePulses: Number(bgRes.state.activePulses) || 0,
        boardActive: Boolean(bgRes.state.boardActive),
        kanbanVisible: Boolean(bgRes.state.kanbanVisible),
        lastRefreshAt: Number(bgRes.state.lastRefreshAt) || 0,
        lastRefreshStatus: bgRes.state.lastRefreshStatus || 'idle',
        lastRefreshReason: bgRes.state.lastRefreshReason || '',
        nextRefreshAt,
      };
    } else {
      liveState.nextRefreshAt = nextRefreshAt;
    }
    renderBoardStrip();
    renderAutoRefreshStatus();
  }

  // ------------------------------------------------------------------ render
  function renderBoardStrip() {
    const chipsEl = $('focusChips');
    const hintEl = $('boardHint');
    const statusLabel = $('boardStatusLabel');
    const dismissBtn = $('dismissPulsesBtn');

    const counts = liveState.counts || {};
    const total = Object.values(counts).reduce((sum, n) => sum + (Number(n) || 0), 0);

    if (liveState.activePulses > 0) {
      dismissBtn.textContent = `Dismiss ${liveState.activePulses} pulsing`;
      dismissBtn.classList.remove('hidden');
    } else {
      dismissBtn.classList.add('hidden');
    }

    chipsEl.innerHTML = '';

    if (!settings.enabled) {
      statusLabel.textContent = 'Extension Paused';
      hintEl.textContent = 'Toggle the switch above to re-enable card coloring.';
      return;
    }

    if (!liveState.boardActive && total === 0) {
      statusLabel.textContent = 'No Kanban Board Detected';
      hintEl.textContent = 'Open a Salesforce Lightning Kanban view to see live counts & focus filters.';
      return;
    }

    statusLabel.textContent = `Live Board · ${total} card${total === 1 ? '' : 's'}`;

    const focus = settings.focusPriorities || [];
    const allChip = document.createElement('button');
    allChip.type = 'button';
    allChip.className = `chip${focus.length === 0 ? ' active' : ''}`;
    allChip.textContent = 'All';
    allChip.addEventListener('click', () => {
      saveSettings({ ...settings, focusPriorities: [] });
    });
    chipsEl.appendChild(allChip);

    const keysToShow = CFG.PRIORITY_KEYS.filter((k) => (counts[k] || 0) > 0 || focus.includes(k));
    const displayKeys = keysToShow.length > 0 ? keysToShow : ['P1', 'P2', 'P3', 'P4'];

    for (const key of displayKeys) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const active = focus.includes(key);
      btn.className = `chip${active ? ' active' : ''}`;

      const dot = document.createElement('span');
      dot.className = 'chip-dot';
      dot.style.background = settings.colors[key];

      const label = document.createElement('span');
      label.textContent = key;

      const cnt = document.createElement('span');
      cnt.className = 'chip-count';
      cnt.textContent = String(counts[key] || 0);

      btn.append(dot, label, cnt);
      btn.addEventListener('click', () => {
        const nextFocus = active
          ? focus.filter((p) => p !== key)
          : [...focus, key];
        saveSettings({ ...settings, focusPriorities: nextFocus });
      });
      chipsEl.appendChild(btn);
    }

    hintEl.textContent = focus.length > 0
      ? `Focusing ${focus.join(', ')} (other cards dimmed). Click All to reset.`
      : 'Click any priority chip to focus & dim other cards.';
  }

  function renderPresets() {
    const grid = $('presetGrid');
    grid.innerHTML = '';
    for (const [key, preset] of Object.entries(CFG.PRESETS)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `preset-btn${settings.preset === key ? ' active' : ''}`;

      const name = document.createElement('span');
      name.textContent = preset.label;

      const dots = document.createElement('span');
      dots.className = 'preset-dots';
      for (const pk of ['P1', 'P2', 'P3', 'P4']) {
        const d = document.createElement('span');
        d.style.background = preset.colors[pk];
        dots.appendChild(d);
      }

      btn.append(name, dots);
      btn.addEventListener('click', () => {
        saveSettings(CFG.applyPreset(settings, key));
        showToast(`Applied ${preset.label} preset`);
      });
      grid.appendChild(btn);
    }
  }

  function renderColorPickers() {
    const grid = $('colorGrid');
    grid.innerHTML = '';
    for (const key of CFG.PRIORITY_KEYS) {
      const item = document.createElement('label');
      item.className = 'color-item';

      const text = document.createElement('span');
      text.textContent = key;

      const input = document.createElement('input');
      input.type = 'color';
      input.className = 'color-swatch';
      input.value = settings.colors[key];
      input.addEventListener('change', () => {
        saveSettings({
          ...settings,
          preset: 'custom',
          colors: { ...settings.colors, [key]: input.value },
        });
      });

      item.append(text, input);
      grid.appendChild(item);
    }
  }

  function renderAlertPriorities() {
    const wrap = $('alertPriorityToggles');
    wrap.innerHTML = '';
    const activeSet = new Set(settings.alerts.priorities);
    for (const key of CFG.PRIORITY_KEYS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const active = activeSet.has(key);
      btn.className = `prio-btn${active ? ' active' : ''}`;

      const dot = document.createElement('span');
      dot.className = 'chip-dot';
      dot.style.background = settings.colors[key];

      const label = document.createElement('span');
      label.textContent = key;

      btn.append(dot, label);
      btn.addEventListener('click', () => {
        const next = active
          ? settings.alerts.priorities.filter((p) => p !== key)
          : [...settings.alerts.priorities, key];
        saveSettings({
          ...settings,
          alerts: { ...settings.alerts, priorities: next },
        });
      });
      wrap.appendChild(btn);
    }
  }

  function renderKeywords() {
    const list = $('keywordList');
    list.innerHTML = '';
    if (!settings.keywords.length) {
      const empty = document.createElement('div');
      empty.className = 'helper-note';
      empty.textContent = 'No keyword rules yet. Add one below (adds a right-edge accent bar).';
      list.appendChild(empty);
      return;
    }

    settings.keywords.forEach((kw, idx) => {
      const row = document.createElement('div');
      row.className = 'keyword-item';

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = kw.enabled;
      chk.id = `kw-chk-${idx}`;
      chk.addEventListener('change', () => {
        const next = settings.keywords.map((item, i) => (i === idx ? { ...item, enabled: chk.checked } : item));
        saveSettings({ ...settings, keywords: next });
      });

      const swatch = document.createElement('input');
      swatch.type = 'color';
      swatch.className = 'color-swatch';
      swatch.value = kw.color;
      swatch.addEventListener('change', () => {
        const next = settings.keywords.map((item, i) => (i === idx ? { ...item, color: swatch.value } : item));
        saveSettings({ ...settings, keywords: next });
      });

      const lbl = document.createElement('label');
      lbl.htmlFor = `kw-chk-${idx}`;
      lbl.textContent = kw.word;

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'icon-del';
      del.title = 'Remove keyword';
      del.textContent = '×';
      del.addEventListener('click', () => {
        const next = settings.keywords.filter((_, i) => i !== idx);
        saveSettings({ ...settings, keywords: next });
      });

      row.append(chk, swatch, lbl, del);
      list.appendChild(row);
    });
  }

  function render() {
    $('masterEnabled').checked = settings.enabled;
    $('tintRange').value = String(settings.tintPercent);
    $('tintVal').textContent = `${settings.tintPercent}%`;
    $('accentRange').value = String(settings.accentWidthPx);
    $('accentVal').textContent = `${settings.accentWidthPx}px`;
    $('darkModeAuto').checked = settings.darkModeAuto;

    // Alerts tab
    $('alertsEnabled').checked = settings.alerts.enabled;
    $('alertsBody').classList.toggle('disabled', !settings.alerts.enabled);
    $('alertsTabDot').classList.toggle('off', !settings.enabled || !settings.alerts.enabled);
    $('autoRefreshEnabled').checked = settings.alerts.autoRefreshEnabled;
    $('autoRefreshIntervalSelect').value = String(settings.alerts.autoRefreshIntervalSec);
    $('autoRefreshIntervalSelect').disabled = !settings.alerts.autoRefreshEnabled;
    $('soundEnabled').checked = settings.alerts.soundEnabled;
    $('soundSelect').value = settings.alerts.sound;
    const volPct = Math.round(settings.alerts.volume * 100);
    $('volumeRange').value = String(volPct);
    $('volumeVal').textContent = `${volPct}%`;
    $('pulseEnabled').checked = settings.alerts.pulseEnabled;
    $('pulseDurationSelect').value = String(settings.alerts.pulseDurationSec);
    $('desktopNotification').checked = Boolean(settings.alerts.desktopNotification && hasNotifPerm);

    // More tab
    const selInput = $('customSelectorInput');
    if (document.activeElement !== selInput) {
      selInput.value = settings.customCardSelector;
    }
    $('debugToggle').checked = settings.debug;

    renderBoardStrip();
    renderAutoRefreshStatus();
    renderPresets();
    renderColorPickers();
    renderAlertPriorities();
    renderKeywords();
  }

  // ------------------------------------------------------------------ wiring
  function wireEvents() {
    // Version label from manifest
    try {
      const m = EXT && EXT.runtime && EXT.runtime.getManifest ? EXT.runtime.getManifest() : null;
      if (m && m.version) $('versionLabel').textContent = `v${m.version}`;
    } catch (_) { /* noop */ }

    // Populate sound select options
    const soundSelect = $('soundSelect');
    for (const opt of CFG.SOUND_OPTIONS) {
      const el = document.createElement('option');
      el.value = opt.id;
      el.textContent = opt.label;
      soundSelect.appendChild(el);
    }

    // Populate auto-refresh interval options
    const refreshSelect = $('autoRefreshIntervalSelect');
    for (const opt of CFG.REFRESH_INTERVAL_OPTIONS) {
      const el = document.createElement('option');
      el.value = String(opt.sec);
      el.textContent = opt.label;
      refreshSelect.appendChild(el);
    }

    // Tab switching
    document.querySelectorAll('.tab').forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        const target = tabBtn.dataset.tab;
        document.querySelectorAll('.tab').forEach((b) => {
          const active = b.dataset.tab === target;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        });
        document.querySelectorAll('.panel').forEach((p) => {
          p.classList.toggle('active', p.id === `panel-${target}`);
        });
      });
    });

    $('masterEnabled').addEventListener('change', (e) => {
      saveSettings({ ...settings, enabled: e.target.checked });
      setTimeout(refreshLiveBoard, 200);
    });

    $('dismissPulsesBtn').addEventListener('click', async () => {
      if (typeof activeTabId !== 'number') return;
      await sendTabMessage(activeTabId, { type: 'SFPRIO_DISMISS_PULSES' });
      liveState.activePulses = 0;
      renderBoardStrip();
    });

    // Appearance controls (debounced to respect chrome.storage.sync write quota)
    $('tintRange').addEventListener('input', (e) => {
      const val = Number(e.target.value);
      $('tintVal').textContent = `${val}%`;
      saveSettings({ ...settings, preset: 'custom', tintPercent: val }, { debounceMs: 180, skipRender: true });
      renderPresets();
    });

    $('accentRange').addEventListener('input', (e) => {
      const val = Number(e.target.value);
      $('accentVal').textContent = `${val}px`;
      saveSettings({ ...settings, preset: 'custom', accentWidthPx: val }, { debounceMs: 180, skipRender: true });
      renderPresets();
    });

    $('darkModeAuto').addEventListener('change', (e) => {
      saveSettings({ ...settings, darkModeAuto: e.target.checked });
    });

    // Alert controls
    $('alertsEnabled').addEventListener('change', (e) => {
      saveSettings({ ...settings, alerts: { ...settings.alerts, enabled: e.target.checked } });
      setTimeout(refreshLiveBoard, 200);
    });

    $('autoRefreshEnabled').addEventListener('change', (e) => {
      saveSettings({
        ...settings,
        alerts: { ...settings.alerts, autoRefreshEnabled: e.target.checked },
      });
      setTimeout(refreshLiveBoard, 200);
    });

    $('autoRefreshIntervalSelect').addEventListener('change', (e) => {
      saveSettings({
        ...settings,
        alerts: { ...settings.alerts, autoRefreshIntervalSec: Number(e.target.value) },
      });
      setTimeout(refreshLiveBoard, 200);
    });

    $('refreshNowBtn').addEventListener('click', async () => {
      if (typeof activeTabId !== 'number') {
        showToast('Open a Salesforce Kanban tab to refresh');
        return;
      }
      const res = await sendTabMessage(activeTabId, { type: 'SFPRIO_REFRESH_NOW' });
      if (res && res.ok) {
        liveState.lastRefreshAt = res.refreshedAt || Date.now();
        liveState.lastRefreshStatus = 'ok';
        liveState.lastRefreshReason = '';
        const sched = await sendRuntimeMessage({ type: 'SFPRIO_REFRESH_SCHEDULE_NOW' });
        if (sched && typeof sched.nextRefreshAt === 'number') {
          liveState.nextRefreshAt = sched.nextRefreshAt;
        }
        renderAutoRefreshStatus();
        showToast('Refreshed Kanban board');
        setTimeout(refreshLiveBoard, 900);
        return;
      }

      const reason = res && res.reason;
      if (reason === 'no-button') {
        showToast('Kanban Refresh button not found on this view');
      } else if (reason === 'offline') {
        showToast('Cannot refresh while offline');
      } else if (reason === 'disabled') {
        showToast('Enable the extension first');
      } else {
        showToast('Open a Salesforce Kanban board to refresh');
      }
      refreshLiveBoard();
    });

    $('desktopNotification').addEventListener('change', (e) => {
      const wantOn = e.target.checked;
      if (!wantOn) {
        saveSettings({ ...settings, alerts: { ...settings.alerts, desktopNotification: false } });
        return;
      }
      // Call permissions.request synchronously in the gesture handler for Firefox compatibility.
      const permPromise = requestNotificationPermission();
      permPromise.then((granted) => {
        hasNotifPerm = granted;
        if (!granted) {
          e.target.checked = false;
          saveSettings({ ...settings, alerts: { ...settings.alerts, desktopNotification: false } });
          showToast('Browser notification permission not granted');
          return;
        }
        saveSettings({ ...settings, alerts: { ...settings.alerts, desktopNotification: true } });
        showToast('Desktop notifications enabled');
      });
    });

    $('soundEnabled').addEventListener('change', (e) => {
      saveSettings({ ...settings, alerts: { ...settings.alerts, soundEnabled: e.target.checked } });
    });

    soundSelect.addEventListener('change', (e) => {
      saveSettings({ ...settings, alerts: { ...settings.alerts, sound: e.target.value } });
      if (AUDIO) AUDIO.playAlertSound(e.target.value, settings.alerts.volume, 'P1');
    });

    $('volumeRange').addEventListener('input', (e) => {
      const pct = Number(e.target.value);
      $('volumeVal').textContent = `${pct}%`;
      saveSettings({ ...settings, alerts: { ...settings.alerts, volume: pct / 100 } }, { debounceMs: 180, skipRender: true });
    });

    $('testSoundBtn').addEventListener('click', () => {
      if (AUDIO) {
        AUDIO.playAlertSound(settings.alerts.sound, settings.alerts.volume, 'P1');
      }
      showToast('Played P1 alert chime');
    });

    $('pulseEnabled').addEventListener('change', (e) => {
      saveSettings({ ...settings, alerts: { ...settings.alerts, pulseEnabled: e.target.checked } });
    });

    $('pulseDurationSelect').addEventListener('change', (e) => {
      saveSettings({
        ...settings,
        alerts: { ...settings.alerts, pulseDurationSec: Number(e.target.value) },
      });
    });

    $('testPulseBtn').addEventListener('click', async () => {
      if (settings.alerts.soundEnabled && AUDIO) {
        AUDIO.playAlertSound(settings.alerts.sound, settings.alerts.volume, 'P1');
      }
      if (typeof activeTabId !== 'number') {
        showToast('Open a Salesforce Kanban tab to preview card pulse');
        return;
      }
      const res = await sendTabMessage(activeTabId, { type: 'SFPRIO_TEST_PULSE' });
      if (!res || !res.ok) {
        showToast('No visible Kanban cards on this tab to pulse');
        return;
      }
      liveState.activePulses = Math.max(1, liveState.activePulses);
      renderBoardStrip();
      showToast(`Pulsing ${res.key} card for 10s (click card to stop)`);
    });

    // Keywords
    $('keywordAddForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const word = $('newKeywordWord').value.trim();
      const color = $('newKeywordColor').value;
      if (!word) return;
      const next = [...settings.keywords, { word, color, enabled: true }];
      $('newKeywordWord').value = '';
      saveSettings({ ...settings, keywords: next });
      showToast(`Added keyword "${word}"`);
    });

    // Custom selector
    let selTimer = null;
    $('customSelectorInput').addEventListener('input', (e) => {
      if (selTimer) clearTimeout(selTimer);
      const val = e.target.value;
      selTimer = setTimeout(() => {
        saveSettings({ ...settings, customCardSelector: val });
      }, 300);
    });

    $('debugToggle').addEventListener('change', (e) => {
      saveSettings({ ...settings, debug: e.target.checked });
    });

    // Copy / Paste / Download / Reset (works in both Chrome & Firefox popups without losing focus)
    $('copyJsonBtn').addEventListener('click', async () => {
      const json = JSON.stringify(settings, null, 2);
      try {
        await navigator.clipboard.writeText(json);
        showToast('Copied config JSON to clipboard');
      } catch (_) {
        // Fallback if clipboard API is unavailable
        const drawer = $('importDrawer');
        const area = $('importJsonText');
        drawer.classList.remove('hidden');
        area.value = json;
        area.select();
        showToast('Config shown below — press Ctrl/Cmd+C');
      }
    });

    $('toggleImportBtn').addEventListener('click', () => {
      const drawer = $('importDrawer');
      drawer.classList.toggle('hidden');
      if (!drawer.classList.contains('hidden')) {
        $('importJsonText').value = '';
        $('importJsonText').focus();
      }
    });

    $('cancelImportBtn').addEventListener('click', () => {
      $('importDrawer').classList.add('hidden');
    });

    $('applyImportBtn').addEventListener('click', () => {
      const raw = $('importJsonText').value.trim();
      if (!raw) {
        showToast('Paste JSON config first');
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        saveSettings(CFG.mergeSettings(parsed));
        $('importDrawer').classList.add('hidden');
        showToast('Applied team config');
      } catch (_) {
        showToast('Invalid JSON config');
      }
    });

    $('exportBtn').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'sf-kanban-priority-config.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast('Saved config JSON');
    });

    window.addEventListener('pagehide', flushPersist);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushPersist();
    });

    $('resetBtn').addEventListener('click', () => {
      saveSettings(CFG.DEFAULT_SETTINGS);
      showToast('Reset to defaults');
    });
  }

  // -------------------------------------------------------------------- init
  async function init() {
    wireEvents();
    const [tabId, saved, notifGranted] = await Promise.all([
      queryActiveTab(),
      CFG.storageGet(CFG.STORAGE_KEY),
      hasNotificationPermission(),
    ]);
    activeTabId = tabId;
    hasNotifPerm = notifGranted;
    if (saved) settings = CFG.mergeSettings(saved);
    render();
    refreshLiveBoard();
    let lastAlarmPollAt = 0;
    setInterval(() => {
      renderAutoRefreshStatus();
      if (
        liveState.nextRefreshAt &&
        Date.now() > liveState.nextRefreshAt + 1500 &&
        Date.now() - lastAlarmPollAt > 5000
      ) {
        lastAlarmPollAt = Date.now();
        refreshLiveBoard();
      }
    }, 1000);
  }

  init();
})();
