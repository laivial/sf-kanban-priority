/*
 * Chrome MV3 offscreen document for reliable Web Audio playback
 * (even when the Salesforce tab is in the background or freshly reloaded).
 */
(() => {
  'use strict';

  const EXT = typeof globalThis.browser !== 'undefined' ? globalThis.browser : globalThis.chrome;
  if (!EXT || !EXT.runtime || !EXT.runtime.onMessage) return;

  EXT.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen' || msg.type !== 'PLAY_SOUND') {
      return false;
    }

    globalThis.SFPRIO_AUDIO.playAlertSound(msg.sound, msg.volume, msg.priority)
      .then((played) => sendResponse({ played }))
      .catch(() => sendResponse({ played: false }));

    return true;
  });
})();
