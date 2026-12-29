// Some Blobs releases treat *all* conditional PUT responses except a 412
// as successful writes. Pass through only success and expected control statuses.
export async function checkedFetch(input, options = {}) {
  const response = await fetch(input, options);
  const method = (options.method || input.method || "GET").toUpperCase();
  if (
    response.ok ||
    (method === "GET" && response.status === 404) ||
    (method === "PUT" && response.status === 412)
  )
    return response;
  throw new Error("Yearbook storage unavailable");
}

export async function productionStore(name) {
  const { getStore } = await import("@netlify/blobs");
  return getStore({ name, consistency: "strong", fetch: checkedFetch });
}
