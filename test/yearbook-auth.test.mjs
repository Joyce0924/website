import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { createAdminHandler } from "../netlify/functions/yearbook-admin.mjs";
import { authorized } from "../netlify/lib/yearbook-auth.mjs";
import { createHandler } from "../netlify/functions/yearbook-stats.mjs";

const origin = "https://project-hami.io";
const root = "/.netlify/functions/yearbook-admin";
const context = { deploy: { context: "production", published: true } };
const env = {
  YEARBOOK_GITHUB_CLIENT_ID: "yearbook-test",
  YEARBOOK_GITHUB_CLIENT_SECRET: randomBytes(20).toString("hex"),
};
const request = (path = "", cookie = "", site = origin) =>
  new Request(site + root + path, { headers: { cookie } });
const cookieOf = (res) => res.headers.get("set-cookie").split(";")[0];
const dashboard = "<title>private test dashboard</title><script>void 0</script>";

function setup(id = 220940235) {
  const calls = [];
  let time = Date.now();
  const now = () => time;
  const token = randomBytes(32).toString("hex");
  const fetch = async (url, options) => {
    calls.push({ url, options });
    if (url === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: token });
    if (url !== "https://api.github.com/user") throw new Error("unexpected endpoint");
    return Response.json({ id, login: "chrisyy29" });
  };
  const handler = createAdminHandler({ env, fetch, now, readDashboard: async () => dashboard });
  const run = (path, cookie) => handler(request(path, cookie), context);
  const start = async () => {
    const res = await run("/login");
    assert.equal(res.status, 303);
    const url = new URL(res.headers.get("location"));
    const state = url.searchParams.get("state");
    return { res, url, cookie: cookieOf(res), callback: "/callback?code=code&state=" + state };
  };
  return { handler, run, start, calls, token, now, advance: (ms) => (time += ms) };
}

test("Dashboard HTML stays server-side for anonymous visitors and non-production hosts", async () => {
  const { handler, run } = setup();
  const landing = await run("");
  const body = await landing.text();
  assert.equal(landing.status, 200);
  assert.match(body, /使用 GitHub 登录/);
  assert.doesNotMatch(body, /private test dashboard/);
  assert.match(landing.headers.get("cache-control"), /no-store/);
  const unconfigured = createAdminHandler({ env: {} });
  assert.equal((await unconfigured(request(), context)).status, 503);
  const weak = createAdminHandler({ env: { ...env, YEARBOOK_GITHUB_CLIENT_SECRET: "replace-me" } });
  assert.equal((await weak(request(), context)).status, 503);
  for (const deploy of [
    { context: "production", published: false },
    { context: "deploy-preview", published: true },
  ]) {
    assert.equal((await handler(request(), { deploy })).status, 403);
  }
  assert.equal(
    (await handler(request("", "", "https://preview.netlify.app"), context)).status,
    403,
  );
  assert.equal((await run("/login?next=https://example.org")).status, 403);
  const other = request("/login");
  other.headers.set("sec-fetch-site", "cross-site");
  assert.equal((await handler(other, context)).status, 403);
});

test("GitHub PKCE and signed HttpOnly cookies gate the dashboard and stats by numeric ID", async () => {
  const { run, start, calls, token, now, advance } = setup();
  const { res, url, cookie, callback } = await start();
  assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
  const p = url.searchParams;
  assert.equal(p.get("redirect_uri"), origin + root + "/callback");
  assert.equal(p.get("code_challenge_method"), "S256");
  assert.equal(p.get("scope"), "");
  assert(!url.href.includes(env.YEARBOOK_GITHUB_CLIENT_SECRET));
  assert.match(
    res.headers.get("set-cookie"),
    /^__Host-.*; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/,
  );
  assert.equal(authorized(request("", cookie), env, now), false);
  const accepted = await run(callback + "&next=https://example.org", cookie);
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.get("location"), root);
  assert.equal(calls.length, 2);
  const exchange = calls[0].options;
  assert.equal(exchange.method, "POST");
  assert.equal(exchange.redirect, "error");
  assert.equal(exchange.body.get("client_secret"), env.YEARBOOK_GITHUB_CLIENT_SECRET);
  assert.equal(exchange.body.get("redirect_uri"), p.get("redirect_uri"));
  const verifier = exchange.body.get("code_verifier");
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), p.get("code_challenge"));
  assert.equal(calls[1].options.headers.Authorization, "Bearer " + token);
  const session = cookieOf(accepted);
  assert.match(accepted.headers.get("set-cookie"), /Max-Age=3600; Secure; HttpOnly; SameSite=Lax/);
  assert(!session.includes(token));
  assert(!session.includes(env.YEARBOOK_GITHUB_CLIENT_SECRET));
  const req = request("", session);
  assert(authorized(req, env, now));
  assert(!authorized(req, { ...env, YEARBOOK_GITHUB_CLIENT_SECRET: "changed" }, now));
  assert(!authorized(request("", session + "x"), env, now));
  assert(!authorized(request("", session, "https://other.example"), env, now));
  const page = await run("", session);
  const content = await page.text();
  assert.match(content, /private test dashboard/);
  const nonce = content.match(/<script nonce="([^"]+)"/)[1];
  assert(page.headers.get("content-security-policy").includes("'nonce-" + nonce + "'"));
  assert(!content.includes(token));
  const readStats = createHandler({
    authorize: (r) => authorized(r, env, now),
    store: { getWithMetadata: async () => null },
  });
  const read = new Request(
    origin + "/.netlify/functions/yearbook-stats?from=2026-01-01&to=2026-01-02",
    { headers: { cookie: session } },
  );
  assert.equal((await readStats(read)).status, 200);
  advance(3600000);
  assert.equal((await readStats(read)).status, 401);
  assert(!authorized(req, env, now));
});

test("No token exchange on mismatched, duplicated, absent, tampered or expired state", async () => {
  const { start, run, calls, advance } = setup();
  const { cookie, callback } = await start();
  for (const [path, value] of [
    [callback, ""],
    [callback, cookie + "x"],
    [callback + "x", cookie],
    [callback + "&state=again", cookie],
    [callback + "&error=access_denied", cookie],
    ["/callback?code=code", cookie],
  ]) {
    assert.equal((await run(path, value)).status, 400);
  }
  advance(600000);
  assert.equal((await run(callback, cookie)).status, 400);
  assert.equal(calls.length, 0);
});

test("Only the exact owner ID can authenticate, irrespective of the login name", async () => {
  for (const id of [42, "220940235", null]) {
    const { start, run } = setup(id);
    const { cookie, callback } = await start();
    const denied = await run(callback, cookie);
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get("set-cookie"), /Max-Age=0/);
    assert.doesNotMatch(await denied.text(), /private test dashboard/);
  }
});

test("Logout requires a same-origin POST and clears the session", async () => {
  const { handler, run } = setup();
  assert.equal((await run("/logout")).status, 405);
  const logout = (o) =>
    handler(
      new Request(origin + root + "/logout", { method: "POST", headers: { origin: o } }),
      context,
    );
  assert.equal((await logout("https://other.example")).status, 403);
  const ok = await logout(origin);
  assert.equal(ok.status, 204);
  assert.match(ok.headers.get("set-cookie"), /Max-Age=0/);
});

test("GitHub failures cannot leak tokens or return a session", async () => {
  const { start } = setup();
  const { callback, cookie } = await start();
  const handler = createAdminHandler({
    env,
    fetch: async () => {
      throw new Error(env.YEARBOOK_GITHUB_CLIENT_SECRET);
    },
  });
  const res = await handler(request(callback, cookie), context);
  assert.equal(res.status, 502);
  assert.match(res.headers.get("set-cookie"), /Max-Age=0/);
  assert(!(await res.text()).includes(env.YEARBOOK_GITHUB_CLIENT_SECRET));
});

test("The deployed dashboard uses nonce-bound inline JS and is inaccessible after logout", async () => {
  const { start, run } = setup();
  const flow = await start();
  const cookie = cookieOf(await run(flow.callback, flow.cookie));
  const handle = createAdminHandler({ env });
  const page = await handle(request("", cookie), context);
  const body = await page.text();
  assert.equal(page.status, 200);
  assert.match(body, /id="overview"/);
  assert.match(body, /id="letters"/);
  assert.doesNotMatch(body, /<script[^>]*\bsrc=/);
  const nonce = /script-src 'nonce-([^']+)'/.exec(page.headers.get("content-security-policy"))[1];
  assert.ok(body.includes('<script nonce="' + nonce + '">'));
  const after = await handle(request(), context);
  assert.doesNotMatch(await after.text(), /id="overview"/);
});
