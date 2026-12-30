// Only the public portion of a day's inbox is indexed. The tail lives in the
// same conditional write as the inbox head, so retries can never publish twice.
const PAGE = 40;
const DAYS = "public/days";
const archive = (date, page) => "public/pages/" + date + "/" + page;
const read = (store, key) => store.getWithMetadata(key, { type: "json", consistency: "strong" });

// A single small directory lets the wall skip gaps and private-only days.
// Register before committing the first row. An interrupted write may leave
// an empty day, but can never leave a committed row missing from the directory.
async function registerDay(store, date) {
  const current = await read(store, DAYS);
  const dates = current?.data ?? [];
  if (dates.includes(date)) return true;
  if (current && !current.etag) throw Error("Missing ETag");
  const condition = current ? { onlyIfMatch: current.etag } : { onlyIfNew: true };
  return (await store.set(DAYS, JSON.stringify([...dates, date].sort().reverse()), condition))
    .modified;
}

function fields({ id, text, seconds, date }) {
  return { id, text, seconds, date };
}

export async function publicTail(store, previous, row) {
  if (row.visibility !== "public") return previous;
  if (!previous && !(await registerDay(store, row.date))) return false; // retry the inbox CAS
  const { page, rows } = previous ?? { page: 0, rows: [] };
  const entry = { ...fields(row), visibility: "public" };
  if (rows.length < PAGE) return { page, rows: [...rows, entry] };
  // All contenders see the same immutable full page. Do not include the
  // incoming message in this archive until its own write has committed.
  await store.set(archive(row.date, page), JSON.stringify(rows), { onlyIfNew: true });
  return { page: page + 1, rows: [entry] };
}

// Use public offsets from the beginning of each day, never inbox positions.
// Later posts won't move the next unread row, even when a tail is archived.
export async function publicFeed(store, cursor) {
  const match = cursor === null ? null : /^(\d{4}-\d{2}-\d{2})\.(0|[1-9]\d{0,8})$/.exec(cursor);
  if (cursor !== null && !match) return null;
  const dates = (await read(store, DAYS))?.data ?? [];
  const first = match ? dates.indexOf(match[1]) : 0;
  if (first < 0) return null;
  const notes = [];
  for (let i = first; i < dates.length; i++) {
    const date = dates[i];
    const tail = (await read(store, "days/" + date))?.data.public;
    const last = tail ? tail.page * PAGE + tail.rows.length - 1 : -1;
    let pos = i === first && match ? Number(match[2]) : last;
    if (pos > last) return null;
    while (pos >= 0) {
      if (notes.length === PAGE) return { notes: notes.reverse(), next: date + "." + pos };
      const page = Math.floor(pos / PAGE);
      const block = page === tail.page ? tail.rows : (await read(store, archive(date, page))).data;
      const count = Math.min((pos % PAGE) + 1, PAGE - notes.length);
      for (let j = 0; j < count; j++, pos--) {
        const entry = block[pos % PAGE];
        if (entry.visibility !== "public" || entry.date !== date) throw Error("Invalid wall index");
        notes.push(fields(entry));
      }
    }
  }
  return { notes: notes.reverse(), next: null };
}
