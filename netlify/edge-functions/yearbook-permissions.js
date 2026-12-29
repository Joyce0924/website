// Leave the site's default deny policy intact everywhere else.
export const config = {
  path: ["/2026", "/2026/", "/2026/index.html", "/2026/zh", "/2026/zh/", "/2026/zh.html"],
};
export default async function yearbookPermissions(request, context) {
  const response = await context.next();
  if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("text/html"))
    return response;

  const headers = new Headers(response.headers);
  headers.set("Permissions-Policy", "camera=(), microphone=(self), geolocation=()");
  return new Response(response.body, { status: response.status, headers });
}
