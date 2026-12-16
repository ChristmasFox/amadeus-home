import { callGateway } from "./dist/call.runtime.js";

const call = (method, params) => callGateway({
  method, params, mode: "cli", clientName: "cli", timeoutMs: 120000,
});
const jobs = (await call("cron.list", {})).jobs.filter(j => j.name === "amadeus-pubg-telemetry-hourly");
if (jobs.length !== 1 || jobs[0].delivery?.mode !== "none" || !jobs[0].enabled) {
  throw Error("unexpected telemetry job");
}
const [job] = jobs;
console.log(JSON.stringify({
  schedule: job.schedule.expr, lastStatus: job.state.lastStatus,
  lastRun: job.state.lastRunAtMs, running: Boolean(job.state.runningAtMs),
}));
if (process.argv[1] === "--apply" && !job.state.runningAtMs) {
  console.log(JSON.stringify({ accepted: (await call("cron.run", { id: job.id, mode: "force" })).ok }));
}
