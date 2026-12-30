import { createHash } from "node:crypto";
import { productionStore } from "../lib/yearbook-store.mjs";
import { publicFeed, publicTail } from "../lib/yearbook-public.mjs";
import { authorized } from "../lib/yearbook-auth.mjs";
import { setTimeout as pause } from "node:timers/promises";

// Netlify applies this rule before the function. No client address goes into Blobs.
export const config = {
  path: "/.netlify/functions/yearbook-inbox",
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ["ip", "domain"] },
};

const ORIGINS = new Set(["https://project-hami.io", "https://www.project-hami.io"]);
const DAY = 86400000;
const PAGE = 50;
const LIMIT = 2048;
const WAV_BYTES_PER_SECOND = 32000;
const WAV_LIMIT = 44 + 30 * WAV_BYTES_PER_SECOND;
const validId = (id) => typeof id === "string" && /^[0-9a-f]{32}$/.test(id);
const validLang = (lang) => lang === "zh" || lang === "en";
const isDay = (s) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && isoDay(Date.parse(s)) === s;
const headers = {
  "Cache-Control": "private, no-store",
  "Netlify-CDN-Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

const reply = (status) => new Response(null, { status, headers });
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const read = (store, key) => store.getWithMetadata(key, { type: "json", consistency: "strong" });

function parseMessage(data) {
  if (!data) return 400;
  const { id, lang, text, visibility } = data;
  const expected = visibility === "public" ? "id,lang,text,visibility" : "id,lang,text";
  if (Object.keys(data).sort().join(",") !== expected) return 400;
  if (!validId(id)) return 400;
  if (!validLang(lang) || typeof text !== "string") return 400;
  // Match the wall's code-point counter, NFC normalization, and visible-character rule.
  if (
    Array.from(text).length > 60 ||
    /[\p{Cc}\p{Cs}\u200b\u202a-\u202e\u2066-\u2069\ufeff]/u.test(text)
  )
    return 400;
  const clean = text.normalize("NFC").replace(/\s+/g, " ").trim();
  if (!/[\p{L}\p{N}\p{S}]/u.test(clean) || Array.from(clean).length > 60) return 400;
  return { id, lang, text: clean, seconds: 0, visibility };
}

async function bodyBytes(req, limit) {
  const declared = req.headers.get("content-length");
  if (Number(declared) > limit) return 413;
  if (!req.body) return 400;
  try {
    const reader = req.body.getReader();
    const bytes = new Uint8Array(limit);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > limit) {
        await reader.cancel();
        return 413;
      }
      bytes.set(value, size);
      size += value.length;
    }
    if (declared !== null && Number(declared) !== size) return 400;
    return bytes.slice(0, size);
  } catch {
    return 400;
  }
}

// Accept only the exact 44-byte PCM header emitted by the wall. There are no
// optional chunks, metadata, trailers, extra channels or fractional samples.
function secondsOf(bytes) {
  const wav = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = wav.length - 44;
  if (size < 0.3 * WAV_BYTES_PER_SECOND || size % 2 || wav.length > WAV_LIMIT) return 0;
  if (
    wav.toString("latin1", 0, 4) !== "RIFF" ||
    wav.readUInt32LE(4) !== wav.length - 8 ||
    wav.toString("latin1", 8, 16) !== "WAVEfmt " ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt32LE(24) !== 16000 ||
    wav.readUInt32LE(28) !== WAV_BYTES_PER_SECOND ||
    wav.readUInt16LE(32) !== 2 ||
    wav.readUInt16LE(34) !== 16 ||
    wav.toString("latin1", 36, 40) !== "data" ||
    wav.readUInt32LE(40) !== size
  )
    return 0;
  return Math.ceil(size / WAV_BYTES_PER_SECOND);
}

async function parseBody(req, query) {
  const type = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type === "audio/wav") {
    const id = query.get("id");
    const lang = query.get("lang");
    const visibility = query.get("visibility");
    if (query.size !== (visibility === "public" ? 3 : 2) || !validId(id) || !validLang(lang))
      return 400;
    const audio = await bodyBytes(req, WAV_LIMIT);
    if (typeof audio === "number") return audio;
    const seconds = secondsOf(audio);
    return seconds ? { id, lang, text: "", seconds, audio, visibility } : 400;
  }
  if (query.size) return 403;
  if (type !== "application/json") return 415;
  const bytes = await bodyBytes(req, LIMIT);
  if (typeof bytes === "number") return bytes;
  try {
    return parseMessage(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    return 400;
  }
}

async function replace(store, key, current, data) {
  if (current && !current.etag) throw Error("Missing ETag");
  const condition = current ? { onlyIfMatch: current.etag } : { onlyIfNew: true };
  return (await store.set(key, JSON.stringify(data), condition)).modified;
}

const headKey = (date) => "days/" + date;
const archiveKey = (date, page) => "pages/" + date + "/" + page;

const audioKey = (date, id) => "audio/" + date + "/" + id;
// Preserve existing private tickets, but bind any new public opt-in to the
// payload. A replay of a private message can never change its visibility.
const fingerprint = ({ lang, text, audio, visibility }) =>
  createHash("sha256")
    .update(visibility === "public" ? "public:" : "")
    .update(audio ? "wav:" : "text:")
    .update(lang)
    .update(audio ?? text)
    .digest("hex");

// A ticket binds the id to its original payload, language and date across retries.
// Its page number only advances after the old page fills without that id.
// This also recovers from a lost response or a crash between the two writes.
async function append(store, message, ms) {
  const { id, lang, text, seconds, audio } = message;
  const key = "ids/" + id;
  const digest = fingerprint(message);
  let saved = false;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt) await pause(Math.floor((4 + Math.random() * 8) * 2 ** (attempt - 1)));
    const ticket = await read(store, key);
    if (ticket && ticket.data.digest !== digest) return 409;
    const stamp = ticket?.data.stamp ?? ms;
    const date = isoDay(stamp + 8 * 3600000);
    const head = await read(store, headKey(date));
    const { page, rows } = head?.data ?? { page: 0, rows: [] };
    if (ticket) {
      const prior = ticket.data.page;
      const target = prior < page ? (await read(store, archiveKey(date, prior))).data : rows;
      const existing = target.find((row) => row.id === id);
      if (existing) return existing;
    }
    const full = rows.length === PAGE;
    const next = full ? page + 1 : page;
    if (ticket?.data.page !== next) {
      if (!(await replace(store, key, ticket, { stamp, digest, page: next }))) continue;
    }
    // The index only exposes a message once its private attachment is stored.
    if (audio && !saved) {
      await store.set(audioKey(date, id), audio.buffer, { onlyIfNew: true });
      saved = true;
    }
    // Full pages are immutable. Publish the archive before advancing the head.
    if (full) await store.set(archiveKey(date, page), JSON.stringify(rows), { onlyIfNew: true });
    const row = { id, lang, text, date, createdAt: new Date(stamp).toISOString(), seconds };
    if (message.visibility === "public") row.visibility = "public";
    const data = { page: next, rows: full ? [row] : [...rows, row] };
    const tail = await publicTail(store, head?.data.public, row);
    if (tail === false) continue;
    if (tail) data.public = tail;
    if (await replace(store, headKey(date), head, data)) return row;
  }
  return 503;
}

function dateRange(query) {
  const from = query.get("from");
  const to = query.get("to");
  const cursor = query.get("cursor");
  if (query.size !== (cursor === null ? 2 : 3)) return null;
  if (!isDay(from) || !isDay(to)) return null;
  const begin = Date.parse(from);
  const end = Date.parse(to);
  if (end < begin || end - begin >= 31 * DAY) return null;
  const dates = Array.from({ length: 1 + (end - begin) / DAY }, (_, i) => isoDay(end - i * DAY));
  if (cursor === null) return { dates };
  const match = /^(\d{4}-\d{2}-\d{2})\.(0|[1-9]\d{0,8})$/.exec(cursor);
  if (!match || !dates.includes(match[1])) return null;
  return { dates: dates.slice(dates.indexOf(match[1])), offset: Number(match[2]) };
}

// A cursor names the next unread slot counted from the oldest entry in its day.
// Newer arrivals, including a rollover, cannot push rows onto a second page.
async function inbox(store, { dates, offset }) {
  const rows = [];
  for (let i = 0; i < dates.length; i += 6) {
    const batch = dates.slice(i, i + 6);
    const heads = await Promise.all(batch.map((date) => read(store, headKey(date))));
    for (const [j, date] of batch.entries()) {
      const head = heads[j]?.data;
      const last = head ? head.page * PAGE + head.rows.length - 1 : -1;
      let pos = offset ?? last;
      if (pos > last) return null;
      offset = undefined;
      while (pos >= 0) {
        if (rows.length === PAGE) return { rows, nextCursor: date + "." + pos };
        const page = Math.floor(pos / PAGE);
        const block =
          page === head.page ? head.rows : (await read(store, archiveKey(date, page))).data;
        const count = Math.min((pos % PAGE) + 1, PAGE - rows.length);
        for (let k = 0; k < count; k++, pos--) rows.push(block[pos % PAGE]);
      }
    }
  }
  return { rows, nextCursor: null };
}

async function loadVoice(store, date, id, publicOnly) {
  const ticket = (await read(store, "ids/" + id))?.data;
  if (!ticket || isoDay(ticket.stamp + 8 * 3600000) !== date) return reply(404);
  const head = (await read(store, headKey(date)))?.data;
  if (!head || ticket.page > head.page) return reply(404);
  const block =
    ticket.page === head.page ? head.rows : (await read(store, archiveKey(date, ticket.page))).data;
  const row = block.find((item) => item.id === id && item.seconds > 0);
  if (!row || (publicOnly && row.visibility !== "public")) return reply(404);
  const clip = await store.getWithMetadata(audioKey(date, id), {
    type: "arrayBuffer",
    consistency: "strong",
  });
  if (!clip) return reply(404);
  const audio = new Uint8Array(clip.data);
  if (secondsOf(audio) !== row.seconds || fingerprint({ ...row, audio }) !== ticket.digest)
    return reply(503);
  return new Response(audio, {
    headers: {
      ...headers,
      "Content-Type": "audio/wav",
      "Content-Length": String(audio.length),
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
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
        if (!origin) return reply(403);
        const message = await parseBody(req, url.searchParams);
        if (typeof message === "number") return reply(message);
        const row = await append(
          store ?? (await productionStore("yearbook-inbox-2026")),
          message,
          Number(now()),
        );
        if (typeof row === "number") return reply(row);
        const { id, text, seconds } = row;
        const result = { id, text, seconds };
        if (row.visibility === "public") result.date = row.date;
        return Response.json({ message: result }, { headers });
      }
      if (req.method !== "GET") return reply(405);
      const query = url.searchParams;
      const publicOnly = query.get("public") === "1";
      if (!publicOnly && !authorize(req)) return reply(401);
      if (query.has("voice")) {
        const date = query.get("date");
        const id = query.get("voice");
        if (query.size !== (publicOnly ? 3 : 2) || !isDay(date) || !validId(id)) return reply(400);
        return await loadVoice(
          store ?? (await productionStore("yearbook-inbox-2026")),
          date,
          id,
          publicOnly,
        );
      }
      if (publicOnly) {
        const cursor = query.get("cursor");
        if (query.size !== (cursor === null ? 1 : 2)) return reply(400);
        const feed = await publicFeed(
          store ?? (await productionStore("yearbook-inbox-2026")),
          cursor,
        );
        return feed ? Response.json(feed, { headers }) : reply(400);
      }
      const range = dateRange(url.searchParams);
      if (!range) return reply(400);
      const data = await inbox(store ?? (await productionStore("yearbook-inbox-2026")), range);
      return data ? Response.json(data, { headers }) : reply(400);
    } catch {
      return reply(503);
    }
  };
}

export default async function yearbookInbox(req, context) {
  if (context?.deploy?.context !== "production" || context.deploy.published !== true)
    return reply(403);
  return createHandler()(req);
}
