/*
 * SF Kanban Priority Colors: Web Audio API chime synthesizer.
 * Zero external audio assets; works in Chrome offscreen docs, Firefox event pages,
 * popup UI, and (as fallback) in-page content scripts.
 */
((globalScope) => {
  'use strict';

  let sharedCtx = null;
  let suspendTimer = null;

  function getAudioContext() {
    const Ctor = globalScope.AudioContext || globalScope.webkitAudioContext;
    if (!Ctor) return null;
    if (!sharedCtx || sharedCtx.state === 'closed') {
      sharedCtx = new Ctor();
    }
    return sharedCtx;
  }

  function scheduleSuspend(delayMs = 2000) {
    if (suspendTimer) clearTimeout(suspendTimer);
    suspendTimer = setTimeout(() => {
      suspendTimer = null;
      if (sharedCtx && sharedCtx.state === 'running' && typeof sharedCtx.suspend === 'function') {
        sharedCtx.suspend().catch(() => {});
      }
    }, delayMs);
  }

  function scheduleNote(ctx, master, { freq, start, dur, type = 'sine', gain = 0.45, harmonic = 0 }) {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);

    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(gain, start + 0.014);
    env.gain.exponentialRampToValueAtTime(0.0001, start + dur);

    osc.connect(env);
    env.connect(master);
    osc.start(start);
    osc.stop(start + dur + 0.02);

    if (harmonic > 0) {
      const overtone = ctx.createOscillator();
      const overEnv = ctx.createGain();
      overtone.type = 'sine';
      overtone.frequency.setValueAtTime(freq * 2, start);
      overEnv.gain.setValueAtTime(0.0001, start);
      overEnv.gain.linearRampToValueAtTime(gain * harmonic, start + 0.01);
      overEnv.gain.exponentialRampToValueAtTime(0.0001, start + dur * 0.65);
      overtone.connect(overEnv);
      overEnv.connect(master);
      overtone.start(start);
      overtone.stop(start + dur * 0.7);
    }
  }

  async function playAlertSound(soundId = 'chime', volume = 0.7, priority = 'P1') {
    const ctx = getAudioContext();
    if (!ctx) return false;

    if (suspendTimer) {
      clearTimeout(suspendTimer);
      suspendTimer = null;
    }

    try {
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      if (ctx.state !== 'running') {
        return false;
      }

      const safeVol = Math.max(0.02, Math.min(1, Number.isFinite(Number(volume)) ? Number(volume) : 0.7));
      const master = ctx.createGain();
      master.gain.setValueAtTime(safeVol, ctx.currentTime);
      master.connect(ctx.destination);

      const now = ctx.currentTime + 0.02;
      const isP1 = String(priority).toUpperCase() === 'P1';

      switch (soundId) {
        case 'urgent': {
          // Crisp double attention tone (slightly higher & quicker for P1)
          const base = isP1 ? 880 : 740;
          const top = isP1 ? 1318.5 : 1108.7;
          scheduleNote(ctx, master, { freq: base, start: now, dur: 0.14, type: 'triangle', gain: 0.45, harmonic: 0.25 });
          scheduleNote(ctx, master, { freq: top, start: now + 0.13, dur: 0.2, type: 'triangle', gain: 0.5, harmonic: 0.25 });
          scheduleNote(ctx, master, { freq: base, start: now + 0.36, dur: 0.14, type: 'triangle', gain: 0.42, harmonic: 0.2 });
          scheduleNote(ctx, master, { freq: top, start: now + 0.49, dur: 0.32, type: 'triangle', gain: 0.5, harmonic: 0.25 });
          break;
        }
        case 'ping': {
          // Clean resonant bell ping
          const freq = isP1 ? 1046.5 : 880;
          scheduleNote(ctx, master, { freq, start: now, dur: 0.7, type: 'sine', gain: 0.55, harmonic: 0.35 });
          if (isP1) {
            scheduleNote(ctx, master, { freq: freq * 1.5, start: now + 0.06, dur: 0.55, type: 'sine', gain: 0.28 });
          }
          break;
        }
        case 'radar': {
          // Soft ascending three-pip marimba cue
          const notes = isP1 ? [659.25, 880, 1174.66] : [523.25, 659.25, 783.99];
          notes.forEach((f, idx) => {
            scheduleNote(ctx, master, {
              freq: f,
              start: now + idx * 0.12,
              dur: idx === 2 ? 0.4 : 0.18,
              type: 'sine',
              gain: 0.44,
              harmonic: 0.18,
            });
          });
          break;
        }
        case 'chime':
        default: {
          // Warm rising chime; P1 gets an extra bright octave shimmer
          if (isP1) {
            scheduleNote(ctx, master, { freq: 523.25, start: now, dur: 0.32, type: 'triangle', gain: 0.38, harmonic: 0.2 });
            scheduleNote(ctx, master, { freq: 659.25, start: now + 0.1, dur: 0.36, type: 'triangle', gain: 0.42, harmonic: 0.22 });
            scheduleNote(ctx, master, { freq: 783.99, start: now + 0.2, dur: 0.45, type: 'sine', gain: 0.45, harmonic: 0.25 });
            scheduleNote(ctx, master, { freq: 1046.5, start: now + 0.31, dur: 0.65, type: 'sine', gain: 0.48, harmonic: 0.2 });
          } else {
            scheduleNote(ctx, master, { freq: 523.25, start: now, dur: 0.35, type: 'triangle', gain: 0.38, harmonic: 0.18 });
            scheduleNote(ctx, master, { freq: 783.99, start: now + 0.14, dur: 0.55, type: 'sine', gain: 0.44, harmonic: 0.22 });
          }
          break;
        }
      }

      // Suspend OS audio thread once chime playback finishes to save laptop battery.
      scheduleSuspend(2000);
      return true;
    } catch (_) {
      return false;
    }
  }

  function unlockAudio() {
    const ctx = getAudioContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      ctx.resume()
        .then(() => scheduleSuspend(400))
        .catch(() => {});
    }
  }

  globalScope.SFPRIO_AUDIO = {
    playAlertSound,
    unlockAudio,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
