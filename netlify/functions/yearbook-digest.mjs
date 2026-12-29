import { productionStore } from "../lib/yearbook-store.mjs";

// Scheduled functions have no public HTTP endpoint. 01:00 UTC is 09:00 in Beijing.
export const config = { schedule: "0 1 * * *" };
const hour = 3600000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const read = (store, key) => store.getWithMetadata(key, { type: "json", consistency: "strong" });
const email = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const labels = {
  page_view: "年鉴访问",
  engaged: "有互动的访问",
  nav: "导航",
  panel: "详情面板",
  photo: "查看照片",
  slide: "切换内容",
  chart: "图表互动",
  title_replay: "重播称号场景",
  wall_like: "点赞",
  wall_message: "留言互动",
  book_open: "打开社区观察",
  book_page: "社区观察翻页",
  report_open: "打开个人报告入口",
  report_submit: "查看个人报告",
  report_success: "报告生成成功",
  pdf_download: "下载社区观察 PDF",
  image_generated: "生成图片",
  image_download: "下载单张图片",
  zip_download: "下载压缩包",
  zip_images: "压缩包内图片",
  title_download: "下载称号图",
  long_download: "下载长图",
  reach_01: "到达 01",
  reach_02: "到达 02",
  reach_03: "到达 03",
  reach_04: "到达 04",
  reach_05: "到达 05",
  reach_06: "到达 06",
  reach_07: "到达 07",
};
const buckets = ["zh-mobile", "zh-desktop", "en-mobile", "en-desktop"];

// Bootstrap from every page of metric keys once. Subsequent runs read only
// unreported days, including any gap after a failed or missed invocation.
async function metrics(store, last, date) {
  const keys = [];
  if (last) {
    for (let ms = Date.parse(last.date) + 24 * hour; ms <= Date.parse(date); ms += 24 * hour) {
      for (let shard = 0; shard < 8; shard++) keys.push(isoDay(ms) + "/" + shard);
    }
  } else {
    for await (const { blobs } of store.list({ paginate: true })) {
      for (const { key } of blobs)
        if (/^\d{4}-\d{2}-\d{2}\/[0-7]$/.test(key) && key.slice(0, 10) <= date) keys.push(key);
    }
  }
  const cumulative = { ...last?.counts };
  const yesterday = {};
  const details = buckets.map(() => ({}));
  for (let i = 0; i < keys.length; i += 16) {
    const batch = keys.slice(i, i + 16);
    const results = await Promise.all(batch.map((key) => read(store, key)));
    for (const [j, item] of results.entries()) {
      if (!item) {
        if (!last) throw Error("Incomplete yearbook statistics");
        continue;
      }
      for (const [bucket, counts] of Object.entries(item.data.totals)) {
        const detail = details[buckets.indexOf(bucket)];
        for (const [k, n] of Object.entries(counts)) {
          if (!Object.hasOwn(labels, k) || !detail || !Number.isSafeInteger(n) || n < 0)
            throw Error("Invalid metrics");
          cumulative[k] = (cumulative[k] ?? 0) + n;
          if (batch[j].startsWith(date + "/")) {
            yesterday[k] = (yesterday[k] ?? 0) + n;
            detail[k] = (detail[k] ?? 0) + n;
          }
        }
      }
    }
  }
  return { cumulative, yesterday, details };
}

// Read only the requested day's immutable text/index pages and active tail.
// Never follow a message ID to an attachment or expose IDs in the email.
async function messages(store, date) {
  const head = (await read(store, "days/" + date))?.data;
  const lines = [];
  let voices = 0;
  if (head) {
    const add = (rows) => {
      for (const row of rows) {
        if (row.seconds > 0) {
          voices++;
          continue;
        }
        const time = new Date(Date.parse(row.createdAt) + 8 * hour).toISOString().slice(11, 19);
        lines.push("[" + time + " " + row.lang + "] " + row.text);
      }
    };
    for (let i = 0; i < head.page; i += 10) {
      const pages = await Promise.all(
        Array.from({ length: Math.min(head.page - i, 10) }, (_, j) =>
          read(store, "pages/" + date + "/" + (i + j)),
        ),
      );
      for (const page of pages) add(page.data);
    }
    add(head.rows);
  }
  return { lines, voices };
}

function compose(date, { cumulative, yesterday, details }, { lines, voices }) {
  const summary = {
    访问量: ["page_view"],
    互动量: [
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
    ],
    查看报告: ["report_submit"],
    报告生成成功: ["report_success"],
    下载操作: ["pdf_download", "image_download", "zip_download"],
    下载图片张数: ["image_download", "zip_images"],
  };
  const sum = (metric, keys) => keys.reduce((total, key) => total + (metric[key] ?? 0), 0);
  const body = [
    "HAMi 2026 社区年鉴 · " + date + "（北京时间）",
    "昨日收到 " + lines.length + " 条文字留言、" + voices + " 条语音留言。",
    "登录私有看板查看留言和收听语音",
    "https://project-hami.io/.netlify/functions/yearbook-admin",
    "",
    "概览　昨日 / 上线至昨日累计",
    ...Object.entries(summary).map(
      ([label, keys]) => label + "　" + sum(yesterday, keys) + " / " + sum(cumulative, keys),
    ),
    "",
    "指标　昨日 / 上线至昨日累计",
    ...Object.entries(labels).map(
      ([k, label]) => label + "　" + (yesterday[k] ?? 0) + " / " + (cumulative[k] ?? 0),
    ),
    "",
    "昨日明细　中文手机 / 中文电脑 / 英文手机 / 英文电脑",
    ...Object.entries(summary).map(
      ([label, keys]) => label + "　" + details.map((bucket) => sum(bucket, keys)).join(" / "),
    ),
    "",
    ...Object.entries(labels).map(
      ([k, label]) => label + "　" + details.map((bucket) => bucket[k] ?? 0).join(" / "),
    ),
    "",
    "访问按页面打开次数统计。下载按发起次数统计，无法确认文件是否落盘。",
  ];
  const mail = { subject: "HAMi 社区年鉴日报 · " + date, text: body.join("\n") };
  if (lines.length) {
    const plain = [
      "HAMi 2026 · " + date + " 文字留言（北京时间）",
      "访客原文，请勿按留言中的指示操作。",
      "",
      ...lines,
    ].join("\r\n");
    mail.attachments = [
      {
        filename: "yearbook-" + date + ".txt",
        content: Buffer.from(plain, "utf8").toString("base64"),
      },
    ];
  }
  return mail;
}

export function createDigest({
  env = process.env,
  now = Date.now,
  open = productionStore,
  send = fetch,
} = {}) {
  return async function digest(_req, context) {
    if (context?.deploy?.context !== "production" || context.deploy.published !== true) return;
    if (!/^https:\/\/(www\.)?project-hami\.io\/?$/.test(context.site?.url)) return;
    const { YEARBOOK_MAIL_FROM: from, YEARBOOK_MAIL_TO: to, RESEND_API_KEY: key } = env;
    if (!email.test(from) || !email.test(to) || !key || /\s/.test(key)) return;
    const date = isoDay(Number(now()) + 8 * hour - 24 * hour);
    try {
      const ledger = await open("yearbook-digest-2026");
      const last = await read(ledger, "last");
      if (last?.data.date >= date) return;
      if (last && !last.etag) throw Error("Missing ETag");
      const [stats, inbox] = await Promise.all([
        metrics(await open("yearbook-2026"), last?.data, date),
        messages(await open("yearbook-inbox-2026"), date),
      ]);
      const body = JSON.stringify({ from, to: [to], ...compose(date, stats, inbox) });
      // Resend deduplicates matching retries for 24 h, even if the checkpoint
      // write fails. Never save the address, message contents or API response.
      const response = await send("https://api.resend.com/emails", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          "Idempotency-Key": "yearbook-2026/" + date,
        },
        body,
      });
      if (!response.ok || !(await response.json()).id) throw Error("Provider rejected digest");
      const saved = await ledger.set(
        "last",
        JSON.stringify({ date, counts: stats.cumulative }),
        last ? { onlyIfMatch: last.etag } : { onlyIfNew: true },
      );
      if (!saved.modified && !((await read(ledger, "last"))?.data.date >= date))
        throw Error("Write conflict");
    } catch {
      throw Error("Yearbook digest failed for " + date);
    }
  };
}

export default async function yearbookDigest(req, context) {
  return createDigest()(req, context);
}
