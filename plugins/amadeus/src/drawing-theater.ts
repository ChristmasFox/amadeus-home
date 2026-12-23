import { asyncReceipt, type AsyncReceipt, type ReceiptFrame } from './async-receipt.js';
import { library, type Artist } from './theater-library.js';

const recent = new WeakMap<object, number>();
function pick<T>(pool: T[]): T {
  const previous = recent.get(pool);
  const n = Math.floor(Math.random() * (pool.length - (previous === undefined ? 0 : 1)));
  const index = previous !== undefined && n >= previous ? n + 1 : n;
  recent.set(pool, index);
  return pool[index]!;
}

export function labArtist(session: string, account: string, group: string): Artist | undefined {
  const actor = account === 'secondary' ? 'main' : account;
  if (actor !== 'main' && actor !== 'mayuri' && actor !== 'okabe') return;
  if (actor === 'main' && account !== 'secondary') return;
  const base = 'agent:' + actor + ':whatsapp:group:' + group;
  if (session === base || session === base + ':thread:whatsapp-account-' + account) return actor;
}

// The complete DM key scopes the album to a single account and peer.
export function directArtist(session?: string, account?: string): Artist | undefined {
  const match = /^agent:(main|mayuri|okabe):whatsapp:(secondary|mayuri|okabe):direct:([^:\s]+)$/u.exec(session ?? '');
  if (!match || match[3]!.endsWith('@g.us') || (account !== undefined && match[2] !== account)) return;
  const actor = match[1] as Artist;
  return match[2] === (actor === 'main' ? 'secondary' : actor) ? actor : undefined;
}

export function mediaArtist(session: string, account: string, conversation: string, enabled: (group: string) => boolean) {
  const direct = directArtist(session, account);
  if (direct) return conversation.endsWith('@g.us') ? undefined : direct;
  return enabled(conversation) ? labArtist(session, account, conversation) : undefined;
}

export function albumScope(session: string, conversation: string) {
  return directArtist(session) ? session : conversation;
}

const clocks = [0, 20, 40, 80, 120, 180];
export const artistNames = { main: '红莉栖', mayuri: '真由理', okabe: '冈部' };
export type DrawingTheater = AsyncReceipt;
export type StickerProgress =
  | { stage: 'accepted' | 'redraw' | 'review' | 'packing' | 'sending' }
  | { stage: 'making'; animated: boolean; total: number; requested?: number }
  | { stage: 'repair'; position: number }
  | { stage: 'proof' | 'made'; completed: number; total: number };

function stickerClock(progress: StickerProgress, status: string, animated: boolean) {
  switch (progress.stage) {
    case 'accepted': return '已接单';
    case 'making': return animated && progress.total > 1 ? status + ' 0/' + progress.total : status;
    case 'proof': return animated ? '已出稿 ' + progress.completed + '/' + progress.total : '已出稿';
    case 'redraw': return '正在重画整版';
    case 'review': return '正在验稿';
    case 'repair': return '补画第 ' + progress.position + ' 张';
    case 'made': return animated ? '已制作 ' + progress.completed + '/' + progress.total : '已制作';
    case 'packing': return '打包中';
    case 'sending': return '发送中';
  }
}

export function drawingTheater(ack: string, artist: Artist, medium: 'image' | 'animation' | 'sticker',
  log: (event: string) => void, queue?: Promise<void>,
  { now = Date.now, storyRoll = Math.random(), active = () => true, limit }:
    { now?: () => number; storyRoll?: number; active?: () => boolean; limit?: number | undefined } = {}) {
  const sticker = medium === 'sticker';
  const owner = artist;
  const book = library[owner];
  const video = medium === 'animation';
  const story = !sticker && storyRoll < 0.2 ? pick(book.stories) : undefined;
  const scenes = sticker ? paperScenes[artist] : book.phases;
  const icon = sticker ? '✂️' : '🎨';
  const status = sticker ? (artist === 'mayuri' ? '剪剪贴贴～' : '贴纸制作中') : video && artist === 'mayuri' ? '动呀动呀～' : book.clock;
  let phase = -1;
  let line = '';
  let progress: StickerProgress = { stage: 'accepted' };
  let animated = false;
  let lastProgressAt = 0;

  function frame({ time, activeMs, outcome }: ReceiptFrame) {
    let clock = sticker ? stickerClock(progress, status, animated) : status;
    const quota = limit ? '单次最多 ' + limit + ' 张 · ' : '';
    if (outcome === 'clarify' || outcome === 'unknown') {
      return '`' + icon + ' ' + quota + (outcome === 'clarify' ? '等待补充' : '送达未确认') + ' ' + time + '`';
    }
    if (outcome !== undefined) {
      const success = outcome === 'sent';
      clock = success ? '完成啦' : '这次没成';
      if (sticker) line = artistNames[artist] + (success ? '把新贴纸捧到了你面前' : '把没剪好的彩纸放到了一旁');
      else line = !success ? pick(book.failures)
        : video ? pick(videoEndings[artist])
        : story && phase >= 4 ? story[5] : pick(book.endings);
    } else if (activeMs === undefined) {
      clock = '排队中';
      line = sticker ? artistNames[artist] + '把你的贴纸委托夹进了手账' : '🎟️ ' + artistNames[artist] + '把动图排在了上一份委托后面';
    } else {
      const next = sticker && progress.stage === 'accepted' ? 0 : clocks.filter(t => activeMs >= t * 1000).length - 1;
      if (next !== phase || phase === 5) {
        phase = Math.max(0, next);
        line = (story && phase < 5 ? story[phase] : undefined) ?? pick(scenes[phase]!);
      }
    }
    const narration = sticker ? line : line.slice(line.indexOf(' ') + 1);
    return '`' + icon + ' ' + narration + '……「' + quota + clock + ' ' + time + '」`';
  }

  const receipt = asyncReceipt({ mode: 'theater', ack, queue, now, active, frame, log: stage => log(owner + ' ' + medium + ' ' + stage) });
  return {
    ...receipt,
    progress(event: StickerProgress) {
      if (event.stage === 'making') {
        animated = event.animated;
        if (event.requested) limit = event.requested > event.total ? event.total : undefined;
      }
      const sameStep = progress.stage === event.stage && (event.stage === 'proof' || event.stage === 'made');
      progress = event;
      const at = now();
      if (sameStep && (!animated || at - lastProgressAt < 1500)) return;
      lastProgressAt = at;
      receipt.refresh();
    },
  };
}

const videoEndings = {
  main: ['🎬 红莉栖把播放键让给了你，手却还舍不得离开鼠标', '🎞️ 红莉栖悄悄把成片又看了一遍'],
  mayuri: ['🎬 真由理抱着乌帕，给你留了第一排正中间的位置', '🍿 真由理把爆米花推到你手边，放映开始啦'],
  okabe: ['🎬 冈部大手一挥，研究所首映式开场了', '📽️ 冈部关了灯，等你按下播放键'],
};

const stickerScenes = [
  ['真由理把乌帕挪到旁边，铺开了彩纸', '真由理从针线盒里翻出了小剪刀'],
  ['真由理歪着脑袋比了比大小', '真由理拿铅笔轻轻描了一圈'],
  ['真由理小心翼翼地沿着轮廓剪了起来', '真由理转着手里的纸，剪过一个小弯'],
  ['真由理吹掉了粘在指尖的小纸屑', '真由理把边角修得圆圆的'],
  ['真由理把贴纸举到窗边，眯起一只眼睛检查', '真由理悄悄给乌帕看了一眼'],
  ['真由理一边哼着歌，一边做最后的修整', '真由理用指尖把翘起的边角压平了'],
];

const paperScenes = {
  mayuri: stickerScenes,
  main: [
    ['红莉栖在实验记录背面勾出贴纸轮廓'], ['红莉栖拿尺子量了两次留白'],
    ['红莉栖屏住呼吸剪过一个小弯'], ['红莉栖用指尖拂掉纸屑'],
    ['红莉栖把贴纸贴在笔记本角上试了试'], ['红莉栖又把边缘修细了一点'],
  ],
  okabe: [
    ['冈部展开了机密贴纸设计图'], ['冈部在草稿上标出裁切路线'],
    ['冈部郑重地拿起实验室专用剪刀'], ['冈部正在消灭最后几处毛边'],
    ['冈部举起贴纸检查透光效果'], ['冈部还在调整贴纸的封印边界'],
  ],
};
