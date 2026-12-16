// Compare hashes only and never print identifiers or raw log lines.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
const config = process.env.OPENCLAW_CONFIG_PATH || "/home/node/.openclaw/openclaw.json";
const conf = JSON.parse(readFileSync(config, "utf8")).plugins.entries.amadeus.config;
const to = readFileSync(conf.ownerTargetFile, "utf8").trim().replace(/^whatsapp:/, "");
const owner = to.replace(/^\+/, "");
const hash = value => createHash("sha256").update(value).digest("hex").slice(0, 12);
const targets = [to, owner, "+" + owner, "whatsapp:" + to, owner + "@s.whatsapp.net", owner + "@c.us"].map(hash);
let matched = false;
for await (const line of createInterface({ input: process.stdin })) {
  const row = line.match(/Sent message (\S+) -> sha256:(\w+) \(media\)/);
  if (row && hash(row[1]) === process.argv[1] && targets.includes(row[2])) matched = true;
}
console.log(JSON.stringify({ matched }));
if (!matched) process.exitCode = 1;
