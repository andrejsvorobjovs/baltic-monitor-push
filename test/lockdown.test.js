// /lockdown: the owner's "stop speaking in public" switch (lib/lockdown.js).
import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { FakeRedis, fakeRedisConstructor, makeRes } from "./helpers.js";

const fakeRedis = new FakeRedis();
mock.module("@upstash/redis", { namedExports: { Redis: fakeRedisConstructor(fakeRedis) } });

const { default: webhook } = await import("../api/telegram-webhook.js");
const { default: lockdownApi } = await import("../api/lockdown.js");

const ENV = {
  TELEGRAM_WEBHOOK_SECRET: "wh", TELEGRAM_OWNER_CHAT_ID: "999", TELEGRAM_BOT_TOKEN: "bot",
  KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "kv",
};
let saved, savedFetch, replies;
beforeEach(() => {
  fakeRedis.reset();
  saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  savedFetch = globalThis.fetch;
  replies = [];
  globalThis.fetch = async (url, opts) => {
    if (url.includes("api.telegram.org")) replies.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" };
  };
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  globalThis.fetch = savedFetch;
});

const say = async (text, chatId = 999) => {
  const res = makeRes();
  await webhook({ method: "POST", headers: { "x-telegram-bot-api-secret-token": "wh" },
    body: { message: { text, chat: { id: chatId } } } }, res);
  return replies.at(-1)?.text || "";
};
const status = async () => {
  const res = makeRes();
  await lockdownApi({ method: "GET", headers: {} }, res);
  return res;
};

test("one tap on /lockdown only arms it; nothing changes", async () => {
  assert.match(await say("/lockdown"), /ARMED, not active/);
  assert.equal((await status()).body.locked, false);
});

test("/lockdown then /confirm_lockdown locks, and the public endpoint says so", async () => {
  await say("/lockdown");
  assert.match(await say("/confirm_lockdown"), /LOCKDOWN ACTIVE/);
  const res = await status();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.locked, true);
  assert.equal(res.headers["Cache-Control"], "no-store");
});

test("confirm without arming does nothing", async () => {
  assert.match(await say("/confirm_lockdown"), /Nothing to confirm/);
  assert.equal((await status()).body.locked, false);
});

test("an unlock confirmation cannot fire a lockdown, and vice versa", async () => {
  await say("/unlock");
  assert.match(await say("/confirm_lockdown"), /Nothing to confirm/);
  assert.equal((await status()).body.locked, false);
});

test("/unlock then /confirm_unlock lifts it", async () => {
  await say("/lockdown"); await say("/confirm_lockdown");
  await say("/unlock");
  assert.match(await say("/confirm_unlock"), /lifted/);
  assert.equal((await status()).body.locked, false);
});

test("strangers cannot lock or unlock, and get no reply", async () => {
  await say("/lockdown", 123); await say("/confirm_lockdown", 123);
  assert.equal(replies.length, 0);
  assert.equal((await status()).body.locked, false);
});

test("the @BotName suffix some clients add still works", async () => {
  await say("/lockdown@BSMScannerBot");
  assert.match(await say("/confirm_lockdown@BSMScannerBot"), /LOCKDOWN ACTIVE/);
});

test("/lockstatus reports the state", async () => {
  assert.match(await say("/lockstatus"), /No lockdown/);
  await say("/lockdown"); await say("/confirm_lockdown");
  assert.match(await say("/lockstatus"), /ACTIVE since/);
});

test("lockdown reply lists the manual revocations it cannot do itself", async () => {
  await say("/lockdown");
  const text = await say("/confirm_lockdown");
  for (const s of ["remove the bot", "revoke", "App passwords", "webhook", "Google password"]) {
    assert.ok(text.includes(s), s);
  }
});

test("KV failure: endpoint says unknown (503, locked null), never a false lock", async () => {
  delete process.env.KV_REST_API_URL;
  const res = await status();
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.locked, null);
  assert.match(await say("/lockdown"), /NOT active/);
});
