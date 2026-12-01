#!/usr/bin/env node
/*
 * Finding 20 regression test: pk-curve range clamp + timestamp precompute.
 *
 * Loads the REAL handler from supabase/functions/pk-curve/index.ts without
 * Deno (same serve-stub harness as test-phase-state-med-mixing.cjs).
 *
 * Scenarios:
 *  - rangeDays of -5, 0, 30, 10000 and the '2w' preset resolve to spans
 *    of 8, 8, 37, 372 and 21 days (resolved range clamped to 1..365),
 *    with nowIndex always inside the points array.
 *  - With PK_CURVE_INDEX pointed at the pre-fix source, the same normal
 *    inputs must produce byte-identical points/markers/nowIndex (the
 *    precompute refactor changes no output), while rangeDays -5 shows
 *    the original defect (negative nowIndex) that the clamp fixes.
 *
 * Usage:
 *   node scripts/test-pk-curve-range.cjs
 *   PK_CURVE_INDEX=/tmp/pk-curve-prefix.ts node scripts/test-pk-curve-range.cjs
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const SOURCE =
  process.env.PK_CURVE_INDEX ||
  path.join(__dirname, '..', 'supabase', 'functions', 'pk-curve', 'index.ts');
const IS_PREFIX = Boolean(process.env.PK_CURVE_INDEX);
const NOW = Date.parse('2026-11-20T12:00:00Z');
const DAY_MS = 86400000;

async function loadHandler() {
  const raw = fs.readFileSync(SOURCE, 'utf8');
  const stub = 'const serve = (fn) => { globalThis.__pkCurveHandler = fn; };';
  const replaced = raw.replace(
    /^import\s*\{\s*serve\s*\}\s*from\s*["']https:\/\/deno\.land[^"']*["'];?/m,
    stub
  );
  if (replaced === raw) throw new Error('could not stub the deno.land serve import in ' + SOURCE);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-curve-test-'));
  // Mirror the functions tree: the handler imports ../_shared/cors.ts, so
  // the temp copy must sit in a pk-curve/ folder beside a _shared/ copy.
  const fnDir = path.join(dir, 'pk-curve');
  const sharedDir = path.join(dir, '_shared');
  fs.mkdirSync(fnDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, '..', 'supabase', 'functions', '_shared', 'cors.ts'),
    path.join(sharedDir, 'cors.ts')
  );
  const tmp = path.join(fnDir, 'pk-curve.mjs');
  fs.writeFileSync(tmp, replaced);
  await import(pathToFileURL(tmp).href);
  const handler = globalThis.__pkCurveHandler;
  if (typeof handler !== 'function') throw new Error('serve stub did not capture a handler');
  return handler;
}

async function call(handler, body) {
  const req = new Request('http://localhost/functions/v1/pk-curve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://gridnode.network' },
    body: JSON.stringify(body),
  });
  const res = await handler(req);
  return res.json();
}

let failures = 0;
function scenario(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  -- ' + detail : ''));
  if (!ok) failures += 1;
}

const SHOTS = [
  { date: '2026-11-06T12:00:00Z', dose: 2.5, med: 'wegovy_semaglutide' },
  { date: '2026-11-13T12:00:00Z', dose: 2.5, med: 'wegovy_semaglutide' },
  { date: '2026-11-19T12:00:00Z', dose: 5, med: 'wegovy_semaglutide' },
  { date: '2026-11-13T12:00:00Z', dose: 5, med: 'semax' },
];

async function main() {
  const handler = await loadHandler();
  console.log('handler under test: ' + SOURCE + (IS_PREFIX ? ' (pre-fix)' : ''));

  if (!IS_PREFIX) {
    const cases = [
      [-5, 8], [0, 8], [30, 37], [10000, 372], ['2w', 21],
    ];
    for (const [rangeDays, spanDays] of cases) {
      const out = await call(handler, { medId: 'wegovy_semaglutide', shots: SHOTS, rangeDays, now: NOW });
      const span = (out.end - out.start) / DAY_MS;
      const idxOk = out.nowIndex >= 0 && out.nowIndex < out.points.length;
      scenario(
        `rangeDays ${JSON.stringify(rangeDays)} -> span ${spanDays}d, nowIndex in range`,
        span === spanDays && idxOk && out.points.length === 96,
        `span=${span}d nowIndex=${out.nowIndex} points=${out.points.length}`
      );
    }
    // Emit the equivalence fixture for the pre-fix comparison run.
    const curve = await call(handler, { medId: 'wegovy_semaglutide', shots: SHOTS, rangeDays: 30, now: NOW });
    const win = await call(handler, { medId: 'semax', shots: SHOTS, rangeDays: 'all', now: NOW });
    fs.writeFileSync(
      path.join(os.tmpdir(), 'pk-curve-fixture.json'),
      JSON.stringify({ curve, win })
    );
    console.log('  fixture written for the pre-fix equivalence run');
  } else {
    // Pre-fix source: normal inputs must match the fixture exactly...
    const fixture = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'pk-curve-fixture.json'), 'utf8'));
    const curve = await call(handler, { medId: 'wegovy_semaglutide', shots: SHOTS, rangeDays: 30, now: NOW });
    const win = await call(handler, { medId: 'semax', shots: SHOTS, rangeDays: 'all', now: NOW });
    scenario(
      'precompute refactor: curve output identical pre/post fix',
      JSON.stringify(curve) === JSON.stringify(fixture.curve)
    );
    scenario(
      'precompute refactor: window output identical pre/post fix',
      JSON.stringify(win) === JSON.stringify(fixture.win)
    );
    // ...and the negative-range defect must be visible in the old code.
    const bad = await call(handler, { medId: 'wegovy_semaglutide', shots: SHOTS, rangeDays: -5, now: NOW });
    scenario(
      'pre-fix defect documented: rangeDays -5 yields out-of-range nowIndex',
      bad.nowIndex < 0 || bad.nowIndex >= bad.points.length,
      `nowIndex=${bad.nowIndex}`
    );
  }

  console.log(failures === 0 ? '\nPK-CURVE RANGE: OK' : `\nPK-CURVE RANGE: ${failures} failure(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
