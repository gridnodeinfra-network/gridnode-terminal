#!/usr/bin/env node
/* GRID//NODE Phase 1 build pipeline.
 *
 * Assembles dist/ from the working tree WITHOUT reorganizing it:
 *   0. `npm run build` first regenerates js/gridnode-bundle.js and the lazy
 *      chunks via scripts/build-bundle.sh, so dist/ can never ship a stale
 *      bundle built from older module sources.
 *   1. Computes a single BUILD_ID (date + git short SHA).
 *   2. Stamps every ?v= query in index.html with the BUILD_ID.
 *   3. Stamps sw.js (RELEASE + CACHE_NAME derived from BUILD_ID).
 *   4. Stamps js/gridnode-version.js (APP_BUILD + release) so the runtime
 *      window.GN_VERSION.release always matches the deployed build — the
 *      whatsnew changelog popup keys off this value.
 *   5. Stamps the __CURRENT_BUILD__ placeholder key in
 *      js/gridnode-whatsnew.js with the BUILD_ID, and FAILS if no
 *      placeholder entry exists: every update must ship changelog notes.
 *   6. Copies index.html, sw.js, _headers, manifest.json, js/, css/,
 *      assets/, i18n/ into dist/ preserving paths.
 *
 * Why not `vite build` here? Vite's default pipeline bundles CSS into a
 * hashed asset, rewrites asset URLs, and drops the classic <script> files
 * from dist/ — a broken page and a changed asset graph. The legacy page's
 * hand-managed asset graph (?v= stamps + SW precache list) is preserved
 * byte-for-byte in Phase 1. Vite's job in this phase is `npm run dev`
 * (hot-reload dev server) and `npm run preview` (serve dist/ for QA).
 * The bundling decision belongs to a later phase, verified by the
 * visual regression guard (npm run visual:compare).
 *
 * Usage: npm run build
 * Output: dist/
 */
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isExcluded } from './dist-exclusions.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');

function buildId() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  let sha = 'nogit';
  try {
    sha = execSync('git rev-parse --short HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
    // Untracked scratch dirs (e.g. invite-kit/) must not taint the stamp;
    // only tracked modifications mean "built from uncommitted changes".
    const dirty = execSync('git status --porcelain --untracked-files=no', { cwd: ROOT, encoding: 'utf8' }).trim();
    if (dirty) sha += '-dirty';
  } catch { /* not a git checkout; date-only id */ }
  return `${date}.${sha}`;
}

const BUILD_ID = buildId();
const CACHE_NAME = 'gridnode-shell-' + BUILD_ID.replace(/\./g, '-');
console.log(`BUILD_ID=${BUILD_ID}`);

// 0a. Version integrity — v0.15.41 systemic fix. The version users see comes
//     from js/gridnode-version.js (APP_VERSION/semver). The build FAILS unless
//     it matches package.json exactly, so the displayed version can never go
//     stale again (the 0.15.36 freeze regression).
const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
{
  const versionSrc = readFileSync(join(ROOT, 'js', 'gridnode-version.js'), 'utf8');
  const hasAppVersion = new RegExp(`APP_VERSION:\\s*'${PKG_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`).test(versionSrc);
  const hasSemver = new RegExp(`semver:\\s*'${PKG_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`).test(versionSrc);
  if (!hasAppVersion || !hasSemver) {
    throw new Error(`js/gridnode-version.js is stale: APP_VERSION/semver must equal package.json version ${PKG_VERSION} (bump both together)`);
  }
  console.log(`version check: js/gridnode-version.js matches package.json ${PKG_VERSION}`);
}

// 0. index.html — assemble from html/partials/ (Phase 3 refactor). The
//    committed index.html is a generated artifact; the partials are the
//    source of truth. Assembly is byte-identical by construction.
const htmlPath = join(ROOT, 'index.html');
const partialOrder = JSON.parse(readFileSync(join(ROOT, 'html/partials/order.json'), 'utf8'));
const assembledHtml = partialOrder.map(name => readFileSync(join(ROOT, 'html/partials', name), 'utf8')).join('');
const generatedBanner = '<!-- GENERATED FILE — DO NOT EDIT. Source lives in html/partials/. Edits here are overwritten on build. -->\n';
writeFileSync(htmlPath, generatedBanner + assembledHtml);
console.log(`index.html: assembled from ${partialOrder.length} partials`);

// 1. index.html — stamp every ?v= query (scripts + stylesheets)
let html = readFileSync(htmlPath, 'utf8');
const stampRe = /\?v=\d{8}\.[\da-z-]+/g;
const stamped = (html.match(stampRe) || []).length;
if (stamped === 0) throw new Error('No ?v= stamps found in index.html — pattern drift?');
html = html.replace(stampRe, `?v=${BUILD_ID}`);
console.log(`index.html: ${stamped} version stamps -> ?v=${BUILD_ID}`);

// 2. sw.js — stamp RELEASE + derive CACHE_NAME from BUILD_ID
const swPath = join(ROOT, 'sw.js');
let sw = readFileSync(swPath, 'utf8');
if (!/const RELEASE = '[^']*'/.test(sw)) throw new Error('sw.js RELEASE pattern not found');
if (!/const CACHE_NAME = '[^']*'/.test(sw)) throw new Error('sw.js CACHE_NAME pattern not found');
sw = sw.replace(/const RELEASE = '[^']*'/, `const RELEASE = '${BUILD_ID}'`);
sw = sw.replace(/const CACHE_NAME = '[^']*'/, `const CACHE_NAME = '${CACHE_NAME}'`);
console.log(`sw.js: RELEASE=${BUILD_ID} CACHE_NAME=${CACHE_NAME}`);

// 3. Assemble dist/
mkdirSync(DIST, { recursive: true });
writeFileSync(join(DIST, 'index.html'), html);
writeFileSync(join(DIST, 'sw.js'), sw);

const copies = ['_headers', 'manifest.json'];
const dirs = ['js', 'css', 'assets', 'i18n'];
for (const f of copies) {
  const src = join(ROOT, f);
  if (!existsSync(src)) throw new Error(`missing required file: ${f}`);
  cpSync(src, join(DIST, f));
}
for (const d of dirs) {
  const src = join(ROOT, d);
  if (!existsSync(src)) throw new Error(`missing required dir: ${d}/`);
  cpSync(src, join(DIST, d), {
    recursive: true,
    // Deploy-waste prune: repo-only files (bundle sources, brand design
    // sources/proofs, duplicate root assets) never ship to production.
    filter: (p) => !isExcluded(relative(ROOT, p)),
  });
}
// Remove stale excluded files left over from builds predating the prune.
// (cpSync's filter only skips fresh copies; it never deletes dest files.)
// dist/ mirrors the repo layout, so paths relative to DIST match the list.
function pruneStale(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    const rel = relative(DIST, p);
    if (isExcluded(rel)) { rmSync(p, { recursive: true, force: true }); continue; }
    if (statSync(p).isDirectory()) pruneStale(p);
  }
}
pruneStale(DIST);

// 4. js/gridnode-version.js — stamp APP_BUILD + release with BUILD_ID (dist
// copy only; the source stays a template). Without this the runtime release
// goes stale and the whatsnew popup never fires (Sept 2026 regression).
const versionSrc = readFileSync(join(ROOT, 'js', 'gridnode-version.js'), 'utf8');
if (!/APP_BUILD:\s*'[^']*'/.test(versionSrc)) throw new Error('gridnode-version.js APP_BUILD pattern not found');
if (!/(^|[\s{,])release:\s*'[^']*'/.test(versionSrc)) throw new Error('gridnode-version.js release pattern not found');
const versionStamped = versionSrc
  .replace(/(APP_BUILD:\s*')[^']*(')/, `$1${BUILD_ID}$2`)
  .replace(/((?:^|[\s{,])release:\s*')[^']*(')/, `$1${BUILD_ID}$2`);
writeFileSync(join(DIST, 'js', 'gridnode-version.js'), versionStamped);
console.log(`gridnode-version.js: APP_BUILD/release -> ${BUILD_ID}`);

// 5. js/gridnode-whatsnew.js — stamp the __CURRENT_BUILD__ placeholder key
// with the real BUILD_ID (dist copy only). FAILS when no placeholder entry
// exists: every update must ship changelog notes with its popup.
const wnDistPath = join(DIST, 'js', 'gridnode-whatsnew.js');
let wn = readFileSync(wnDistPath, 'utf8');
if (!wn.includes("'__CURRENT_BUILD__'")) throw new Error('gridnode-whatsnew.js has no __CURRENT_BUILD__ changelog entry — every release must ship changelog notes');
wn = wn.split("'__CURRENT_BUILD__'").join(`'${BUILD_ID}'`);
writeFileSync(wnDistPath, wn);
console.log(`gridnode-whatsnew.js: __CURRENT_BUILD__ -> '${BUILD_ID}'`);

// 6. js/gridnode-native.js — stamp the runtime `const V` cache-buster with
// the real BUILD_ID (dist copy only; the source stays a template). Without
// this the runtime-built asset URLs (?v= on native CSS + SW registration)
// keep a stale version forever.
const nativeDistPath = join(DIST, 'js', 'gridnode-native.js');
let native = readFileSync(nativeDistPath, 'utf8');
if (!/const V = '[^']*'/.test(native)) throw new Error('gridnode-native.js const V pattern not found');
native = native.replace(/const V = '[^']*'/, `const V = '${BUILD_ID}'`);
writeFileSync(nativeDistPath, native);
console.log(`gridnode-native.js: const V -> '${BUILD_ID}'`);

console.log(`dist/: index.html, sw.js, ${copies.join(', ')}, ${dirs.map(d => d + '/').join(', ')}`);
console.log('BUILD OK');
