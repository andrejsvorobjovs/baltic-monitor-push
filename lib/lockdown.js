// Lockdown (2026-12-06): the owner's switch for "this project may be
// compromised, stop speaking in public".
//
// Why it lives here, on Vercel and behind Telegram: the owner's private
// Telegram chat signs in with his phone, not the Google account that every
// other service here (GitHub, Vercel's dashboard, Cloudflare, Claude)
// signs in through. So this is the switch most likely to still be in his
// hands when everything else is not.
//
// Why a human and not the tripwire: a machine cannot tell "an attacker
// changed the code" from "a session changed the code because the owner
// asked". A public alarm raised on a false positive would destroy trust by
// itself. The tripwire tells the owner privately; the owner decides here.
//
// What the flag does:
//   * api/notify.js refuses every web push while locked. That holds even
//     against an attacker who has the notify secret, because the refusal
//     runs on Vercel, not in the engine.
//   * The engine checks api/lockdown before every public post (channel,
//     Mastodon, Bluesky, Discord, web push) and skips them while locked.
//     That holds while the engine's own code is honest; an attacker who
//     owns the engine can remove the check, which is why the owner's
//     lockdown reply lists the tokens to revoke by hand.
//   * The public site shows a full-width "may be compromised" banner.
//
// Two steps, on purpose: every tripwire alert contains "/lockdown" as a
// tappable command. One stray tap must not take the project off air, so
// /lockdown only arms it and /confirm_lockdown (within 2 minutes) fires it.

export const KEY = "lockdown";
export const PENDING_KEY = "lockdown:pending";
export const CONFIRM_SECONDS = 120;

export async function getLockdown(redis) {
  const v = await redis.get(KEY);
  if (v && typeof v === "object" && v.locked) return { locked: true, since: v.since || null };
  return { locked: false, since: null };
}

export async function setLockdown(redis, locked, now = Date.now()) {
  if (locked) {
    await redis.set(KEY, { locked: true, since: new Date(now).toISOString() });
  } else {
    await redis.del(KEY);
  }
}

export async function arm(redis, action) {
  await redis.set(PENDING_KEY, action, { ex: CONFIRM_SECONDS });
}

// True only if `action` was armed in the last CONFIRM_SECONDS. Consumes it.
export async function consume(redis, action) {
  const pending = await redis.get(PENDING_KEY);
  if (pending !== action) return false;
  await redis.del(PENDING_KEY);
  return true;
}

export const ARM_LOCK_REPLY =
  "🔒 Lockdown ARMED, not active yet.\n\n" +
  "If you confirm, within 2 minutes:\n" +
  "• all public posting stops: Telegram channel, Mastodon, Bluesky, Discord, web push\n" +
  "• the website shows a red banner: this monitor may be compromised, do not trust it\n" +
  "• your private chat keeps working, and scans keep running\n\n" +
  "To confirm, send: /confirm_lockdown\n" +
  "To cancel, do nothing.";

export const LOCKED_REPLY =
  "🔒 LOCKDOWN ACTIVE.\n\n" +
  "Public posting is paused and the site banner is up (within a minute).\n\n" +
  "What lockdown CANNOT stop: someone holding a stolen token posting directly. " +
  "Do these by hand, most important first:\n" +
  "1. Telegram channel → Administrators → remove the bot (stops channel posts with a stolen bot token)\n" +
  "2. GitHub → Settings → Developer settings → Fine-grained tokens → revoke all three\n" +
  "3. Mastodon → Preferences → Development → delete the app; Bluesky → Settings → App passwords → delete; " +
  "Discord → channel → Integrations → delete the webhook\n" +
  "4. Change your Google password and sign out all other sessions\n\n" +
  "When it is safe: /unlock";

export const ARM_UNLOCK_REPLY =
  "🔓 Unlock ARMED. Public posting resumes and the banner comes down.\n" +
  "Only do this once tokens are revoked or you know the cause.\n\n" +
  "To confirm, send: /confirm_unlock";

export const UNLOCKED_REPLY =
  "🔓 Lockdown lifted. Public posting resumes with the next scan; the site banner " +
  "goes within a minute. If you removed the bot from the channel, add it back as " +
  "admin with 'Post messages', or channel posts will fail.";

export const NOTHING_ARMED_REPLY =
  "Nothing to confirm (it expires after 2 minutes). Start again with /lockdown or /unlock.";
