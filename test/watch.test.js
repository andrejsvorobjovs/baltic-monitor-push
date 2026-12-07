// lib/watch.js: the Vercel-side tripwire. Redis and fetch are injected, so
// these run without the module-mock flag and without the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { classifyRuns, runWatch, sendDigest, KNOWN_WORKFLOWS } from "../lib/watch.js";

class KV {
  constructor() { this.m = new Map(); }
  async get(k) { return this.m.has(k) ? this.m.get(k) : null; }
  async set(k, v) { this.m.set(k, v); return "OK"; }
}

const NOW = Date.parse("2026-12-06T21:00:00Z");
const ENV = { GH_DISPATCH_TOKEN: "gh", TELEGRAM_BOT_TOKEN: "bot", TELEGRAM_OWNER_CHAT_ID: "OWNER" };
const run = (id, file, o = {}) => ({
  id, path: `.github/workflows/${file}`, head_branch: "main", event: "schedule",
  display_title: "t", html_url: `https://x/${id}`, conclusion: "success", ...o,
});

function fakeFetch({ runs = [], workflows = [], sweepAt = "2026-12-06T20:30:00Z" } = {}) {
  const sent = [];
  const fn = async (url, opts = {}) => {
    if (url.startsWith("https://api.telegram.org/")) {
      sent.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ ok: true }) };
    }
    let body;
    if (url.includes("/workflows/watch.yml/runs")) {
      body = { workflow_runs: sweepAt ? [{ updated_at: sweepAt }] : [] };
    } else if (url.includes("/actions/runs")) body = { workflow_runs: runs };
    else if (url.includes("/actions/workflows")) body = { workflows };
    else throw new Error("unexpected " + url);
    return { ok: true, json: async () => body };
  };
  return { fn, sent };
}

test("classify: side-branch workflow run alerts, tests/watch on branches do not", () => {
  const { alerts } = classifyRuns([
    run(1, "scan.yml", { head_branch: "evil" }),
    run(2, "tests.yml", { head_branch: "ccr-x", event: "push" }),
    run(3, "watch.yml", { head_branch: "ccr-x", event: "push" }),
  ]);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /<code>scan\.yml<\/code> ran from side branch <code>evil<\/code>/);
});

test("classify: unknown workflow and unexpected manual start alert", () => {
  const { alerts } = classifyRuns([
    run(1, "post-anything.yml"),
    run(2, "avatars.yml", { event: "workflow_dispatch" }),
    run(3, "scan.yml", { event: "workflow_dispatch", display_title: "Scan (cron)" }),
  ]);
  assert.equal(alerts.length, 2);
  assert.match(alerts[0], /Unknown workflow/);
  assert.match(alerts[1], /avatars\.yml<\/code> was started by hand/);
});

test("classify: a main push is a digest event; a failed watcher push alerts", () => {
  const r = classifyRuns([
    run(1, "tests.yml", { event: "push", display_title: "Fix filter" }),
    run(2, "watch.yml", { event: "push", conclusion: "failure" }),
  ]);
  assert.deepEqual(r.events, ["engine main changed: Fix filter"]);
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0], /watcher FAILED/);
});

test("classify: run titles are clipped (attacker-written text)", () => {
  const { alerts } = classifyRuns([run(1, "x.yml", { display_title: "a".repeat(500) + "\nsecond line" })]);
  assert.ok(!alerts[0].includes("second line"));
  assert.ok(alerts[0].length < 300);
});

test("KNOWN_WORKFLOWS matches baltic-monitor's workflow list as of this commit", () => {
  assert.equal(KNOWN_WORKFLOWS.size, 17);
});

test("first run sets a baseline, says so, and alerts nothing old", async () => {
  const kv = new KV();
  const { fn, sent } = fakeFetch({ runs: [run(5, "scan.yml", { head_branch: "evil" })] });
  await runWatch({ redis: kv, fetchFn: fn, env: ENV, now: NOW });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /watcher started/);
  assert.equal(await kv.get("watch:last_run_id"), "5");
});

test("only runs newer than the last check are judged", async () => {
  const kv = new KV();
  await kv.set("watch:last_run_id", "5");
  const runs = [run(6, "scan.yml", { head_branch: "evil" }), run(5, "scan.yml", { head_branch: "old" })];
  const { fn, sent } = fakeFetch({ runs });
  await runWatch({ redis: kv, fetchFn: fn, env: ENV, now: NOW });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /<code>evil<\/code>/);
  assert.equal(sent[0].chat_id, "OWNER");
  assert.equal(sent[0].parse_mode, "HTML");
});

test("a disabled workflow alerts once a day, not every run", async () => {
  const kv = new KV();
  await kv.set("watch:last_run_id", "1");
  const workflows = [{ path: ".github/workflows/watch.yml", state: "disabled_manually" }];
  let f = fakeFetch({ workflows });
  await runWatch({ redis: kv, fetchFn: f.fn, env: ENV, now: NOW });
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /watch\.yml<\/code> is disabled_manually/);
  f = fakeFetch({ workflows });
  await runWatch({ redis: kv, fetchFn: f.fn, env: ENV, now: NOW });
  assert.equal(f.sent.length, 0);
});

test("a stale engine sweep alerts", async () => {
  const kv = new KV();
  await kv.set("watch:last_run_id", "1");
  const { fn, sent } = fakeFetch({ sweepAt: "2026-12-06T10:00:00Z" });
  await runWatch({ redis: kv, fetchFn: fn, env: ENV, now: NOW });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /last succeeded 11h ago/);
});

test("no KV or token: does nothing, throws nothing", async () => {
  assert.deepEqual(await runWatch({ redis: null, env: ENV }), { ran: false });
});

test("digest is sent even when nothing happened (dead-man's switch)", async () => {
  const kv = new KV();
  const { fn, sent } = fakeFetch();
  await sendDigest({ redis: kv, fetchFn: fn, env: ENV, now: NOW });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /No code changes/);
  assert.match(sent[0].text, /fails to arrive, treat that as an alarm/);
});

test("digest lists the last 24h only", async () => {
  const kv = new KV();
  await kv.set("watch:events", [
    { t: NOW - 30 * 3600000, text: "old one" },
    { t: NOW - 3600000, text: "engine main changed: Fix filter" },
  ]);
  const { fn, sent } = fakeFetch();
  await sendDigest({ redis: kv, fetchFn: fn, env: ENV, now: NOW });
  assert.match(sent[0].text, /Fix filter/);
  assert.ok(!sent[0].text.includes("old one"));
});

test("the tripwire never sends to anything but the owner chat", () => {
  const src = fs.readFileSync(new URL("../lib/watch.js", import.meta.url), "utf8");
  assert.ok(!/CHANNEL/.test(src.replace(/\/\/.*$/gm, "")));
});

test("daily-report cron asks for the digest; scan crons do not", () => {
  const daily = fs.readFileSync(new URL("../api/cron-daily-report.js", import.meta.url), "utf8");
  const scan = fs.readFileSync(new URL("../api/cron-scan.js", import.meta.url), "utf8");
  assert.match(daily, /digest: true/);
  assert.ok(!/digest/.test(scan));
});

test("attacker-written text is escaped and code-wrapped, so it can never become a link or markup", () => {
  const { alerts } = classifyRuns([run(1, "scan.yml", {
    head_branch: "x", display_title: "re-login at github-check.com <b>now</b> & hurry" })]);
  assert.match(alerts[0], /<code>re-login at github-check\.com &lt;b&gt;now&lt;\/b&gt; &amp; hurry<\/code>/);
  assert.ok(!alerts[0].includes("<b>"));
});

test("if Telegram rejects the HTML, the same words go out as plain text", async () => {
  const bodies = [];
  const fn = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return bodies.length === 1 ? { ok: false, status: 400 } : { ok: true };
  };
  const { sendOwner } = await import("../lib/watch.js");
  await sendOwner(fn, ENV, "a <code>b &amp; c</code>");
  assert.equal(bodies[0].parse_mode, "HTML");
  assert.equal(bodies[1].parse_mode, undefined);
  assert.equal(bodies[1].text, "a b & c");
});

// 2026-12-07: Dependabot's first night produced two "Unknown workflow" and
// two "watcher FAILED" alerts, all false. These pin the narrow exemption.
test("classify: Dependabot's dynamic update runs and its secret-less watcher pushes are logged, not alerted", () => {
  const { alerts, events } = classifyRuns([
    run(1, "dependabot-updates", { event: "dynamic", path: "dynamic/dependabot/dependabot-updates",
      actor: { login: "dependabot[bot]" }, display_title: "pip in /. - Update #1" }),
    run(2, "watch.yml", { event: "push", conclusion: "failure", head_branch: "dependabot/x",
      actor: { login: "dependabot[bot]" } }),
  ]);
  assert.equal(alerts.length, 0);
  assert.equal(events.length, 2);
});

test("classify: the exemption needs BOTH the dynamic event and the dependabot actor", () => {
  const { alerts } = classifyRuns([
    run(1, "dependabot-updates", { event: "push", path: ".github/workflows/dependabot-updates",
      actor: { login: "dependabot[bot]" } }),
    run(2, "dependabot-updates", { event: "dynamic", path: "dynamic/dependabot/dependabot-updates",
      actor: { login: "someone" } }),
    run(3, "watch.yml", { event: "push", conclusion: "failure", actor: { login: "andrejsvorobjovs" } }),
  ]);
  assert.equal(alerts.length, 3);
});
