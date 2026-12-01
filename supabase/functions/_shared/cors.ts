// GRID//NODE shared CORS helpers for the non-WebAuthn edge functions.
// Extracted verbatim from the identical copies that lived in delete-account,
// phase-state, pk-curve, and redeem-node-key so the origin policy changes in
// exactly one place. The WebAuthn functions keep their own helpers in
// _shared/webauthn.ts: their policy is env-driven (WEBAUTHN_EXPECTED_ORIGINS)
// and deliberately different.

const ALLOWED_ORIGINS = [
  "https://gridnode.network",
  "https://www.gridnode.network",
  "http://localhost:3000",
  "http://localhost:8080",
  "http://127.0.0.1:3000",
  "http://127.0.0.1:8080",
];

export function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  return /^https:\/\/[a-z0-9-]+\.gridnode\.pages\.dev$/.test(origin);
}

export function corsHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type",
    "Access-Control-Max-Age": "86400",
  };
  const origin = req.headers.get("origin");
  if (isAllowedOrigin(origin)) headers["Access-Control-Allow-Origin"] = origin!;
  return headers;
}
