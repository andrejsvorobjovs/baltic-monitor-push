// External trigger for baltic-monitor's daily-report workflow. History and
// the auth/fail-open contract live in lib/dispatch.js.
//
// The daily report specifically: moved from `53 16` to `23 13` on
// 2026-11-20 to compensate for a ~5.8h GitHub delay, it kept landing
// around 22:00 UTC (8.6-9.7h late), then drifted to 03:56, 11:51 and
// 15:56, with two days having no run at all. Its falsifier (fewer than 4
// of 7 runs between 17:00 and 21:00 UTC) fired: 0 of 7. `0 19` here fires
// within 19:00-19:59 UTC = 21:00-21:59 Riga winter time.
import { makeDispatchHandler } from "../lib/dispatch.js";

export default makeDispatchHandler("daily-report.yml", undefined, { digest: true });
