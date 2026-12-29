import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import production, { createHandler } from "../netlify/functions/yearbook-stats.mjs";

const authorize = () => true;
const origin = "https://project-hami.io";
const path = "/.netlify/functions/yearbook-stats";
const range = "?from=2026-12-01&to=2026-12-31";
const now = () => new Date("2026-12-28T15:59:59.999Z");
const batch = (counts = { page_view: 1 }) => ({
  id: randomBytes(16).toString("hex"),
  lang: "zh",
  device: "mobile",
  counts,
});
const get = (query = range, host = origin) => new Request(host + path + query);
function post(data, host = origin) {
  return new Request(host + path, {
    method: "POST",
    headers: { "content-type": "application/json; charset=UTF-8", origin: host },
    body: typeof data === "string" ? data : JSON.stringify(data),
  });
}

function memoryStore() {
  const db = new Map();
  let version = 0;
  return {
    db,
    async getWithMetadata(key, options) {
      assert.deepEqual(options, { type: "json", consistency: "strong" });
      return structuredClone(db.get(key) ?? null);
    },
    async set(key, value, condition) {
      const data = JSON.parse(value);
      const previous = db.get(key);
      if (!previous) assert.deepEqual(condition, { onlyIfNew: true });
      else if (condition.onlyIfNew || condition.onlyIfMatch !== previous.etag) {
        return { modified: false };
      }
      const etag = '"' + ++version + '"';
      db.set(key, { data: structuredClone(data), etag });
      return { modified: true, etag };
    },
  };
}

async function status(promise, code) {
  const response = await promise;
  assert.equal(response.status, code);
  assert.match(response.headers.get("cache-control"), /no-store/);
  if (code !== 200) assert.equal(await response.text(), "");
  return response;
}

test("Aggregates by China Standard Time, language and device without returning IDs", async () => {
  const store = memoryStore();
  let ms = now().getTime();
  const run = createHandler({ store, authorize, now: () => ms });
  const first = batch({ page_view: 1, panel: 2, reach_01: 1 });
  await status(run(post(first)), 204);
  await status(run(post(first)), 204);
  await status(run(post(batch({ panel: 3, report_submit: 2, report_success: 1 }))), 204);
  await status(run(post({ ...batch(), lang: "en", device: "desktop" })), 204);
  ms++;
  await status(run(post(batch({ image_download: 1, title_download: 1 }))), 204);
  const result = await (await status(run(get()), 200)).json();
  assert.deepEqual(result.rows, [
    { date: "2026-12-28", lang: "en", device: "desktop", counts: { page_view: 1 } },
    {
      date: "2026-12-28",
      lang: "zh",
      device: "mobile",
      counts: { page_view: 1, panel: 5, reach_01: 1, report_submit: 2, report_success: 1 },
    },
    {
      date: "2026-12-29",
      lang: "zh",
      device: "mobile",
      counts: { image_download: 1, title_download: 1 },
    },
  ]);
  assert(!JSON.stringify([...store.db.values()]).includes(first.id));
  const day = await run(get("?from=2026-12-29&to=2026-12-29"));
  assert.deepEqual(await day.json(), { rows: [result.rows[2]] });
});

test("Refuses invalid or potentially identifying data before storage", async () => {
  const store = memoryStore();
  const run = createHandler({ store, now });
  for (const data of [
    "{",
    "null",
    [],
    { ...batch(), username: "private" },
    { ...batch(), lang: "fr" },
    { ...batch(), device: "bot" },
    { ...batch(), id: "no" },
    { ...batch(), id: "A".repeat(32) },
    ...[
      {},
      [],
      null,
      { panel: 1001 },
      { constructor: 1 },
      { page_view: "1" },
      { page_view: true },
      { page_view: 0 },
      { nav: -1 },
      { chart: 1.5 },
      { reach_08: 1 },
      { nav: 1, private: 1 },
    ].map(batch),
  ])
    await status(run(post(data)), 400);
  const text = post(batch());
  text.headers.set("content-type", "text/plain");
  await status(run(text), 415);
  await status(run(post("用".repeat(1400))), 413);
  const large = post(batch());
  large.headers.set("content-length", "4097");
  await status(run(large), 413);
  assert.equal(store.db.size, 0);
});

test("Anonymous reads and old dashboard keys fail closed while collection works", async () => {
  const store = memoryStore();
  const handle = createHandler({ store, now });
  await status(handle(post(batch())), 204);
  await status(handle(get()), 401);
  const legacy = get();
  legacy.headers.set("authorization", "Bearer " + randomBytes(32).toString("hex"));
  await status(handle(legacy), 401);
  await status(handle(get(range + "&key=removed")), 401);
  const run = createHandler({ store, authorize, now });
  for (const query of [
    "",
    "?from=2026-10-01",
    "?from=2026-08-01&to=2026-09-01",
    "?from=2026-02-29&to=2026-03-01",
    "?from=2026-13-01&to=2026-13-02",
    "?from=2026-08-10&to=2026-08-09",
    range + "&from=2026-12-03",
  ]) {
    await status(run(get(query)), 400);
  }
  assert.equal((await (await run(get())).json()).rows[0].counts.page_view, 1);
});

test("Only published production origins can write or read outside local tests", async () => {
  const run = createHandler({ store: memoryStore(), now, authorize });
  for (const host of [
    "http://project-hami.io",
    "https://x.netlify.app",
    "https://chrisyy29.github.io",
  ]) {
    await status(run(post(batch(), host)), 403);
    await status(run(get(range, host)), 403);
  }
  for (const host of ["http://localhost:9000", "http://127.0.0.1:9000"]) {
    await status(run(post(batch(), host)), 204);
    await status(createHandler()(post(batch(), host)), 403);
  }
  await status(run(post(batch(), "https://www.project-hami.io")), 204);
  const foreign = post(batch());
  foreign.headers.set("origin", "https://other.example");
  await status(run(foreign), 403);
  foreign.headers.delete("origin");
  await status(run(foreign), 403);
  await status(run(new Request(origin + path, { method: "PUT" })), 405);
  for (const deploy of [
    { context: "deploy-preview", published: true },
    { context: "production", published: false },
  ]) {
    await status(production(post(batch()), { deploy }), 403);
    await status(production(get(), { deploy }), 403);
  }
});

test("Concurrent retries use conditional writes, preserve increments, and deduplicate", async () => {
  const store = memoryStore();
  const run = createHandler({ store, authorize, now });
  const items = Array.from({ length: 14 }, () => batch({ photo: 1, slide: 2 }));
  await Promise.all([...items, ...items].map((entry) => status(run(post(entry)), 204)));
  assert(store.db.size <= 8);
  const { rows } = await (await run(get())).json();
  assert.deepEqual(rows[0].counts, { photo: 14, slide: 28 });
});

test("Conflicts have a retry bound, storage errors do not expose details or partial totals", async () => {
  const store = memoryStore();
  let calls = 0;
  store.set = async () => {
    calls++;
    return { modified: false };
  };
  const run = createHandler({ store, authorize, now });
  await status(run(post(batch())), 503);
  assert.equal(calls, 7);
  store.getWithMetadata = async () => {
    throw new Error("private details");
  };
  await status(run(post(batch())), 503);
  await status(run(get()), 503);
});

test("Blobs transport distinguishes conflicts and missing keys from failed requests", async (t) => {
  const { checkedFetch } = await import("../netlify/lib/yearbook-store.mjs");
  const url = "https://example.test";
  let status;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  for (const [method, code] of [
    ["get", 404],
    ["PUT", 412],
    ["put", 200],
  ]) {
    status = code;
    assert.equal((await checkedFetch(url, { method })).status, code);
  }
  for (const [method, code] of [
    ["PUT", 404],
    ["GET", 412],
    ["PUT", 401],
    ["PUT", 429],
    ["GET", 500],
    ["PUT", 503],
  ]) {
    status = code;
    await assert.rejects(checkedFetch(url, { method }));
  }
});
