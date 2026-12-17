import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const CFG = require(path.join(ROOT, 'shared/config.js'));

test('TOKEN_REGEX matches valid priority tokens and rejects subject lines', () => {
  const valid = [
    ['P1', 'P1'],
    ['P2', 'P2'],
    ['p3', 'P3'],
    ['P4', 'P4'],
    ['R1', 'R1'],
    ['R2 - Critical', 'R2'],
    ['P1 - High Priority', 'P1'],
    ['P3: Medium', 'P3'],
    ['P2 – Urgent', 'P2'],
  ];

  for (const [input, expected] of valid) {
    const m = CFG.TOKEN_REGEX.exec(input);
    assert.ok(m, `Expected "${input}" to match`);
    assert.equal(m[1].toUpperCase(), expected);
  }

  const invalid = [
    'P1 outage at Ogden',
    'P5',
    'R4',
    'Case P1',
    'Priority: P1',
    'P1 - Database cluster down in production',
    '',
  ];

  for (const input of invalid) {
    assert.equal(CFG.TOKEN_REGEX.exec(input), null, `Expected "${input}" NOT to match`);
  }
});

test('mergeSettings sanitizes invalid inputs and preserves valid defaults', () => {
  const merged = CFG.mergeSettings({
    enabled: false,
    tintPercent: 999,
    accentWidthPx: -5,
    colors: { P1: 'not-a-hex', P2: '#112233' },
    focusPriorities: ['P1', 'INVALID', 'P1'],
    alerts: {
      enabled: true,
      priorities: ['P1', 'BOGUS'],
      sound: 'nonexistent',
      volume: 42,
      pulseDurationSec: 999,
      autoRefreshEnabled: false,
      autoRefreshIntervalSec: 17,
      desktopNotification: true,
    },
    keywords: [
      { word: '  VIP  ', color: '#ff00aa', enabled: true },
      { word: 'vip', color: '#000000', enabled: false }, // duplicate case-insensitively
      { word: '', color: '#ffffff', enabled: true },
    ],
  });

  assert.equal(merged.enabled, false);
  assert.equal(merged.tintPercent, 50);
  assert.equal(merged.accentWidthPx, 0);
  assert.equal(merged.colors.P1, CFG.DEFAULT_SETTINGS.colors.P1);
  assert.equal(merged.colors.P2, '#112233');
  assert.deepEqual(merged.focusPriorities, ['P1']);
  assert.deepEqual(merged.alerts.priorities, ['P1']);
  assert.equal(merged.alerts.sound, 'chime');
  assert.equal(merged.alerts.volume, 1);
  assert.equal(merged.alerts.pulseDurationSec, 30);
  assert.equal(merged.alerts.autoRefreshEnabled, false);
  assert.equal(merged.alerts.autoRefreshIntervalSec, 90);
  assert.equal(merged.alerts.desktopNotification, true);
  assert.equal(merged.keywords.length, 1);
  assert.deepEqual(merged.keywords[0], { word: 'VIP', color: '#ff00aa', enabled: true });

  // Valid autoRefreshIntervalSec values are preserved
  const with120 = CFG.mergeSettings({ alerts: { autoRefreshIntervalSec: 120 } });
  assert.equal(with120.alerts.autoRefreshIntervalSec, 120);
  assert.equal(with120.alerts.autoRefreshEnabled, true);
  assert.equal(with120.alerts.desktopNotification, false);
});

test('applyPreset applies colorblind and subtle presets cleanly', () => {
  const base = CFG.mergeSettings(null);
  const cb = CFG.applyPreset(base, 'colorblind');
  assert.equal(cb.preset, 'colorblind');
  assert.equal(cb.colors.P1, '#d55e00');
  assert.equal(cb.colors.P3, '#56b4e9');

  const subtle = CFG.applyPreset(cb, 'subtle');
  assert.equal(subtle.preset, 'subtle');
  assert.equal(subtle.tintPercent, 11);
  assert.equal(subtle.accentWidthPx, 4);
});

test('parseRgb and relativeLuminance distinguish light vs dark card surfaces', () => {
  const white = CFG.parseRgb('rgb(255, 255, 255)');
  assert.ok(white);
  assert.ok(CFG.relativeLuminance(white) > 0.9);

  const darkSlate = CFG.parseRgb('rgba(15, 23, 42, 1)');
  assert.ok(darkSlate);
  assert.ok(CFG.relativeLuminance(darkSlate) < 0.1);

  const transparent = CFG.parseRgb('rgba(0, 0, 0, 0)');
  assert.equal(transparent.a, 0);
});

test('shouldAlertCard handles new arrivals, drag-and-drop, and escalations accurately', () => {
  const known = new Map([
    ['sf:500000000000001', 'P1'],
    ['sf:500000000000002', 'P2'],
    ['sf:500000000000003', 'P3'],
  ]);
  const alertPrios = ['P1', 'P2'];

  // Brand-new P1 & P2 -> alert
  assert.equal(CFG.shouldAlertCard('sf:500000000000099', 'P1', known, alertPrios), true);
  assert.equal(CFG.shouldAlertCard('sf:500000000000098', 'P2', known, alertPrios), true);

  // Brand-new P3 -> do NOT alert
  assert.equal(CFG.shouldAlertCard('sf:500000000000097', 'P3', known, alertPrios), false);

  // Same ID dragged between columns / re-rendered -> do NOT alert
  assert.equal(CFG.shouldAlertCard('sf:500000000000001', 'P1', known, alertPrios), false);
  assert.equal(CFG.shouldAlertCard('sf:500000000000002', 'P2', known, alertPrios), false);

  // Escalations (P3 -> P2, P3 -> P1, P2 -> P1) -> alert!
  assert.equal(CFG.shouldAlertCard('sf:500000000000003', 'P2', known, alertPrios), true);
  assert.equal(CFG.shouldAlertCard('sf:500000000000003', 'P1', known, alertPrios), true);
  assert.equal(CFG.shouldAlertCard('sf:500000000000002', 'P1', known, alertPrios), true);

  // Downgrade (P1 -> P2) -> do NOT alert
  assert.equal(CFG.shouldAlertCard('sf:500000000000001', 'P2', known, alertPrios), false);
});

test('mixColor uses native color-mix() when supported and accurate sRGB rgba() fallback otherwise', () => {
  assert.equal(
    CFG.mixColor('#dc2626', 22, 'rgb(255, 255, 255)', true),
    'color-mix(in srgb, #dc2626 22%, rgb(255, 255, 255))',
  );

  // Pure-JS sRGB fallback over opaque white
  const overWhite = CFG.mixColor('#dc2626', 22, 'rgb(255, 255, 255)', false);
  assert.equal(overWhite, 'rgb(247, 207, 207)');

  // Pure-JS sRGB fallback over transparent (used for pulse halos/borders)
  const overTransparent = CFG.mixColor('#dc2626', 50, 'transparent', false);
  assert.equal(overTransparent, 'rgba(220, 38, 38, 0.5)');

  // Pure-JS sRGB fallback over dark card surface
  const overDark = CFG.mixColor('#3b82f6', 30, 'rgb(15, 23, 42)', false);
  assert.equal(overDark, 'rgb(28, 55, 103)');
});

test('computeRefreshDelayMs applies safe jitter and never drops below 60s', () => {
  assert.equal(CFG.computeRefreshDelayMs(60, () => 0), 60000);
  assert.equal(CFG.computeRefreshDelayMs(60, () => 1), 70000);
  assert.equal(CFG.computeRefreshDelayMs(90, () => 0), 85000);
  assert.equal(CFG.computeRefreshDelayMs(90, () => 1), 100000);
  assert.equal(CFG.computeRefreshDelayMs(120, () => 0.5), 122500);
  // Invalid interval falls back to default 90s
  assert.equal(CFG.computeRefreshDelayMs(10, () => 0), 85000);
});

test('formatAlertNotification builds clean titles and snippets for single, escalated, and batch alerts', () => {
  const single = CFG.formatAlertNotification([
    { key: 'P1', escalated: false, summary: '00142891 · Production API down' },
  ]);
  assert.equal(single.title, 'Incoming P1 Ticket');
  assert.equal(single.message, '00142891 · Production API down');
  assert.equal(single.priority, 'P1');

  const escalated = CFG.formatAlertNotification([
    { key: 'P1', escalated: true, summary: '00142892 · Customer checkout error' },
  ]);
  assert.equal(escalated.title, 'Escalated P1 Ticket');

  const batch = CFG.formatAlertNotification([
    { key: 'P1', escalated: false, summary: '00142891 · Outage' },
    { key: 'P2', escalated: false, summary: '00142899 · Slow login' },
  ]);
  assert.equal(batch.title, '2 Incoming P1/P2 Tickets');
  assert.equal(batch.message, '00142891 · Outage (+1 more)');
  assert.equal(batch.priority, 'P1');

  const empty = CFG.formatAlertNotification([]);
  assert.equal(empty.title, 'Incoming Salesforce Ticket');
});

test('packaging script generates clean browser-specific Chrome, Firefox, and W3C WebExt manifests', () => {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/package.mjs')], { cwd: ROOT });

  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const chromeManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist/chrome/manifest.json'), 'utf8'));
  const firefoxManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist/firefox/manifest.json'), 'utf8'));
  const webextManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist/webext/manifest.json'), 'utf8'));

  // Chrome manifest assertions
  assert.equal(chromeManifest.version, base.version);
  assert.equal(chromeManifest.background.service_worker, 'background.js');
  assert.equal(chromeManifest.background.scripts, undefined);
  assert.equal(chromeManifest.browser_specific_settings, undefined);
  assert.ok(chromeManifest.permissions.includes('offscreen'));
  assert.ok(chromeManifest.permissions.includes('storage'));
  assert.ok(chromeManifest.permissions.includes('alarms'));
  assert.deepEqual(chromeManifest.optional_permissions, ['notifications']);
  assert.ok(fs.existsSync(path.join(ROOT, `dist/sf-kanban-priority-chrome-v${base.version}.zip`)));

  // Firefox manifest assertions
  assert.equal(firefoxManifest.version, base.version);
  assert.deepEqual(firefoxManifest.background.scripts, ['shared/config.js', 'shared/audio.js', 'background.js']);
  assert.equal(firefoxManifest.background.service_worker, undefined);
  assert.ok(firefoxManifest.browser_specific_settings?.gecko?.id);
  assert.equal(firefoxManifest.browser_specific_settings?.gecko?.strict_min_version, '140.0');
  assert.deepEqual(firefoxManifest.browser_specific_settings?.gecko?.data_collection_permissions, {
    required: ['none'],
  });
  assert.equal(firefoxManifest.permissions.includes('offscreen'), false);
  assert.ok(firefoxManifest.permissions.includes('storage'));
  assert.ok(firefoxManifest.permissions.includes('alarms'));
  assert.deepEqual(firefoxManifest.optional_permissions, ['notifications']);
  assert.equal(fs.existsSync(path.join(ROOT, 'dist/firefox/offscreen.html')), false);
  assert.ok(fs.existsSync(path.join(ROOT, `dist/sf-kanban-priority-firefox-v${base.version}.xpi`)));

  // Vendor-neutral W3C WebExt manifest assertions (Ladybird / Safari / future WECG browsers)
  assert.equal(webextManifest.version, base.version);
  assert.equal(webextManifest.browser_specific_settings, undefined);
  assert.deepEqual(webextManifest.permissions, ['storage', 'alarms']);
  assert.deepEqual(webextManifest.optional_permissions, ['notifications']);
  assert.equal(webextManifest.background.service_worker, 'background.js');
  assert.deepEqual(webextManifest.background.scripts, ['shared/config.js', 'shared/audio.js', 'background.js']);
  assert.equal(fs.existsSync(path.join(ROOT, 'dist/webext/offscreen.html')), false);
  assert.ok(fs.existsSync(path.join(ROOT, `dist/sf-kanban-priority-webext-v${base.version}.zip`)));
});
