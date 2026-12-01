#!/usr/bin/env node
/*
 * Handler tests for supabase/functions/redeem-node-key/index.ts
 * (Ponytail audit finding 14).
 *
 * Loads the REAL handler without Deno, following the phase-state harness
 * pattern: the deno.land `serve` import and the esm.sh `createClient`
 * import are string-replaced with local stubs, a `Deno.env` global is
 * injected, the result is written to a temp .ts (Node type-stripping
 * handles the annotations), imported, and invoked with synthetic
 * Requests.
 *
 * The DB is a mock client whose rpc() re-implements, in JS, the exact
 * semantics of the SQL functions it stands in for:
 *   node_key_rate_limit_check  (20260914_node_key_ratelimit.sql)
 *   node_key_validate_grant    (20261201120000 burn-on-consume version)
 *   node_key_consume_grant     (20261201120000 burn-on-consume version)
 * So the SQL itself is NOT verified against a live database here; what
 * is verified is the handler's behavior against those semantics,
 * including finding 3 (burn at consume), finding 9 (last-hop rate-limit
 * keying + global bucket + fail-closed), and finding 17 (startup throws
 * without the service-role key).
 *
 * Usage:
 *   node scripts/test-redeem-node-key.cjs
 *   REDEEM_NODE_KEY_INDEX=/tmp/base-index.ts node scripts/test-redeem-node-key.cjs
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const SOURCE =
  process.env.REDEEM_NODE_KEY_INDEX ||
  path.join(__dirname, '..', 'supabase', 'functions', 'redeem-node-key', 'index.ts');

const RESERVATION_MS = 30 * 60 * 1000;
const USER1 = '11111111-1111-4111-8111-111111111111';
const USER2 = '22222222-2222-4222-8222-222222222222';
const CODE = 'NODEABC123';

const FULL_ENV = {
  SUPABASE_URL: 'http://localhost/supabase',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  SUPABASE_ANON_KEY: 'test-anon-key',
};

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// ---------------------------------------------------------------- mock DB

function freshState() {
  return {
    now: Date.now(),
    keys: new Map(), // code_hash -> { max_uses, uses, revoked, expires_at }
    grants: new Map(), // jti -> { code_hash, created_at, consumed_at, consumed_by }
    redemptions: [], // { code_hash, user_id }
    rateLimits: new Map(), // bucket -> { window_start, count }
    rateLimitError: false,
  };
}

function mockRpc(state, name, args) {
  if (name === 'node_key_rate_limit_check') {
    if (state.rateLimitError) {
      return { data: null, error: { message: 'mock rate limit failure' } };
    }
    const windowMs = args.p_window_ms;
    const wstart = Math.floor(state.now / windowMs) * windowMs;
    const row = state.rateLimits.get(args.p_bucket) || { window_start: wstart, count: 0 };
    if (row.window_start !== wstart) {
      row.window_start = wstart;
      row.count = 0;
    }
    row.count += 1;
    state.rateLimits.set(args.p_bucket, row);
    return { data: row.count <= args.p_max, error: null };
  }
  if (name === 'node_key_validate_grant') {
    const r = state.keys.get(args.p_code_hash);
    if (!r) return { data: { ok: false, reason: 'INVALID' }, error: null };
    if (r.revoked) return { data: { ok: false, reason: 'REVOKED' }, error: null };
    if (r.expires_at !== null && r.expires_at < state.now) {
      return { data: { ok: false, reason: 'EXPIRED' }, error: null };
    }
    let reserved = 0;
    for (const g of state.grants.values()) {
      if (
        g.code_hash === args.p_code_hash &&
        g.consumed_at === null &&
        g.created_at > state.now - RESERVATION_MS
      ) {
        reserved += 1;
      }
    }
    if (r.uses + reserved >= r.max_uses) {
      return { data: { ok: false, reason: 'USED_UP' }, error: null };
    }
    // Reserve only: uses is NOT incremented here (finding 3).
    state.grants.set(args.p_jti, {
      code_hash: args.p_code_hash,
      created_at: state.now,
      consumed_at: null,
      consumed_by: null,
    });
    return { data: { ok: true, reason: 'OK' }, error: null };
  }
  if (name === 'node_key_consume_grant') {
    const g = state.grants.get(args.p_jti);
    if (!g) return { data: { ok: false, reason: 'BAD_GRANT' }, error: null };
    if (g.code_hash !== args.p_code_hash) {
      return { data: { ok: false, reason: 'GRANT_MISMATCH' }, error: null };
    }
    if (g.consumed_by !== null) {
      if (g.consumed_by === args.p_user_id) {
        return { data: { ok: true, reason: 'OK', replay: true }, error: null };
      }
      return { data: { ok: false, reason: 'GRANT_USED' }, error: null };
    }
    const r = state.keys.get(args.p_code_hash);
    if (!r) return { data: { ok: false, reason: 'INVALID' }, error: null };
    if (r.uses >= r.max_uses) {
      return { data: { ok: false, reason: 'USED_UP' }, error: null };
    }
    // Burn here, inside the consume transaction (finding 3).
    r.uses += 1;
    g.consumed_at = state.now;
    g.consumed_by = args.p_user_id;
    if (!state.redemptions.some((x) => x.user_id === args.p_user_id)) {
      state.redemptions.push({ code_hash: args.p_code_hash, user_id: args.p_user_id });
    }
    return { data: { ok: true, reason: 'OK', replay: false }, error: null };
  }
  return { data: null, error: { message: 'unknown rpc ' + name } };
}

function installMock(state) {
  globalThis.__nkState = state;
  globalThis.__nkCreateClient = (url, key) => {
    if (key === FULL_ENV.SUPABASE_SERVICE_ROLE_KEY) {
      return { rpc: (name, args) => mockRpc(globalThis.__nkState, name, args) };
    }
    return {
      auth: {
        getUser: async (jwt) => {
          if (typeof jwt === 'string' && jwt.startsWith('jwt:')) {
            return {
              data: {
                user: { id: jwt.slice(4), created_at: '2026-11-01T00:00:00.000Z' },
              },
              error: null,
            };
          }
          return { data: { user: null }, error: { message: 'bad jwt' } };
        },
      },
    };
  };
}

// ------------------------------------------------------------- handler load

async function loadHandler(env) {
  const raw = fs.readFileSync(SOURCE, 'utf8');
  const preamble =
    'globalThis.Deno = { env: { get: (k) => (globalThis.__nkEnv || {})[k] } };\n' +
    'const serve = (fn) => { globalThis.__nkHandler = fn; };\n' +
    'const createClient = (url, key, opts) => globalThis.__nkCreateClient(url, key, opts);\n';
  let replaced = raw.replace(
    /^import\s*\{\s*serve\s*\}\s*from\s*["']https:\/\/deno\.land[^"']*["'];?/m,
    ''
  );
  replaced = replaced.replace(
    /^import\s*\{\s*createClient\s*\}\s*from\s*["']https:\/\/esm\.sh[^"']*["'];?/m,
    ''
  );
  if (replaced.includes('deno.land') || replaced.includes('esm.sh')) {
    throw new Error('could not stub the remote imports in ' + SOURCE);
  }
  globalThis.__nkEnv = env;
  globalThis.__nkHandler = undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redeem-node-key-test-'));
  // Mirror the functions tree: the handler imports ../_shared/cors.ts, so
  // the temp copy must sit in a redeem-node-key/ folder beside a _shared/ copy.
  const fnDir = path.join(dir, 'redeem-node-key');
  const sharedDir = path.join(dir, '_shared');
  fs.mkdirSync(fnDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, '..', 'supabase', 'functions', '_shared', 'cors.ts'),
    path.join(sharedDir, 'cors.ts')
  );
  const tmp = path.join(fnDir, 'redeem-node-key.ts');
  fs.writeFileSync(tmp, preamble + replaced);
  await import(pathToFileURL(tmp).href);
  const handler = globalThis.__nkHandler;
  if (typeof handler !== 'function') {
    throw new Error('serve stub did not capture a handler from ' + SOURCE);
  }
  return handler;
}

async function call(handler, body, headers) {
  const req = new Request('http://localhost/functions/v1/redeem-node-key', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://gridnode.network',
      ...(headers || {}),
    },
    body: JSON.stringify(body),
  });
  const res = await handler(req);
  return { status: res.status, data: await res.json() };
}

// ---------------------------------------------------------------- scenarios

let failures = 0;

function scenario(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  -- ' + detail : ''));
  if (!ok) failures += 1;
}

function seedKey(state, code, maxUses) {
  state.keys.set(sha256Hex(code), {
    max_uses: maxUses,
    uses: 0,
    revoked: false,
    expires_at: null,
  });
  return state.keys.get(sha256Hex(code));
}

async function main() {
  console.log('handler under test: ' + SOURCE);
  console.log('');

  const handler = await loadHandler(FULL_ENV);
  scenario('0 module loads with full env (finding 17 positive control)', true);

  // 1. Validate happy path: grant issued, use NOT burned yet.
  {
    const state = freshState();
    installMock(state);
    const key = seedKey(state, CODE, 1);
    const res = await call(handler, { action: 'validate', code: CODE }, { 'x-forwarded-for': '1.2.3.4' });
    scenario(
      '1 validate happy path (grant returned, use not burned)',
      res.data.ok === true && typeof res.data.grant === 'string' && key.uses === 0,
      'ok=' + res.data.ok + ' uses=' + key.uses
    );

    // 2. Consume happy path: the use burns here, redemption recorded.
    const grant = res.data.grant;
    const consumed = await call(
      handler,
      { action: 'consume', grant },
      { authorization: 'Bearer jwt:' + USER1 }
    );
    scenario(
      '2 validate-then-consume (use burns at consume, redemption recorded)',
      consumed.data.ok === true &&
        key.uses === 1 &&
        state.redemptions.length === 1 &&
        state.redemptions[0].user_id === USER1,
      'ok=' + consumed.data.ok + ' uses=' + key.uses + ' redemptions=' + state.redemptions.length
    );

    // 3a. Replay by the same user: still ok, no second burn.
    const replay = await call(
      handler,
      { action: 'consume', grant },
      { authorization: 'Bearer jwt:' + USER1 }
    );
    scenario(
      '3a consume replay by same user (ok, no second burn)',
      replay.data.ok === true && key.uses === 1 && state.redemptions.length === 1,
      'ok=' + replay.data.ok + ' uses=' + key.uses
    );

    // 3b. Replay by a different user: rejected.
    const stolen = await call(
      handler,
      { action: 'consume', grant },
      { authorization: 'Bearer jwt:' + USER2 }
    );
    scenario(
      '3b consume by different user rejected (GRANT_USED)',
      stolen.status === 400 && stolen.data.ok === false && stolen.data.reason === 'GRANT_USED',
      'status=' + stolen.status + ' reason=' + stolen.data.reason
    );

    // 3c. The key is now genuinely used up for any new validate.
    const again = await call(handler, { action: 'validate', code: CODE }, { 'x-forwarded-for': '1.2.3.4' });
    scenario(
      '3c validate after consumption reports USED_UP',
      again.data.ok === false && again.data.reason === 'USED_UP',
      'reason=' + again.data.reason
    );
  }

  // 4. Abandoned reservation: holds the slot briefly, then releases it.
  {
    const state = freshState();
    installMock(state);
    const key = seedKey(state, CODE, 1);
    const first = await call(handler, { action: 'validate', code: CODE }, { 'x-forwarded-for': '1.2.3.4' });
    const second = await call(handler, { action: 'validate', code: CODE }, { 'x-forwarded-for': '1.2.3.4' });
    scenario(
      '4a live reservation holds the slot (second validate USED_UP, still unburned)',
      first.data.ok === true &&
        second.data.ok === false &&
        second.data.reason === 'USED_UP' &&
        key.uses === 0,
      'first=' + first.data.ok + ' second=' + second.data.reason + ' uses=' + key.uses
    );
    state.now += RESERVATION_MS + 60 * 1000;
    const third = await call(handler, { action: 'validate', code: CODE }, { 'x-forwarded-for': '1.2.3.4' });
    scenario(
      '4b expired reservation releases the key (validate succeeds again)',
      third.data.ok === true && typeof third.data.grant === 'string' && key.uses === 0,
      'ok=' + third.data.ok + ' uses=' + key.uses
    );
  }

  // 5. Rate-limit RPC failure fails closed.
  {
    const state = freshState();
    installMock(state);
    seedKey(state, CODE, 1);
    state.rateLimitError = true;
    const res = await call(handler, { action: 'validate', code: CODE }, { 'x-forwarded-for': '1.2.3.4' });
    scenario(
      '5 rate-limit RPC error fails closed (429 RATE_LIMITED)',
      res.status === 429 && res.data.reason === 'RATE_LIMITED',
      'status=' + res.status + ' reason=' + res.data.reason
    );
  }

  // 6. Spoofed first x-forwarded-for hop must not reset the budget: the
  // bucket is keyed on the last (platform-observed) hop.
  {
    const state = freshState();
    installMock(state);
    let allPassed = true;
    for (let i = 0; i < 20; i++) {
      const res = await call(
        handler,
        { action: 'validate', code: 'NODEZZZZZZ' },
        { 'x-forwarded-for': '10.0.0.' + i + ', 9.9.9.9' }
      );
      if (res.status === 429) allPassed = false;
    }
    const twentyFirst = await call(
      handler,
      { action: 'validate', code: 'NODEZZZZZZ' },
      { 'x-forwarded-for': '10.9.9.9, 9.9.9.9' }
    );
    scenario(
      '6 spoofed first hop does not reset budget (21st request from same last hop is 429)',
      allPassed && twentyFirst.status === 429,
      'first20passed=' + allPassed + ' 21st=' + twentyFirst.status
    );
  }

  // 7. Global bucket trips at attack volume even from fresh IPs.
  {
    const state = freshState();
    installMock(state);
    let allPassed = true;
    for (let i = 0; i < 600; i++) {
      const ip = '8.8.' + (i >> 8) + '.' + (i & 255);
      const res = await call(handler, { action: 'validate', code: 'BAD' }, { 'x-forwarded-for': ip });
      if (res.status === 429) allPassed = false;
    }
    const over = await call(handler, { action: 'validate', code: 'BAD' }, { 'x-forwarded-for': '7.7.7.7' });
    scenario(
      '7 global bucket trips at 600/10min (601st request from a fresh IP is 429)',
      allPassed && over.status === 429,
      'first600passed=' + allPassed + ' 601st=' + over.status
    );
  }

  // 8. Startup refuses to run without the service-role key (finding 17).
  {
    let threw = null;
    try {
      const env = { ...FULL_ENV };
      delete env.SUPABASE_SERVICE_ROLE_KEY;
      await loadHandler(env);
    } catch (err) {
      threw = err;
    }
    scenario(
      '8 startup throws when SUPABASE_SERVICE_ROLE_KEY is unset',
      !!threw && String(threw.message || threw).includes('SUPABASE_SERVICE_ROLE_KEY'),
      threw ? 'error=' + String(threw.message || threw).slice(0, 90) : 'module loaded without throwing'
    );
  }

  console.log('');
  if (failures) {
    console.log(failures + ' scenario(s) FAILED');
    process.exit(1);
  }
  console.log('all scenarios passed');
}

main().catch((err) => {
  console.error('test harness error:', err && err.stack ? err.stack : err);
  process.exit(2);
});
