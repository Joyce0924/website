import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const ADMIN_ORIGIN = "https://project-hami.io";
const OWNER = 220940235;
const COOKIE = "__Host-hami-yearbook";
export const randomToken = () => randomBytes(32).toString("base64url");
const cookie = (value, ttl) =>
  COOKIE + "=" + value + "; Path=/; Max-Age=" + ttl + "; Secure; HttpOnly; SameSite=Lax";
export const clearCookie = () => cookie("", 0);

export function configured(env) {
  const secret = env.YEARBOOK_GITHUB_CLIENT_SECRET || "";
  return (
    !!env.YEARBOOK_GITHUB_CLIENT_ID && /^[!-~]{32,256}$/.test(secret) && new Set(secret).size >= 10
  );
}

// Domain-separated signatures bind the cookie to this app, purpose and deploy secret.
// A GitHub access token is never written into a cookie, a URL, or persistent storage.
function signature(value, env) {
  return createHmac("sha256", env.YEARBOOK_GITHUB_CLIENT_SECRET)
    .update("hami-yearbook-2026:" + env.YEARBOOK_GITHUB_CLIENT_ID + ":" + value)
    .digest("base64url");
}
function issue(kind, data, ttl, env, now) {
  const value = [kind, Math.floor(now() / 1000) + ttl, ...data].join(".");
  return cookie(value + "." + signature(value, env), ttl);
}
function verify(req, kind, env, now) {
  if (!configured(env) || new URL(req.url).origin !== ADMIN_ORIGIN) return null;
  const matches = (req.headers.get("cookie") || "")
    .split(/;\s*/)
    .filter((c) => c.startsWith(COOKIE + "="));
  if (matches.length !== 1) return null;
  const fields = matches[0].slice(COOKIE.length + 1).split(".");
  if (fields.length !== 5 || fields[0] !== kind || Number(fields[1]) <= now() / 1000) return null;
  const mac = Buffer.from(fields.pop());
  const expected = Buffer.from(signature(fields.join("."), env));
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
  return fields.slice(2);
}

export function startFlow(env, now) {
  const state = randomToken(),
    verifier = randomToken();
  return { state, verifier, cookie: issue("oauth", [state, verifier], 600, env, now) };
}
export function verifierFor(req, state, env, now) {
  const data = verify(req, "oauth", env, now);
  return data && state === data[0] ? data[1] : null;
}
export function sessionFor(id, env, now) {
  if (id !== OWNER) return null;
  return issue("session", [OWNER, randomToken()], 3600, env, now);
}
export function authorized(req, env = process.env, now = Date.now) {
  const origin = req.headers.get("origin");
  if (origin !== null && origin !== ADMIN_ORIGIN) return false;
  return verify(req, "session", env, now)?.[0] === String(OWNER);
}
