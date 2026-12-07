// Shared by the three Vercel-cron endpoints that start baltic-monitor
// workflows (daily report, full scan, fast scan).
//
// Why an external trigger at all: GitHub's free `schedule` is best-effort
// and measurably late. On 2026-12-05 the four full scans started 34m,
// 1h49m, 2h44m and 2h20m after their slots; the daily report was up to
// 9.7h late before it moved here. Vercel Hobby crons fire within the
// scheduled hour (+-59 min). Hobby allows each cron entry to run at most
// once a day, so a 6-hourly scan is four separate daily entries in
// vercel.json; that is within the documented limits (once per day per
// entry, up to 100 entries per project), not a workaround of them.
//
// Every workflow keeps its own GitHub schedule as a backup and skips a
// scheduled run only when a "(cron)" dispatch already started; if this
// side is unconfigured or failing, behaviour is exactly what it was
// before. Fail open.
//
// Needs two env vars in the Vercel project:
//   CRON_SECRET       Vercel sends it as `Authorization: Bearer ...` on
//                     cron calls; anything without it is refused, so a
//                     stranger cannot trigger runs or spam the channel.
//   GH_DISPATCH_TOKEN fine-grained GitHub PAT, baltic-monitor only,
//                     permission "Actions: read and write", nothing else.
//                     It can dispatch ANY workflow in that repo, so no
//                     workflow there takes public text as a dispatch
//                     input: corrections and updates run only on a push
//                     (Contents: write), which this token cannot make.
//                     Enforced by TestPublicTextOnlyFromRepoFiles there.
import crypto from "node:crypto";

export const REPO = "andrejsvorobjovs/baltic-monitor";

export function isAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = req.headers["authorization"] || "";
  const headerBuf = Buffer.from(header);
  const expectedBuf = Buffer.from(`Bearer ${secret}`);
  if (headerBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(headerBuf, expectedBuf);
}

// `inputs` is sent as workflow_dispatch inputs. Scans get
// { source: "cron" }, which their run-name turns into a "(cron)" title:
// that title is what lets the backup schedule tell this trigger apart
// from a manual test dispatch, which must never suppress a real scan.
// Every cron call also runs the Vercel-side tripwire (lib/watch.js), and
// the daily-report call sends its daily summary. Both are awaited before
// responding (Vercel may freeze the function after the response) and both
// are fully isolated: nothing they do can stop or fail the dispatch.
async function runTripwire({ digest }) {
  try {
    // No early return here: the sweep dispatch below must run even when
    // KV is missing (the engine sweep does not need Vercel's KV).
    if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
      console.error("watch: KV not configured; tripwire not running");
    } else {
      const { Redis } = await import("@upstash/redis");
      const { runWatch, sendDigest } = await import("./watch.js");
      const redis = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });
      await runWatch({ redis });
      if (digest) await sendDigest({ redis });
    }
  } catch (err) {
    console.error("watch: tripwire failed:", err);
  }
  // Also start the engine-side sweep (watch.yml, mode=sweep). Measured
  // 2026-12-07: its hourly GitHub schedule fired ONCE in the 11.5 hours
  // after it was added (02:38 UTC only), so the sweep that catches pushes
  // the push job missed was effectively not running. Each Vercel cron now
  // kicks it too, which gives it the crons' cadence whatever GitHub's
  // scheduler does. Isolated like the rest: a failure here is logged and
  // never touches the scan dispatch above.
  try {
    const [status] = await dispatch("watch.yml", { mode: "sweep" });
    if (status >= 300) console.error(`watch: sweep dispatch returned ${status}`);
  } catch (err) {
    console.error("watch: sweep dispatch failed:", err);
  }
}

export function makeDispatchHandler(workflow, inputs, { digest = false } = {}) {
  return async function handler(req, res) {
    if (!isAuthorized(req)) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    // Dispatch first: the scan is the job, the tripwire rides along.
    const [status, body] = await dispatch(workflow, inputs);
    await runTripwire({ digest });
    res.status(status).json(body);
  };
}

async function dispatch(workflow, inputs) {
  const token = process.env.GH_DISPATCH_TOKEN;
  if (!token) {
    // Not an error the caller can fix; say so loudly in the logs and let
    // the GitHub schedule backup carry the day.
    console.error(`GH_DISPATCH_TOKEN not set; ${workflow} left to GitHub's schedule`);
    return [503, { error: "dispatch token not configured" }];
  }
  const body = inputs ? { ref: "main", inputs } : { ref: "main" };
  let resp;
  try {
    resp = await fetch(
      `https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/dispatches`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "baltic-monitor-push",
        },
        body: JSON.stringify(body),
      },
    );
  } catch (err) {
    console.error(`${workflow} dispatch request failed:`, err);
    return [502, { error: "dispatch request failed" }];
  }
  // GitHub answers a successful dispatch with 204 No Content (some newer
  // API versions return 200 with a run id); anything else is a failure.
  if (resp.status !== 204 && resp.status !== 200) {
    const text = await resp.text().catch(() => "");
    console.error(`${workflow} dispatch refused: HTTP ${resp.status} ${text.slice(0, 300)}`);
    return [502, { error: "dispatch refused", status: resp.status }];
  }
  return [200, { dispatched: workflow }];
}
