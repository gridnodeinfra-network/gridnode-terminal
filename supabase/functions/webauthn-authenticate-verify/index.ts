import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { verifyAuthenticationResponse } from "https://esm.sh/@simplewebauthn/server@10.0.0";
import {
  SUPABASE_URL, SERVICE_ROLE_KEY, RP_ID,
  expectedOriginsFor, corsHeaders, json, text, verifyChallengeToken, consumeChallenge,
  checkRateLimit, recordAudit, clientInfo, mintSessionTokens,
  base64UrlToBytes,
} from "../_shared/webauthn.ts";

async function handle(req: Request): Promise<Response> {
  if (req.method !== "POST") return text("method not allowed", 405);
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const sessionClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const { ip, userAgent } = clientInfo(req);
  const body = await req.json().catch(() => ({}));

  const payload = await verifyChallengeToken(body.challengeToken);
  if (!payload) {
    await recordAudit(admin, { event: "authenticate_verify", success: false, error: "bad_challenge_token", ip, user_agent: userAgent });
    return text("bad challenge token", 400);
  }
  if (payload.op !== "authenticate" || !payload.exp || payload.exp < Date.now()) {
    await recordAudit(admin, { event: "authenticate_verify", success: false, error: "stale_challenge", ip, user_agent: userAgent });
    return text("stale challenge", 400);
  }
  if (!(await checkRateLimit(admin, `authn_verify:${ip}`, 15, 15 * 60 * 1000))) {
    await recordAudit(admin, { event: "authenticate_verify", success: false, error: "rate_limited", ip, user_agent: userAgent });
    return text("rate limited", 429);
  }
  let consumed: boolean;
  try {
    consumed = await consumeChallenge(admin, String(body.challengeToken || ""));
  } catch (e) {
    const msg = (e as Error).message;
    await recordAudit(admin, { event: "authenticate_verify", success: false, error: msg.slice(0, 200), ip, user_agent: userAgent });
    return text(`challenge consume failed: ${msg}`, 500);
  }
  if (!consumed) {
    await recordAudit(admin, { event: "authenticate_verify", success: false, error: "challenge_replay", ip, user_agent: userAgent });
    return text("challenge already used", 400);
  }

  const credentialId = String(body.authResp?.id || "");
  const { data: credentialRow } = await admin.from("webauthn_credentials")
    .select("id, user_id, credential_id, public_key, sign_count, transports, revoked_at")
    .eq("credential_id", credentialId)
    .is("revoked_at", null)
    .single();
  if (!credentialRow) {
    await recordAudit(admin, { event: "authenticate_verify", credential_id: credentialId, success: false, error: "unknown_credential", ip, user_agent: userAgent });
    return text("unknown credential", 404);
  }
  // The challenge token's user binding must match the credential's owner.
  if (payload.userId && credentialRow.user_id !== payload.userId) {
    await recordAudit(admin, { user_id: credentialRow.user_id, event: "authenticate_verify", credential_id: credentialId, success: false, error: "user_mismatch", ip, user_agent: userAgent });
    return text("verification failed", 400);
  }
  const { data: { user } } = await admin.auth.admin.getUserById(credentialRow.user_id);
  if (!user) {
    await recordAudit(admin, { event: "authenticate_verify", credential_id: credentialId, success: false, error: "unknown_user", ip, user_agent: userAgent });
    return text("unknown user", 404);
  }
  if (!user.email_confirmed_at && !user.confirmed_at) {
    await recordAudit(admin, { user_id: user.id, event: "authenticate_verify", credential_id: credentialId, success: false, error: "email_not_confirmed", ip, user_agent: userAgent });
    return text("email not confirmed", 403);
  }

  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>> | null = null;
  for (const origin of expectedOriginsFor(body.authResp)) {
    try {
      const attempt = await verifyAuthenticationResponse({
        response: body.authResp,
        expectedChallenge: payload.challenge!,
        expectedOrigin: origin,
        expectedRPID: RP_ID,
        requireUserVerification: true,
        authenticator: {
          credentialID: credentialRow.credential_id,
          credentialPublicKey: base64UrlToBytes(credentialRow.public_key),
          counter: Number(credentialRow.sign_count),
          transports: Array.isArray(credentialRow.transports) ? credentialRow.transports : [],
        },
      });
      if (attempt.verified) { verification = attempt; break; }
    } catch (_) { /* try next allowed origin */ }
  }
  if (!verification?.verified) {
    await recordAudit(admin, { user_id: user.id, event: "authenticate_verify", credential_id: credentialId, success: false, error: "verification_failed", ip, user_agent: userAgent });
    return text("verification failed", 400);
  }

  const { error: counterError } = await admin.from("webauthn_credentials")
    .update({ sign_count: verification.authenticationInfo.newCounter, last_used_at: new Date().toISOString() })
    .eq("id", credentialRow.id);
  if (counterError) {
    await recordAudit(admin, { user_id: user.id, event: "authenticate_verify", credential_id: credentialId, success: false, error: "counter_update_failed", ip, user_agent: userAgent });
    return text("credential update unavailable", 500);
  }

  const tokens = await mintSessionTokens(admin, sessionClient, user.email!);
  if (!tokens) {
    await recordAudit(admin, { user_id: user.id, event: "authenticate_verify", credential_id: credentialId, success: false, error: "session_unavailable", ip, user_agent: userAgent });
    return text("session unavailable", 500);
  }
  const audited = await recordAudit(admin, { user_id: user.id, event: "authenticate_verify", credential_id: credentialId, success: true, ip, user_agent: userAgent });
  if (!audited) return text("audit unavailable", 500);
  return json(tokens);
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  try {
    const response = await handle(req);
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(corsHeaders(req))) headers.set(key, value);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  } catch (error) {
    console.error("webauthn-authenticate-verify", error);
    return new Response("Internal Server Error", { status: 500, headers: corsHeaders(req) });
  }
});
