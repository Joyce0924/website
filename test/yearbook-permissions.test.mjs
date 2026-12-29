import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import test from "node:test";

const source = await readFile(
  new URL("../netlify/edge-functions/yearbook-permissions.js", import.meta.url),
  "utf8",
);
const { default: apply, config } = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);

test("Only yearbook HTML may ask for the microphone and all existing security headers survive", async () => {
  assert.deepEqual(config.path, [
    "/2026",
    "/2026/",
    "/2026/index.html",
    "/2026/zh",
    "/2026/zh/",
    "/2026/zh.html",
  ]);
  for (const type of ["text/html; charset=utf-8", "audio/wav", "application/pdf"]) {
    const headers = {
      "content-type": type,
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      "x-frame-options": "SAMEORIGIN",
    };
    const res = await apply(new Request("https://project-hami.io/2026/"), {
      next: async () => new Response("payload", { headers }),
    });
    assert.equal(
      res.headers.get("permissions-policy"),
      type.startsWith("text/html")
        ? "camera=(), microphone=(self), geolocation=()"
        : headers["permissions-policy"],
    );
    assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(await res.text(), "payload");
  }
});
