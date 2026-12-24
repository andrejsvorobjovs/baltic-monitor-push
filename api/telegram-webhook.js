// Instant replacement for the polling-based /scan
// command listener that main.py used to run itself (removed -- see the
// main baltic-monitor repo's README changelog -- because polling on
// GitHub Actions' best-effort schedule averaged ~1.8h of lag, too slow to
// be worth the complexity). Telegram delivers webhook updates instantly;
// this endpoint is the receiving end, running on Vercel instead of inside
// a scheduled scan since GitHub Actions has no way to receive an inbound
// request at all.
//
// This function can trigger a workflow run and commit file changes in
// the main baltic-monitor repo -- real write access, so it is deliberately
// defended in two independent layers before doing anything:
//   1. Telegram's own webhook secret token (X-Telegram-Bot-Api-Secret-Token
//      header, set via setWebhook's secret_token param) -- proves the
//      request actually came from Telegram, not just anyone who found
//      this URL.
//   2. The sender's chat id must match TELEGRAM_OWNER_CHAT_ID exactly --
//      proves the command came from the owner's own chat with the bot,
//      not some other user who messaged it. Anything else is silently
//      ignored (still 200s back to Telegram so it doesn't retry -- see
//      handler() below -- but takes no action and sends no reply, so a
//      stranger probing the bot learns nothing about its command surface).
import crypto from "node:crypto";

const GITHUB_API = "https://api.github.com";
const REPO_OWNER = "andrejsvorobjovs";
const REPO_NAME = "baltic-monitor";
const SCAN_WORKFLOW_FILE = "scan.yml";

function timingSafeEqual(a, b) {
  const bufA = Buffer.from(String(a || ""));
  const bufB = Buffer.from(String(b || ""));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function githubRequest(path, options = {}) {
  const resp = await fetch(`${GITHUB_API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_PAT}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.headers || {}),
    },
  });
  return resp;
}

async function triggerScan(extraInputs = {}) {
  const resp = await githubRequest(
    `/repos/${REPO_OWNER}/${REPO_NAME}/actions/workflows/${SCAN_WORKFLOW_FILE}/dispatches`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main", inputs: extraInputs }),
    }
  );
  if (resp.status !== 204) {
    throw new Error(`workflow dispatch failed: ${resp.status} ${await resp.text()}`);
  }
}

async function replyToTelegram(chatId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return; // can trigger actions without this, just can't confirm back
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  }).catch(() => {}); // best-effort -- a failed confirmation reply must never
                        // surface as a webhook error back to Telegram, which
                        // would make it retry-deliver the original command
}

// /mute, /ignore and /quietmode were removed on 2026-12-05. They wrote
// mute_config.json / settings.json straight into baltic-monitor, so
// GITHUB_PAT needed Contents: write -- the power to change the engine's
// code and workflows, and through them read every Actions secret. That
// token sits in Vercel with no expiry. A full search of the repo's
// history found zero commits from any of the three commands: the risk
// was being paid for features never used. The owner cut Contents from
// the token the same night; this token can now only start workflows.
// They still get a reply, so a habit of typing one is not met with
// silence. Change those files with a commit instead.
// Lockdown commands (see lib/lockdown.js). KV is opened lazily, so the
// rest of the bot keeps working if KV is down; a lockdown command then
// says plainly that it failed, instead of pretending.
async function lockdownCommand(text) {
  const lk = await import("../lib/lockdown.js");
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
    return "Lockdown storage (KV) is not configured, so lockdown is NOT active. Revoke tokens by hand.";
  }
  const { Redis } = await import("@upstash/redis");
  const redis = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });
  if (text === "/lockdown") { await lk.arm(redis, "lock"); return lk.ARM_LOCK_REPLY; }
  if (text === "/unlock") { await lk.arm(redis, "unlock"); return lk.ARM_UNLOCK_REPLY; }
  if (text === "/confirm_lockdown") {
    if (!(await lk.consume(redis, "lock"))) return lk.NOTHING_ARMED_REPLY;
    await lk.setLockdown(redis, true);
    return lk.LOCKED_REPLY;
  }
  if (text === "/confirm_unlock") {
    if (!(await lk.consume(redis, "unlock"))) return lk.NOTHING_ARMED_REPLY;
    await lk.setLockdown(redis, false);
    return lk.UNLOCKED_REPLY;
  }
  const st = await lk.getLockdown(redis);
  return st.locked ? `🔒 Lockdown is ACTIVE since ${st.since}.` : "🔓 No lockdown. Public posting is normal.";
}
const LOCKDOWN_COMMANDS = ["/lockdown", "/confirm_lockdown", "/unlock", "/confirm_unlock", "/lockstatus"];

const REMOVED_COMMANDS = ["/mute", "/ignore", "/quietmode"];
const REMOVED_REPLY =
  "That command was removed (2026-12-05): it needed write access to the repo, " +
  "which this bot no longer has, on purpose. Ask for the change to be committed instead.";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "method not allowed" });
    return;
  }

  // Layer 1: prove this request actually came from Telegram.
  // The explicit env-var guard matters: without it, an unset
  // TELEGRAM_WEBHOOK_SECRET (deploy misconfiguration, accidentally
  // cleared env var) makes timingSafeEqual compare two empty buffers --
  // 0 === 0 passes -- so a request that simply OMITS the secret header
  // would pass this layer entirely. admin.js/notify.js/prune.js already
  // guard the same way; this closes the one place that didn't.
  const secretHeader = req.headers["x-telegram-bot-api-secret-token"];
  if (!process.env.TELEGRAM_WEBHOOK_SECRET || !timingSafeEqual(secretHeader, process.env.TELEGRAM_WEBHOOK_SECRET)) {
    // Deliberately 401, not 200 -- unlike an unauthorized *sender* below,
    // a bad secret token means this isn't even a genuine Telegram
    // delivery, so there's no "don't make Telegram retry" concern.
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  const message = req.body?.message;
  const text = (message?.text || "").trim();
  const chatId = message?.chat?.id;

  // Always 200 from here on, even when silently ignoring an unauthorized
  // sender or a message with no text -- a non-200 makes Telegram retry
  // the same update repeatedly, which is not what we want for "someone
  // who isn't the owner said something to the bot."
  if (!text || chatId === undefined) {
    res.status(200).json({ ok: true });
    return;
  }

  // Layer 2: prove the sender is the owner's own chat with the bot.
  const ownerChatId = process.env.TELEGRAM_OWNER_CHAT_ID;
  if (!ownerChatId || String(chatId) !== String(ownerChatId)) {
    res.status(200).json({ ok: true }); // silently ignored, see comment above
    return;
  }

  try {
    if (LOCKDOWN_COMMANDS.includes(text.split("@")[0])) {
      // "@BotName" suffix: Telegram appends it when a command is tapped in some clients.
      await replyToTelegram(chatId, await lockdownCommand(text.split("@")[0]));
    } else if (text === "/scan") {
      await triggerScan();
      await replyToTelegram(chatId, "Scan started. A full scan takes about 13 minutes; the result comes here, and to the channel if the level is WATCH or higher.");
    } else if (text === "/gpsjam") {
      // Phase 1 only (see baltic-monitor's README for the full design
      // discussion): informational, on-demand, never touches scoring or
      // alerting. Reuses the same scan.yml dispatch mechanism as /scan,
      // just with the gpsjam_check input set instead of a full scan --
      // main.py's send_gpsjam_status() does the actual fetch/format/send,
      // private chat only, so nothing further happens here beyond
      // triggering it and confirming receipt.
      await triggerScan({ gpsjam_check: "true" });
      await replyToTelegram(chatId, "Checking GPSJam's current Baltic picture -- reply coming in about 30 seconds.");
    } else if (text === "/ais") {
      // Phase 1 only, same shape as /gpsjam above (see baltic-monitor's
      // own README for the full design discussion): informational,
      // on-demand, never touches scoring or alerting. main.py's
      // send_ais_status() connects to aisstream.io for a short listen
      // window and does the actual fetch/format/send, private chat
      // only -- replies "not configured" if AISSTREAM_API_KEY isn't set
      // yet, rather than failing silently.
      await triggerScan({ ais_check: "true" });
      await replyToTelegram(chatId, "Checking a live AIS snapshot of the Baltic -- reply coming in about 30-40 seconds.");
    } else if (text === "/military") {
      // Phase 1 only, same shape as /gpsjam and /ais above (see
      // baltic-monitor's own README for the full design discussion):
      // informational, on-demand, never touches scoring or alerting.
      // main.py's send_military_status() queries adsb.lol's free
      // military ADS-B feed and does the actual fetch/format/send,
      // private chat only -- no API key needed, so no "not configured"
      // case the way /ais has.
      await triggerScan({ military_check: "true" });
      await replyToTelegram(chatId, "Checking a live military aircraft snapshot of the Baltic -- reply coming in about 30-40 seconds.");
    } else if (text === "/notam") {
      // Phase 1 only, Latvia only (see baltic-monitor's own README for
      // the full design discussion): informational, on-demand, never
      // touches scoring or alerting. main.py's send_notam_status()
      // queries ais.lgs.lv (Latvia's official AIS, no login/API key
      // needed) and does the actual fetch/format/send, filtered to
      // military-relevant NOTAMs, private chat only.
      await triggerScan({ notam_check: "true" });
      await replyToTelegram(chatId, "Checking current Latvia NOTAMs -- reply coming in about 20-30 seconds.");
    } else if (text === "/notmar") {
      // Phase 1 only, Estonia and Latvia only (Lithuania's official site
      // blocks automated access, same gap as its aviation NOTAM feed) --
      // informational, on-demand, never touches scoring or alerting.
      // main.py's send_notmar_status() fetches both countries' free
      // official monthly PDF bulletins and does the actual fetch/parse/
      // format/send, filtered to security-relevant keyword matches
      // (military, submarine cable, restricted areas, etc.), private
      // chat only. See baltic-monitor's own module comment above
      // NOTMAR_ESTONIA_LISTING_URL for why this shows raw keyword-
      // matched excerpts rather than individually parsed notices.
      await triggerScan({ notmar_check: "true" });
      await replyToTelegram(chatId, "Checking current Baltic Notices to Mariners -- reply coming in about 20-30 seconds.");
    } else if (text === "/firms") {
      // Phase 1 only, same shape as /gpsjam, /ais, /military, /notam,
      // /notmar above (see baltic-monitor's own README for the full
      // design discussion): informational, on-demand, never touches
      // scoring or alerting. main.py's send_firms_status() queries NASA
      // FIRMS's free satellite thermal-hotspot feed (VIIRS_SNPP_NRT) and
      // does the actual fetch/format/send, private chat only -- replies
      // "not configured" if FIRMS_MAP_KEY isn't set yet, same pattern as
      // /ais. Raw satellite heat data, not confirmed military activity --
      // wildfires and agricultural burning trigger it too.
      await triggerScan({ firms_check: "true" });
      await replyToTelegram(chatId, "Checking NASA FIRMS satellite thermal hotspots for the Baltic -- reply coming in about 20-30 seconds.");
    } else if (text === "/gridoutage") {
      // Phase 1 only, same shape as /firms/gpsjam/ais/military/notam/
      // notmar above: informational, on-demand, never touches scoring or
      // alerting. main.py's send_entsoe_outage_status() queries the
      // ENTSO-E Transparency Platform (the EU's official REMIT-mandated
      // outage-reporting system) for forced generation-unit outages
      // across Estonia/Latvia/Lithuania -- replies "not configured" if
      // ENTSOE_API_KEY isn't set yet, same pattern as /firms. Generation
      // outages only, not transmission/interconnector lines (a
      // documented gap, see baltic-monitor's own ENTSOE_API_KEY block
      // comment) -- and a forced outage is usually ordinary equipment
      // failure, not sabotage.
      await triggerScan({ entsoe_check: "true" });
      await replyToTelegram(chatId, "Checking Baltic power grid outages via ENTSO-E -- reply coming in about 20-30 seconds.");
    } else if (REMOVED_COMMANDS.some((c) => text === c || text.startsWith(c + " "))) {
      await replyToTelegram(chatId, REMOVED_REPLY);
    } else if (text === "/help" || text === "/start") {
      await replyToTelegram(chatId,
        "Commands:\n/lockdown -- project may be compromised: stop all public posting + site banner (asks to confirm)\n" +
        "/unlock -- lift a lockdown (asks to confirm)\n/lockstatus -- is lockdown on?\n" +
        "/scan -- trigger a scan now\n/gpsjam -- check today's Baltic GPS-jamming picture (informational only, never an alert)\n" +
        "/ais -- short live AIS ship snapshot of the Baltic (informational only, never an alert)\n" +
        "/military -- live military aircraft snapshot of the Baltic (informational only, never an alert)\n" +
        "/notam -- current Latvia NOTAMs filtered to military-relevant ones (informational only, never an alert)\n" +
        "/notmar -- current Estonia/Latvia Notices to Mariners filtered to security-relevant keywords (informational only, never an alert)\n" +
        "/firms -- NASA satellite thermal hotspot snapshot of the Baltic (informational only, not confirmed activity, never an alert)\n" +
        "/gridoutage -- forced power-generation outages across Estonia/Latvia/Lithuania via ENTSO-E (informational only, generation only, never an alert)");
    }
    // Anything else: no reply, matches the old polling listener's behavior
    // of only responding to recognized commands.
  } catch (err) {
    console.error("telegram-webhook: command handling failed:", err);
    await replyToTelegram(chatId, "Something went wrong running that command -- check the Vercel function logs.");
  }

  res.status(200).json({ ok: true });
}
