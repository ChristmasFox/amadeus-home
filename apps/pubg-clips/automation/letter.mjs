// Executed inside Lab from the application directory. No message delivery here.
import { createHash } from "node:crypto";
import { callGateway } from "./dist/call.runtime.js";

const chunks = [];
for await (const part of process.stdin) chunks.push(part);
const message = Buffer.concat(chunks).toString();
const key = "clips-letter-" + createHash("sha256").update(message).digest("hex").slice(0, 32);
const sessionKey = "agent:main:pubg-clips:" + key;
const model = process.argv[1];
const client = { mode: "cli", clientName: "cli" };
try {
  if (!model || !message) throw Error("missing input");
  await callGateway({
    ...client, method: "sessions.patch", timeoutMs: 8000,
    params: { key: sessionKey, model, toolOverrides: { webSearch: false } },
  });
  const response = await callGateway({
    ...client, method: "agent", expectFinal: true, timeoutMs: 60000,
    params: {
      agentId: "main", sessionKey, message, deliver: false, disableMessageTool: true,
      thinking: "low", timeout: 45, idempotencyKey: key,
    },
  });
  const replies = response.result?.payloads;
  if (response.status !== "ok" || response.result?.meta?.error ||
      replies?.length !== 1 || replies[0].isError || !replies[0].text) throw Error("reply");
  process.stdout.write(JSON.stringify({ text: replies[0].text }));
} catch {
  process.exitCode = 1;
}
