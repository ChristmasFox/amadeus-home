import { Type } from 'typebox';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { turnProgress, type WhatsAppDeliveryPort } from '../../delivery-boundary.js';
import { record, type Infer } from '../../intent/structured.js';
import type { PerformanceToolTraceRunner } from '../../performance-observability.js';
import { taskIntro } from '../../task-intro.js';
import { gameTheater } from './game-theater.js';

// A newer chat message may have replaced the editable provider port.
// Keep the original recipient and deliver only the final response in that case.
export function pcProgress(api: OpenClawPluginApi, turn: { session: string; account: string; messageId: string; to: string }): WhatsAppDeliveryPort['sendText'] | undefined {
  const send = turnProgress(turn);
  if (send || !api.runtime?.gateway?.request) return send;
  return async (message, _, receipt) => {
    if (!receipt) await api.runtime.gateway.request('send', {
      agentId: 'main', channel: 'whatsapp', accountId: turn.account, to: turn.to, message,
      idempotencyKey: 'pc-result-' + turn.messageId,
    });
    return {};
  };
}

export function taskState(busy: boolean) {
  return busy ? '本会话有本人控制任务在执行，以本轮调用结果为准。' : '本会话当前没有本人控制任务占用执行器，可提交新委托。';
}

export const receiptText = Type.Optional(Type.String({
  description: '执行电脑任务时填写。结合当前对话，以你自己的人设自然接单一句，不预告结果，不加进度、格式或提及。只读查询省略。',
}));

type Context = { action: string; message: string; receiptText?: unknown;
  report?: ReturnType<PerformanceToolTraceRunner['deviceReporter']> };
const voice = '你是牧濑红莉栖，正在聊天。用自然、简短的中文回应对方，理性、略带俏皮，别刻意玩梗。只返回 {"text":"一句话"}，纯文本，不提及联系人、不含链接或代码，不泄露私人信息。';
async function write(infer: Infer, instruction: string, data: object) {
  const reply = await infer(voice + instruction, data).catch(() => undefined);
  return record(reply) ? taskIntro({ receiptText: reply.text }) : '';
}

export function pcResult(infer: Infer, data: object) {
  return write(infer,
    '现在任务已结束。承接开场，根据 result 如实收尾，明确实际结果。只以结果为准，未确认不能说成功或断言失败。若中断，点出卡在哪一步、哪些没执行。不猜原因、不复述进度表。',
    data);
}

export function pcTheater(active: () => boolean, send: WhatsAppDeliveryPort['sendText'], infer: Infer,
  context: Context, device?: string, log?: (event: string) => void) {
  const { action, message, report } = context;
  let intro = taskIntro(context);
  return gameTheater(active, async receipt => {
    if (!intro) {
      report?.('model', 'intro');
      intro = await write(infer, '刚接到电脑任务，回应委托，不声称已经执行或成功。', { action, message });
    }
    if (!active()) return;
    receipt.ack = intro;
    return send(intro || receipt.first, true, receipt);
  }, Date.now, event => {
    if (event === 'send_failed' || event.endsWith(' edit_failed') || event === 'result_failed') report?.('delivery', 'failed');
    log?.(event);
  }, device, async result => {
    const detail = ['unconfirmed', 'unavailable', 'target_not_confirmed', 'pause_required', 'unknown'].includes(result.status);
    report?.('receipt', detail ? result.outcome + '.' + result.status : result.outcome);
    report?.('model', 'result');
    const text = await pcResult(infer, { action, message, intro, result });
    if (text && active()) {
      const sent = await send(text, true);
      if (sent?.messageId) report?.('delivery', 'sent');
    }
  });
}
