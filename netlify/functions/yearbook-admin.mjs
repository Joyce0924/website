import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  ADMIN_ORIGIN,
  authorized,
  clearCookie,
  configured,
  randomToken,
  sessionFor,
  startFlow,
  verifierFor,
} from "../lib/yearbook-auth.mjs";

const ROOT = "/.netlify/functions/yearbook-admin";
const CALLBACK = ADMIN_ORIGIN + ROOT + "/callback";

async function dashboard() {
  try {
    return await readFile(new URL("../lib/yearbook-dashboard.html", import.meta.url), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // Lambda bundles can relocate the entry point while preserving included files.
    return readFile("netlify/lib/yearbook-dashboard.html", "utf8");
  }
}

function reply(status, html = null, cookie, location) {
  const nonce = randomToken();
  const headers = {
    "Cache-Control": "private, no-store",
    "Netlify-CDN-Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
  };
  if (cookie) headers["Set-Cookie"] = cookie;
  if (location) headers.Location = location;
  if (html) headers["Content-Type"] = "text/html; charset=utf-8";
  return new Response(
    html?.replace(/<script(?=[\s>])/gi, '<script nonce="' + nonce + '"') ?? null,
    { status, headers },
  );
}

function login(message, status = 200, cookie) {
  const action = status === 503 ? "" : `<a href="${ROOT}/login">使用 GitHub 登录</a>`;
  return reply(
    status,
    `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>HAMi 2026 · 年鉴看板</title>
<style>
*{box-sizing:border-box} body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(ellipse at 80% 25%,#095344,transparent 62%),#021d18;color:#f8fff0;font:16px/1.6 system-ui,sans-serif}
main{width:min(440px,90vw);padding:42px 9%;border:1px solid #a1dfc933;background:#032b23b8;border-radius:24px}
b{color:#bffa77;font:600 15px monospace;letter-spacing:.08em}h1{font-size:32px;margin:18px 0 8px}p{color:#c6dcd2;margin:0 0 26px}a{display:block;border-radius:28px;text-align:center;padding:12px 18px;background:#c3ff80;color:#062b20;font-weight:650;text-decoration:none}a:hover{background:#d9ffaf}
</style><main><b>HAMi · YEARBOOK 2026</b><h1>年鉴数据看板</h1><p>${message}</p>${action}</main></html>`,
    cookie,
  );
}

async function githubID(env, fetch, code, verifier) {
  const options = { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000) };
  const token = await fetch("https://github.com/login/oauth/access_token", {
    ...options,
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams({
      client_id: env.YEARBOOK_GITHUB_CLIENT_ID,
      client_secret: env.YEARBOOK_GITHUB_CLIENT_SECRET,
      redirect_uri: CALLBACK,
      code,
      code_verifier: verifier,
    }),
  });
  if (!token.ok) throw new Error();
  const { access_token, error } = await token.json();
  if (error || typeof access_token !== "string" || !access_token) throw new Error();
  const user = await fetch("https://api.github.com/user", {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + access_token,
      "User-Agent": "HAMi-Yearbook-2026",
    },
  });
  if (!user.ok) throw new Error();
  return (await user.json()).id;
}

export function createAdminHandler({
  env = process.env,
  now = Date.now,
  fetch = globalThis.fetch,
  readDashboard = dashboard,
} = {}) {
  return async function admin(req, context) {
    const url = new URL(req.url);
    if (
      context?.deploy?.context !== "production" ||
      context.deploy.published !== true ||
      url.origin !== ADMIN_ORIGIN
    )
      return reply(403);
    const route = url.pathname;
    if (route === ROOT + "/logout") {
      if (req.method !== "POST") return reply(405);
      if (req.headers.get("origin") !== ADMIN_ORIGIN) return reply(403);
      return reply(204, null, clearCookie());
    }
    if (req.method !== "GET") return reply(405);
    if (!configured(env)) return login("暂时无法登录，请稍后再试。", 503);
    if (route === ROOT + "/login") {
      const site = req.headers.get("sec-fetch-site");
      if ((site && !["same-origin", "none"].includes(site)) || url.search) return reply(403);
      const flow = startFlow(env, now);
      const target = new URL("https://github.com/login/oauth/authorize");
      target.search = new URLSearchParams({
        client_id: env.YEARBOOK_GITHUB_CLIENT_ID,
        redirect_uri: CALLBACK,
        scope: "",
        allow_signup: "false",
        state: flow.state,
        code_challenge: createHash("sha256").update(flow.verifier).digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      return reply(303, null, flow.cookie, target.href);
    }
    if (route === ROOT + "/callback") {
      const params = url.searchParams;
      const verifier = verifierFor(req, params.get("state"), env, now);
      const code = params.get("code");
      if (
        !verifier ||
        !code ||
        code.length > 512 ||
        params.has("error") ||
        params.getAll("state").length !== 1 ||
        params.getAll("code").length !== 1
      )
        return login("登录请求无效或已过期，请重新登录。", 400);
      try {
        const id = await githubID(env, fetch, code, verifier);
        const cookie = sessionFor(id, env, now);
        if (!cookie) return login("当前 GitHub 账号无权查看此看板。", 403, clearCookie());
        return reply(303, null, cookie, ROOT);
      } catch {
        return login("未能验证 GitHub 账号，请重新登录。", 502, clearCookie());
      }
    }
    if (route !== ROOT && route !== ROOT + "/") return reply(404);
    if (!authorized(req, env, now)) return login("请使用获授权的 GitHub 账号登录。");
    try {
      return reply(200, await readDashboard());
    } catch {
      return reply(503);
    }
  };
}

export default async function yearbookAdmin(req, context) {
  return createAdminHandler()(req, context);
}
