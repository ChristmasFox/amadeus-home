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

const clocks = [0, 20, 40, 80, 120, 180];
const names = { main: '红莉栖', mayuri: '真由理', okabe: '冈部' };
export type DrawingTheater = AsyncReceipt;

export function drawingTheater(speaker: Artist, artist: Artist, medium: 'image' | 'animation' | 'sticker',
  log: (event: string) => void, queue?: Promise<void>, now = Date.now, storyRoll = Math.random()) {
  const sticker = medium === 'sticker';
  const owner = sticker ? 'mayuri' : artist;
  const book = library[owner];
  const voice = library[speaker];
  const video = medium === 'animation';
  const ack = sticker ? pick(stickerAcks[speaker])
    : pick(speaker !== artist ? voice.delegate : video ? voice.animate : voice.accept);
  const story = !sticker && storyRoll < 0.2 ? pick(book.stories) : undefined;
  const scenes = sticker ? stickerScenes : book.phases;
  const icon = sticker ? '✂️' : '🎨';
  const status = sticker ? '剪剪贴贴～' : video && artist === 'mayuri' ? '动呀动呀～' : book.clock;
  let phase = -1;
  let line = '';

  function frame({ time, activeMs, outcome }: ReceiptFrame) {
    let clock = status;
    if (outcome !== undefined) {
      clock = outcome ? '完成啦' : '这次没成';
      if (sticker) line = outcome ? '真由理把新贴纸捧到了你面前' : '真由理放下剪刀，决定换张纸再试试';
      else line = !outcome ? pick(book.failures)
        : video ? pick(videoEndings[artist])
        : story && phase >= 4 ? story[5] : pick(book.endings);
    } else if (activeMs === undefined) {
      clock = '排队中';
      line = sticker ? '真由理把你的贴纸委托夹进了手账' : '🎟️ ' + names[artist] + '把动图排在了上一份委托后面';
    } else {
      const next = clocks.filter(t => activeMs >= t * 1000).length - 1;
      if (next !== phase || phase === 5) {
        phase = Math.max(0, next);
        line = (story && phase < 5 ? story[phase] : undefined) ?? pick(scenes[phase]!);
      }
    }
    const narration = sticker ? line : line.slice(line.indexOf(' ') + 1);
    return '`' + icon + ' ' + narration + '……「' + clock + ' ' + time + '」`';
  }

  return asyncReceipt({ mode: 'theater', ack, queue, now, frame, log: stage => log(owner + ' ' + medium + ' ' + stage) });
}

const videoEndings = {
  main: ['🎬 红莉栖把播放键让给了你，手却还舍不得离开鼠标', '🎞️ 红莉栖悄悄把成片又看了一遍'],
  mayuri: ['🎬 真由理抱着乌帕，给你留了第一排正中间的位置', '🍿 真由理把爆米花推到你手边，放映开始啦'],
  okabe: ['🎬 冈部大手一挥，研究所首映式开场了', '📽️ 冈部关了灯，等你按下播放键'],
};

const stickerAcks = {
  main: ['贴纸啊，这个真由理最拿手了。', '好，已经交给真由理剪了。'],
  mayuri: ['嘟嘟噜♪ 交给真由理剪剪贴贴吧～', '好呀，真由理这就去拿小剪刀～'],
  okabe: ['特派贴纸制作员真由理，出动！', '贴纸作战启动！这次由真由理主刀！'],
};

const stickerScenes = [
  ['真由理把乌帕挪到旁边，铺开了彩纸', '真由理从针线盒里翻出了小剪刀'],
  ['真由理歪着脑袋比了比大小', '真由理拿铅笔轻轻描了一圈'],
  ['真由理小心翼翼地沿着轮廓剪了起来', '真由理转着手里的纸，剪过一个小弯'],
  ['真由理吹掉了粘在指尖的小纸屑', '真由理把边角修得圆圆的'],
  ['真由理把贴纸举到窗边，眯起一只眼睛检查', '真由理悄悄给乌帕看了一眼'],
  ['真由理一边哼着歌，一边做最后的修整', '真由理用指尖把翘起的边角压平了'],
];
