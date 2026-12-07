// The scan triggers reuse lib/dispatch.js; these pin what is specific to
// them: the workflow file, the source=cron input the backup gate relies
// on, and that vercel.json only uses once-a-day expressions (Vercel Hobby
// rejects a deployment containing anything more frequent).
import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeRes } from "./helpers.js";

const { default: scan } = await import("../api/cron-scan.js");
const { default: fastscan } = await import("../api/cron-fastscan.js");

let savedEnv, savedFetch;
beforeEach(() => {
  savedEnv = { c: process.env.CRON_SECRET, g: process.env.GH_DISPATCH_TOKEN };
  savedFetch = globalThis.fetch;
  process.env.CRON_SECRET = "cron-secret-abc";
  process.env.GH_DISPATCH_TOKEN = "gh-token-xyz";
});
afterEach(() => {
  if (savedEnv.c === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = savedEnv.c;
  if (savedEnv.g === undefined) delete process.env.GH_DISPATCH_TOKEN; else process.env.GH_DISPATCH_TOKEN = savedEnv.g;
  globalThis.fetch = savedFetch;
});
const authed = () => ({ method: "GET", headers: { authorization: "Bearer cron-secret-abc" } });

for (const [name, handler, wf] of [["scan", scan, "scan.yml"], ["fastscan", fastscan, "fastscan.yml"]]) {
  test(`${name}: dispatches ${wf} on main with source=cron`, async () => {
    globalThis.fetch = mock.fn(async () => ({ status: 204 }));
    const res = makeRes();
    await handler(authed(), res);
    assert.equal(res.statusCode, 200);
    const [url, opts] = globalThis.fetch.mock.calls[0].arguments;
    assert.equal(url, `https://api.github.com/repos/andrejsvorobjovs/baltic-monitor/actions/workflows/${wf}/dispatches`);
    assert.deepEqual(JSON.parse(opts.body), { ref: "main", inputs: { source: "cron" } });
  });

  test(`${name}: refuses without the cron secret and dispatches nothing`, async () => {
    globalThis.fetch = mock.fn(async () => ({ status: 204 }));
    const res = makeRes();
    await handler({ method: "GET", headers: {} }, res);
    assert.equal(res.statusCode, 401);
    assert.equal(globalThis.fetch.mock.callCount(), 0);
  });

  test(`${name}: missing token is 503, a GitHub refusal is 502`, async () => {
    delete process.env.GH_DISPATCH_TOKEN;
    let res = makeRes();
    await handler(authed(), res);
    assert.equal(res.statusCode, 503);
    process.env.GH_DISPATCH_TOKEN = "gh-token-xyz";
    globalThis.fetch = mock.fn(async () => ({ status: 422, text: async () => "Unexpected inputs" }));
    res = makeRes();
    await handler(authed(), res);
    assert.equal(res.statusCode, 502);
  });
}

test("vercel.json: every cron runs at most once a day (Hobby limit)", () => {
  const { crons } = JSON.parse(fs.readFileSync(new URL("../vercel.json", import.meta.url)));
  for (const c of crons) {
    const [min, hour, dom, mon, dow] = c.schedule.split(" ");
    assert.match(min, /^\d+$/, `${c.schedule}: minute must be a single value`);
    assert.match(hour, /^\d+$/, `${c.schedule}: hour must be a single value`);
    assert.deepEqual([dom, mon, dow], ["*", "*", "*"]);
  }
  const hours = (p) => crons.filter((c) => c.path === p).map((c) => +c.schedule.split(" ")[1]).sort((a, b) => a - b);
  assert.deepEqual(hours("/api/cron-scan"), [1, 7, 13, 19]);
  assert.deepEqual(hours("/api/cron-fastscan"), [4, 10, 16, 22]);
});

// 2026-12-07: watch.yml's hourly GitHub schedule fired once in 11.5 h, so
// every cron also starts the engine sweep. It must come AFTER the scan
// dispatch, and a refusal of it must not change the cron's response.
test("each cron also starts the engine watcher sweep, after the scan, without affecting the response", async () => {
  globalThis.fetch = mock.fn(async (url) =>
    url.includes("/watch.yml/") ? { status: 422, text: async () => "no" } : { status: 204 });
  const res = makeRes();
  await scan(authed(), res);
  assert.equal(res.statusCode, 200);
  const urls = globalThis.fetch.mock.calls.map((c) => c.arguments[0]);
  assert.match(urls[0], /\/scan\.yml\/dispatches$/);
  const i = urls.findIndex((u) => u.endsWith("/watch.yml/dispatches"));
  assert.ok(i > 0, "sweep dispatched after the scan");
  assert.deepEqual(JSON.parse(globalThis.fetch.mock.calls[i].arguments[1].body),
    { ref: "main", inputs: { mode: "sweep" } });
});
