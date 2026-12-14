#!/usr/bin/env node
/*
 * Builds clean, browser-specific packages for Chrome (.zip) and Firefox (.xpi)
 * into dist/ with zero external npm dependencies.
 *
 * Usage: node scripts/package.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

const SHARED_FILES = [
  'background.js',
  'content.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'shared/config.js',
  'shared/audio.js',
  'icons/icon16.png',
  'icons/icon48.png',
  'icons/icon128.png',
];

const CHROME_ONLY_FILES = [
  'offscreen.html',
  'offscreen.js',
];

function copyRelative(relPath, targetDir) {
  const src = path.join(ROOT, relPath);
  const dst = path.join(targetDir, relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function buildChromeManifest(base) {
  const m = structuredClone(base);
  delete m.browser_specific_settings;
  if (m.background) {
    delete m.background.scripts;
  }
  return m;
}

function buildFirefoxManifest(base) {
  const m = structuredClone(base);
  if (Array.isArray(m.permissions)) {
    m.permissions = m.permissions.filter((p) => p !== 'offscreen');
  }
  if (m.background) {
    delete m.background.service_worker;
  }
  return m;
}

// Vendor-neutral W3C WebExtensions MV3 manifest (no Chrome offscreen or Firefox gecko keys),
// aimed at future standards-based browsers such as Ladybird, Orion, or Safari converter.
function buildWebExtManifest(base) {
  const m = structuredClone(base);
  delete m.browser_specific_settings;
  if (Array.isArray(m.permissions)) {
    m.permissions = m.permissions.filter((p) => p !== 'offscreen');
  }
  return m;
}

function createZip(sourceDir, outFile) {
  if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
  execFileSync('zip', ['-r', '-q', outFile, '.'], { cwd: sourceDir });
}

function main() {
  const baseManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const version = baseManifest.version;

  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });

  // Chrome build
  const chromeDir = path.join(DIST, 'chrome');
  fs.mkdirSync(chromeDir, { recursive: true });
  for (const f of [...SHARED_FILES, ...CHROME_ONLY_FILES]) {
    copyRelative(f, chromeDir);
  }
  fs.writeFileSync(
    path.join(chromeDir, 'manifest.json'),
    `${JSON.stringify(buildChromeManifest(baseManifest), null, 2)}\n`,
  );
  const chromeZip = path.join(DIST, `sf-kanban-priority-chrome-v${version}.zip`);
  createZip(chromeDir, chromeZip);

  // Firefox build
  const firefoxDir = path.join(DIST, 'firefox');
  fs.mkdirSync(firefoxDir, { recursive: true });
  for (const f of SHARED_FILES) {
    copyRelative(f, firefoxDir);
  }
  fs.writeFileSync(
    path.join(firefoxDir, 'manifest.json'),
    `${JSON.stringify(buildFirefoxManifest(baseManifest), null, 2)}\n`,
  );
  const firefoxXpi = path.join(DIST, `sf-kanban-priority-firefox-v${version}.xpi`);
  createZip(firefoxDir, firefoxXpi);

  // Generic W3C WebExtensions build (Ladybird / Safari / standards-compliant browsers)
  const webextDir = path.join(DIST, 'webext');
  fs.mkdirSync(webextDir, { recursive: true });
  for (const f of SHARED_FILES) {
    copyRelative(f, webextDir);
  }
  fs.writeFileSync(
    path.join(webextDir, 'manifest.json'),
    `${JSON.stringify(buildWebExtManifest(baseManifest), null, 2)}\n`,
  );
  const webextZip = path.join(DIST, `sf-kanban-priority-webext-v${version}.zip`);
  createZip(webextDir, webextZip);

  console.log(`Packaged v${version}:`);
  console.log(`  Chrome : ${path.relative(ROOT, chromeZip)}`);
  console.log(`  Firefox: ${path.relative(ROOT, firefoxXpi)}`);
  console.log(`  WebExt : ${path.relative(ROOT, webextZip)}`);
}

main();
