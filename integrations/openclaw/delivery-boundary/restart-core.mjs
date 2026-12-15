import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pass only the native correlation ID after OpenClaw has claimed direct dispatch.
// Never retry a prepared native delivery independently of OpenClaw.
export function patchLifecycle(source) {
  if (createHash('sha256').update(source).digest('hex') !== 'a21d48d10abcb6ec477a7f0b9f80b76358e134e56ed0dbb87334e451fe794d1e') throw Error('unexpected channel lifecycle');
  return source.replace('delivery.deliver(effectivePayload, toCoreManagedDeliveryInfo(info))',
    `delivery.deliver(effectivePayload, {
          ...toCoreManagedDeliveryInfo(info),
          ...(params.channel === "whatsapp" ? { amadeusIntent: resolvePendingFinalCompletion(effectivePayload)?.intentId } : {})
        })`)
    .replace('const idempotencyKey = noticeId(notice.intentId);',
      `if (context.channel === "whatsapp" && globalThis.__amadeusWhatsAppHandled?.(sessionKey, notice.intentId)) return;
  const idempotencyKey = noticeId(notice.intentId);`);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = '/app/dist/lifecycle-Cs7SsTjA.mjs';
  writeFileSync(file, patchLifecycle(readFileSync(file, 'utf8')));
}
