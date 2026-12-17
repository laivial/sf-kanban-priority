/*
 * SF Kanban Priority Colors: background service worker (Chrome) / event page (Firefox).
 *
 * Responsibilities:
 *  1. Update the toolbar icon badge per Salesforce tab (P1 count in red, else P2 in orange, else total).
 *  2. Play incoming ticket alert audio reliably across tabs:
 *     - Chrome: uses an offscreen document (`offscreen.html`) with reason AUDIO_PLAYBACK.
 *     - Firefox: plays directly via Web Audio API loaded in the event page (`shared/audio.js`).
 *  3. Keep latest per-tab board counts & refresh status in session storage for instant popup display.
 *  4. Drive live soft auto-refresh via `alarms` so background Salesforce Kanban tabs stay fresh
 *     without content-script timer throttling.
 *  5. Show optional OS desktop notifications on incoming/escalated P1/P2 tickets and focus the
 *     Salesforce tab when clicked.
 */
(() => {
  'use strict';

  if (!globalThis.SFPRIO_CONFIG && typeof importScripts === 'function') {
    try {
      importScripts('shared/config.js');
    } catch (_) {
      // Fallback defaults handled below
    }
  }

  const CFG = globalThis.SFPRIO_CONFIG || null;
  const EXT = CFG ? CFG.getExtApi() : (typeof globalThis.browser !== 'undefined' ? globalThis.browser : globalThis.chrome);
  const USE_PROMISE_API = typeof globalThis.browser !== 'undefined' && EXT === globalThis.browser;

  const OFFSCREEN_PATH = 'offscreen.html';
  const OFFSCREEN_IDLE_CLOSE_MS = 15000;
  const TAB_STATE_PREFIX = 'sfprioTab_';
  const NOTIF_TARGET_PREFIX = 'sfprioNotif_';
  const REFRESH_ALARM_NAME = 'sfprio-auto-refresh';
  const REFRESH_CONFIG_SIG_KEY = 'sfprioRefreshCfgSig';

  const memoryTabState = new Map();
  const memoryNotifTargets = new Map();
  let creatingOffscreen = null;
  let offscreenCloseTimer = null;
  let notifListenersWired = false;
  let lastRefreshConfigSig = '';

  function safeAsync(maybePromise) {
    Promise.resolve(maybePromise).catch(() => {});
  }

  function storageSessionGet(keys) {
    if (!EXT || !EXT.storage || !EXT.storage.session) return Promise.resolve({});
    return new Promise((resolve) => {
      try {
        if (USE_PROMISE_API) {
          Promise.resolve(EXT.storage.session.get(keys))
            .then((res) => resolve(res || {}))
            .catch(() => resolve({}));
          return;
        }
        const maybe = EXT.storage.session.get(keys, (res) => {
          if (EXT.runtime && EXT.runtime.lastError) return resolve({});
          resolve(res || {});
        });
        if (maybe && typeof maybe.then === 'function') {
          maybe.then((res) => resolve(res || {})).catch(() => resolve({}));
        }
      } catch (_) {
        resolve({});
      }
    });
  }

  function storageSessionSet(obj) {
    if (!EXT || !EXT.storage || !EXT.storage.session) return;
    try {
      safeAsync(EXT.storage.session.set(obj));
    } catch (_) {
      // Ignore storage errors
    }
  }

  function storageSessionRemove(keys) {
    if (!EXT || !EXT.storage || !EXT.storage.session) return;
    try {
      safeAsync(EXT.storage.session.remove(keys));
    } catch (_) {
      // Ignore storage errors
    }
  }

  async function loadCurrentSettings() {
    if (CFG && typeof CFG.storageGet === 'function') {
      const saved = await CFG.storageGet(CFG.STORAGE_KEY);
      return CFG.mergeSettings(saved);
    }
    return {
      enabled: true,
      alerts: {
        enabled: true,
        autoRefreshEnabled: true,
        autoRefreshIntervalSec: 90,
        desktopNotification: false,
      },
    };
  }

  function setTabState(tabId, payload) {
    memoryTabState.set(tabId, payload);
    storageSessionSet({ [TAB_STATE_PREFIX + tabId]: payload });
  }

  async function getTabState(tabId) {
    if (memoryTabState.has(tabId)) return memoryTabState.get(tabId);
    const res = await storageSessionGet(TAB_STATE_PREFIX + tabId);
    const st = (res && res[TAB_STATE_PREFIX + tabId]) || null;
    if (st) memoryTabState.set(tabId, st);
    return st;
  }

  async function getAllTabStates() {
    const out = new Map(memoryTabState);
    const all = await storageSessionGet(null);
    for (const [k, v] of Object.entries(all)) {
      if (!k.startsWith(TAB_STATE_PREFIX) || !v || typeof v !== 'object') continue;
      const tabId = Number(k.slice(TAB_STATE_PREFIX.length));
      if (!Number.isFinite(tabId)) continue;
      if (!out.has(tabId)) out.set(tabId, v);
    }
    return out;
  }

  function clearTabState(tabId) {
    memoryTabState.delete(tabId);
    storageSessionRemove(TAB_STATE_PREFIX + tabId);
  }

  function isRefreshEligibleTab(st) {
    if (!st || !st.enabled) return false;
    return Boolean(st.kanbanVisible || (st.boardActive && st.pageMode === 'primary'));
  }

  function sendTabMessage(tabId, payload) {
    if (!EXT || !EXT.tabs || typeof EXT.tabs.sendMessage !== 'function') {
      return Promise.resolve({ __error: true });
    }
    return new Promise((resolve) => {
      try {
        if (USE_PROMISE_API) {
          Promise.resolve(EXT.tabs.sendMessage(tabId, payload))
            .then((res) => resolve(res || null))
            .catch(() => resolve({ __error: true }));
          return;
        }
        EXT.tabs.sendMessage(tabId, payload, (res) => {
          if (EXT.runtime && EXT.runtime.lastError) return resolve({ __error: true });
          resolve(res || null);
        });
      } catch (_) {
        resolve({ __error: true });
      }
    });
  }

  // ------------------------------------------------------------------- badge
  function updateBadge(tabId, counts, enabled, activePulses) {
    if (typeof tabId !== 'number' || !EXT || !EXT.action) return;

    if (!enabled || !counts) {
      safeAsync(EXT.action.setBadgeText({ tabId, text: '' }));
      return;
    }

    const p1 = counts.P1 || 0;
    const p2 = counts.P2 || 0;
    const total = Object.values(counts).reduce((sum, n) => sum + (Number(n) || 0), 0);

    let text = '';
    let bgColor = '#475569';

    if (p1 > 0) {
      text = p1 > 99 ? '99+' : String(p1);
      bgColor = '#dc2626';
    } else if (p2 > 0) {
      text = p2 > 99 ? '99+' : String(p2);
      bgColor = '#f97316';
    } else if (total > 0) {
      text = total > 99 ? '99+' : String(total);
      bgColor = '#475569';
    }

    if (activePulses > 0 && text && !text.endsWith('+')) {
      bgColor = p1 > 0 ? '#b91c1c' : '#ea580c';
    }

    safeAsync(EXT.action.setBadgeText({ tabId, text }));
    safeAsync(EXT.action.setBadgeBackgroundColor({ tabId, color: bgColor }));
    if (typeof EXT.action.setBadgeTextColor === 'function') {
      safeAsync(EXT.action.setBadgeTextColor({ tabId, color: '#ffffff' }));
    }
  }

  // -------------------------------------------------------------- alarm loop
  function getAlarm(name) {
    if (!EXT || !EXT.alarms || typeof EXT.alarms.get !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        if (USE_PROMISE_API) {
          Promise.resolve(EXT.alarms.get(name))
            .then((a) => resolve(a || null))
            .catch(() => resolve(null));
          return;
        }
        const maybe = EXT.alarms.get(name, (a) => {
          if (EXT.runtime && EXT.runtime.lastError) return resolve(null);
          resolve(a || null);
        });
        if (maybe && typeof maybe.then === 'function') {
          maybe.then((a) => resolve(a || null)).catch(() => resolve(null));
        }
      } catch (_) {
        resolve(null);
      }
    });
  }

  function clearAlarm(name) {
    if (!EXT || !EXT.alarms || typeof EXT.alarms.clear !== 'function') return Promise.resolve(false);
    return new Promise((resolve) => {
      try {
        if (USE_PROMISE_API) {
          Promise.resolve(EXT.alarms.clear(name))
            .then((ok) => resolve(Boolean(ok)))
            .catch(() => resolve(false));
          return;
        }
        const maybe = EXT.alarms.clear(name, (ok) => {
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

  function refreshConfigSig(settings) {
    const a = (settings && settings.alerts) || {};
    return `${settings && settings.enabled ? 1 : 0}|${a.enabled ? 1 : 0}|${a.autoRefreshEnabled ? 1 : 0}|${a.autoRefreshIntervalSec || 90}`;
  }

  async function syncRefreshAlarm({ forceReschedule = false, settingsOverride = null } = {}) {
    if (!EXT || !EXT.alarms || typeof EXT.alarms.create !== 'function') return null;

    const settings = settingsOverride || await loadCurrentSettings();
    const shouldRun = Boolean(
      settings &&
      settings.enabled &&
      settings.alerts &&
      settings.alerts.enabled &&
      settings.alerts.autoRefreshEnabled
    );

    const sig = refreshConfigSig(settings);
    if (!lastRefreshConfigSig) {
      const savedSig = await storageSessionGet(REFRESH_CONFIG_SIG_KEY);
      if (savedSig && typeof savedSig[REFRESH_CONFIG_SIG_KEY] === 'string') {
        lastRefreshConfigSig = savedSig[REFRESH_CONFIG_SIG_KEY];
      }
    }
    const sigChanged = Boolean(lastRefreshConfigSig && lastRefreshConfigSig !== sig);
    lastRefreshConfigSig = sig;
    storageSessionSet({ [REFRESH_CONFIG_SIG_KEY]: sig });

    if (!shouldRun) {
      await clearAlarm(REFRESH_ALARM_NAME);
      return null;
    }

    const tabs = await getAllTabStates();
    let hasEligible = false;
    for (const st of tabs.values()) {
      if (isRefreshEligibleTab(st)) {
        hasEligible = true;
        break;
      }
    }

    if (!hasEligible) {
      await clearAlarm(REFRESH_ALARM_NAME);
      return null;
    }

    if (!forceReschedule && !sigChanged) {
      const existing = await getAlarm(REFRESH_ALARM_NAME);
      if (existing && existing.scheduledTime > Date.now() + 1000) {
        return existing.scheduledTime;
      }
    }

    const intervalSec = settings.alerts.autoRefreshIntervalSec || 90;
    const delayMs = CFG && typeof CFG.computeRefreshDelayMs === 'function'
      ? CFG.computeRefreshDelayMs(intervalSec)
      : Math.max(60000, intervalSec * 1000);

    await clearAlarm(REFRESH_ALARM_NAME);
    try {
      EXT.alarms.create(REFRESH_ALARM_NAME, { delayInMinutes: delayMs / 60000 });
    } catch (_) {
      return null;
    }
    return Date.now() + delayMs;
  }

  async function handleRefreshAlarm() {
    const settings = await loadCurrentSettings();
    if (!settings.enabled || !settings.alerts.enabled || !settings.alerts.autoRefreshEnabled) {
      await clearAlarm(REFRESH_ALARM_NAME);
      return;
    }

    const tabs = await getAllTabStates();
    const eligible = [];
    for (const [tabId, st] of tabs.entries()) {
      if (isRefreshEligibleTab(st)) eligible.push([tabId, st]);
    }

    if (eligible.length === 0) {
      await clearAlarm(REFRESH_ALARM_NAME);
      return;
    }

    const intervalSec = settings.alerts.autoRefreshIntervalSec || 90;
    let remainingEligible = 0;

    await Promise.all(eligible.map(async ([tabId, st]) => {
      const res = await sendTabMessage(tabId, {
        type: 'SFPRIO_AUTO_REFRESH',
        intervalSec,
      });

      if (res && res.__error) {
        const failCount = (Number(st.failCount) || 0) + 1;
        if (failCount >= 3) {
          clearTabState(tabId);
        } else {
          setTabState(tabId, { ...st, failCount, lastRefreshStatus: 'unreachable' });
          remainingEligible++;
        }
        return;
      }

      const next = { ...st, failCount: 0 };
      if (res && res.ok) {
        next.lastRefreshAt = Date.now();
        next.lastRefreshStatus = 'ok';
        next.lastRefreshReason = '';
      } else if (res && res.deferred) {
        next.lastRefreshStatus = 'deferred';
        next.lastRefreshReason = res.reason || 'busy';
      } else {
        next.lastRefreshStatus = (res && res.reason) || 'skipped';
        next.lastRefreshReason = (res && res.reason) || '';
      }
      setTabState(tabId, next);
      if (isRefreshEligibleTab(next)) remainingEligible++;
    }));

    if (remainingEligible > 0) {
      await syncRefreshAlarm({ forceReschedule: true, settingsOverride: settings });
    } else {
      await clearAlarm(REFRESH_ALARM_NAME);
    }
  }

  // ------------------------------------------------------------------- audio
  async function ensureOffscreenDocument() {
    if (!EXT || !EXT.offscreen || typeof EXT.offscreen.createDocument !== 'function') {
      return false;
    }

    if (typeof EXT.runtime.getContexts === 'function') {
      const contexts = await EXT.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [EXT.runtime.getURL(OFFSCREEN_PATH)],
      });
      if (contexts.length > 0) return true;
    }

    if (creatingOffscreen) {
      await creatingOffscreen;
      return true;
    }

    creatingOffscreen = EXT.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Play audio alert chime when a new P1/P2 Salesforce ticket arrives.',
    });

    try {
      await creatingOffscreen;
      return true;
    } catch (err) {
      if (String(err && err.message).includes('single offscreen document')) {
        return true;
      }
      return false;
    } finally {
      creatingOffscreen = null;
    }
  }

  function scheduleOffscreenClose() {
    if (offscreenCloseTimer) clearTimeout(offscreenCloseTimer);
    offscreenCloseTimer = setTimeout(() => {
      offscreenCloseTimer = null;
      if (EXT && EXT.offscreen && typeof EXT.offscreen.closeDocument === 'function') {
        safeAsync(EXT.offscreen.closeDocument());
      }
    }, OFFSCREEN_IDLE_CLOSE_MS);
  }

  async function playSoundInBackground(sound, volume, priority) {
    // Path 1: Chrome MV3 offscreen document
    if (EXT && EXT.offscreen) {
      if (offscreenCloseTimer) {
        clearTimeout(offscreenCloseTimer);
        offscreenCloseTimer = null;
      }
      const ready = await ensureOffscreenDocument();
      if (ready) {
        try {
          const res = await EXT.runtime.sendMessage({
            target: 'offscreen',
            type: 'PLAY_SOUND',
            sound,
            volume,
            priority,
          });
          scheduleOffscreenClose();
          if (res && res.played) return true;
        } catch (_) {
          scheduleOffscreenClose();
          // Fall through
        }
      }
    }

    // Path 2: Event page / background script with DOM Web Audio (Firefox, W3C WebExt)
    if (globalThis.SFPRIO_AUDIO && typeof globalThis.SFPRIO_AUDIO.playAlertSound === 'function') {
      return globalThis.SFPRIO_AUDIO.playAlertSound(sound, volume, priority);
    }

    return false;
  }

  // --------------------------------------------------- desktop notifications
  function saveNotifTarget(notifId, target) {
    memoryNotifTargets.set(notifId, target);
    storageSessionSet({ [NOTIF_TARGET_PREFIX + notifId]: target });
  }

  async function getNotifTarget(notifId) {
    if (memoryNotifTargets.has(notifId)) return memoryNotifTargets.get(notifId);
    const res = await storageSessionGet(NOTIF_TARGET_PREFIX + notifId);
    return (res && res[NOTIF_TARGET_PREFIX + notifId]) || null;
  }

  function clearNotifTarget(notifId) {
    memoryNotifTargets.delete(notifId);
    storageSessionRemove(NOTIF_TARGET_PREFIX + notifId);
  }

  function wireNotificationListeners() {
    if (notifListenersWired) return;
    if (!EXT || !EXT.notifications || !EXT.notifications.onClicked) return;
    notifListenersWired = true;

    EXT.notifications.onClicked.addListener((notifId) => {
      getNotifTarget(notifId).then((target) => {
        if (target && typeof target.tabId === 'number' && EXT.tabs && typeof EXT.tabs.update === 'function') {
          safeAsync(EXT.tabs.update(target.tabId, { active: true }));
          if (typeof target.windowId === 'number' && EXT.windows && typeof EXT.windows.update === 'function') {
            safeAsync(EXT.windows.update(target.windowId, { focused: true }));
          }
        }
        if (EXT.notifications && typeof EXT.notifications.clear === 'function') {
          safeAsync(EXT.notifications.clear(notifId));
        }
        clearNotifTarget(notifId);
      }).catch(() => {});
    });

    if (EXT.notifications.onClosed) {
      EXT.notifications.onClosed.addListener((notifId) => {
        clearNotifTarget(notifId);
      });
    }
  }

  function createDesktopNotification(notifId, options) {
    if (!EXT || !EXT.notifications || typeof EXT.notifications.create !== 'function') {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      try {
        if (USE_PROMISE_API) {
          Promise.resolve(EXT.notifications.create(notifId, options))
            .then(() => resolve(true))
            .catch(() => resolve(false));
          return;
        }
        const maybe = EXT.notifications.create(notifId, options, () => {
          if (EXT.runtime && EXT.runtime.lastError) return resolve(false);
          resolve(true);
        });
        if (maybe && typeof maybe.then === 'function') {
          maybe.then(() => resolve(true)).catch(() => resolve(false));
        }
      } catch (_) {
        resolve(false);
      }
    });
  }

  async function showAlertNotification(items, tab) {
    wireNotificationListeners();
    if (!EXT || !EXT.notifications || typeof EXT.notifications.create !== 'function') {
      return false;
    }

    const formatted = CFG && typeof CFG.formatAlertNotification === 'function'
      ? CFG.formatAlertNotification(items)
      : {
          title: 'Incoming Salesforce Ticket',
          message: 'A new P1/P2 ticket appeared on your Kanban board.',
          priority: 'P1',
        };

    const tabId = tab && typeof tab.id === 'number' ? tab.id : null;
    const windowId = tab && typeof tab.windowId === 'number' ? tab.windowId : null;
    const notifId = `sfprio-${tabId ?? 'bg'}-${Date.now()}`;

    const iconUrl = EXT.runtime && typeof EXT.runtime.getURL === 'function'
      ? EXT.runtime.getURL('icons/icon128.png')
      : 'icons/icon128.png';

    const shown = await createDesktopNotification(notifId, {
      type: 'basic',
      iconUrl,
      title: formatted.title,
      message: formatted.message,
      priority: formatted.priority === 'P1' ? 2 : 1,
    });

    if (shown && tabId !== null) {
      saveNotifTarget(notifId, { tabId, windowId, createdAt: Date.now() });
    }
    return shown;
  }

  // ------------------------------------------------------------------ wiring
  wireNotificationListeners();

  if (EXT && EXT.permissions && EXT.permissions.onAdded) {
    EXT.permissions.onAdded.addListener((perms) => {
      if (perms && Array.isArray(perms.permissions) && perms.permissions.includes('notifications')) {
        wireNotificationListeners();
      }
    });
  }

  if (EXT && EXT.alarms && EXT.alarms.onAlarm) {
    EXT.alarms.onAlarm.addListener((alarm) => {
      if (alarm && alarm.name === REFRESH_ALARM_NAME) {
        safeAsync(handleRefreshAlarm());
      }
    });
  }

  if (EXT && EXT.storage && EXT.storage.onChanged) {
    EXT.storage.onChanged.addListener((changes) => {
      const storageKey = CFG ? CFG.STORAGE_KEY : 'sfprioSettings';
      if (changes && changes[storageKey]) {
        const nextSettings = CFG ? CFG.mergeSettings(changes[storageKey].newValue) : changes[storageKey].newValue;
        safeAsync(syncRefreshAlarm({ settingsOverride: nextSettings }));
      }
    });
  }

  if (EXT && EXT.runtime && EXT.runtime.onMessage) {
    EXT.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.target === 'offscreen') return false;

      if (msg.type === 'SFPRIO_COUNTS') {
        const tabId = sender && sender.tab ? sender.tab.id : null;
        if (typeof tabId !== 'number') {
          sendResponse({ ok: true });
          return false;
        }
        getTabState(tabId)
          .then((prev) => {
            const snapshot = {
              counts: msg.counts || {},
              enabled: Boolean(msg.enabled),
              activePulses: Number(msg.activePulses) || 0,
              boardActive: Boolean(msg.boardActive),
              kanbanVisible: Boolean(msg.kanbanVisible),
              pageMode: typeof msg.pageMode === 'string' ? msg.pageMode : 'none',
              windowId: sender.tab ? sender.tab.windowId : (prev ? prev.windowId : null),
              lastRefreshAt: Number(msg.lastRefreshAt) || (prev && prev.lastRefreshAt) || 0,
              lastRefreshStatus: typeof msg.lastRefreshStatus === 'string'
                ? msg.lastRefreshStatus
                : ((prev && prev.lastRefreshStatus) || 'idle'),
              lastRefreshReason: typeof msg.lastRefreshReason === 'string'
                ? msg.lastRefreshReason
                : ((prev && prev.lastRefreshReason) || ''),
              failCount: 0,
              updatedAt: Date.now(),
            };
            setTabState(tabId, snapshot);
            updateBadge(tabId, snapshot.counts, snapshot.enabled, snapshot.activePulses);
            return syncRefreshAlarm();
          })
          .then(() => sendResponse({ ok: true }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }

      if (msg.type === 'SFPRIO_GET_TAB_STATE') {
        const tabId = Number(msg.tabId);
        if (!Number.isFinite(tabId)) {
          sendResponse({ state: null, nextRefreshAt: null });
          return false;
        }
        Promise.all([getTabState(tabId), getAlarm(REFRESH_ALARM_NAME)])
          .then(([state, alarm]) => sendResponse({
            state,
            nextRefreshAt: alarm && alarm.scheduledTime ? alarm.scheduledTime : null,
          }))
          .catch(() => sendResponse({ state: null, nextRefreshAt: null }));
        return true;
      }

      if (msg.type === 'SFPRIO_ALERT_SOUND') {
        playSoundInBackground(msg.sound, msg.volume, msg.priority)
          .then((played) => sendResponse({ played }))
          .catch(() => sendResponse({ played: false }));
        return true;
      }

      if (msg.type === 'SFPRIO_DESKTOP_NOTIFY') {
        showAlertNotification(msg.items, sender && sender.tab ? sender.tab : null)
          .then((shown) => sendResponse({ shown }))
          .catch(() => sendResponse({ shown: false }));
        return true;
      }

      if (msg.type === 'SFPRIO_REFRESH_SCHEDULE_NOW') {
        syncRefreshAlarm({ forceReschedule: true })
          .then((nextRefreshAt) => sendResponse({ ok: true, nextRefreshAt }))
          .catch(() => sendResponse({ ok: false, nextRefreshAt: null }));
        return true;
      }

      return false;
    });
  }

  if (EXT && EXT.tabs && EXT.tabs.onRemoved) {
    EXT.tabs.onRemoved.addListener((tabId) => {
      clearTabState(tabId);
      safeAsync(syncRefreshAlarm());
    });
  }

  if (EXT && EXT.runtime && EXT.runtime.onStartup) {
    EXT.runtime.onStartup.addListener(() => safeAsync(syncRefreshAlarm()));
  }

  if (EXT && EXT.runtime && EXT.runtime.onInstalled) {
    EXT.runtime.onInstalled.addListener(() => safeAsync(syncRefreshAlarm()));
  }
})();
