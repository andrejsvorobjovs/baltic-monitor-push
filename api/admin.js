// Password-protected admin view: lets the project's owner see how many
// Web Push subscriptions are stored, and clear one or all of them,
// without needing to open the Vercel/Upstash dashboard directly.
//
// Deliberately a SEPARATE secret from WEB_PUSH_NOTIFY_SECRET: it is typed
// into a browser, a weaker place than an Authorization header, so a leak
// of it must not also unlock the automated notify/prune endpoints.
//
// The key is accepted ONLY in a POST body, never in the URL (2026-12-10
// audit). It used to be `?key=...`, and the page redirected back to that
// URL after every action, which put the secret in Vercel's request logs,
// in browser history and in history sync, where the headers below cannot
// reach. A GET now only ever shows the password form; an old bookmarked
// `?key=` link is refused with a note, not honoured.
//
// No raw endpoint/keys are ever shown here — there's nothing a name or
// identity could be attached to in this data, but there's still no
// reason to display the actual delivery address when an id and a
// creation date are all that's useful for deciding what to keep.
import { Redis } from "@upstash/redis";
import crypto from "node:crypto";

const redis = new Redis({
  url: process.env.KV_REST_API_URL,
  token: process.env.KV_REST_API_TOKEN,
});

function isAuthorized(key) {
  const secret = process.env.ADMIN_SECRET;
  if (!secret) return false;
  const a = Buffer.from(String(key || ""));
  const b = Buffer.from(secret);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function page(body) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>Baltic Signal Monitor — Push Admin</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 640px; margin: 40px auto; padding: 0 20px; background: #10161f; color: #e9edec; }
  h1 { font-size: 20px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 16px; }
  td, th { padding: 6px 8px; border-bottom: 1px solid #232b38; text-align: left; }
  .btn { display: inline-block; padding: 8px 14px; background: #a4433a; color: #fff; border: none; border-radius: 3px; cursor: pointer; font-size: 13px; }
  .btn.small { padding: 3px 8px; font-size: 12px; }
  .btn:disabled { opacity: 0.5; cursor: default; }
  .muted { color: #8b93a3; font-size: 13px; }
  a { color: #4db8b0; }
</style></head><body>${body}</body></html>`;
}

// Kept from when the key travelled in the URL (2026-12-05 audit), and
// still right for a page that holds the key in its form fields:
//   no-referrer  -- a click on any link would otherwise send the full URL,
//                   key included, to the next site in the Referer header;
//   no-store     -- keeps the keyed page out of browser and proxy caches;
//   frame DENY   -- the page has one-click "Delete all" buttons, so it
//                   must not be framed by another site (clickjacking);
//   noindex      -- belt to the <meta robots> braces.
// Set before the auth check, so the 401 page carries them too.
function setSecurityHeaders(res) {
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
}

function loginPage(note) {
  return page(`<h1>Push admin</h1>
    ${note ? `<p class="muted">${escapeHtml(note)}</p>` : ""}
    <form method="POST" autocomplete="off">
      <input type="password" name="key" required autofocus aria-label="Admin key"
        style="padding:8px;width:100%;max-width:360px;box-sizing:border-box;">
      <input type="hidden" name="action" value="view">
      <p><button class="btn" type="submit" style="background:#2f6f6a">Open</button></p>
    </form>`);
}

export default async function handler(req, res) {
  setSecurityHeaders(res);

  if (req.method === "GET") {
    // Never authenticate from the URL, even with the right key: that is
    // exactly the leak this page was changed to stop.
    const note = req.query && req.query.key
      ? "Links with the key in them no longer work, because the key ended up in logs and browser history. Type it below instead, and delete the old bookmark."
      : "";
    res.status(200).setHeader("Content-Type", "text/html").send(loginPage(note));
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ error: "method not allowed" });
    return;
  }

  const key = req.body && req.body.key;
  if (!isAuthorized(key)) {
    res.status(401).setHeader("Content-Type", "text/html").send(
      page("<h1>Unauthorized</h1><p class=\"muted\">Missing or incorrect key.</p>")
    );
    return;
  }

  const action = req.body.action;
  if (action === "clear") {
    const all = (await redis.hgetall("subscriptions")) || {};
    const ids = Object.keys(all);
    if (ids.length) await redis.hdel("subscriptions", ...ids);
  } else if (action === "delete" && req.body.id) {
    await redis.hdel("subscriptions", req.body.id);
  }
  // No redirect: a redirect would need the key in the Location URL. The
  // list is rendered straight back, with the key only in hidden fields.

  const all = (await redis.hgetall("subscriptions")) || {};
  const entries = Object.entries(all).map(([id, raw]) => {
    let sub = {};
    try { sub = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { /* malformed, no createdAt */ }
    return { id, createdAt: sub.createdAt || null };
  });
  entries.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

  const now = Date.now();
  const rows = entries.map((e) => {
    const ageDays = e.createdAt ? Math.floor((now - new Date(e.createdAt).getTime()) / 86400000) : "?";
    return `<tr><td>${escapeHtml(e.id.slice(0, 12))}…</td><td>${escapeHtml(e.createdAt || "unknown")}</td><td>${ageDays}</td>
      <td><form method="POST" style="display:inline" onsubmit="return confirm('Delete this one subscription?');">
        <input type="hidden" name="key" value="${escapeHtml(key)}">
        <input type="hidden" name="action" value="delete">
        <input type="hidden" name="id" value="${escapeHtml(e.id)}">
        <button class="btn small" type="submit">Delete</button>
      </form></td></tr>`;
  }).join("");

  const body = `
    <h1>Push subscriptions</h1>
    <p class="muted">${entries.length} stored right now. Anything older than 365 days is pruned
    automatically (checked on every scan and health check); a subscription that stops working
    (browser uninstalled, permission revoked) is pruned the next time a push to it fails.</p>
    <form method="POST" onsubmit="return confirm('Delete ALL stored subscriptions? This cannot be undone.');">
      <input type="hidden" name="key" value="${escapeHtml(key)}">
      <input type="hidden" name="action" value="clear">
      <button class="btn" type="submit" ${entries.length ? "" : "disabled"}>Delete all subscriptions</button>
    </form>
    <table>
      <tr><th>ID</th><th>Created</th><th>Age (days)</th><th></th></tr>
      ${rows || '<tr><td colspan="4" class="muted">None stored.</td></tr>'}
    </table>
  `;
  res.status(200).setHeader("Content-Type", "text/html").send(page(body));
}
