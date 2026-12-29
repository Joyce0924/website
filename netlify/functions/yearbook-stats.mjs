import { authorized } from "../lib/yearbook-auth.mjs";
import { productionStore } from "../lib/yearbook-store.mjs";
import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";

// Limit writes at the edge. Only the counters and short-lived retry IDs reach storage.
export const config = {
  path: "/.netlify/functions/yearbook-stats",
  rateLimit: { windowLimit: 180, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
const ORIGINS = new Set(["https://project-hami.io", "https://www.project-hami.io"]);
const METRICS = new Set([
  "page_view",
  "engaged",
  "nav",
  "panel",
  "photo",
  "slide",
  "chart",
  "title_replay",
  "wall_like",
  "wall_message",
  "book_open",
  "book_page",
  "report_open",
  "report_submit",
  "report_success",
  "pdf_download",
  "image_generated",
  "image_download",
  "zip_download",
  "zip_images",
  "title_download",
  "long_download",
  "reach_01",
  "reach_02",
  "reach_03",
  "reach_04",
  "reach_05",
  "reach_06",
  "reach_07",
]);
const DAY = 86400000;
const SHARDS = 8;
const LIMIT = 4096;
const headers = {
  "Cache-Control": "private, no-store",
  "Netlify-CDN-Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function reply(status) {
  return new Response(null, { status, headers });
}

function validBatch(batch) {
  if (!batch || Object.keys(batch).sort().join(",") !== "counts,device,id,lang") return false;
  const { id, lang, device, counts } = batch;
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) return false;
  if (!["zh", "en"].includes(lang) || !["mobile", "desktop"].includes(device)) return false;
  if (!counts || typeof counts !== "object" || Array.isArray(counts)) return false;
  const metrics = Object.entries(counts);
  return (
    metrics.length > 0 &&
    metrics.every(([name, n]) => METRICS.has(name) && Number.isSafeInteger(n) && n > 0 && n <= 1000)
  );
}

// Bound the stream as well as Content-Length, which can be absent.
async function parseBody(req) {
  if (Number(req.headers.get("content-length")) > LIMIT) return 413;
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type") ?? "")) return 415;
  if (!req.body) return 400;
  try {
    const reader = req.body.getReader();
    const bytes = new Uint8Array(LIMIT);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > LIMIT) {
        await reader.cancel();
        return 413;
      }
      bytes.set(value, size);
      size += value.length;
    }
    const batch = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)),
    );
    return validBatch(batch) ? batch : 400;
  } catch {
    return 400;
  }
}

function add(target, counts) {
  for (const [key, n] of Object.entries(counts)) {
    if (METRICS.has(key)) target[key] = (target[key] || 0) + n;
  }
}

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const read = (store, key) => store.getWithMetadata(key, { type: "json", consistency: "strong" });

async function record(store, batch, ms) {
  // Random per-batch tokens only. The short retry window and the totals live
  // in the same conditional write, so a retried request cannot double-count.
  const token = createHash("sha256").update(batch.id).digest("hex").slice(0, 32);
  const shard = parseInt(token.slice(0, 2), 16) % SHARDS;
  const key = isoDay(ms + 8 * 3600000) + "/" + shard;
  const bucket = batch.lang + "-" + batch.device;
  for (let attempt = 0; attempt < 7; attempt++) {
    if (attempt) await pause(Math.floor((4 + Math.random() * 8) * 2 ** (attempt - 1)));
    const current = await read(store, key);
    if (current && !current.etag) return false;
    const { totals, recent } = current ? current.data : { totals: {}, recent: [] };
    const last = recent.filter(([, at]) => ms - at < 600000);
    if (last.some(([id]) => id === token)) return true;
    const counts = { ...totals[bucket] };
    add(counts, batch.counts);
    const next = {
      totals: { ...totals, [bucket]: counts },
      recent: [...last.slice(-255), [token, ms]],
    };
    const condition = current ? { onlyIfMatch: current.etag } : { onlyIfNew: true };
    if ((await store.set(key, JSON.stringify(next), condition)).modified) return true;
  }
  return false;
}

function dateRange(query) {
  const from = query.get("from");
  const to = query.get("to");
  if (query.size !== 2 || ![from, to].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) return null;
  const begin = Date.parse(from);
  const end = Date.parse(to);
  if (
    !Number.isFinite(begin) ||
    !Number.isFinite(end) ||
    isoDay(begin) !== from ||
    isoDay(end) !== to
  )
    return null;
  if (end < begin || end - begin >= 31 * DAY) return null;
  return Array.from({ length: 1 + (end - begin) / DAY }, (_, i) => isoDay(begin + i * DAY));
}

async function summary(store, days) {
  const rows = [];
  // Two days at a time, at most 16 reads in flight. Never expose retry tokens.
  for (let i = 0; i < days.length; i += 2) {
    const results = await Promise.all(
      days.slice(i, i + 2).map(async (date) => {
        const shards = await Promise.all(
          Array.from({ length: SHARDS }, (_, j) => read(store, date + "/" + j)),
        );
        const totals = {};
        for (const item of shards) {
          if (!item) continue;
          for (const [bucket, counts] of Object.entries(item.data.totals)) {
            add((totals[bucket] ??= {}), counts);
          }
        }
        return Object.entries(totals)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([bucket, counts]) => {
            const [lang, device] = bucket.split("-");
            return { date, lang, device, counts };
          });
      }),
    );
    rows.push(...results.flat());
  }
  return { rows };
}

export function createHandler({ store, authorize = authorized, now = Date.now } = {}) {
  return async function handle(req) {
    try {
      const url = new URL(req.url);
      const origin = req.headers.get("origin");
      const local = store && ["localhost", "127.0.0.1"].includes(url.hostname);
      if (!local && !ORIGINS.has(url.origin)) return reply(403);
      if (origin !== null && origin !== url.origin) return reply(403);
      if (req.method === "POST") {
        if (!origin || url.search) return reply(403);
        const batch = await parseBody(req);
        if (typeof batch === "number") return reply(batch);
        const ok = await record(
          store ?? (await productionStore("yearbook-2026")),
          batch,
          Number(now()),
        );
        return reply(ok ? 204 : 503);
      }
      if (req.method !== "GET") return reply(405);
      if (!authorize(req)) return reply(401);
      const days = dateRange(url.searchParams);
      if (!days) return reply(400);
      const data = await summary(store ?? (await productionStore("yearbook-2026")), days);
      return Response.json(data, { headers });
    } catch {
      return reply(503);
    }
  };
}

export default async function yearbookStats(req, context) {
  if (context?.deploy?.context !== "production" || context.deploy.published !== true)
    return reply(403);
  return createHandler()(req);
}
