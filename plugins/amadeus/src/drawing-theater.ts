import { asyncReceipt, type ReceiptFrame } from './async-receipt.js';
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
export type DrawingTheater = ReturnType<typeof drawingTheater>;
export type AnimationStage = 'preparing' | 'animating' | 'converting' | 'videoReady';
type ArtProgress =
  | { stage: AnimationStage }
  | { stage: 'drawing' | 'drawn'; completed?: number; total?: number };
export type StickerProgress =
  | { stage: 'accepted' | 'preparing' | 'planning' | 'sheet' | 'sheetReady' | 'cutting' | 'redraw' | 'review' | 'packing' | 'sending' }
  | { stage: 'making'; animated: boolean; sheet: boolean; total: number; requested?: number }
  | { stage: 'repair'; position: number }
  | { stage: 'proof' | 'made'; completed: number; total: number };

const labels = {
  accepted: { main: '已受理', mayuri: '收到啦～', okabe: '作战受理' },
  queued: { main: '排队中', mayuri: '排队中～', okabe: '排队待命' },
  drawn: { main: '图像已生成', mayuri: '画好啦～', okabe: '绘图成果就绪' },
  preparing: { main: '读取素材中', mayuri: '读素材啦～', okabe: '素材载入中' },
  planning: { main: '设计方案中', mayuri: '构思中～', okabe: '拟定作战方案中' },
  animating: { main: '动画生成中', mayuri: '动呀动呀～', okabe: '动画作战中' },
  converting: { main: '转码中', mayuri: '转格式中～', okabe: '格式转换中' },
  videoReady: { main: '转码完成', mayuri: '动图做好啦～', okabe: '影片就绪' },
  making: { main: '贴纸制作中', mayuri: '剪剪贴贴～', okabe: '贴纸制造中' },
  sheet: { main: '整版绘制中', mayuri: '画整版啦～', okabe: '整版绘制作战中' },
  sheetReady: { main: '整版已出稿', mayuri: '整版画好啦～', okabe: '整版原稿就绪' },
  cutting: { main: '整版裁切中', mayuri: '裁切中～', okabe: '裁切作战中' },
  proof: { main: '已出稿', mayuri: '出稿啦～', okabe: '初稿就绪' },
  redraw: { main: '整版重绘中', mayuri: '正在重画整版～', okabe: '整版重绘作战中' },
  review: { main: '核对画稿中', mayuri: '正在验稿～', okabe: '成果检验中' },
  made: { main: '已制作', mayuri: '做好啦～', okabe: '制作完毕' },
  packing: { main: '打包中', mayuri: '打包中～', okabe: '成果封装中' },
  sending: { main: '发送中', mayuri: '发送中～', okabe: '成果传输中' },
  sent: { main: '实验完成', mayuri: '完成啦～', okabe: '作战成功' },
  failed: { main: '实验失败', mayuri: '这次没成', okabe: '作战失败' },
  clarify: { main: '等待补充', mayuri: '等待补充～', okabe: '等待补充情报' },
  unknown: { main: '送达未确认', mayuri: '还没确认送达', okabe: '传输结果未确认' },
};

function progressLabel(artist: Artist, event: StickerProgress | ArtProgress, animated: boolean) {
  if (event.stage === 'repair') {
    const target = '第 ' + event.position + ' 张';
    return { main: '补绘' + target, mayuri: '补画' + target + '～', okabe: '修复' + target }[artist];
  }
  const label = event.stage === 'drawing' ? library[artist].clock : labels[event.stage][artist];
  if (!('total' in event) || !event.total || event.total <= 1) return label;
  // Sheets have their own stages. Static finishing would restart the proof count after review.
  if ((event.stage === 'making' && event.sheet) || (event.stage === 'made' && !animated)) return label;
  const count = event.stage === 'making' ? 0 : event.completed;
  return count === undefined ? label : label + ' ' + count + '/' + event.total;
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
  let phase = -1;
  let lastSceneAt = 0;
  let line = '';
  let progress: StickerProgress | ArtProgress = { stage: 'accepted' };
  let animated = false;
  let lastProgressAt = 0;

  function frame({ time, activeMs, outcome }: ReceiptFrame) {
    let clock = progressLabel(artist, progress, animated);
    const quota = limit ? '单次最多 ' + limit + ' 张 · ' : '';
    if (outcome === 'clarify' || outcome === 'unknown') {
      return '`' + icon + ' ' + quota + labels[outcome][artist] + ' ' + time + '`';
    }
    if (outcome !== undefined) {
      const success = outcome === 'sent';
      clock = labels[outcome][artist];
      if (sticker) line = artistNames[artist] + (success ? '把新贴纸捧到了你面前' : '把没剪好的彩纸放到了一旁');
      else line = !success ? pick(book.failures)
        : video ? pick(videoEndings[artist])
        : story && phase >= 4 ? story[5] : pick(book.endings);
    } else if (activeMs === undefined) {
      clock = labels.queued[artist];
      line = sticker ? artistNames[artist] + '把你的贴纸委托夹进了手账' : '🎟️ ' + artistNames[artist] + '把动图排在了上一份委托后面';
    } else {
      const next = sticker && progress.stage === 'accepted' ? 0 : clocks.filter(t => activeMs >= t * 1000).length - 1;
      if (next !== phase || (phase === 5 && activeMs - lastSceneAt >= 30_000)) {
        lastSceneAt = activeMs;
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
    progress(event: StickerProgress | ArtProgress) {
      if (event.stage === 'making') {
        animated = event.animated;
        if (event.requested) limit = event.requested > event.total ? event.total : undefined;
      }
      const sameStep = progress.stage === event.stage && (event.stage === 'proof' || event.stage === 'made');
      progress = event;
      const at = now();
      if (sameStep && (animated ? at - lastProgressAt < 1500 : event.stage === 'made')) return;
      lastProgressAt = at;
      receipt.refresh();
    },
  };
}

const videoEndings = {
  main: ['🎬 红莉栖把播放键让给了你，手却还舍不得离开鼠标', '🎞️ 红莉栖悄悄把成片又看了一遍', '🎬 红莉栖把画面暂停在最喜欢的那一帧，招手让你来看', '🎞️ 红莉栖说只放一遍，手却勾选了循环播放'],
  mayuri: ['🎬 真由理抱着乌帕，给你留了第一排正中间的位置', '🍿 真由理把爆米花推到你手边，放映开始啦', '🎬 真由理用两只手比了个小银幕，请你往里面看', '🎞️ 真由理抢先学了一遍片里的动作，忽然捂住嘴怕剧透'],
  okabe: ['🎬 冈部大手一挥，研究所首映式开场了', '📽️ 冈部关了灯，等你按下播放键', '🎬 冈部亲自打板，啪的一声把自己也吓了一跳', '📽️ 冈部把遥控器交给你，宣布时间的控制权正式移交'],
};

const paperScenes = {
  mayuri: [
    ['真由理把乌帕挪到旁边，铺开了彩纸', '真由理从针线盒里翻出了小剪刀', '真由理把彩纸摊成一把小扇子'],
    ['真由理歪着脑袋比了比大小', '真由理拿铅笔轻轻描了一圈', '真由理拿乌帕的小脸比了比宽窄'],
    ['真由理小心翼翼地沿着轮廓剪了起来', '真由理转着手里的纸，剪过一个小弯', '真由理剪到拐角，连哼的歌也停了一拍'],
    ['真由理吹掉了粘在指尖的小纸屑', '真由理把边角修得圆圆的', '真由理把剪下的小月牙排在手背上'],
    ['真由理把贴纸举到窗边，眯起一只眼睛检查', '真由理悄悄给乌帕看了一眼', '真由理拿贴纸在自己的脸颊旁比了比'],
    ['真由理一边哼着歌，一边做最后的修整', '真由理用指尖把翘起的边角压平了', '真由理隔着一层薄纸轻轻抚过贴纸'],
  ],
  main: [
    ['红莉栖在实验记录背面勾出贴纸轮廓', '红莉栖给三种底纸各留了一小块样本', '红莉栖从笔记本里抽出一张干净的方格纸'],
    ['红莉栖拿尺子量了两次留白', '红莉栖用笔帽比了比圆角的大小', '红莉栖在灯下叠起两张纸，对齐了边线'],
    ['红莉栖屏住呼吸剪过一个小弯', '红莉栖转动纸面，剪刀稳稳停在原处', '红莉栖剪到最窄处，连呼吸都放轻了'],
    ['红莉栖用指尖拂掉纸屑', '红莉栖从袖口拈下一小片彩纸', '红莉栖用镊子夹走了一根细细的纸丝'],
    ['红莉栖把贴纸贴在笔记本角上试了试', '红莉栖换了深浅两张底纸检查轮廓', '红莉栖把贴纸举远了些，看看细线还能不能看清'],
    ['红莉栖又把边缘修细了一点', '红莉栖用尺背轻轻压过翘起的纸角', '红莉栖侧过台灯，沿着影子检查毛边'],
  ],
  okabe: [
    ['冈部展开了机密贴纸设计图', '冈部从机密文件袋里抽出一叠彩纸', '冈部把裁纸垫铺到了作战地图上'],
    ['冈部在草稿上标出裁切路线', '冈部用圆规划出了贴纸的安全范围', '冈部拿硬币在纸上比划着着陆点'],
    ['冈部郑重地拿起实验室专用剪刀', '冈部沿着虚线剪开了第一道防线', '冈部小心调转纸张，绕过了最险的弯道'],
    ['冈部正在消灭最后几处毛边', '冈部从白大褂上摘下三枚纸屑勋章', '冈部一口气吹散了桌上的碎纸部队'],
    ['冈部举起贴纸检查透光效果', '冈部把贴纸举到胸前，征求真由理的意见', '冈部眯起一只眼，确认轮廓没有越界'],
    ['冈部还在调整贴纸的封印边界', '冈部用指腹抚平了蠢蠢欲动的纸角', '冈部把贴纸排成一列，逐张检阅'],
  ],
};
