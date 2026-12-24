// Portal tile storage: Cloudflare Worker + KV.
//
// Endpoints:
//   GET  /tiles        -> shared tile list (public; admin-tile urls are stripped
//                         unless a valid X-Portal-Password header is sent)
//   PUT  /tiles        -> replace tile list (requires admin password)
//   POST /tiles/order  -> reorder tiles by id (requires admin password; must be
//                         a permutation of stored ids)
//   GET  /settings     -> shared settings (public): { hideAdminTiles: boolean }
//   PUT  /settings     -> replace settings (requires admin password)
//   POST /admin/verify -> check admin password: { h: sha256(pw) } -> { ok: boolean }
//   POST /admin/hash   -> change admin password (requires current): { current, next }, both sha256(pw)
//   DELETE /admin/hash -> reset to bootstrap password (requires admin password)
//
// Auth model: the client sends sha256(pw) — never the plaintext — in the
// X-Portal-Password header / password-change body. The worker stores and
// compares the *outer* hash sha256(PEPPER + sha256(pw)), so a leaked hash
// cannot be cracked without the server-side PEPPER.
//
// Secrets (Cloudflare dashboard -> Worker -> Settings -> Variables and Secrets):
//   PEPPER              (Encrypt)  long random string; mixed into every stored hash
//   EDIT_PASSWORD_HASH  (Encrypt)  sha256(PEPPER + sha256(default_pw)); bootstrap only
// Variables:
//   TILES (KV namespace binding)
//   ALLOW_ORIGIN (optional, comma-separated list; default: your GitHub Pages origin)
//
// The runtime password (KV "edit_hash" = sha256(PEPPER + sha256(pw))) is the
// single source of truth once set; the bootstrap secret is used only while KV
// is empty. Change via POST /admin/hash; reset via DELETE /admin/hash.

function corsHeaders(env, origin) {
  const allowed = (env.ALLOW_ORIGIN || "https://example.com").split(",").map((s) => s.trim());
  const allow = origin && allowed.includes(origin) ? origin : allowed[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Portal-Password",
    "Access-Control-Max-Age": "86400"
  };
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time string comparison (inputs here are 64-char hex digests).
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json(body, status, env, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(env, origin),
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

async function storedHash(env) {
  return (await env.TILES.get("edit_hash", "json")) || null;
}

// Outer hash: sha256(PEPPER + inner), where inner = sha256(pw).
async function outerHash(env, inner) {
  return await sha256hex((env.PEPPER || "") + inner);
}

// `inner` is sha256(pw). KV is authoritative once set; the bootstrap secret
// is only used while KV is empty (single source of truth — no backdoor).
// Fails closed when PEPPER is missing: a total lockout is better than an
// unpeppered comparison.
async function passwordOk(env, inner) {
  if (!inner || !env.PEPPER) return false;
  const outer = await outerHash(env, inner);
  const kvHash = await storedHash(env);
  if (kvHash) return safeEqual(outer, kvHash);
  return !!(env.EDIT_PASSWORD_HASH && safeEqual(outer, env.EDIT_PASSWORD_HASH));
}

async function authorized(request, env) {
  return passwordOk(env, request.headers.get("X-Portal-Password") || "");
}

const HEX64 = /^[0-9a-f]{64}$/;

// Raster-only data-URL icons (SVG excluded — minimal attack surface);
// 100k base64 chars ≈ 75 KB of binary.
const DATA_IMG_RE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

function validTiles(v) {
  if (!Array.isArray(v) || v.length > 500) return false;
  return v.every(
    (t) =>
      t &&
      typeof t === "object" &&
      typeof t.id === "string" && t.id.length > 0 && t.id.length <= 64 &&
      typeof t.text === "string" && t.text.length <= 100 &&
      typeof t.icon === "string" &&
      (t.icon.length <= 200 || (t.icon.length <= 100000 && DATA_IMG_RE.test(t.icon))) &&
      typeof t.url === "string" && t.url.length <= 500 &&
      (t.url === "" || /^https?:\/\//i.test(t.url)) &&
      ["all", "regular", "admin"].includes(t.visibility)
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders(env, origin) });
    }
    if (!url.pathname.startsWith("/tiles") && !url.pathname.startsWith("/admin") && !url.pathname.startsWith("/settings")) {
      return json({ error: "not found" }, 404, env, origin);
    }

    if (url.pathname === "/tiles" && request.method === "GET") {
      let tiles = await env.TILES.get("tiles", "json");
      if (Array.isArray(tiles)) {
        // Full list only for callers presenting a valid admin password; everyone
        // else gets admin-tile urls stripped (labels/icons stay for locked tiles).
        const authed =
          !!request.headers.get("X-Portal-Password") && (await authorized(request, env));
        if (!authed) tiles = tiles.map((t) => (t && t.visibility === "admin" ? { ...t, url: "" } : t));
      }
      return json(tiles ?? null, 200, env, origin);
    }

    if (url.pathname === "/tiles" && request.method === "PUT") {
      if (!(await authorized(request, env))) {
        return json({ error: "unauthorized" }, 401, env, origin);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "bad json" }, 400, env, origin);
      }
      if (!validTiles(body)) return json({ error: "invalid tiles" }, 400, env, origin);
      // Safety net: a stale client that loaded the tile list anonymously
      // (admin-tile urls stripped) must not be able to write those empties
      // back over real urls. Tile urls are not editable in the admin UI, so
      // an incoming empty url on an existing admin tile that has a stored
      // one always means "stripped load" — keep the stored url.
      const stored = await env.TILES.get("tiles", "json");
      if (Array.isArray(stored)) {
        const storedById = new Map(stored.map((t) => [t && t.id, t]));
        body = body.map((t) => {
          const prev = storedById.get(t.id);
          return t.visibility === "admin" && t.url === "" && prev && prev.visibility === "admin" && prev.url
            ? { ...t, url: prev.url }
            : t;
        });
      }
      await env.TILES.put("tiles", JSON.stringify(body));
      return json({ saved: body.length }, 200, env, origin);
    }

    if (url.pathname === "/tiles/order" && request.method === "POST") {
      if (!(await authorized(request, env))) {
        return json({ error: "unauthorized" }, 401, env, origin);
      }
      const tiles = await env.TILES.get("tiles", "json");
      if (!Array.isArray(tiles)) return json({ error: "no tiles yet" }, 409, env, origin);
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "bad json" }, 400, env, origin);
      }
      const order = body && body.order;
      if (!Array.isArray(order) || order.length !== tiles.length) {
        return json({ error: "bad order" }, 400, env, origin);
      }
      const have = new Set(tiles.map((t) => t.id));
      if (new Set(order).size !== order.length || order.some((id) => typeof id !== "string" || !have.has(id))) {
        return json({ error: "bad order" }, 400, env, origin);
      }
      const byId = new Map(tiles.map((t) => [t.id, t]));
      await env.TILES.put("tiles", JSON.stringify(order.map((id) => byId.get(id))));
      return json({ moved: true }, 200, env, origin);
    }

    if (url.pathname === "/admin/verify" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "bad json" }, 400, env, origin);
      }
      const ok = !!(body && typeof body.h === "string") && (await passwordOk(env, body.h));
      return json({ ok }, 200, env, origin);
    }

    if (url.pathname === "/admin/hash" && request.method === "POST") {
      if (!(await authorized(request, env))) {
        return json({ error: "unauthorized" }, 401, env, origin);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "bad json" }, 400, env, origin);
      }
      if (!body || typeof body.current !== "string" || typeof body.next !== "string" || !HEX64.test(body.current) || !HEX64.test(body.next)) {
        return json({ error: "bad request" }, 400, env, origin);
      }
      if (!(await passwordOk(env, body.current))) {
        return json({ error: "unauthorized" }, 401, env, origin);
      }
      await env.TILES.put("edit_hash", JSON.stringify(await outerHash(env, body.next)));
      return json({ changed: true }, 200, env, origin);
    }

    if (url.pathname === "/admin/hash" && request.method === "DELETE") {
      if (!(await authorized(request, env))) {
        return json({ error: "unauthorized" }, 401, env, origin);
      }
      await env.TILES.delete("edit_hash");
      return json({ reset: true }, 200, env, origin);
    }

    if (url.pathname === "/settings" && request.method === "GET") {
      const s = await env.TILES.get("settings", "json");
      const ok = s && typeof s === "object" && typeof s.hideAdminTiles === "boolean";
      return json(ok ? { hideAdminTiles: s.hideAdminTiles } : { hideAdminTiles: false }, 200, env, origin);
    }

    if (url.pathname === "/settings" && request.method === "PUT") {
      if (!(await authorized(request, env))) {
        return json({ error: "unauthorized" }, 401, env, origin);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "bad json" }, 400, env, origin);
      }
      if (!body || typeof body !== "object" || typeof body.hideAdminTiles !== "boolean") {
        return json({ error: "invalid settings" }, 400, env, origin);
      }
      await env.TILES.put("settings", JSON.stringify({ hideAdminTiles: body.hideAdminTiles }));
      return json({ saved: true }, 200, env, origin);
    }

    return json({ error: "not found" }, 404, env, origin);
  }
};