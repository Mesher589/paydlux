// paydlux.com — one route, one job.
//
// /api/check* transparently proxies the metered checker that lives on
// check.paydlux.com (same backend, same vault, same settlement — this adds
// no logic and invents no badge). Everything else is static assets.
//
// Routing note: with Workers static assets, asset matches are served WITHOUT
// the worker running (unless run_worker_first). So this file only ever sees
// /api/* misses on the asset side; the ASSETS.fetch below is belt-and-braces.

const TARGET = "https://check.paydlux.com";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Canonical host: the www custom domain used to answer with the same pages
    // as the bare domain, so search engines counted every page twice (Bing
    // Site Scan, Dec 2026). 301 the twin to the apex. Assets bypass the
    // worker UNLESS run_worker_first (wrangler.toml) — keep that flag and the
    // explicit binding together or the whole site 404s.
    if (url.hostname === "www.paydlux.com") {
      url.hostname = "paydlux.com";
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname !== "/api/check" && !url.pathname.startsWith("/api/check/")) {
      // Asset hits never reach this line; a miss here means the asset router
      // had nothing. If the ASSETS binding is somehow absent (compat-date
      // regressions have bitten us), a clean 404 beats a 500 crash.
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
    }

    // GET /api/check (no query)            -> GET /            : the 402 terms/price
    // POST /api/check {url}                -> POST /check      : open order   (402)
    // GET  /api/check?order=..&tx=..       -> GET  /check?...  : paid report  (200)
    const openTerms = request.method === "GET" && !url.search;
    const path = openTerms ? "/" : url.pathname.slice(4); // strip "/api"
    const target = new URL(path, TARGET);
    target.search = url.search;

    const headers = new Headers(request.headers);
    headers.delete("host"); // fetch derives host from the target URL

    const upstream = await fetch(new Request(target.toString(), {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    }));

    const out = new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
    });
    // fetch() already decompressed the body; copying these would describe bytes that are gone
    const skip = new Set(["content-encoding", "content-length", "transfer-encoding"]);
    upstream.headers.forEach((v, k) => { if (!skip.has(k.toLowerCase())) out.headers.append(k, v); });
    // same-origin on paydlux.com already; keep it explicit for tooling
    out.headers.set("access-control-allow-origin", "*");
    out.headers.set("x-paydlux-proxy", "check.paydlux.com");
    return out;
  },
};
