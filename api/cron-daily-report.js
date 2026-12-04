// External trigger for baltic-monitor's daily-report workflow.
//
// Why this exists: GitHub's free `schedule` trigger is best-effort, and
// for low-frequency jobs it is badly late. Measured 2026-12-04 from the
// Actions run list: daily-report.yml was moved from `53 16` to `23 13` on
// 2026-11-20 to compensate for a measured ~5.8h delay, and it made no
// difference: the runs kept landing around 22:00 UTC (lateness grew to
// 8.6-9.7h), then drifted to 03:56, 11:51 and 15:56, with two days having
// no run at all. The falsifier written into that workflow (fewer than 4
// of 7 runs between 17:00 and 21:00 UTC) fired: 0 of 7. Its stated remedy
// was this, a trigger the project controls, not another cron shuffle.
//
// Vercel Hobby crons run once a day with per-hour precision (a `0 19`
// schedule fires somewhere in 19:00-19:59 UTC = 21:00-21:59 Riga winter).
// That is the right tolerance for a daily check-in.
//
// The GitHub schedule stays as a backup: daily-report.yml skips its own
// scheduled run if a dispatched run succeeded in the last 22h, so if this
// function is unconfigured or fails, the old (late) behaviour continues
// rather than the report going silent. Fail open.
//
// Needs two env vars in the Vercel project:
//   CRON_SECRET       Vercel sends it as `Authorization: Bearer ...` on
//                     cron calls; anything without it is refused, so a
//                     stranger cannot spam the public channel with reports.
//   GH_DISPATCH_TOKEN fine-grained GitHub PAT, baltic-monitor only,
//                     permission "Actions: read and write", nothing else.
import crypto from "node:crypto";

const REPO = "andrejsvorobjovs/baltic-monitor";
const WORKFLOW = "daily-report.yml";

function isAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = req.headers["authorization"] || "";
  const headerBuf = Buffer.from(header);
  const expectedBuf = Buffer.from(`Bearer ${secret}`);
  if (headerBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(headerBuf, expectedBuf);
}

export default async function handler(req, res) {
  if (!isAuthorized(req)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  const token = process.env.GH_DISPATCH_TOKEN;
  if (!token) {
    // Not an error the caller can fix; say so loudly in the logs and let
    // the GitHub schedule backup carry the day.
    console.error("GH_DISPATCH_TOKEN not set; daily report left to GitHub's schedule");
    res.status(503).json({ error: "dispatch token not configured" });
    return;
  }
  let resp;
  try {
    resp = await fetch(
      `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "baltic-monitor-push",
        },
        body: JSON.stringify({ ref: "main" }),
      },
    );
  } catch (err) {
    console.error("workflow dispatch request failed:", err);
    res.status(502).json({ error: "dispatch request failed" });
    return;
  }
  // GitHub answers a successful dispatch with 204 No Content (some newer
  // API versions return 200 with a run id); anything else is a failure.
  if (resp.status !== 204 && resp.status !== 200) {
    const body = await resp.text().catch(() => "");
    console.error(`workflow dispatch refused: HTTP ${resp.status} ${body.slice(0, 300)}`);
    res.status(502).json({ error: "dispatch refused", status: resp.status });
    return;
  }
  res.status(200).json({ dispatched: WORKFLOW });
}
