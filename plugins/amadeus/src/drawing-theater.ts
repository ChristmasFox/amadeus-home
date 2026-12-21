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

const limit = 14 * 60_000;
const clocks = [0, 20, 40, 80, 120, 180];
const names = { main: '红莉栖', mayuri: '真由理', okabe: '冈部' };
export type DrawingTheater = ReturnType<typeof drawingTheater>;

export function drawingTheater(speaker: Artist, artist: Artist, medium: 'image' | 'animation',
  log: (event: string) => void, queue?: Promise<void>, now = Date.now, storyRoll = Math.random()) {
  const book = library[artist];
  const voice = library[speaker];
  const video = medium === 'animation';
  const ack = pick(speaker !== artist ? voice.delegate : video ? voice.animate : voice.accept);
  const story = storyRoll < 0.2 ? pick(book.stories) : undefined;
  const start = now();
  let drawingSince = queue ? undefined : start;
  let phase = -1;
  let line = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let update: ((body: string) => Promise<void>) | undefined;
  let pending: Promise<void> | undefined;
  let closed = false;
  let broken = false;

  function frame(at: number, outcome?: boolean) {
    const elapsed = Math.max(0, Math.floor((at - start) / 1000));
    const time = [Math.floor(elapsed / 60), elapsed % 60].map(n => String(n).padStart(2, '0')).join(':');
    let clock = video && artist === 'mayuri' ? '动呀动呀～' : book.clock;
    if (outcome !== undefined) {
      clock = outcome ? '完成啦' : '这次没成';
      line = !outcome ? pick(book.failures)
        : video ? pick(videoEndings[artist])
        : story && phase >= 4 ? story[5] : pick(book.endings);
    } else if (drawingSince === undefined) {
      clock = '排队中';
      line = '🎟️ ' + names[artist] + '把分镜夹在了上一份委托后面';
    } else {
      const next = clocks.filter(t => at - drawingSince! >= t * 1000).length - 1;
      if (next !== phase || phase === 5) {
        phase = Math.max(0, next);
        line = (story && phase < 5 ? story[phase] : undefined) ?? pick(book.phases[phase]!);
      }
    }
    const separator = line.indexOf(' ');
    const icon = line.slice(0, separator);
    const narration = line.slice(separator + 1);
    return icon + ' _' + narration + '......_ ｜ ' + clock + '\u00a0·\u00a0' + time;
  }

  async function write(body: string, stage: string) {
    if (!update || broken) return;
    try {
      await update(body);
      log(artist + ' ' + medium + ' ' + stage);
    } catch {
      broken = true;
      log(artist + ' ' + medium + ' edit_failed');
    }
  }
  function schedule() {
    if (closed || broken || !update || now() - start >= limit) return;
    timer = setTimeout(async () => {
      if (closed || now() - start >= limit) return;
      pending = write(frame(now()), 'tick');
      await pending;
      schedule();
    }, phase === 5 ? 30_000 : 20_000);
    timer.unref?.();
  }
  if (queue) void queue.then(() => { drawingSince = now(); });
  return {
    ack,
    first: frame(start),
    play(edit: (body: string) => Promise<void>) {
      if (closed || update) return;
      update = edit;
      schedule();
    },
    cancel() {
      closed = true;
      clearTimeout(timer);
    },
    async finish(success: boolean) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      const end = now();
      await pending;
      if (update && !broken && now() - start < limit) await write(frame(end, success), success ? 'done' : 'failed');
    },
  };
}

const videoEndings = {
  main: ['🎬 红莉栖把播放键让给了你，手却还舍不得离开鼠标', '🎞️ 红莉栖悄悄把成片又看了一遍'],
  mayuri: ['🎬 真由理抱着乌帕，给你留了第一排正中间的位置', '🍿 真由理把爆米花推到你手边，放映开始啦'],
  okabe: ['🎬 冈部大手一挥，研究所首映式开场了', '📽️ 冈部关了灯，等你按下播放键'],
};
