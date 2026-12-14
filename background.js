/*
 * SF Kanban Priority Colors: background service worker (Chrome) / event page (Firefox).
 *
 * Responsibilities:
 *  1. Update the toolbar icon badge per Salesforce tab (P1 count in red, else P2 in orange, else total).
 *  2. Play incoming ticket alert audio reliably across tabs:
 *     - Chrome: uses an offscreen document (`offscreen.html`) with reason AUDIO_PLAYBACK.
 *     - Firefox: plays directly via Web Audio API loaded in the event page (`shared/audio.js`).
 *  3. Keep latest per-tab board counts in session storage for instant popup display.
 */
(() => {
  'use strict';

  const EXT = typeof globalThis.browser !== 'undefined' ? globalThis.browser : globalThis.chrome;
  const OFFSCREEN_PATH = 'offscreen.html';
  const OFFSCREEN_IDLE_CLOSE_MS = 15000;
  const TAB_STATE_PREFIX = 'sfprioTab_';
  const memoryTabState = new Map();
  let creatingOffscreen = null;
  let offscreenCloseTimer = null;

  function safeAsync(maybePromise) {
    Promise.resolve(maybePromise).catch(() => {});
  }

  function setTabState(tabId, payload) {
    memoryTabState.set(tabId, payload);
    if (EXT && EXT.storage && EXT.storage.session) {
      safeAsync(EXT.storage.session.set({ [TAB_STATE_PREFIX + tabId]: payload }));
    }
  }

  async function getTabState(tabId) {
    if (memoryTabState.has(tabId)) return memoryTabState.get(tabId);
    if (EXT && EXT.storage && EXT.storage.session) {
      try {
        const res = await EXT.storage.session.get(TAB_STATE_PREFIX + tabId);
        return (res && res[TAB_STATE_PREFIX + tabId]) || null;
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  function clearTabState(tabId) {
    memoryTabState.delete(tabId);
    if (EXT && EXT.storage && EXT.storage.session) {
      safeAsync(EXT.storage.session.remove(TAB_STATE_PREFIX + tabId));
    }
  }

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

  if (EXT && EXT.runtime && EXT.runtime.onMessage) {
    EXT.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.target === 'offscreen') return false;

      if (msg.type === 'SFPRIO_COUNTS') {
        const tabId = sender && sender.tab ? sender.tab.id : null;
        if (typeof tabId === 'number') {
          const snapshot = {
            counts: msg.counts || {},
            enabled: Boolean(msg.enabled),
            activePulses: Number(msg.activePulses) || 0,
            boardActive: Boolean(msg.boardActive),
            updatedAt: Date.now(),
          };
          setTabState(tabId, snapshot);
          updateBadge(tabId, snapshot.counts, snapshot.enabled, snapshot.activePulses);
        }
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'SFPRIO_GET_TAB_STATE') {
        const tabId = Number(msg.tabId);
        if (!Number.isFinite(tabId)) {
          sendResponse({ state: null });
          return false;
        }
        getTabState(tabId)
          .then((state) => sendResponse({ state }))
          .catch(() => sendResponse({ state: null }));
        return true;
      }

      if (msg.type === 'SFPRIO_ALERT_SOUND') {
        playSoundInBackground(msg.sound, msg.volume, msg.priority)
          .then((played) => sendResponse({ played }))
          .catch(() => sendResponse({ played: false }));
        return true;
      }

      return false;
    });
  }

  if (EXT && EXT.tabs && EXT.tabs.onRemoved) {
    EXT.tabs.onRemoved.addListener((tabId) => clearTabState(tabId));
  }
})();
