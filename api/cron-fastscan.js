// External trigger for the fast scan (fastscan.yml, direct publisher feeds
// only), four times a day at the midpoints between full scans. See
// lib/dispatch.js for why and for the fail-open contract.
import { makeDispatchHandler } from "../lib/dispatch.js";

export default makeDispatchHandler("fastscan.yml", { source: "cron" });
