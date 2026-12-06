// Vercel-side half of the tripwire (2026-12-06). The engine-side half,
// baltic-monitor's watch.yml / tools/watch.py, reports code changes in all
// three repos. This half exists because that one lives inside the thing it
// guards: an attacker with GitHub access can switch it off. So this side,
// outside GitHub, watches the watcher and the things it cannot see well:
//
//   INSTANT (owner's private chat):
//   * a workflow in baltic-monitor ran from a side branch. Workflows on
//     any branch get every repo secret, including the public channel's
//     token, so "post a fake alert without touching main" looks exactly
//     like this. tests.yml and watch.yml are exempt: they run on every
//     session push, and watch.yml itself reports a branch that edits a
//     workflow file.
//   * a workflow was started by hand that is not one of the expected
//     triggers (Vercel's crons, /scan, the scans' own auto-retry).
//   * a workflow file nobody knows about ran.
//   * any workflow was disabled.
//   * the engine watcher's hourly sweep has not succeeded for 6 hours,
//     or its push check failed.
//
//   DAILY (with the daily-report cron, ~19:xx UTC): a summary of the last
//   24h, sent EVEN WHEN NOTHING HAPPENED. That is the dead-man's switch at
//   the human end: if the summary stops arriving, something silenced it.
//
// Runs on every Vercel cron call (9 a day, ~every 3h). It needs no new
// credential: GH_DISPATCH_TOKEN already has Actions read on baltic-monitor,
// which is enough to list runs and workflows. It cannot read code there
// (no Contents permission), which is why code diffs stay engine-side.
//
// Everything is plain text (no parse_mode): run titles are commit
// messages, which an attacker writes.
//
// Never throws into the caller: a watch failure must not stop a scan from
// being dispatched. Failures are logged and, where possible, reported.

export const REPO = "andrejsvorobjovs/baltic-monitor";

// Every workflow file in baltic-monitor on 2026-12-06. A run of anything
// else means a new workflow appeared; it alerts until added here.
export const KNOWN_WORKFLOWS = new Set([
  "about.yml", "avatars.yml", "correction.yml", "corrections-history.yml",
  "daily-report.yml", "fastscan.yml", "health-check.yml", "map-test.yml",
  "monthly-digest.yml", "scan.yml", "tests.yml", "trend.yml", "update.yml",
  "watch.yml", "weekly-digest.yml", "weekly_summary.yml", "yearly-digest.yml",
]);

// Started by workflow_dispatch in normal operation: Vercel crons (scan,
// fastscan, daily-report), /scan from Telegram, auto-retries (scan,
// fastscan, health-check), and the watcher's own test message.
export const EXPECTED_DISPATCH = new Set([
  "scan.yml", "fastscan.yml", "daily-report.yml", "health-check.yml", "watch.yml",
]);

const BRANCH_EXEMPT = new Set(["tests.yml", "watch.yml"]);
const SWEEP_STALE_HOURS = 6;
const DAY_MS = 24 * 3600 * 1000;
const TEXT_LIMIT = 3900;

const fileOf = (run) => (run.path || "").split("/").pop().split("@")[0];
const clip = (s, n = 90) => {
  const line = String(s || "").split("\n")[0];
  return line.length <= n ? line : line.slice(0, n - 1) + "…";
};

async function gh(fetchFn, token, path) {
  const resp = await fetchFn(`https://api.github.com${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "baltic-monitor-watch",
    },
  });
  if (!resp.ok) throw new Error(`GitHub ${path.split("?")[0]}: HTTP ${resp.status}`);
  return resp.json();
}

export async function sendOwner(fetchFn, env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_OWNER_CHAT_ID) {
    throw new Error("TELEGRAM_BOT_TOKEN / TELEGRAM_OWNER_CHAT_ID not set");
  }
  const resp = await fetchFn(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_OWNER_CHAT_ID,
      text: text.slice(0, TEXT_LIMIT),
      disable_web_page_preview: true,
    }),
  });
  if (!resp.ok) throw new Error(`Telegram: HTTP ${resp.status}`);
}

// Pure: decide what a batch of new runs means. Exported for tests.
export function classifyRuns(runs) {
  const alerts = [];
  const events = [];
  for (const r of runs) {
    const file = fileOf(r);
    const title = clip(r.display_title);
    const link = r.html_url || "";
    if (!KNOWN_WORKFLOWS.has(file)) {
      alerts.push(`‼️ Unknown workflow ran in baltic-monitor: ${file || r.path}\n"${title}" (branch ${r.head_branch})\n${link}`);
      continue;
    }
    if (r.head_branch !== "main" && !BRANCH_EXEMPT.has(file)) {
      alerts.push(`‼️ Workflow ${file} ran from side branch "${clip(r.head_branch, 60)}".\n` +
        `Workflows on any branch can use every secret, including the public channel's token.\n"${title}"\n${link}`);
      continue;
    }
    if (r.event === "workflow_dispatch" && !EXPECTED_DISPATCH.has(file)) {
      alerts.push(`⚠️ Workflow ${file} was started by hand.\n"${title}"\n${link}`);
      continue;
    }
    if (file === "tests.yml" && r.head_branch === "main" && r.event === "push") {
      events.push(`engine main changed: ${title}`);
    }
    if (file === "watch.yml" && r.event === "push" && r.conclusion === "failure") {
      alerts.push(`⚠️ The engine watcher FAILED on a push. That push may not have been reported.\n${link}`);
    }
  }
  return { alerts, events };
}

async function once(redis, key, ttlSeconds) {
  // True the first time per TTL window: repeated conditions alert once.
  if (await redis.get(key)) return false;
  await redis.set(key, "1", { ex: ttlSeconds });
  return true;
}

export async function runWatch({ redis, fetchFn = globalThis.fetch, env = process.env, now = Date.now() } = {}) {
  const token = env.GH_DISPATCH_TOKEN;
  if (!redis || !token) {
    console.error("watch: KV or GH_DISPATCH_TOKEN missing; watcher not running");
    return { ran: false };
  }
  const alerts = [];
  const events = [];

  // 1. New workflow runs since the last check.
  const { workflow_runs: runs = [] } = await gh(fetchFn, token, `/repos/${REPO}/actions/runs?per_page=100`);
  const lastId = Number(await redis.get("watch:last_run_id")) || 0;
  const maxId = runs.reduce((m, r) => Math.max(m, r.id), lastId);
  if (!lastId) {
    alerts.push("ℹ️ Vercel-side watcher started. From now on: instant alerts for side-branch or " +
      "unexpected workflow runs and disabled workflows, plus a daily summary around 21:00 Riga time.");
  } else {
    const fresh = runs.filter((r) => r.id > lastId).sort((a, b) => a.id - b.id);
    const c = classifyRuns(fresh);
    alerts.push(...c.alerts);
    events.push(...c.events);
    if (runs.length === 100 && fresh.length === runs.length) {
      alerts.push("⚠️ Over 100 workflow runs since the last check; some were not inspected.");
    }
  }

  // 2. Disabled workflows. Repeats once a day while it stays disabled.
  const { workflows = [] } = await gh(fetchFn, token, `/repos/${REPO}/actions/workflows?per_page=100`);
  for (const w of workflows) {
    if (w.state !== "active" && (await once(redis, `watch:disabled:${w.path}`, 86400))) {
      alerts.push(`‼️ Workflow ${fileOf(w)} is ${w.state}. If you did not do this, it may be ` +
        `someone silencing part of the project.`);
    }
  }

  // 3. The engine watcher's hourly sweep is alive and succeeding.
  const sweeps = await gh(fetchFn, token,
    `/repos/${REPO}/actions/workflows/watch.yml/runs?event=schedule&status=success&per_page=1`);
  const last = sweeps.workflow_runs && sweeps.workflow_runs[0];
  const lastOk = last ? Date.parse(last.updated_at || last.created_at) : 0;
  const staleHours = (now - lastOk) / 3600000;
  if (staleHours > SWEEP_STALE_HOURS && (await once(redis, "watch:sweep_stale", 86400))) {
    alerts.push(last
      ? `⚠️ The engine watcher's hourly check last succeeded ${Math.round(staleHours)}h ago. ` +
        `Commits to the site and push repos are not being checked.`
      : "⚠️ The engine watcher's hourly check has never succeeded yet.");
  }

  // Record before sending: a Telegram failure must not make the next run
  // re-alert the same runs forever; the failure itself is logged loudly.
  const prev = (await redis.get("watch:events")) || [];
  const kept = (Array.isArray(prev) ? prev : []).filter((e) => now - e.t < 2 * DAY_MS);
  for (const text of events) kept.push({ t: now, text });
  for (const text of alerts) kept.push({ t: now, text: "ALERT: " + clip(text, 120) });
  await redis.set("watch:events", kept.slice(-200));
  await redis.set("watch:last_run_id", String(maxId));
  await redis.set("watch:last_sweep", String(now));

  for (const text of alerts) await sendOwner(fetchFn, env, text);
  return { ran: true, alerts: alerts.length, events: events.length };
}

// The daily summary. Sent even when empty, on purpose.
export async function sendDigest({ redis, fetchFn = globalThis.fetch, env = process.env, now = Date.now() } = {}) {
  const list = (await redis.get("watch:events")) || [];
  const day = (Array.isArray(list) ? list : []).filter((e) => now - e.t < DAY_MS);
  const lines = ["🛡 Daily watch summary (last 24h)"];
  if (!day.length) {
    lines.push("No code changes in baltic-monitor, no unexpected workflow runs, no alerts.");
  } else {
    for (const e of day.slice(-30)) lines.push("• " + e.text);
    if (day.length > 30) lines.push(`…and ${day.length - 30} earlier`);
  }
  lines.push("", "Site and push repo changes come from the engine watcher, in their own alerts.",
    "If this summary ever fails to arrive, treat that as an alarm.");
  await sendOwner(fetchFn, env, lines.join("\n"));
}
