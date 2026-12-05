// The daily-report external trigger: refuses anything without Vercel's
// cron secret, fails loudly (not silently) without a dispatch token, and
// dispatches exactly the daily-report workflow on main.
import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { makeRes } from "./helpers.js";

const { default: handler } = await import("../api/cron-daily-report.js");

const ENV_KEYS = ["CRON_SECRET", "GH_DISPATCH_TOKEN"];
let savedEnv;
let savedFetch;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  savedFetch = globalThis.fetch;
  process.env.CRON_SECRET = "cron-secret-abc";
  process.env.GH_DISPATCH_TOKEN = "gh-token-xyz";
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  globalThis.fetch = savedFetch;
});

const authed = () => ({ method: "GET", headers: { authorization: "Bearer cron-secret-abc" } });

test("refuses a call without the cron secret and dispatches nothing", async () => {
  globalThis.fetch = mock.fn(async () => ({ status: 204 }));
  const res = makeRes();
  await handler({ method: "GET", headers: {} }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("refuses everything when CRON_SECRET is unset, even an empty bearer", async () => {
  delete process.env.CRON_SECRET;
  globalThis.fetch = mock.fn(async () => ({ status: 204 }));
  const res = makeRes();
  await handler({ method: "GET", headers: { authorization: "Bearer " } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("reports 503, not success, when the dispatch token is missing", async () => {
  delete process.env.GH_DISPATCH_TOKEN;
  globalThis.fetch = mock.fn(async () => ({ status: 204 }));
  const res = makeRes();
  await handler(authed(), res);
  assert.equal(res.statusCode, 503);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("dispatches daily-report.yml on main with the token", async () => {
  globalThis.fetch = mock.fn(async () => ({ status: 204 }));
  const res = makeRes();
  await handler(authed(), res);
  assert.equal(res.statusCode, 200);
  const [url, opts] = globalThis.fetch.mock.calls[0].arguments;
  assert.equal(url, "https://api.github.com/repos/andrejsvorobjovs/baltic-monitor/actions/workflows/daily-report.yml/dispatches");
  assert.equal(opts.method, "POST");
  assert.equal(opts.headers.authorization, "Bearer gh-token-xyz");
  assert.deepEqual(JSON.parse(opts.body), { ref: "main" });
});

test("a GitHub refusal surfaces as 502, never as success", async () => {
  globalThis.fetch = mock.fn(async () => ({ status: 403, text: async () => "Resource not accessible" }));
  const res = makeRes();
  await handler(authed(), res);
  assert.equal(res.statusCode, 502);
});

test("a network failure surfaces as 502", async () => {
  globalThis.fetch = mock.fn(async () => { throw new Error("ECONNRESET"); });
  const res = makeRes();
  await handler(authed(), res);
  assert.equal(res.statusCode, 502);
});
