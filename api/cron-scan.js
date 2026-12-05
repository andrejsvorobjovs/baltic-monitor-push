// External trigger for the full scan (scan.yml), four times a day. See
// lib/dispatch.js for why and for the fail-open contract; scan.yml's gate
// job skips GitHub's own (late) scheduled run when this one already ran.
import { makeDispatchHandler } from "../lib/dispatch.js";

export default makeDispatchHandler("scan.yml", { source: "cron" });
