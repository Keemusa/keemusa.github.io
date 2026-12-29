// Kee Musa Creative: beat checkout, previews and downloads (Cloudflare Worker).
//
// Routes
//   GET  /preview/<slug>.mp3   tagged preview for the site's player (public)
//   POST /checkout             {slug, licence} -> Stripe Checkout URL
//   POST /webhook              Stripe "checkout.session.completed" -> email download link
//   GET  /download?t=<token>   expiring download of the purchased file
//
// Bindings (Cloudflare dashboard -> Worker -> Settings)
//   BEATS                R2 bucket: previews/<slug>.mp3 and full/<slug>.mp3
//                        (also found one folder deeper, e.g. full/full 1/<slug>.mp3)
//   STRIPE_SECRET_KEY    secret
//   STRIPE_WEBHOOK_SECRET secret
//   RESEND_API_KEY       secret
//   DOWNLOAD_SECRET      secret (any long random string)

const SITE = "https://keemusacreative.com";
const CATALOGUE = SITE + "/beats.json";
const FROM = "Kee Musa Creative <orders@keemusacreative.com>";
const REPLY_TO = "studio@keemusacreative.com";
const NOTIFY = "studio@keemusacreative.com";
const LINK_DAYS = 7;

// Prices live here, never in the browser. Only automatically delivered
// licences are sold through checkout; WAV, stems and exclusives are by message.
const LICENCES = {
  mp3: { name: "MP3 Lease", amount: 5000, file: "full", ext: "mp3", type: "audio/mpeg" },
};

const cors = origin => ({
  "Access-Control-Allow-Origin": origin && /^https:\/\/(www\.)?keemusacreative\.com$|^https:\/\/keemusa\.github\.io$/.test(origin) ? origin : SITE,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Vary": "Origin",
});
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const c = cors(req.headers.get("Origin"));
    try {
      if (req.method === "OPTIONS") return new Response(null, { headers: c });
      if (req.method === "GET" && url.pathname.startsWith("/preview/")) return await preview(req, env, url);
      if (req.method === "POST" && url.pathname === "/checkout") return await checkout(req, env, c);
      if (req.method === "POST" && url.pathname === "/webhook") return await webhook(req, env, ctx);
      if (req.method === "GET" && url.pathname === "/download") return await download(env, url);
      if (req.method === "GET" && url.pathname === "/health") return await health(env);
      if (url.pathname === "/") return Response.redirect(SITE, 302);
      return new Response("Not found", { status: 404 });
    } catch (e) {
      console.error(e && e.stack || e);
      return json({ error: "Something went wrong. Please try again." }, 500, c);
    }
  },
};

// ---------- catalogue ----------
let cache = { at: 0, beats: null };
async function getBeat(slug) {
  if (!cache.beats || Date.now() - cache.at > 5 * 60 * 1000) {
    const r = await fetch(CATALOGUE, { cf: { cacheTtl: 300 } });
    if (!r.ok) throw new Error("catalogue " + r.status);
    cache = { at: Date.now(), beats: new Map((await r.json()).map(b => [b.slug, b])) };
  }
  return cache.beats.get(slug);
}
const label = b => b.title + (b.collabs && b.collabs.length ? ` (with ${b.collabs.join(", ")})` : "");
const safeSlug = s => typeof s === "string" && /^[a-z0-9-]{1,80}$/.test(s);

// ---------- storage ----------
// Files can sit at <top>/<slug>.mp3 or one folder down (<top>/<top> 1/<slug>.mp3).
const keyCache = new Map();
async function findKey(env, top, file) {
  const ck = top + "/" + file;
  if (keyCache.has(ck)) return keyCache.get(ck);
  for (const k of [`${top}/${file}`, `${top}/${top} 1/${file}`, `${top}/${top} 2/${file}`, `${top}/${top} 3/${file}`]) {
    if (await env.BEATS.head(k)) { keyCache.set(ck, k); return k; }
  }
  return null;
}
async function health(env) {
  const out = {};
  for (const top of ["full", "previews"]) {
    let n = 0, cursor;
    do {
      const r = await env.BEATS.list({ prefix: top + "/", cursor });
      n += r.objects.filter(o => o.key.endsWith(".mp3")).length;
      cursor = r.truncated ? r.cursor : undefined;
    } while (cursor);
    out[top] = n;
  }
  return json(out);
}

// ---------- previews ----------
async function preview(req, env, url) {
  const slug = url.pathname.slice("/preview/".length).replace(/\.mp3$/, "");
  if (!safeSlug(slug)) return new Response("Not found", { status: 404 });
  const range = req.headers.get("Range");
  const key = await findKey(env, "previews", `${slug}.mp3`);
  const obj = key && await env.BEATS.get(key, range ? { range: req.headers } : {});
  if (!obj) return new Response("Not found", { status: 404 });
  const h = new Headers({
    "Content-Type": "audio/mpeg",
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=86400",
    "Content-Disposition": "inline",
    "Access-Control-Allow-Origin": "*",
  });
  if (range && obj.range) {
    const start = obj.range.offset ?? 0, len = obj.range.length ?? (obj.size - start);
    h.set("Content-Range", `bytes ${start}-${start + len - 1}/${obj.size}`);
    h.set("Content-Length", String(len));
    return new Response(obj.body, { status: 206, headers: h });
  }
  h.set("Content-Length", String(obj.size));
  return new Response(obj.body, { headers: h });
}

// ---------- checkout ----------
async function checkout(req, env, c) {
  let body;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400, c); }
  const lic = LICENCES[body.licence || "mp3"];
  if (!lic || !safeSlug(body.slug)) return json({ error: "That licence isn't available." }, 400, c);
  const beat = await getBeat(body.slug);
  if (!beat) return json({ error: "That beat isn't available." }, 404, c);
  if (!(await findKey(env, lic.file, `${beat.slug}.${lic.ext}`))) return json({ error: "That beat isn't available yet. Send us a message." }, 409, c);

  const p = new URLSearchParams({
    mode: "payment",
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "gbp",
    "line_items[0][price_data][unit_amount]": String(lic.amount),
    "line_items[0][price_data][product_data][name]": `${label(beat)} | ${lic.name}`,
    "line_items[0][price_data][product_data][description]": "Beat licence by Kee Musa Creative. Download link emailed after payment.",
    "metadata[slug]": beat.slug,
    "metadata[licence]": body.licence || "mp3",
    "payment_intent_data[metadata][slug]": beat.slug,
    "payment_intent_data[metadata][licence]": body.licence || "mp3",
    "payment_intent_data[description]": `${label(beat)} | ${lic.name}`,
    "customer_creation": "always",
    "billing_address_collection": "required",
    "success_url": `${SITE}/?paid=1`,
    "cancel_url": `${SITE}/#beats`,
  });
  const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: p,
  });
  const s = await r.json();
  if (!r.ok) { console.error("stripe", JSON.stringify(s)); return json({ error: "Checkout is unavailable right now." }, 502, c); }
  return json({ url: s.url }, 200, c);
}

// ---------- webhook ----------
async function webhook(req, env, ctx) {
  const raw = await req.text();
  if (!(await verifyStripe(raw, req.headers.get("Stripe-Signature"), env.STRIPE_WEBHOOK_SECRET)))
    return new Response("Bad signature", { status: 400 });
  const ev = JSON.parse(raw);
  if (ev.type !== "checkout.session.completed" && ev.type !== "checkout.session.async_payment_succeeded")
    return new Response("ignored");
  const s = ev.data.object;
  if (s.payment_status !== "paid") return new Response("not paid yet");
  const lic = LICENCES[s.metadata?.licence];
  const beat = await getBeat(s.metadata?.slug);
  const to = s.customer_details?.email;
  if (!lic || !beat || !to) { console.error("webhook missing data", s.id); return new Response("ok"); }

  const exp = Math.floor(Date.now() / 1000) + LINK_DAYS * 86400;
  const token = await sign({ s: beat.slug, l: s.metadata.licence, e: exp, i: s.id }, env.DOWNLOAD_SECRET);
  const link = `${new URL(req.url).origin}/download?t=${token}`;
  const name = s.customer_details?.name || "";
  const paid = (s.amount_total / 100).toFixed(2);

  await sendEmail(env, {
    to, subject: `Your beat: ${label(beat)} (${lic.name})`,
    html: buyerEmail({ name, beat, lic, link, paid }),
  }, `buyer-${s.id}`);
  ctx.waitUntil(sendEmail(env, {
    to: NOTIFY, subject: `Sale: ${label(beat)} | ${lic.name} | £${paid}`,
    html: `<p>New sale on keemusacreative.com</p><p><b>${esc(label(beat))}</b> | ${lic.name} | £${paid}</p><p>Buyer: ${esc(name)} &lt;${esc(to)}&gt;</p><p>Stripe: ${s.id}</p>`,
  }, `notify-${s.id}`).catch(e => console.error("notify", e)));
  return new Response("ok");
}

async function verifyStripe(payload, header, secret) {
  if (!header || !secret) return false;
  const t = (header.match(/(?:^|,)t=(\d+)/) || [])[1];
  const sigs = header.split(",").filter(x => x.startsWith("v1=")).map(x => x.slice(3));
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = await hmacHex(secret, `${t}.${payload}`);
  return sigs.some(s => timingSafeEqual(s, expected));
}

// ---------- download ----------
async function download(env, url) {
  const data = await verify(url.searchParams.get("t") || "", env.DOWNLOAD_SECRET);
  if (!data) return page("This download link isn't valid.");
  if (data.e < Date.now() / 1000) return page(`This download link has expired. Email ${REPLY_TO} with your order email and we'll send a fresh one.`);
  const lic = LICENCES[data.l], beat = await getBeat(data.s);
  if (!lic || !beat) return page("This beat is no longer available. Please get in touch.");
  const key = await findKey(env, lic.file, `${beat.slug}.${lic.ext}`);
  const obj = key && await env.BEATS.get(key);
  if (!obj) return page(`We couldn't find your file. Email ${REPLY_TO} and we'll sort it straight away.`);
  const fname = `${label(beat)} - Kee Musa Creative (${lic.name}).${lic.ext}`.replace(/[\\/:*?"<>|]/g, "");
  return new Response(obj.body, {
    headers: {
      "Content-Type": lic.type,
      "Content-Length": String(obj.size),
      "Content-Disposition": `attachment; filename="${fname.replace(/[^\x20-\x7e]/g, "")}"; filename*=UTF-8''${encodeURIComponent(fname)}`,
      "Cache-Control": "private, no-store",
    },
  });
}

// ---------- email ----------
async function sendEmail(env, { to, subject, html }, key) {
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ from: FROM, to: [to], reply_to: REPLY_TO, subject, html }),
  });
  if (!r.ok) throw new Error("resend " + r.status + " " + (await r.text()));
}

function buyerEmail({ name, beat, lic, link, paid }) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:auto;color:#111">
<p style="letter-spacing:.2em;font-weight:700">KEE MUSA CREATIVE</p>
<p>${name ? "Hi " + esc(name.split(" ")[0]) + "," : "Hi,"}</p>
<p>Thanks for your purchase. Here's your beat:</p>
<p style="font-size:18px"><b>${esc(label(beat))}</b><br>${lic.name} · £${paid}</p>
<p><a href="${link}" style="display:inline-block;background:#111;color:#fff;padding:12px 20px;text-decoration:none;font-weight:700">Download your beat</a></p>
<p style="font-size:13px;color:#555">The link works for ${LINK_DAYS} days. Save the file somewhere safe once it's downloaded.</p>
<p style="font-size:13px;color:#555"><b>Licence:</b> non-exclusive ${lic.name.toLowerCase()} for the beat above. Credit "Prod. Kee Musa Creative" on every release. The beat stays available for others to license unless sold exclusively.</p>
<p style="font-size:13px;color:#555">Questions, or want the WAV, stems or exclusive rights? Just reply to this email.</p>
</div>`;
}

const page = msg => new Response(`<!doctype html><meta name=viewport content="width=device-width"><title>Kee Musa Creative</title><body style="font-family:Arial,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px"><p style="letter-spacing:.2em;font-weight:700">KEE MUSA CREATIVE</p><p>${esc(msg)}</p><p><a href="${SITE}">Back to the store</a></p>`, { status: 410, headers: { "Content-Type": "text/html; charset=utf-8" } });
const esc = s => String(s).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

// ---------- crypto ----------
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), ch => ch.charCodeAt(0));
async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}
async function hmacHex(secret, msg) {
  return [...new Uint8Array(await hmac(secret, msg))].map(b => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function sign(data, secret) {
  if (!secret) throw new Error("DOWNLOAD_SECRET missing");
  const body = b64u(enc.encode(JSON.stringify(data)));
  return body + "." + b64u(await hmac(secret, body));
}
async function verify(token, secret) {
  const [body, sig] = token.split(".");
  if (!body || !sig || !secret) return null;
  if (!timingSafeEqual(sig, b64u(await hmac(secret, body)))) return null;
  try { return JSON.parse(new TextDecoder().decode(fromB64u(body))); } catch { return null; }
}
