import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import production, { createHandler, config } from "../netlify/functions/yearbook-inbox.mjs";

const host = "https://project-hami.io";
const endpoint = host + config.path;
const day = "2026-12-28";
const midnight = Date.parse("2026-12-28T16:00:00Z");
const from = (a = day, b = day) => "?from=" + a + "&to=" + b;
const get = (search = from(), headers = {}) => new Request(endpoint + search, { headers });
const id = () => randomBytes(16).toString("hex");
const msg = (text = "谢谢 HAMi") => ({ id: id(), lang: "zh", text });
const post = (body, type = "application/json", search = "", extra = {}) =>
  new Request(endpoint + search, {
    method: "POST",
    body,
    headers: { "content-type": type, origin: host, ...extra },
  });
const textPost = (data, extra = {}) =>
  post(JSON.stringify(data), "application/json; charset=utf-8", "", extra);
const voicePost = (key, audio, lang = "en") =>
  post(audio, "audio/wav", "?id=" + key + "&lang=" + lang);
const voiceGet = (key, date = day) => get("?date=" + date + "&voice=" + key);
function pcm(frames = 16000) {
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  wav.writeInt16LE(-318, 44);
  return wav;
}

// Deliberately no list(), no unconditional writes, and no metadata-only reads.
class Blobs {
  values = new Map();
  reads = 0;
  writes = 0;
  async getWithMetadata(key, { type, consistency }) {
    assert.equal(consistency, "strong");
    this.reads++;
    const row = this.values.get(key);
    if (!row) return null;
    const data = type === "json" ? JSON.parse(row.value) : row.value.slice(0);
    return { data, etag: row.etag };
  }
  async set(key, value, condition) {
    const old = this.values.get(key);
    assert.ok(condition.onlyIfNew || condition.onlyIfMatch);
    assert.ok(typeof value === "string" || value instanceof ArrayBuffer);
    if (condition.onlyIfNew ? Boolean(old) : old?.etag !== condition.onlyIfMatch)
      return { modified: false };
    const etag = '"v' + ++this.writes + '"';
    this.values.set(key, { value: value.slice(0), etag });
    return { modified: true, etag };
  }
}
function setup() {
  const store = new Blobs();
  let ms = midnight - 1;
  const handle = createHandler({ store, authorize: () => true, now: () => ms });
  return {
    store,
    handle,
    advance: (delta = 1) => {
      ms += delta;
    },
  };
}

test("only same-site production submissions and authenticated reads reach storage", async () => {
  const { store, handle } = setup();
  const unauthorized = createHandler({ store });
  for (const req of [get(), voiceGet(id()), get("?from=invalid")]) {
    const res = await unauthorized(req);
    assert.equal(res.status, 401);
    assert.match(res.headers.get("cache-control"), /no-store/);
    assert.equal(await res.text(), "");
  }
  assert.equal(
    (await production(get(), { deploy: { context: "production", published: false } })).status,
    403,
  );
  assert.equal(
    (await production(get(), { deploy: { context: "deploy-preview", published: true } })).status,
    403,
  );
  assert.equal(
    (await production(get(), { deploy: { context: "production", published: true } })).status,
    401,
  );
  const withoutOrigin = textPost(msg());
  withoutOrigin.headers.delete("origin");
  for (const req of [
    withoutOrigin,
    get("", { origin: "https://example.org" }),
    textPost(msg(), { origin: "https://example.org" }),
    new Request("https://example.org" + config.path),
  ]) {
    assert.equal((await handle(req)).status, 403);
  }
  assert.equal((await handle(new Request(endpoint, { method: "DELETE" }))).status, 405);
  assert.equal(store.reads + store.writes, 0);
});

test("only a short valid message is accepted, and JSON size is bounded even without content-length", async () => {
  const { store, handle } = setup();
  const sample = msg();
  for (const data of [
    null,
    [],
    {},
    Object.values(sample),
    { ...sample, github: "someone" },
    { ...sample, seconds: 1 },
    { ...sample, lang: "ZH" },
    { ...sample, id: "A".repeat(32) },
    { ...sample, id: [sample.id] },
    ...["", "  ", "!!!", "x\n", "abc\u0000", "ab\u202e", "\ud800", "🚀".repeat(61), {}, 3].map(
      (text) => ({ ...sample, text }),
    ),
  ])
    assert.equal((await handle(textPost(data))).status, 400);
  assert.equal((await handle(post("???"))).status, 400);
  assert.equal((await handle(post(new Uint8Array([255])))).status, 400);
  assert.equal((await handle(post("x", "text/plain"))).status, 415);
  assert.equal((await handle(textPost(sample, { "content-length": "42" }))).status, 400);
  assert.equal((await handle(textPost(sample, { "content-length": "4096" }))).status, 413);
  assert.equal((await handle(post("a".repeat(2049)))).status, 413);
  assert.equal(store.reads + store.writes, 0);
  const valid = msg("🚀".repeat(60));
  const response = await handle(textPost(valid));
  assert.deepEqual(await response.json(), {
    message: { id: valid.id, text: valid.text, seconds: 0 },
  });
});

test("Beijing midnight, retry after midnight, normalized text, metadata minimization and conflicts", async () => {
  const { store, handle, advance } = setup();
  const first = msg("  Cafe\u0301  活动 ");
  const accepted = await handle(
    textPost(first, { "x-forwarded-for": "192.0.2.123", "user-agent": "example-agent" }),
  );
  const expected = { id: first.id, text: "Café 活动", seconds: 0 };
  assert.deepEqual(await accepted.json(), { message: expected });
  advance();
  assert.equal((await handle(textPost(first))).status, 200);
  assert.equal((await handle(textPost({ ...first, text: "different" }))).status, 409);
  assert.equal((await handle(textPost({ ...first, lang: "en" }))).status, 409);
  assert.equal((await handle(voicePost(first.id, pcm()))).status, 409);
  const second = msg("再次见面");
  assert.equal((await handle(textPost(second))).status, 200);
  const listed = await handle(get());
  assert.match(listed.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await listed.json(), {
    rows: [{ ...expected, lang: "zh", date: day, createdAt: new Date(midnight - 1).toISOString() }],
    nextCursor: null,
  });
  const { rows } = await (await handle(get(from(day, "2026-12-29")))).json();
  assert.deepEqual(
    rows.map((row) => row.id),
    [second.id, first.id],
  );
  assert.equal(rows[0].date, "2026-12-29");
  assert.equal((await handle(voiceGet(first.id))).status, 404);
  assert.doesNotMatch(JSON.stringify([...store.values]), /192\.0\.2\.123|example-agent/);
});

test("date and cursor inputs are bounded and checked against the selected period", async () => {
  const { handle, store } = setup();
  for (const query of [
    "",
    from("2026-02-29"),
    from("2026-12-29"),
    from("2026-11-27"),
    from() + "&from=" + day,
    from() + "&extra=1",
    from() + "&cursor=2026-12-27.1",
    from() + "&cursor=../../",
    from() + "&cursor=" + day + ".-1",
    "?date=" + day + "&voice=abc",
    "?date=" + day + "&voice=" + id() + "&from=" + day,
  ]) {
    assert.equal((await handle(get(query))).status, 400, query);
  }
  assert.equal(store.reads, 0);
  assert.deepEqual(await (await handle(get(from("2026-11-28")))).json(), {
    rows: [],
    nextCursor: null,
  });
  assert.equal(store.reads, 31);
  assert.equal((await handle(get(from() + "&cursor=" + day + ".1"))).status, 400);
});

test("stable pagination across archived pages and dates with bounded reads", async () => {
  const { handle, store, advance } = setup();
  const all = Array.from({ length: 109 }, () => msg());
  for (const [i, entry] of all.entries()) {
    if (i === 4) advance();
    assert.equal((await handle(textPost(entry))).status, 200);
  }
  const query = from("2026-12-01", "2026-12-29");
  store.reads = 0;
  const page1 = await (await handle(get(query))).json();
  assert.ok(store.reads <= 8);
  assert.equal(page1.rows.length, 50);
  // Force another rollover while the administrator reads the first page.
  for (let i = 0; i < 46; i++) assert.equal((await handle(textPost(msg()))).status, 200);
  const replay = await handle(textPost(all[4]));
  assert.equal(replay.status, 200);
  const page2 = await (await handle(get(query + "&cursor=" + page1.nextCursor))).json();
  assert.equal(page2.rows.length, 50);
  const page3 = await (await handle(get(query + "&cursor=" + page2.nextCursor))).json();
  assert.equal(page3.nextCursor, null);
  assert.deepEqual(
    [...page1.rows, ...page2.rows, ...page3.rows].map((r) => r.id),
    all.map((r) => r.id).reverse(),
  );
});

test("concurrent appends and duplicates survive a head rollover", async () => {
  const { handle } = setup();
  const first = msg();
  for (let i = 0; i < 49; i++) assert.equal((await handle(textPost(msg()))).status, 200);
  const entries = [first, msg(), msg(), msg(), msg(), first, first];
  const results = await Promise.all(entries.map((data) => handle(textPost(data))));
  assert.ok(results.every((r) => r.status === 200));
  const p1 = await (await handle(get())).json();
  const p2 = await (await handle(get(from() + "&cursor=" + p1.nextCursor))).json();
  const ids = [...p1.rows, ...p2.rows].map((r) => r.id);
  assert.equal(ids.length, 54);
  assert.equal(new Set(ids).size, 54);
  assert.ok(entries.every((data) => ids.includes(data.id)));
});

test("WAV accepts only mono PCM16 at 16 kHz from 0.3 through 30 seconds", async () => {
  const { handle, store } = setup();
  for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const invalid = pcm();
    invalid[offset] ^= 128;
    assert.equal((await handle(voicePost(id(), invalid))).status, 400, "header offset " + offset);
  }
  const odd = pcm().subarray(0, -1);
  odd.writeUInt32LE(odd.length - 8, 4);
  odd.writeUInt32LE(odd.length - 44, 40);
  for (const req of [
    voicePost(id(), odd),
    voicePost(id(), pcm(4799)),
    voicePost(id(), Buffer.alloc(40)),
    voicePost("abc", pcm()),
    voicePost(id(), pcm(), "fr"),
    voicePost(id(), pcm(), "en&lang=zh"),
    post(pcm(), "audio/wav"),
  ])
    assert.equal((await handle(req)).status, 400);
  assert.equal((await handle(voicePost(id(), pcm(480001)))).status, 413);
  assert.equal(store.reads + store.writes, 0);
  for (const [frames, seconds] of [
    [4800, 1],
    [16000, 1],
    [16001, 2],
    [480000, 30],
  ]) {
    const key = id();
    const result = await handle(voicePost(key, pcm(frames)));
    assert.deepEqual(await result.json(), { message: { id: key, text: "", seconds } });
  }
});

test("voice metadata stays private and separate from the audio, including after archival", async () => {
  const { handle, store } = setup();
  const key = id(),
    audio = pcm(30500);
  for (let i = 0; i < 2; i++) assert.equal((await handle(voicePost(key, audio))).status, 200);
  assert.equal((await handle(voicePost(key, pcm()))).status, 409);
  assert.equal((await handle(voiceGet(key, "2026-12-29"))).status, 404);
  assert.equal((await handle(voiceGet(id()))).status, 404);
  assert.deepEqual(await (await handle(get())).json(), {
    rows: [
      {
        id: key,
        text: "",
        seconds: 2,
        lang: "en",
        createdAt: new Date(midnight - 1).toISOString(),
        date: day,
      },
    ],
    nextCursor: null,
  });
  for (let i = 0; i < 50; i++) assert.equal((await handle(textPost(msg()))).status, 200);
  const recording = await handle(voiceGet(key));
  assert.equal(recording.status, 200);
  assert.equal(recording.headers.get("content-type"), "audio/wav");
  assert.match(recording.headers.get("cache-control"), /no-store/);
  assert.equal(recording.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.deepEqual(Buffer.from(await recording.arrayBuffer()), audio);
  const location = "audio/" + day + "/" + key;
  new Uint8Array(store.values.get(location).value)[44] ^= 1;
  assert.equal((await handle(voiceGet(key))).status, 503);
  store.values.delete(location);
  assert.equal((await handle(voiceGet(key))).status, 404);
});

test("retries recover interrupted voice delivery without exposing an orphan or duplicating an entry", async () => {
  const { store, handle, advance } = setup();
  const key = id(),
    audio = pcm();
  const put = store.set.bind(store);
  let pending = true;
  store.set = async (name, ...args) => {
    if (name.startsWith("days/")) {
      if (pending) {
        pending = false;
        throw new Error("Interrupted before writing index");
      }
      await put(name, ...args);
      throw new Error("Interrupted after writing index");
    }
    return put(name, ...args);
  };
  assert.equal((await handle(voicePost(key, audio))).status, 503);
  assert.equal((await handle(voiceGet(key))).status, 404);
  assert.deepEqual(await (await handle(get())).json(), { rows: [], nextCursor: null });
  advance();
  assert.equal((await handle(voicePost(key, audio))).status, 503);
  assert.equal((await handle(voicePost(key, audio))).status, 200);
  assert.equal((await handle(voiceGet(key))).status, 200);
  assert.equal((await (await handle(get())).json()).rows.length, 1);
  store.getWithMetadata = async () => {
    throw new Error("Storage failure");
  };
  const error = await handle(get());
  assert.equal(error.status, 503);
  assert.equal(await error.text(), "");
});

const publicMsg = (text) => ({ ...msg(text), visibility: "public" });
const publishedVoice = (key, audio = pcm()) =>
  post(audio, "audio/wav", "?id=" + key + "&lang=en&visibility=public");
const publicClip = (key, date = day) => get("?public=1&voice=" + key + "&date=" + date);
const wall = (cursor = null) => get("?public=1" + (cursor ? "&cursor=" + cursor : ""));

test("public reads cannot query inbox fields, private rows, or pre-launch seeds", async () => {
  const { store, handle } = setup();
  const anonymous = createHandler({ store });
  for (const query of [
    "?public=1&from=" + day,
    "?public=1&public=1",
    "?public=1&cursor=",
    "?public=1&cursor=../../",
    "?public=1&voice=" + id(),
    "?public=1&date=" + day + "&voice=" + id() + "&cursor=12",
  ]) {
    assert.equal((await anonymous(get(query))).status, 400);
  }
  assert.equal((await anonymous(get("?public=0"))).status, 401);
  assert.equal((await anonymous(get("?public=1", { origin: "https://example.org" }))).status, 403);
  assert.equal(
    (await production(wall(), { deploy: { context: "deploy-preview", published: true } })).status,
    403,
  );
  for (const visibility of ["PUBLIC", true, null, 1, ""]) {
    assert.equal((await handle(textPost({ ...msg(), visibility }))).status, 400);
  }
  assert.equal((await handle(voicePost(id(), pcm(), "en&visibility=1"))).status, 400);
  assert.equal(store.reads + store.writes, 0);
  const privateText = msg();
  assert.equal((await handle(textPost(privateText))).status, 200);
  assert.equal((await handle(textPost({ ...privateText, visibility: "public" }))).status, 409);
  assert.deepEqual(await (await anonymous(wall())).json(), { notes: [], next: null });
  const entry = publicMsg("  Cafe\u0301  2026 ");
  const expected = { id: entry.id, text: "Café 2026", seconds: 0, date: day };
  assert.deepEqual(await (await handle(textPost(entry))).json(), { message: expected });
  assert.equal((await handle(textPost({ ...entry, visibility: undefined }))).status, 409);
  const writes = store.writes;
  const result = await anonymous(wall());
  assert.match(result.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await result.json(), { notes: [expected], next: null });
  assert.equal(store.writes, writes);
  assert.equal((await anonymous(get())).status, 401);
  assert.deepEqual(
    (await (await handle(get())).json()).rows.map((r) => r.id),
    [entry.id, privateText.id],
  );
});

test("public clips require an explicitly published and committed row, even after archiving", async () => {
  const { store, handle } = setup();
  const anonymous = createHandler({ store });
  const secret = id(),
    key = id(),
    sound = pcm(17100);
  assert.equal((await handle(voicePost(secret, sound))).status, 200);
  assert.equal((await handle(publishedVoice(secret, sound))).status, 409);
  assert.equal((await anonymous(publicClip(secret))).status, 404);
  const published = await handle(publishedVoice(key, sound));
  assert.deepEqual(await published.json(), {
    message: { id: key, text: "", seconds: 2, date: day },
  });
  assert.equal((await handle(voicePost(key, sound))).status, 409);
  assert.equal((await anonymous(voiceGet(key))).status, 401);
  assert.equal((await anonymous(publicClip(key, "2026-12-29"))).status, 404);
  for (let i = 0; i < 51; i++) await handle(textPost(publicMsg("Public " + i)));
  assert.equal((await anonymous(publicClip(secret))).status, 404);
  const clip = await anonymous(publicClip(key));
  assert.equal(clip.status, 200);
  assert.equal(clip.headers.get("content-type"), "audio/wav");
  assert.deepEqual(Buffer.from(await clip.arrayBuffer()), sound);
  for (const k of [key, secret]) assert.equal((await handle(voiceGet(k))).status, 200);
  new Uint8Array(store.values.get("audio/" + day + "/" + key).value)[44] ^= 1;
  assert.equal((await anonymous(publicClip(key))).status, 503);
});

test("public cursor is stable during rollover and skips private days and pages", async () => {
  const { store, handle, advance } = setup();
  const anonymous = createHandler({ store });
  const entries = Array.from({ length: 85 }, (_, i) => publicMsg("Message " + i));
  for (const [i, m] of entries.entries()) {
    if (i === 3) {
      advance();
      for (let n = 0; n < 3; n++) {
        await handle(textPost(msg()));
        advance(86400000);
      }
    }
    if (i === 78) for (let n = 0; n < 125; n++) await handle(textPost(msg()));
    if (i === 82) advance(86400000);
    assert.equal((await handle(textPost(m))).status, 200);
  }
  const ids = entries.map((e) => e.id);
  store.reads = 0;
  const page = await (await anonymous(wall())).json();
  assert.ok(store.reads <= 5);
  assert.equal(page.notes.length, 40);
  assert.deepEqual(
    page.notes.map((n) => n.id),
    ids.slice(-40),
  );
  assert.ok(page.next);
  for (let i = 0; i < 45; i++) await handle(textPost(publicMsg("Later " + i)));
  assert.equal((await handle(textPost(entries[0]))).status, 200);
  const second = await (await anonymous(wall(page.next))).json();
  const third = await (await anonymous(wall(second.next))).json();
  assert.equal(third.next, null);
  assert.deepEqual(
    [...third.notes, ...second.notes, ...page.notes].map((n) => n.id),
    ids,
  );
  assert.equal((await anonymous(wall(day + ".9"))).status, 400);
  assert.equal((await anonymous(wall("2026-12-29.0"))).status, 400);
});

test("public writes and retries share one atomic inbox entry across midnight and interruption", async () => {
  const { store, handle, advance } = setup();
  const anonymous = createHandler({ store });
  const key = id();
  const write = store.set.bind(store);
  let interrupted = 0;
  store.set = async (name, ...args) => {
    if (name.startsWith("days/") && interrupted < 2) {
      if (interrupted++ === 1) await write(name, ...args);
      throw Error("Interrupted at conditional write");
    }
    return write(name, ...args);
  };
  assert.equal((await handle(publishedVoice(key))).status, 503);
  assert.equal((await anonymous(publicClip(key))).status, 404);
  assert.deepEqual(await (await anonymous(wall())).json(), { notes: [], next: null });
  advance();
  assert.equal((await handle(publishedVoice(key))).status, 503);
  const row = { id: key, text: "", seconds: 1, date: day };
  assert.deepEqual(await (await anonymous(wall())).json(), { notes: [row], next: null });
  assert.deepEqual(await (await handle(publishedVoice(key))).json(), { message: row });
  assert.equal((await anonymous(publicClip(key))).status, 200);
  const duplicates = publicMsg();
  const posts = [duplicates, publicMsg(), msg(), duplicates, publicMsg(), duplicates];
  const results = await Promise.all(posts.map((m) => handle(textPost(m))));
  assert.ok(results.every((r) => r.status === 200));
  const feed = await (await anonymous(wall())).json();
  assert.equal(feed.notes.length, 4);
  assert.equal(new Set(feed.notes.map((n) => n.id)).size, 4);
  assert.equal((await (await handle(get(from(day, "2026-12-29")))).json()).rows.length, 5);
});
