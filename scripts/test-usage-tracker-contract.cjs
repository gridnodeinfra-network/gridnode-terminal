#!/usr/bin/env node
/* GRID//NODE usage tracker contract test.
 *
 * Loads the REAL js/gridnode-usage.js in Node with mocked storage and
 * fetch, and pins the privacy + identity contract:
 *  - nothing is sent before the legal modal is accepted
 *  - local-only sessions stay silent ("your data stays on this device")
 *  - anonymous visitors with no session evidence stay silent
 *  - signed-in (cloud) sessions send, with the session shapes the app
 *    actually writes today: flat token, nested token under a pattern
 *    key, legacy {cloud:true} record, {type:'cloud'} record
 *  - identified events go through the track_usage_event RPC with the
 *    user's access token, never a self-asserted user_id (finding 6)
 *  - when the RPC is unavailable (migration not applied yet), the
 *    tracker falls back to the legacy direct insert
 *
 * Exit 0 = contract holds. Exit 1 = violation.
 */
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const ROOT = join(__dirname, '..');
const SRC = readFileSync(join(ROOT, 'js', 'gridnode-usage.js'), 'utf8');
const UID = '11111111-2222-3333-4444-555555555555';
const TOKEN = 'test-access-token-0123456789abcdef';
const RPC_URL_PART = '/rest/v1/rpc/track_usage_event';
const TABLE_URL_PART = '/rest/v1/usage_events';

let failures = 0;
const ok = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => { failures++; console.log(`  FAIL  ${m}`); };

function makeStorage(initial) {
  const data = { ...(initial || {}) };
  const storage = {};
  const sync = () => {
    for (const k of Object.keys(storage)) if (!(k in data)) delete storage[k];
    for (const k of Object.keys(data)) storage[k] = data[k];
  };
  sync();
  // Methods are non-enumerable: Object.keys(storage) must list only the
  // stored keys, because the tracker scans them for sb-*-auth-token.
  Object.defineProperties(storage, {
    getItem: { enumerable: false, value: (k) => (k in data ? data[k] : null) },
    setItem: { enumerable: false, value: (k, v) => { data[k] = String(v); sync(); } },
    removeItem: { enumerable: false, value: (k) => { delete data[k]; sync(); } },
  });
  return storage;
}

/* rpcMode: 'ok' | 'http-error' | 'reject' — how the RPC endpoint answers. */
function makeEnv({ local = {}, session = {}, rpcMode = 'ok' } = {}) {
  const calls = [];
  global.window = globalThis;
  global.GN_VERSION = { semver: 'test' };
  delete global.GN_USAGE;
  global.localStorage = makeStorage(local);
  global.sessionStorage = makeStorage(session);
  global.document = {
    referrer: '',
    documentElement: { lang: 'en' },
    addEventListener() {},
  };
  global.location = { pathname: '/', hostname: 'gridnode.network' };
  global.fetch = (url, opts) => {
    calls.push({ url, headers: opts.headers || {}, body: JSON.parse(opts.body || '{}') });
    if (String(url).includes(RPC_URL_PART)) {
      if (rpcMode === 'reject') return Promise.reject(new Error('network down'));
      if (rpcMode === 'http-error') return Promise.resolve({ ok: false, status: 404 });
    }
    return Promise.resolve({ ok: true, status: 201 });
  };
  eval(SRC);
  return { calls };
}

const flush = async () => { await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); };
const rpcCalls = (calls) => calls.filter((c) => c.url.includes(RPC_URL_PART));
const tableCalls = (calls) => calls.filter((c) => c.url.includes(TABLE_URL_PART));
const flatToken = JSON.stringify({ access_token: TOKEN, refresh_token: 'r', user: { id: UID } });

async function main() {
  // 1. Cloud session, flat token under the exact key -> RPC, identified.
  {
    const { calls } = makeEnv({ local: { gn_legal_accept_v1: '1', 'sb-quwbmhxgteyykujydvii-auth-token': flatToken } });
    await flush();
    const rpc = rpcCalls(calls);
    rpc.length === 2 && tableCalls(calls).length === 0
      ? ok('cloud flat token: session_start + page_view go to the RPC only')
      : fail(`cloud flat token: expected 2 RPC calls, got ${rpc.length} RPC / ${tableCalls(calls).length} table`);
    rpc.every((c) => c.headers.Authorization === `Bearer ${TOKEN}`)
      ? ok('cloud flat token: RPC carries the user access token')
      : fail('cloud flat token: RPC missing the user access token');
    rpc.every((c) => !('user_id' in c.body) && !('p_user_id' in c.body))
      ? ok('cloud flat token: RPC body asserts no user_id (server derives it)')
      : fail('cloud flat token: RPC body must not carry a user_id');
    rpc.map((c) => c.body.p_event).sort().join(',') === 'page_view,session_start'
      ? ok('cloud flat token: RPC events are session_start + page_view')
      : fail(`cloud flat token: unexpected RPC events ${JSON.stringify(rpc.map((c) => c.body.p_event))}`);
  }

  // 2. Cloud session, nested token under a different sb-* key -> pattern scan finds it.
  {
    const nested = JSON.stringify({ currentSession: { access_token: TOKEN, user: { id: UID } } });
    const { calls } = makeEnv({ local: { gn_legal_accept_v1: '1', 'sb-otherref-auth-token': nested } });
    await flush();
    rpcCalls(calls).length === 2
      ? ok('cloud nested token under pattern key: RPC used')
      : fail(`cloud nested token: expected 2 RPC calls, got ${rpcCalls(calls).length}`);
  }

  // 3. RPC answers 404 (migration not applied yet) -> legacy direct insert fallback.
  {
    const { calls } = makeEnv({ local: { gn_legal_accept_v1: '1', 'sb-quwbmhxgteyykujydvii-auth-token': flatToken }, rpcMode: 'http-error' });
    await flush();
    const table = tableCalls(calls);
    table.length === 2 && table.every((c) => c.body.user_id === UID)
      ? ok('RPC 404: falls back to direct insert with the session user_id')
      : fail(`RPC 404: expected 2 fallback inserts with user_id, got ${table.length}`);
  }

  // 4. RPC network failure -> same fallback.
  {
    const { calls } = makeEnv({ local: { gn_legal_accept_v1: '1', 'sb-quwbmhxgteyykujydvii-auth-token': flatToken }, rpcMode: 'reject' });
    await flush();
    tableCalls(calls).length === 2
      ? ok('RPC network error: falls back to direct insert')
      : fail(`RPC reject: expected 2 fallback inserts, got ${tableCalls(calls).length}`);
  }

  // 5. Local-only session record -> silence.
  {
    const local = { gn_legal_accept_v1: '1', gn_session_v2: JSON.stringify({ type: 'local', user: { id: 'local' } }) };
    const { calls } = makeEnv({ local });
    await flush();
    calls.length === 0
      ? ok('local-only session: nothing sent')
      : fail(`local-only session: expected silence, got ${calls.length} calls`);
  }

  // 6. Legal not accepted -> silence even with a cloud token.
  {
    const { calls } = makeEnv({ local: { 'sb-quwbmhxgteyykujydvii-auth-token': flatToken } });
    await flush();
    calls.length === 0
      ? ok('legal not accepted: nothing sent')
      : fail(`legal gate: expected silence, got ${calls.length} calls`);
  }

  // 7. No session evidence at all -> silence (pre-existing gate semantics).
  {
    const { calls } = makeEnv({ local: { gn_legal_accept_v1: '1' } });
    await flush();
    calls.length === 0
      ? ok('no session record and no token: nothing sent')
      : fail(`anonymous: expected silence, got ${calls.length} calls`);
  }

  // 8. Legacy {cloud:true} record, no token -> direct insert, user_id null.
  {
    const local = { gn_legal_accept_v1: '1', gn_session_v2: JSON.stringify({ cloud: true }) };
    const { calls } = makeEnv({ local });
    await flush();
    const table = tableCalls(calls);
    table.length === 2 && table.every((c) => c.body.user_id === null) && rpcCalls(calls).length === 0
      ? ok('legacy {cloud:true} record: direct insert with user_id null')
      : fail(`legacy record: expected 2 anonymous direct inserts, got ${table.length} table / ${rpcCalls(calls).length} RPC`);
  }

  // 9. {type:'cloud'} record, no token -> direct insert, user_id null.
  {
    const local = { gn_legal_accept_v1: '1', gn_session_v2: JSON.stringify({ type: 'cloud', user: { id: UID } }) };
    const { calls } = makeEnv({ local });
    await flush();
    const table = tableCalls(calls);
    table.length === 2 && table.every((c) => c.body.user_id === null)
      ? ok('{type:cloud} record without token: direct insert with user_id null')
      : fail(`cloud record no token: expected 2 anonymous direct inserts, got ${table.length}`);
  }

  // 10. Manual track: auth_method rides the RPC; a user_id in extra is ignored.
  {
    const { calls } = makeEnv({ local: { gn_legal_accept_v1: '1', 'sb-quwbmhxgteyykujydvii-auth-token': flatToken } });
    await flush();
    calls.length = 0;
    window.GN_USAGE.track('auth_success', { auth_method: 'passkey', user_id: 'forged-id' });
    await flush();
    const rpc = rpcCalls(calls);
    rpc.length === 1 && rpc[0].body.p_auth_method === 'passkey' && !('p_user_id' in rpc[0].body)
      ? ok('manual track: auth_method sent via RPC, forged user_id in extra ignored')
      : fail(`manual track: unexpected calls ${JSON.stringify(calls.map((c) => c.url))}`);
  }

  console.log(failures === 0 ? '\nUSAGE TRACKER CONTRACT: OK' : `\nUSAGE TRACKER CONTRACT: ${failures} violation(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
