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

  const OFFSCREEN_PATH = 'offscreen.html';
  const TAB_STATE_PREFIX = 'sfprioTab_';
  const memoryTabState = new Map();
  let creatingOffscreen = null;

  function safeAsync(maybePromise) {
    Promise.resolve(maybePromise).catch(() => {});
  }

  function setTabState(tabId, payload) {
    memoryTabState.set(tabId, payload);
    if (chrome.storage && chrome.storage.session) {
      safeAsync(chrome.storage.session.set({ [TAB_STATE_PREFIX + tabId]: payload }));
    }
  }

  async function getTabState(tabId) {
    if (memoryTabState.has(tabId)) return memoryTabState.get(tabId);
    if (chrome.storage && chrome.storage.session) {
      try {
        const res = await chrome.storage.session.get(TAB_STATE_PREFIX + tabId);
        return (res && res[TAB_STATE_PREFIX + tabId]) || null;
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  function clearTabState(tabId) {
    memoryTabState.delete(tabId);
    if (chrome.storage && chrome.storage.session) {
      safeAsync(chrome.storage.session.remove(TAB_STATE_PREFIX + tabId));
    }
  }

  function updateBadge(tabId, counts, enabled, activePulses) {
    if (typeof tabId !== 'number' || !chrome.action) return;

    if (!enabled || !counts) {
      safeAsync(chrome.action.setBadgeText({ tabId, text: '' }));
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
      // Subtle visual cue on the toolbar icon when a brand-new alert is pulsing
      bgColor = p1 > 0 ? '#b91c1c' : '#ea580c';
    }

    safeAsync(chrome.action.setBadgeText({ tabId, text }));
    safeAsync(chrome.action.setBadgeBackgroundColor({ tabId, color: bgColor }));
    if (typeof chrome.action.setBadgeTextColor === 'function') {
      safeAsync(chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' }));
    }
  }

  async function ensureOffscreenDocument() {
    if (!chrome.offscreen || typeof chrome.offscreen.createDocument !== 'function') {
      return false;
    }

    if (typeof chrome.runtime.getContexts === 'function') {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
      });
      if (contexts.length > 0) return true;
    }

    if (creatingOffscreen) {
      await creatingOffscreen;
      return true;
    }

    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Play audio alert chime when a new P1/P2 Salesforce ticket arrives.',
    });

    try {
      await creatingOffscreen;
      return true;
    } catch (err) {
      // If another race already created it, treat as available.
      if (String(err && err.message).includes('single offscreen document')) {
        return true;
      }
      return false;
    } finally {
      creatingOffscreen = null;
    }
  }

  async function playSoundInBackground(sound, volume, priority) {
    // Path 1: Chrome MV3 offscreen document
    if (chrome.offscreen) {
      const ready = await ensureOffscreenDocument();
      if (ready) {
        try {
          const res = await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'PLAY_SOUND',
            sound,
            volume,
            priority,
          });
          if (res && res.played) return true;
        } catch (_) {
          // Fall through
        }
      }
    }

    // Path 2: Firefox MV3 event page has Web Audio API directly via shared/audio.js
    if (globalThis.SFPRIO_AUDIO && typeof globalThis.SFPRIO_AUDIO.playAlertSound === 'function') {
      return globalThis.SFPRIO_AUDIO.playAlertSound(sound, volume, priority);
    }

    return false;
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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

  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId) => clearTabState(tabId));
  }
})();
