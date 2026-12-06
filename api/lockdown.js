// Public, read-only: is the project in lockdown? Read by the site (banner)
// and by the engine before every public post. See lib/lockdown.js.
//
// No auth: the answer is meant to be public, and there is nothing to
// write here. no-store, so a lifted or raised lockdown shows at once.
// On a KV failure it answers 503 with locked: null, and both readers
// treat that as "unknown -> carry on" (fail open): a Vercel/KV outage must
// never silence the monitor or show a false "compromised" banner.
import { getLockdown } from "../lib/lockdown.js";

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.status(204).end(); return; }
  if (req.method !== "GET") { res.status(405).json({ error: "method not allowed" }); return; }
  try {
    if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) throw new Error("KV not configured");
    const { Redis } = await import("@upstash/redis");
    const redis = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });
    res.status(200).json(await getLockdown(redis));
  } catch (err) {
    console.error("lockdown: read failed:", err);
    res.status(503).json({ locked: null, since: null });
  }
}
