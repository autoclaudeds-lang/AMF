/* =====================================================================
   AUTO MONEY FLOW — Payment page backend (Cloudflare Pages, _worker.js)
   ---------------------------------------------------------------------
   Perlu dalam Cloudflare (Settings > Bindings / Variables):
     1. KV namespace binding  ->  nama variable: DB
     2. Secret                ->  nama: ADMIN_PASSWORD  (password admin kau)
   Jangan ubah apa-apa dalam fail ni kalau tak pasti.
   ===================================================================== */

const PRICE = 49;            // harga promo (RM)
const PRICE_ORIGINAL = 1399; // harga asal (RM)
const MAX_FILE = 10 * 1024 * 1024; // had saiz resit: 10MB
const SESSION_HOURS = 12;    // admin login tahan 12 jam

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith("/api/")) {
      try {
        if (!env.DB) return json({ ok: false, error: "Database (KV) belum disambung. Sila bind KV namespace dengan nama DB dalam Cloudflare." }, 500);
        return await api(request, env, url, path);
      } catch (e) {
        return json({ ok: false, error: "Ralat server: " + (e && e.message ? e.message : String(e)) }, 500);
      }
    }

    // Semua yang lain = fail biasa (index.html, admin.html, assets/...)
    const res = await env.ASSETS.fetch(request);
    const h = new Headers(res.headers);
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "strict-origin-when-cross-origin");
    if (path.startsWith("/admin")) {
      h.set("X-Frame-Options", "DENY");
      h.set("X-Robots-Tag", "noindex, nofollow");
      h.set("Cache-Control", "no-store");
    } else if (path.startsWith("/assets/")) {
      h.set("Cache-Control", "public, max-age=86400");
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },
};

/* ------------------------------ ROUTER ------------------------------ */
async function api(request, env, url, path) {
  const m = request.method;

  if (path === "/api/order" && m === "POST") return createOrder(request, env);
  if (path === "/api/invoice" && m === "GET") return getInvoice(env, url);

  if (path === "/api/admin/login" && m === "POST") return login(request, env);
  if (path === "/api/admin/logout" && m === "POST") return json({ ok: true }, 200, { "Set-Cookie": cookie("", 0) });

  if (path.startsWith("/api/admin/")) {
    if (!(await isAdmin(request, env))) return json({ ok: false, error: "Sila login semula." }, 401);
    if (path === "/api/admin/me" && m === "GET") return json({ ok: true });
    if (path === "/api/admin/orders" && m === "GET") return listOrders(env);
    if (path === "/api/admin/status" && m === "POST") return setStatus(request, env);
    if (path === "/api/admin/delete" && m === "POST") return deleteOrder(request, env);
    if (path === "/api/admin/receipt" && m === "GET") return getReceipt(env, url);
  }
  return json({ ok: false, error: "Tidak dijumpai" }, 404);
}

/* --------------------------- BUYER: ORDER --------------------------- */
async function createOrder(request, env) {
  const ct = request.headers.get("content-type") || "";
  if (!ct.includes("multipart/form-data")) return json({ ok: false, error: "Format borang tidak sah." }, 400);

  const fd = await request.formData();
  // honeypot (bot spam)
  if (clean(fd.get("website"), 100)) return json({ ok: true, id: "x", invoiceNo: "x" });

  const name = clean(fd.get("name"), 120);
  const email = clean(fd.get("email"), 160).toLowerCase();
  const phone = clean(fd.get("phone"), 30);
  let telegram = clean(fd.get("telegram"), 40).replace(/^@+/, "").replace(/^https?:\/\/t\.me\//i, "");
  const address = clean(fd.get("address"), 400);
  const method = fd.get("method") === "bank" ? "bank" : "qr";
  const agree = fd.get("agree") === "yes";
  const file = fd.get("receipt");

  const errs = [];
  if (name.length < 3) errs.push("Nama penuh");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errs.push("Email");
  if (phone.replace(/\D/g, "").length < 9) errs.push("No. WhatsApp");
  if (!/^[A-Za-z0-9_]{5,32}$/.test(telegram)) errs.push("Username Telegram");
  if (address.length < 8) errs.push("Alamat");
  if (!agree) errs.push("Persetujuan");
  if (!file || typeof file === "string" || !file.size) errs.push("Resit pembayaran");
  if (errs.length) return json({ ok: false, error: "Sila semak: " + errs.join(", ") }, 400);

  const type = file.type || "";
  if (!(type.startsWith("image/") || type === "application/pdf")) return json({ ok: false, error: "Resit mesti gambar (JPG/PNG) atau PDF." }, 400);
  if (file.size > MAX_FILE) return json({ ok: false, error: "Fail resit terlalu besar (maksimum 10MB)." }, 400);

  const id = crypto.randomUUID();
  const now = new Date();
  const invoiceNo = "AMF-" + ymd(now) + "-" + randCode(5);

  const order = {
    id, invoiceNo, createdAt: now.toISOString(),
    name, email, phone, telegram, address, method,
    item: "Modul Auto Money Flow", qty: 1,
    priceOriginal: PRICE_ORIGINAL, amount: PRICE,
    receiptType: type, receiptName: clean(file.name, 120) || "resit",
    status: "pending", updatedAt: now.toISOString(),
    ip: request.headers.get("CF-Connecting-IP") || "",
  };

  await env.DB.put("r:" + id, await file.arrayBuffer(), { metadata: { type, name: order.receiptName } });
  await env.DB.put("o:" + id, JSON.stringify(order));
  return json({ ok: true, id, invoiceNo });
}

async function getInvoice(env, url) {
  const id = (url.searchParams.get("id") || "").trim();
  if (!/^[0-9a-f-]{36}$/.test(id)) return json({ ok: false, error: "Invois tidak dijumpai." }, 404);
  const o = await env.DB.get("o:" + id, "json");
  if (!o) return json({ ok: false, error: "Invois tidak dijumpai." }, 404);
  const { ip, receiptName, receiptType, ...pub } = o;
  return json({ ok: true, invoice: pub });
}

/* ------------------------------ ADMIN ------------------------------- */
async function login(request, env) {
  if (!env.ADMIN_PASSWORD) return json({ ok: false, error: "ADMIN_PASSWORD belum diset dalam Cloudflare (Settings > Variables and Secrets)." }, 500);
  let body = {};
  try { body = await request.json(); } catch (_) {}
  const pw = String(body.password || "");
  const a = await hmac(env.ADMIN_PASSWORD, "pw:" + pw);
  const b = await hmac(env.ADMIN_PASSWORD, "pw:" + env.ADMIN_PASSWORD);
  if (a !== b) {
    await new Promise((r) => setTimeout(r, 900)); // perlahankan cubaan teka password
    return json({ ok: false, error: "Password salah." }, 401);
  }
  const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  const token = exp + "." + (await hmac(env.ADMIN_PASSWORD, "session:" + exp));
  return json({ ok: true }, 200, { "Set-Cookie": cookie(token, SESSION_HOURS * 3600) });
}

async function isAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const c = request.headers.get("Cookie") || "";
  const m = c.match(/(?:^|;\s*)amf_admin=([^;]+)/);
  if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return sig === (await hmac(env.ADMIN_PASSWORD, "session:" + exp));
}

async function listOrders(env) {
  const keys = [];
  let cursor;
  do {
    const r = await env.DB.list({ prefix: "o:", cursor });
    keys.push(...r.keys.map((k) => k.name));
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor && keys.length < 3000);

  const orders = [];
  for (let i = 0; i < keys.length; i += 40) {
    const batch = await Promise.all(keys.slice(i, i + 40).map((k) => env.DB.get(k, "json")));
    batch.forEach((o) => o && orders.push(o));
  }
  orders.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return json({ ok: true, orders });
}

async function setStatus(request, env) {
  const { id, status } = await request.json();
  if (!["pending", "valid", "invalid"].includes(status)) return json({ ok: false, error: "Status tak sah" }, 400);
  const o = await env.DB.get("o:" + id, "json");
  if (!o) return json({ ok: false, error: "Order tak jumpa" }, 404);
  o.status = status;
  o.updatedAt = new Date().toISOString();
  await env.DB.put("o:" + id, JSON.stringify(o));
  return json({ ok: true, order: o });
}

async function deleteOrder(request, env) {
  const { id } = await request.json();
  if (!/^[0-9a-f-]{36}$/.test(String(id))) return json({ ok: false, error: "ID tak sah" }, 400);
  await env.DB.delete("o:" + id);
  await env.DB.delete("r:" + id);
  return json({ ok: true });
}

async function getReceipt(env, url) {
  const id = (url.searchParams.get("id") || "").trim();
  const r = await env.DB.getWithMetadata("r:" + id, "arrayBuffer");
  if (!r || !r.value) return new Response("Resit tidak dijumpai", { status: 404 });
  const meta = r.metadata || {};
  const type = meta.type || "application/octet-stream";
  const ext = type === "application/pdf" ? "pdf" : (type.split("/")[1] || "bin");
  return new Response(r.value, {
    headers: {
      "Content-Type": type,
      "Content-Disposition": `inline; filename="resit-${id.slice(0, 8)}.${ext}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      ...(type === "application/pdf" ? {} : { "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'" }),
    },
  });
}

/* ------------------------------ HELPERS ----------------------------- */
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra },
  });
}
function clean(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function cookie(val, maxAge) {
  return `amf_admin=${encodeURIComponent(val)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}
async function hmac(secret, msg) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function ymd(d) {
  const my = new Date(d.getTime() + 8 * 3600 * 1000); // waktu Malaysia
  return my.toISOString().slice(2, 10).replace(/-/g, "");
}
function randCode(n) {
  const ch = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const a = crypto.getRandomValues(new Uint8Array(n));
  return [...a].map((x) => ch[x % ch.length]).join("");
}
