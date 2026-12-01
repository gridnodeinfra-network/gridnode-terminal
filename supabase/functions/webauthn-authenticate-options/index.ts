import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { generateAuthenticationOptions } from "https://esm.sh/@simplewebauthn/server@10.0.0";
import {
  SUPABASE_URL, SERVICE_ROLE_KEY, RP_ID,
  corsHeaders, json, text, signChallenge, storeChallenge,
  checkRateLimit, recordAudit, clientInfo,
} from "../_shared/webauthn.ts";

async function handle(req: Request): Promise<Response> {
  if (req.method !== "POST") return text("method not allowed", 405);
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const { ip, userAgent } = clientInfo(req);
  const body = await req.json().catch(() => ({}));

  // Email is required: we never enumerate credentials across the whole project.
  const email = String(body.email || "").trim().toLowerCase();
  if (!email) return text("email required", 400);
  // Bucketing: per-IP (caps one source rotating through emails, the same
  // IP-keyed approach as redeem-node-key) plus per IP+email pair. There is
  // deliberately NO email-only bucket: it let anyone lock a victim's
  // passkey sign-in by spraying their address from anywhere.
  if (!(await checkRateLimit(admin, `authn_options_ip:${ip}`, 20, 15 * 60 * 1000)) ||
      !(await checkRateLimit(admin, `authn_options_pair:${ip}:${email}`, 20, 15 * 60 * 1000))) {
    await recordAudit(admin, { event: "authenticate_options", success: false, error: "rate_limited", ip, user_agent: userAgent });
    return text("rate limited", 429);
  }

  // Resolve the account by email via the GoTrue admin endpoint.
  // Anti-oracle: unknown emails and accounts without passkeys receive an
  // externally indistinguishable dummy challenge (null user binding, random
  // credential ID, same 200 shape). No verification can succeed without the
  // real private key; the verify endpoint's signature check is the real gate.
  let boundUserId: string | null = null;
  let allowCredentials: Array<{ id: string; type: string }> = [];
  // The GoTrue filter is a substring search, so the target account can sit
  // anywhere in the result set (or on a later page). Scan every page for an
  // exact email match; checking only users[0] silently broke passkey
  // sign-in whenever another account's email contained the target string.
  let user: { id: string; email?: string } | null = null;
  const perPage = 50;
  for (let page = 1; !user; page++) {
    const adminResponse = await fetch(`${SUPABASE_URL}/auth/v1/admin/users?filter=${encodeURIComponent(email)}&page=${page}&per_page=${perPage}`, {
      headers: { "apikey": SERVICE_ROLE_KEY, "Authorization": `Bearer ${SERVICE_ROLE_KEY}` },
    });
    const adminBody = await adminResponse.json().catch(() => ({}));
    const users = Array.isArray(adminBody.users) ? adminBody.users : [];
    user = users.find((candidate: { email?: string }) => String(candidate.email || "").toLowerCase() === email) ?? null;
    if (users.length < perPage) break;
  }
  if (user) {
    const { data: credentials } = await admin.from("webauthn_credentials")
      .select("credential_id")
      .eq("user_id", user.id)
      .is("revoked_at", null);
    if (credentials?.length) {
      boundUserId = user.id;
      allowCredentials = credentials.map((row: { credential_id: string }) => ({ id: row.credential_id, type: "public-key" }));
    } else {
      await recordAudit(admin, { user_id: user.id, event: "authenticate_options", success: false, error: "no_passkeys", ip, user_agent: userAgent });
    }
  } else {
    await recordAudit(admin, { event: "authenticate_options", success: false, error: "no_user", ip, user_agent: userAgent });
  }
  if (!allowCredentials.length) {
    // Dummy credential ID: syntactically valid, matches nothing on file.
    const dummy = crypto.getRandomValues(new Uint8Array(32));
    const dummyB64 = btoa(String.fromCharCode(...dummy)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    allowCredentials = [{ id: dummyB64, type: "public-key" }];
  }

  const options = await generateAuthenticationOptions({
    rpID: RP_ID,
    allowCredentials,
    userVerification: "required",
  });
  const challengeToken = await signChallenge(options.challenge, boundUserId, "authenticate");
  try {
    await storeChallenge(admin, challengeToken, boundUserId, "authenticate");
  } catch (e) {
    const msg = (e as Error).message;
    await recordAudit(admin, { user_id: boundUserId, event: "authenticate_options", success: false, error: msg.slice(0, 200), ip, user_agent: userAgent });
    return text(`challenge store failed: ${msg}`, 500);
  }
  await recordAudit(admin, { user_id: boundUserId, event: "authenticate_options", success: !!boundUserId, ip, user_agent: userAgent });
  return json({ ...options, challengeToken });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  try {
    const response = await handle(req);
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(corsHeaders(req))) headers.set(key, value);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  } catch (error) {
    console.error("webauthn-authenticate-options", error);
    return new Response("Internal Server Error", { status: 500, headers: corsHeaders(req) });
  }
});
