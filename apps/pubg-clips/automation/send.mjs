// Run inside Lab. The receiver is always derived from the protected owner config.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, unlinkSync, mkdtempSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { callGateway } from "./dist/call.runtime.js";

const hash = data => createHash("sha256").update(data).digest("hex");
const digits = value => String(value).replace(/^whatsapp:/, "").replace(/@s\.whatsapp\.net$/, "").replace(/^\+/, "");
const call = (method, params) => callGateway({ method, params, mode: "cli", clientName: "cli", timeoutMs: 30000 });
function check(value) {
  if (!value) throw Error("check failed");
}
let temp, filename, phase = "preflight", verified = false;
try {
  const configPath = process.env.OPENCLAW_CONFIG_PATH || "/home/node/.openclaw/openclaw.json";
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  const conf = cfg.plugins.entries.amadeus.config;
  const owner = readFileSync(conf.ownerTargetFile, "utf8").trim();
  const to = owner.replace(/^whatsapp:/, "");
  const accountId = conf.ownerWhatsappAccountId;
  const channel = cfg.channels.whatsapp;
  check(/^\+?\d{7,16}$/.test(to) && channel.defaultAccount === accountId &&
    channel.accounts[accountId].enabled && accountId === process.env.OWNER_WHATSAPP_ACCOUNT_ID);
  const pin = hash(accountId + "|" + owner);
  if (process.argv[1] === "pin") {
    process.stdout.write(pin);
    process.exit(0);
  }
  const chunks = [];
  for await (const part of process.stdin) chunks.push(part);
  const input = Buffer.concat(chunks);
  const split = input.indexOf(10);
  check(split > 0 && split < 8192);
  const header = JSON.parse(input.subarray(0, split).toString());
  const raw = input.subarray(split + 1);
  check(pin === header.pin && raw.length === header.size && raw.length < 16_000_000 &&
    raw.subarray(4, 8).toString() === "ftyp" && hash(raw) === header.digest);
  check(typeof header.text === "string" && header.text.length <= 680);
  const sessions = await call("sessions.list", { limit: 400, includeLastMessage: false });
  const matches = sessions.sessions.filter(s =>
    s.key?.startsWith("agent:main:whatsapp:") && s.key.includes(":direct:") &&
    s.key.includes(digits(to)) && (s.deliveryContext?.accountId ?? s.lastAccountId) === accountId &&
    digits(s.deliveryContext?.to ?? s.lastTo) === digits(to));
  check(matches.length === 1);
  const routes = await call("channels.status", { probe: false, timeoutMs: 5000 });
  const conn = routes.channelAccounts?.whatsapp?.find(x => x.accountId === accountId);
  check(conn?.connected === true && conn.running !== false);
  temp = mkdtempSync(join(dirname(configPath), "media", "outbound", "daily-"));
  filename = join(temp, "Daily-PUBG.mp4");
  writeFileSync(filename, raw, { mode: 0o600, flag: "wx" });
  check(hash(readFileSync(filename)) === header.digest);
  const idempotencyKey = "amadeus-clips-daily-" + header.digest.slice(0, 26);
  phase = "send";
  const result = await callGateway({
    method: "send", mode: "cli", clientName: "cli", timeoutMs: 120000,
    params: {
      agentId: "main", to, accountId, channel: "whatsapp", sessionKey: matches[0].key,
      idempotencyKey, mediaUrl: filename, contentType: "video/mp4", filename: "Daily-PUBG.mp4",
      ...(header.text ? { message: header.text } : {}),
    },
  });
  phase = "verify";
  check(result.messageId && result.runId === idempotencyKey && result.channel === "whatsapp");
  verified = true;
  console.log(JSON.stringify({ verified, matchedDirectSession: true, receipt: hash(String(result.messageId)).slice(0, 12) }));
} catch {
  console.log(JSON.stringify({ phase, ok: false }));
  process.exitCode = 2;
} finally {
  if (verified || phase === "preflight") {
    if (filename) try { unlinkSync(filename); } catch {}
    if (temp) try { rmdirSync(temp); } catch {}
  }
}
