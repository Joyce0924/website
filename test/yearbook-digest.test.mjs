import test from "node:test";
import assert from "node:assert/strict";
import { createDigest, config } from "../netlify/functions/yearbook-digest.mjs";

const production = {
  deploy: { context: "production", published: true },
  site: { url: "https://project-hami.io" },
};
const env = {
  YEARBOOK_MAIL_FROM: "digest@example.com",
  YEARBOOK_MAIL_TO: "private@example.com",
  RESEND_API_KEY: "re_mock",
};
const date = "2026-12-31";
const now = Date.parse("2026-12-31T16:10:00Z"); // already Jan 1 in Beijing

function setup() {
  const writes = [],
    reads = [],
    mail = [];
  const stores = {};
  const stats = (stores["yearbook-2026"] = new Map());
  const inbox = (stores["yearbook-inbox-2026"] = new Map());
  const ledger = (stores["yearbook-digest-2026"] = new Map());
  const open = (name) => {
    const data = stores[name];
    return {
      async *list(options) {
        reads.push("list");
        assert.equal(data, stats);
        assert.equal(options.paginate, true);
        for (const key of data.keys()) yield { blobs: [{ key }] };
      },
      async getWithMetadata(key, options) {
        assert.deepEqual(options, { type: "json", consistency: "strong" });
        reads.push(key);
        return data.has(key) ? { data: data.get(key), etag: "v" } : null;
      },
      async set(key, value, condition) {
        assert.equal(data, ledger);
        assert.deepEqual(condition, data.has(key) ? { onlyIfMatch: "v" } : { onlyIfNew: true });
        writes.push(value);
        data.set(key, JSON.parse(value));
        return { modified: true };
      },
    };
  };
  const send = async (url, options) => {
    assert.equal(url, "https://api.resend.com/emails");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer re_mock");
    mail.push({ id: options.headers["Idempotency-Key"], ...JSON.parse(options.body) });
    return Response.json({ id: "queued" });
  };
  const run = (overrides = {}, context = production) =>
    createDigest({ env, now: () => now, open, send, ...overrides })(undefined, context);
  return { stats, inbox, ledger, run, reads, writes, mail, send };
}

test("09:00 Beijing, published official production only, one configured recipient", async () => {
  assert.equal(config.schedule, "0 1 * * *");
  const { run, reads, mail } = setup();
  for (const context of [
    null,
    {},
    { ...production, site: { url: "https://fork.netlify.app" } },
    { ...production, deploy: { context: "deploy-preview", published: true } },
    { ...production, deploy: { context: "production", published: false } },
  ])
    await run({}, context);
  for (const key of Object.keys(env)) await run({ env: { ...env, [key]: "" } });
  for (const value of ["a@example.com,evil@example.com", "a@example.com\r\nBcc: evil@example.com"])
    await run({ env: { ...env, YEARBOOK_MAIL_TO: value } });
  assert.deepEqual(reads, []);
  assert.deepEqual(mail, []);
});

test("includes every metric page, yesterday's text pages in order, no voice payload or IDs", async () => {
  const { stats, inbox, run, mail, reads, writes } = setup();
  stats.set("2026-11-23/2", { totals: { "zh-mobile": { page_view: 9, nav: 1 } } });
  stats.set(date + "/1", {
    totals: {
      "zh-mobile": {
        page_view: 2,
        pdf_download: 2,
        zip_download: 1,
        zip_images: 6,
        nav: 3,
        report_submit: 5,
      },
    },
  });
  stats.set(date + "/7", {
    totals: {
      "zh-mobile": { page_view: 1 },
      "en-desktop": {
        page_view: 4,
        image_download: 3,
        title_download: 1,
        wall_message: 2,
        report_success: 4,
        reach_07: 2,
      },
    },
  });
  stats.set("2027-01-01/0", { totals: { "en-desktop": { page_view: 999 } } });
  const message = { id: "hidden", seconds: 0, createdAt: "2026-12-30T16:01:02Z", lang: "zh" };
  inbox.set(
    "pages/" + date + "/0",
    Array.from({ length: 50 }, (_, i) => ({ ...message, text: "留言" + i })),
  );
  inbox.set(
    "pages/" + date + "/1",
    Array.from({ length: 50 }, (_, i) => ({ ...message, text: "留言" + (50 + i) })),
  );
  inbox.set("days/" + date, {
    page: 2,
    rows: [
      { ...message, seconds: 5, text: "ignored" },
      { ...message, text: "<b>原文</b> 🤝" },
    ],
  });
  await run();
  await run();
  assert.equal(mail.length, 1);
  const m = mail[0];
  assert.deepEqual(m.to, [env.YEARBOOK_MAIL_TO]);
  assert.equal(m.id, "yearbook-2026/" + date);
  for (const str of [
    "访问量　7 / 16",
    "互动量　5 / 6",
    "查看报告　5 / 5",
    "报告生成成功　4 / 4",
    "下载操作　6 / 6",
    "下载图片张数　9 / 9",
    "到达 07　2 / 2",
    "年鉴访问　3 / 0 / 0 / 4",
    "101 条文字留言、1 条语音留言",
    "yearbook-admin",
  ])
    assert.ok(m.text.includes(str), str);
  assert.equal(m.html, undefined);
  assert.doesNotMatch(m.text, /原文|ignored|hidden/);
  assert.equal(m.attachments.length, 1);
  assert.equal(m.attachments[0].filename, "yearbook-" + date + ".txt");
  const content = Buffer.from(m.attachments[0].content, "base64").toString("utf8");
  assert.equal((content.match(/\[00:01:02 zh\]/g) || []).length, 101);
  assert.ok(content.endsWith("留言99\r\n[00:01:02 zh] <b>原文</b> 🤝"));
  assert.doesNotMatch(content, /ignored|hidden/);
  assert.ok(
    !reads.some((k) => k.startsWith("audio/") || k.startsWith("ids/") || k.startsWith("2027")),
  );
  assert.doesNotMatch(writes.join(), /example|留言|原文|hidden/);
});

test("resumes cumulative statistics over missed dates without scanning historic messages", async () => {
  const { run, ledger, stats, mail, reads } = setup();
  ledger.set("last", { date: "2026-12-29", counts: { page_view: 10 } });
  stats.set("2026-12-30/6", { totals: { "en-desktop": { page_view: 8 } } });
  await run();
  assert.ok(mail[0].text.includes("访问量　0 / 18"));
  assert.equal(mail[0].attachments, undefined);
  assert.deepEqual(
    reads.filter((k) => k.startsWith("days/")),
    ["days/" + date],
  );
  assert.ok(!reads.includes("list"));
  assert.deepEqual(ledger.get("last"), { date, counts: { page_view: 18 } });
});

test("mail failures and incomplete archives never mark the digest sent or expose contents", async () => {
  const { run, inbox, mail, ledger, send } = setup();
  inbox.set("days/" + date, { page: 1, rows: [] });
  await assert.rejects(run(), { message: "Yearbook digest failed for " + date });
  assert.equal(mail.length, 0);
  inbox.clear();
  await assert.rejects(
    run({
      send: async (...args) => {
        await send(...args);
        throw Error("private API response");
      },
    }),
    { message: "Yearbook digest failed for " + date },
  );
  assert.equal(ledger.size, 0);
  await run();
  assert.deepEqual(mail[0], mail[1]);
});
