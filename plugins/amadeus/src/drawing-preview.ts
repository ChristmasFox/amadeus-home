import { setTimeout as delay } from 'node:timers/promises';
import { TEST_GROUP_IDS } from './thinking-level.js';

const heading = '【绘制小剧场 · 试映】\n我只是去拿了块橡皮。';
const cat = [
  '✏️ ────── 🐈',
  '✏️ ──── 🐈',
  '✏️ 🐾',
  '💨 🐈 ✏️',
  '🐈 💤　🖼️',
];
const scene = [
  '窗台上那只猫，刚才是不是睁眼了？',
  '它往左挪了两步。我把铅笔往左挪了两步。',
  '……等一下。爪子拿开。',
  '站住！那是我最后一支 2B！',
  '算了。画上多出来的那道线，就当是它的签名吧。',
];
export const previewFrames = scene.map((line, index) => heading + '\n\n' + cat[index] + '\n_' + line + '_');

type Sent = { messageId?: string; keys?: { id?: string; fromMe?: boolean; remoteJid?: string }[] };
type Edit = (text: string) => Promise<unknown>;
type Pending = { group: string; frame: number; seen: Set<string> };

export function drawingPreview(log: (event: string) => void, wait = (ms: number) => delay(ms, undefined, { ref: false })) {
  let current: (Pending & { id: string }) | undefined;
  return {
    async play(account: string, group: string, text: string, sent: Sent, edit: Edit) {
      const key = sent.keys?.[0];
      if (current || account !== 'secondary' || !TEST_GROUP_IDS.has(group) || text !== previewFrames[0] ||
          !sent.messageId || sent.keys?.length !== 1 || key?.id !== sent.messageId ||
          !key.fromMe || key.remoteJid !== group) return;
      const run = current = { group, id: sent.messageId, frame: 0, seen: new Set<string>() };
      const started = Date.now();
      try {
        log('started');
        for (const frame of previewFrames.slice(1)) {
          await wait(15_000);
          if (Date.now() - started > 120_000) return;
          run.frame++;
          await edit(frame);
          log('sent frame=' + run.frame);
        }
        await wait(10_000);
      } catch {
        log('stopped frame=' + run.frame);
      } finally {
        current = undefined;
      }
    },
    received(account: string, group: string, id: string, text: string) {
      if (!current || current.group !== group || current.id !== id || !['mayuri', 'okabe'].includes(account)) return;
      const frame = previewFrames.indexOf(text);
      const token = account + ':' + frame;
      if (frame < 1 || frame > current.frame || current.seen.has(token)) return;
      current.seen.add(token);
      log('received account=' + account + ' frame=' + frame);
    },
  };
}
