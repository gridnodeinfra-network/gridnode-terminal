#!/usr/bin/env node
/*
 * Handler tests for the four WebAuthn edge functions (audit finding 14).
 *
 * Loads the REAL handlers from the webauthn function folders
 * without Deno, following the phase-state harness pattern: the deno.land
 * `serve` import is string-replaced with a capturing stub, the esm.sh
 * imports (supabase-js, @simplewebauthn/server) are replaced with mocks,
 * and the real ../_shared/webauthn.ts is loaded untouched (Node type
 * stripping) against a stubbed Deno.env. Handlers are invoked with
 * synthetic Request objects against an in-memory fake admin client.
 *
 * Covers: F4 exact-match paged user lookup, F10 IP-keyed rate limiting,
 * F18 userVerification required (options + verify), F5 preview origins in
 * verification, S1 malformed challenge token -> 400 (not 500), and
 * challenge single-use (replay rejected).
 *
 * Usage: node scripts/test-webauthn-handlers.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const FUNCTIONS_DIR = path.join(__dirname, '..', 'supabase', 'functions');

// ---------------------------------------------------------------- env ---
globalThis.Deno = {
  env: {
    get: (key) => ({
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      WEBAUTHN_RP_ID: 'gridnode.network',
      WEBAUTHN_RP_NAME: 'GRID//NODE',
    })[key],
  },
};

// ------------------------------------------------- fake admin / database ---
class Query {
  constructor(db, table) {
    this.db = db;
    this.table = table;
    this.op = 'select';
    this.filters = [];
    this.payload = null;
    this.wantSingle = false;
  }
  select() { return this; }
  insert(row) { this.op = 'insert'; this.payload = row; return this; }
  update(patch) { this.op = 'update'; this.payload = patch; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(key, value) { this.filters.push([key, value]); return this; }
  is(key, value) { this.filters.push([key, value]); return this; }
  single() { this.wantSingle = true; return this; }
  maybeSingle() { this.wantSingle = true; return this; }
  matches(row) { return this.filters.every(([k, v]) => row[k] === v); }
  rows() {
    if (this.table === 'webauthn_credentials') return this.db.credentials.filter((r) => this.matches(r));
    if (this.table === 'webauthn_challenges') return [...this.db.challenges.values()].filter((r) => this.matches(r));
    return [];
  }
  exec() {
    if (this.op === 'insert') {
      const row = { ...this.payload };
      if (this.table === 'webauthn_challenges') {
        if (row.used_at === undefined) row.used_at = null; // DB column default
        this.db.challenges.set(row.token_hash, row);
      }
      else if (this.table === 'webauthn_credentials') { row.id = row.id || `row-${this.db.credentials.length + 1}`; this.db.credentials.push(row); }
      else if (this.table === 'webauthn_audit_log') this.db.audits.push(row);
      return { data: null, error: null };
    }
    if (this.op === 'delete') {
      const found = this.rows();
      for (const row of found) this.db.challenges.delete(row.token_hash);
      return { data: this.wantSingle ? (found[0] ?? null) : found, error: null };
    }
    if (this.op === 'update') {
      for (const row of this.rows()) Object.assign(row, this.payload);
      return { data: null, error: null };
    }
    const found = this.rows();
    if (this.wantSingle) return { data: found[0] ?? null, error: found[0] ? null : { message: 'no rows' } };
    return { data: found, error: null };
  }
  then(onFulfilled, onRejected) {
    return Promise.resolve().then(() => this.exec()).then(onFulfilled, onRejected);
  }
}

function newFakeAdmin() {
  const db = { credentials: [], challenges: new Map(), rate: new Map(), audits: [] };
  const usersById = new Map();
  const usersByJwt = new Map();
  const admin = {
    __db: db,
    __addUser(user, jwt) {
      usersById.set(user.id, user);
      if (jwt) usersByJwt.set(jwt, user);
    },
    from: (table) => new Query(db, table),
    rpc: async (name, args) => {
      if (name !== 'webauthn_rate_limit_check') return { data: null, error: new Error('unknown rpc ' + name) };
      const count = (db.rate.get(args.bucket) || 0) + 1;
      db.rate.set(args.bucket, count);
      return { data: count <= args.max_count, error: null };
    },
    auth: {
      getUser: async (jwt) => {
        const user = usersByJwt.get(jwt);
        return user ? { data: { user }, error: null } : { data: { user: null }, error: new Error('bad jwt') };
      },
      admin: {
        getUserById: async (id) => ({ data: { user: usersById.get(id) ?? null }, error: null }),
        generateLink: async () => ({ data: { properties: { hashed_token: 'hashed', verification_type: 'email' } }, error: null }),
      },
      verifyOtp: async () => ({ data: { session: { access_token: 'access-tok', refresh_token: 'refresh-tok' } }, error: null }),
    },
  };
  return admin;
}

// ------------------------------------------------------- webauthn mocks ---
const libCalls = { genAuthnOpts: [], genRegOpts: [], verifyAuthn: [], verifyReg: [] };
let challengeSeq = 0;

function parseClientData(response) {
  try {
    return JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8'));
  } catch { return null; }
}
function uvFlagSet(response) {
  const ad = Buffer.from(response.response.authenticatorData, 'base64url');
  return ad.length > 32 && (ad[32] & 0x04) !== 0;
}
function checkCeremony(opts, response) {
  const cd = parseClientData(response);
  if (!cd) throw new Error('malformed clientDataJSON');
  if (cd.challenge !== opts.expectedChallenge) throw new Error('challenge mismatch');
  if (cd.origin !== opts.expectedOrigin) throw new Error('origin mismatch');
  if (opts.requireUserVerification && !uvFlagSet(response)) throw new Error('user verification required');
}

globalThis.__waLib = {
  generateAuthenticationOptions: async (opts) => {
    libCalls.genAuthnOpts.push(opts);
    return { challenge: `authn-challenge-${++challengeSeq}`, rpId: opts.rpID, allowCredentials: opts.allowCredentials, userVerification: opts.userVerification, timeout: 60000 };
  },
  generateRegistrationOptions: async (opts) => {
    libCalls.genRegOpts.push(opts);
    return {
      challenge: `reg-challenge-${++challengeSeq}`,
      rp: { name: opts.rpName, id: opts.rpID },
      user: { id: opts.userID, name: opts.userName, displayName: opts.userName },
      pubKeyCredParams: [], timeout: 60000,
      excludeCredentials: opts.excludeCredentials,
      authenticatorSelection: opts.authenticatorSelection,
      attestation: 'none',
    };
  },
  verifyAuthenticationResponse: async (opts) => {
    libCalls.verifyAuthn.push(opts);
    checkCeremony(opts, opts.response);
    return { verified: true, authenticationInfo: { newCounter: 7 } };
  },
  verifyRegistrationResponse: async (opts) => {
    libCalls.verifyReg.push(opts);
    checkCeremony(opts, opts.response);
    return { verified: true, registrationInfo: { credentialID: 'new-cred-id', credentialPublicKey: new Uint8Array(32).fill(1), aaguid: 'aaguid-1' } };
  },
};

// GoTrue admin users endpoint stub; scenarios set __waAdminUsers.
globalThis.__waAdminUsers = () => [];
globalThis.fetch = async (url) => {
  const parsed = new URL(String(url));
  if (parsed.pathname === '/auth/v1/admin/users') {
    const page = Number(parsed.searchParams.get('page') || '1');
    const perPage = Number(parsed.searchParams.get('per_page') || '50');
    const users = globalThis.__waAdminUsers(page, perPage);
    return { json: async () => ({ users }) };
  }
  throw new Error('unexpected fetch: ' + url);
};

// ------------------------------------------------------------- loading ---
globalThis.__waHandlers = {};
globalThis.__waAdmin = newFakeAdmin();

async function loadHandler(name) {
  const dir = path.join(FUNCTIONS_DIR, name);
  let src = fs.readFileSync(path.join(dir, 'index.ts'), 'utf8');
  src = src.replace(
    /^import\s*\{\s*serve\s*\}\s*from\s*["']https:\/\/deno\.land[^"']*["'];?/m,
    `const serve = (fn) => { globalThis.__waHandlers['${name}'] = fn; };`
  );
  src = src.replace(
    /^import\s*\{\s*createClient\s*\}\s*from\s*["']https:\/\/esm\.sh\/@supabase\/supabase-js[^"']*["'];?/m,
    'const createClient = () => globalThis.__waAdmin;'
  );
  src = src.replace(
    /^import\s*\{\s*([A-Za-z]+)\s*\}\s*from\s*["']https:\/\/esm\.sh\/@simplewebauthn\/server[^"']*["'];?/m,
    (m, fn) => `const ${fn} = (...args) => globalThis.__waLib.${fn}(...args);`
  );
  if (src.includes('https://esm.sh') || src.includes('https://deno.land')) {
    throw new Error('unstubbed remote import left in ' + name);
  }
  const tmp = path.join(dir, '.handler-under-test.ts');
  fs.writeFileSync(tmp, src);
  try {
    await import(pathToFileURL(tmp).href);
  } finally {
    fs.unlinkSync(tmp);
  }
  const handler = globalThis.__waHandlers[name];
  if (typeof handler !== 'function') throw new Error('serve stub did not capture handler for ' + name);
  return handler;
}

// ------------------------------------------------------------- helpers ---
let failures = 0;
function scenario(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  -- ' + detail : ''));
  if (!ok) failures += 1;
}

async function call(handler, body, { ip = '203.0.113.10', headers = {} } = {}) {
  const req = new Request('http://localhost/functions/v1/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://gridnode.network', 'x-forwarded-for': ip, ...headers },
    body: JSON.stringify(body),
  });
  const res = await handler(req);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* text response */ }
  return { status: res.status, text, json };
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function makeAuthResp({ challenge, origin, uv = true, credId }) {
  const ad = Buffer.alloc(37);
  ad[32] = uv ? 0x05 : 0x01; // UP bit always set; UV bit optional
  return {
    id: credId, rawId: credId, type: 'public-key',
    response: {
      clientDataJSON: b64url(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false })),
      authenticatorData: b64url(ad),
      signature: b64url(Buffer.alloc(64, 2)),
      userHandle: null,
    },
  };
}

function makeAttResp({ challenge, origin, uv = true }) {
  const ad = Buffer.alloc(37);
  ad[32] = uv ? 0x05 : 0x01;
  return {
    id: 'new-cred-id', rawId: 'new-cred-id', type: 'public-key',
    response: {
      clientDataJSON: b64url(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false })),
      attestationObject: b64url(Buffer.alloc(10)),
      authenticatorData: b64url(ad),
      transports: ['internal'],
    },
  };
}

const TARGET = { id: 'user-target', email: 'alice@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' };
const DECOY = { id: 'user-decoy', email: 'malice@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' };
const REG_USER = { id: 'user-reg', email: 'reg@example.test', email_confirmed_at: '2026-01-01T00:00:00Z' };

function seedTargetCredential(admin) {
  admin.__db.credentials.push({
    id: 'row-1', user_id: TARGET.id, credential_id: 'cred-target',
    public_key: b64url(Buffer.alloc(32, 3)), sign_count: 3, transports: [], revoked_at: null,
  });
}

function resetLibCalls() {
  libCalls.genAuthnOpts.length = 0;
  libCalls.genRegOpts.length = 0;
  libCalls.verifyAuthn.length = 0;
  libCalls.verifyReg.length = 0;
}

// ---------------------------------------------------------------- main ---
async function main() {
  const authnOptions = await loadHandler('webauthn-authenticate-options');
  const authnVerify = await loadHandler('webauthn-authenticate-verify');
  const regOptions = await loadHandler('webauthn-register-options');
  const regVerify = await loadHandler('webauthn-register-verify');
  console.log('handlers loaded: all four webauthn functions\n');

  // ---- F4: exact match is not users[0] ----------------------------------
  {
    globalThis.__waAdmin = newFakeAdmin();
    globalThis.__waAdmin.__addUser(TARGET);
    seedTargetCredential(globalThis.__waAdmin);
    resetLibCalls();
    // Substring filter returns the decoy first, the target second.
    globalThis.__waAdminUsers = () => [DECOY, TARGET];
    const res = await call(authnOptions, { email: 'alice@example.com' });
    scenario('F4a exact match found past users[0]',
      res.status === 200 && res.json?.allowCredentials?.[0]?.id === 'cred-target' && !!res.json?.challengeToken,
      `status=${res.status} allow=${JSON.stringify(res.json?.allowCredentials)}`);
    scenario('F18a authentication options require user verification',
      libCalls.genAuthnOpts.at(-1)?.userVerification === 'required',
      `userVerification=${libCalls.genAuthnOpts.at(-1)?.userVerification}`);
  }

  // ---- F4: exact match sits on page 2 ------------------------------------
  {
    globalThis.__waAdmin = newFakeAdmin();
    globalThis.__waAdmin.__addUser(TARGET);
    seedTargetCredential(globalThis.__waAdmin);
    const fillers = Array.from({ length: 50 }, (_, i) => ({ id: `filler-${i}`, email: `alice@example.com.filler${i}@x.test` }));
    globalThis.__waAdminUsers = (page) => (page === 1 ? fillers : [TARGET]);
    const res = await call(authnOptions, { email: 'alice@example.com' });
    scenario('F4b exact match found on page 2',
      res.status === 200 && res.json?.allowCredentials?.[0]?.id === 'cred-target',
      `status=${res.status} allow=${JSON.stringify(res.json?.allowCredentials)}`);
  }

  // ---- F4: no exact match anywhere -> dummy challenge --------------------
  {
    globalThis.__waAdmin = newFakeAdmin();
    seedTargetCredential(globalThis.__waAdmin);
    globalThis.__waAdminUsers = () => [DECOY];
    const res = await call(authnOptions, { email: 'alice@example.com' });
    scenario('F4c unknown account still gets a dummy challenge',
      res.status === 200 && res.json?.allowCredentials?.length === 1 && res.json.allowCredentials[0].id !== 'cred-target' && !!res.json?.challengeToken,
      `status=${res.status} allow=${JSON.stringify(res.json?.allowCredentials)}`);
  }

  // ---- F10: rotating emails from one IP get capped -----------------------
  {
    globalThis.__waAdmin = newFakeAdmin();
    globalThis.__waAdminUsers = () => [];
    const statuses = [];
    for (let i = 1; i <= 21; i++) {
      const res = await call(authnOptions, { email: `rot${i}@x.test` }, { ip: '198.51.100.99' });
      statuses.push(res.status);
    }
    scenario('F10a 21st rotating-email request from one IP is rate limited',
      statuses.slice(0, 20).every((s) => s === 200) && statuses[20] === 429,
      `statuses=${statuses.join(',')}`);
  }

  // ---- F10: one email from many IPs does not lock the victim out ---------
  {
    globalThis.__waAdmin = newFakeAdmin();
    globalThis.__waAdminUsers = () => [];
    const statuses = [];
    for (let i = 1; i <= 21; i++) {
      const res = await call(authnOptions, { email: 'victim@x.test' }, { ip: `198.51.100.${i}` });
      statuses.push(res.status);
    }
    scenario('F10b same email from 21 different IPs is never rate limited',
      statuses.every((s) => s === 200),
      `statuses=${statuses.join(',')}`);
  }

  // ---- helpers for the verify scenarios ----------------------------------
  async function startAuthn(ip) {
    const res = await call(authnOptions, { email: 'alice@example.com' }, { ip });
    if (res.status !== 200) throw new Error('options failed: ' + res.status + ' ' + res.text);
    return { challengeToken: res.json.challengeToken, challenge: res.json.challenge };
  }
  function freshAuthnAdmin() {
    globalThis.__waAdmin = newFakeAdmin();
    globalThis.__waAdmin.__addUser(TARGET);
    seedTargetCredential(globalThis.__waAdmin);
    globalThis.__waAdminUsers = () => [TARGET];
    return globalThis.__waAdmin;
  }

  // ---- F5: preview origin verifies ---------------------------------------
  {
    freshAuthnAdmin();
    const { challengeToken, challenge } = await startAuthn('203.0.113.21');
    const resp = makeAuthResp({ challenge, origin: 'https://abc123.gridnode.pages.dev', credId: 'cred-target' });
    const res = await call(authnVerify, { challengeToken, authResp: resp }, { ip: '203.0.113.21' });
    scenario('F5a per-deploy preview origin verifies',
      res.status === 200 && res.json?.access_token === 'access-tok',
      `status=${res.status} body=${res.text.slice(0, 120)}`);
    // ---- single-use: replaying the same challenge must fail --------------
    const replay = await call(authnVerify, { challengeToken, authResp: resp }, { ip: '203.0.113.21' });
    scenario('challenge is single-use (replay rejected)',
      replay.status === 400 && replay.text === 'challenge already used',
      `status=${replay.status} body=${replay.text.slice(0, 120)}`);
  }

  // ---- F5: production origin verifies ------------------------------------
  {
    freshAuthnAdmin();
    const { challengeToken, challenge } = await startAuthn('203.0.113.22');
    const resp = makeAuthResp({ challenge, origin: 'https://gridnode.network', credId: 'cred-target' });
    const res = await call(authnVerify, { challengeToken, authResp: resp }, { ip: '203.0.113.22' });
    scenario('F5b production origin verifies',
      res.status === 200 && res.json?.access_token === 'access-tok',
      `status=${res.status} body=${res.text.slice(0, 120)}`);
  }

  // ---- F5: unrelated origin still fails ----------------------------------
  {
    freshAuthnAdmin();
    const { challengeToken, challenge } = await startAuthn('203.0.113.23');
    const resp = makeAuthResp({ challenge, origin: 'https://evil.example', credId: 'cred-target' });
    const res = await call(authnVerify, { challengeToken, authResp: resp }, { ip: '203.0.113.23' });
    scenario('F5c unrelated origin is rejected',
      res.status === 400 && res.text === 'verification failed',
      `status=${res.status} body=${res.text.slice(0, 120)}`);
  }

  // ---- F18: verification rejects a response without UV -------------------
  {
    freshAuthnAdmin();
    resetLibCalls();
    const { challengeToken, challenge } = await startAuthn('203.0.113.24');
    const resp = makeAuthResp({ challenge, origin: 'https://gridnode.network', uv: false, credId: 'cred-target' });
    const res = await call(authnVerify, { challengeToken, authResp: resp }, { ip: '203.0.113.24' });
    scenario('F18b authentication verification requires the UV flag',
      res.status === 400 && libCalls.verifyAuthn.length > 0 && libCalls.verifyAuthn.every((c) => c.requireUserVerification === true),
      `status=${res.status} requireUV=${libCalls.verifyAuthn.map((c) => c.requireUserVerification).join(',')}`);
  }

  // ---- S1: malformed challenge token -> 400, not 500 ----------------------
  {
    freshAuthnAdmin();
    const res = await call(authnVerify, { challengeToken: '!!!.@@@', authResp: {} }, { ip: '203.0.113.25' });
    scenario('S1 malformed challenge token returns 400',
      res.status === 400 && res.text === 'bad challenge token',
      `status=${res.status} body=${res.text.slice(0, 120)}`);
  }

  // ---- F18 + F5: registration options and verify --------------------------
  {
    globalThis.__waAdmin = newFakeAdmin();
    globalThis.__waAdmin.__addUser(REG_USER, 'jwt-reg');
    resetLibCalls();
    const opts = await call(regOptions, {}, { headers: { Authorization: 'Bearer jwt-reg' } });
    scenario('F18c registration options require user verification',
      opts.status === 200 && opts.json?.authenticatorSelection?.userVerification === 'required',
      `status=${opts.status} authenticatorSelection=${JSON.stringify(opts.json?.authenticatorSelection)}`);

    const attResp = makeAttResp({ challenge: opts.json.challenge, origin: 'https://xyz789.gridnode.pages.dev', uv: true });
    const res = await call(regVerify, { challengeToken: opts.json.challengeToken, attResp, deviceName: 'Test Key' }, { headers: { Authorization: 'Bearer jwt-reg' } });
    scenario('F5d registration verifies from a preview origin',
      res.status === 200 && res.json?.ok === true && globalThis.__waAdmin.__db.credentials.some((r) => r.user_id === REG_USER.id && r.credential_id === 'new-cred-id'),
      `status=${res.status} body=${res.text.slice(0, 120)} credentials=${globalThis.__waAdmin.__db.credentials.length}`);
  }
  {
    globalThis.__waAdmin = newFakeAdmin();
    globalThis.__waAdmin.__addUser(REG_USER, 'jwt-reg');
    const opts = await call(regOptions, {}, { headers: { Authorization: 'Bearer jwt-reg' } });
    const attResp = makeAttResp({ challenge: opts.json.challenge, origin: 'https://gridnode.network', uv: false });
    const res = await call(regVerify, { challengeToken: opts.json.challengeToken, attResp }, { headers: { Authorization: 'Bearer jwt-reg' } });
    scenario('F18d registration verification requires the UV flag',
      res.status === 400 && res.text === 'verification failed',
      `status=${res.status} body=${res.text.slice(0, 120)}`);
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
