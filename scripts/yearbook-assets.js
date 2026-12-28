// Keep the downloadable source HTML self-contained. Only the deployed copies
// share external assets, so chapter navigation can start before large media loads.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const extensions = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "font/ttf": "ttf",
};

function prepareYearbook(directory) {
  const media = path.join(directory, "media");
  const saved = new Set();
  function save(bytes, ext) {
    const name = createHash("sha256").update(bytes).digest("hex").slice(0, 20) + "." + ext;
    if (!saved.has(name)) {
      if (saved.size === 0) fs.mkdirSync(media, { recursive: true });
      fs.writeFileSync(path.join(media, name), bytes);
      saved.add(name);
    }
    return "./media/" + name;
  }

  for (const page of ["index.html", "zh.html"]) {
    const file = path.join(directory, page);
    if (!fs.existsSync(file)) continue;
    let html = fs.readFileSync(file, "utf8");
    // Scan only the opening tags. Matching entire video bodies (over 16 MB)
    // can exhaust the regexp stack in the Docusaurus build worker.
    const snapshot = '<script id="snapshot" type="application/json">';
    const position = html.indexOf(snapshot);
    if (position >= 0) {
      const start = position + snapshot.length;
      const end = html.indexOf("</script>", start);
      if (end < 0) throw new Error("Incomplete snapshot in " + page);
      const { avatars } = JSON.parse(html.slice(start, end));
      if (avatars) {
        // Batch the full mosaics while keeping single portraits for small lists.
        const sheet = save(Buffer.from(JSON.stringify(avatars)), "json");
        html = html.slice(0, start - 1) + ' data-portraits="' + sheet + '">' + html.slice(start);
      }
    }
    for (const id of ["heads-mp4", "spoken-mp4", "wall-pdf"]) {
      const tag = '<script type="application/octet-stream" id="' + id + '">';
      const pos = html.indexOf(tag);
      if (pos < 0) continue;
      const start = pos + tag.length;
      const end = html.indexOf("</script>", start);
      if (end < 0) throw new Error("Incomplete " + id + " in " + page);
      const url = save(
        Buffer.from(html.slice(start, end), "base64"),
        id === "wall-pdf" ? "pdf" : "mp4",
      );
      html = html.slice(0, start - 1) + ' data-src="' + url + '">' + html.slice(end);
    }

    const prefix = /data:((?:image|audio|font)\/[\w+.-]+);base64,/g;
    const delimiter = /[^A-Za-z0-9+/=]/g;
    const parts = [];
    let from = 0,
      match;
    while ((match = prefix.exec(html)) !== null) {
      const ext = extensions[match[1]];
      if (!ext) continue;
      const start = prefix.lastIndex;
      delimiter.lastIndex = start;
      const end = delimiter.exec(html)?.index ?? html.length;
      prefix.lastIndex = end;
      if (end - start < 630) continue; // Keep tiny icons inline.
      parts.push(
        html.slice(from, match.index),
        save(Buffer.from(html.slice(start, end), "base64"), ext),
      );
      from = end;
    }
    parts.push(html.slice(from));
    html = parts.join("");
    fs.writeFileSync(file, html);
  }
}

module.exports = function yearbookAssets() {
  return {
    name: "hami-yearbook-assets",
    postBuild({ outDir }) {
      prepareYearbook(path.join(outDir, "2026"));
    },
  };
};
