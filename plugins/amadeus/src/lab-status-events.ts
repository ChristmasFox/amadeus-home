import type { PostedStatusRecord } from './lab-life-state.js';

export interface LabStatusEvent {
  id: string;
  category: string;
  scene: string;
}

const EVENTS: readonly LabStatusEvent[] = [
  { id: 'record-store', category: 'outings', scene: '旧唱片店允许试听。今天会选哪种声音？' },
  { id: 'library-cart', category: 'outings', scene: '图书馆还书车旁，临时起意借一本平时不看的书。' },
  { id: 'river-detour', category: 'outings', scene: '沿河散步，远处有现场演奏。' },
  { id: 'market-close', category: 'outings', scene: '市场收摊前，摊主手边还剩点什么？' },
  { id: 'closed-gallery', category: 'outings', scene: '画廊门口，想再找个地方消磨时间。' },
  { id: 'postcard-stamp', category: 'outings', scene: '买一张想寄给未来自己的明信片。' },

  { id: 'paper-planes', category: 'labmates', scene: '研究所临时比纸飞机，挑一个你关心的瞬间。' },
  { id: 'room-playlist', category: 'labmates', scene: '几个人轮流往同一张歌单加歌。' },
  { id: 'chairs', category: 'labmates', scene: '为了在研究所一起看点东西，重新摆座位。' },
  { id: 'drawer-exhibit', category: 'labmates', scene: '整理公共抽屉，决定一样东西的去留。' },
  { id: 'help-on-stairs', category: 'labmates', scene: '楼梯上搬东西，和同伴分工。' },

  { id: 'wind-receipt', category: 'chance', scene: '街上起风时，手里正拿着什么？' },
  { id: 'dryer-sock', category: 'chance', scene: '自助洗衣店，等烘干的这段时间。' },
  { id: 'wrong-umbrella', category: 'chance', scene: '下雨天，门口摆了一排伞。' },
  { id: 'vending-change', category: 'chance', scene: '自动售货机前，手里攥着零钱。' },
  { id: 'plant-cutting', category: 'chance', scene: '给窗台上的植物挑个新位置。' },

  { id: 'tiny-repair', category: 'making', scene: '拆开一盏旧台灯看看里面。' },
  { id: 'timer-duet', category: 'making', scene: '两只闹钟，研究所今天需要准时做的一件事。' },
  { id: 'contact-print', category: 'making', scene: '在纸上试着印一种有趣的纹理。' },
  { id: 'cardboard-stand', category: 'making', scene: '用快递纸箱给桌面做个实用的配件。' },
  { id: 'zipper-repair', category: 'making', scene: '给常用的包换一个小零件。' },

  { id: 'curry-portion', category: 'food', scene: '做咖喱时，按自己的习惯决定放什么。' },
  { id: 'soup-sample', category: 'food', scene: '尝一小口没喝过的汤。' },
  { id: 'toast-pattern', category: 'food', scene: '想试试厚吐司的新吃法。' },
  { id: 'frozen-grapes', category: 'food', scene: '从冰箱里拿出一碗冻葡萄。' },

  { id: 'rain-map', category: 'quiet', scene: '站台下躲雨，看看脚边。' },
  { id: 'window-reflection', category: 'quiet', scene: '楼梯间的光线有点特别。' },
  { id: 'light-out', category: 'quiet', scene: '熄灯前后，房间里的某个角落。' },
  { id: 'film-light', category: 'quiet', scene: '翻一遍刚洗出来的胶片。' },
  { id: 'first-snow', category: 'quiet', scene: '橱窗在布置当季的装饰。' },
  { id: 'first-song', category: 'music', scene: '挑一首适合今天回家路上听的歌。' },
  { id: 'band-practice', category: 'music', scene: '乐器行的试奏间，想学一小段喜欢的前奏。' },
  { id: 'album-cover', category: 'music', scene: '今天完全靠封面选一张专辑。' },
  { id: 'night-ride', category: 'movement', scene: '自行车停在河边，休息一会儿再骑。' },
  { id: 'ping-pong', category: 'movement', scene: '打乒乓球的间隙，想记下今天的手感。' },
  { id: 'climbing', category: 'movement', scene: '抱石馆里，研究一条没爬完的路线。' },
  { id: 'arcade', category: 'play', scene: '街机厅里等着再打一局。' },
  { id: 'board-game', category: 'play', scene: '桌游局刚散，还在惦记中途的一个决定。' },
  { id: 'co-op', category: 'play', scene: '双人合作游戏刚打完一个很难配合的关卡。' },
  { id: 'cinema', category: 'culture', scene: '电影散场了，有一个镜头还想再看。' },
  { id: 'zine', category: 'culture', scene: '独立书展上，喜欢一本手工小册子的装订。' },
  { id: 'sketch', category: 'culture', scene: '速写本上试试凭记忆画熟人的背影。' },
  { id: 'nap', category: 'rest', scene: '休息日赖着不想起身的那个瞬间。' },
  { id: 'no-plans', category: 'rest', scene: '突然有了一段完全空出来的时间，想怎么花就怎么花。' },
  { id: 'bathhouse', category: 'rest', scene: '从澡堂出来坐在长椅上吹风。' },
];

export function pickLabStatusEvent(history: readonly PostedStatusRecord[], random: () => number): LabStatusEvent {
  // After a full rotation, release the events whose last appearance was earliest.
  const lastUsed = new Map<string, number>();
  for (const post of history) {
    if (post.eventId) lastUsed.set(post.eventId, Math.max(post.postedAt, lastUsed.get(post.eventId) ?? -Infinity));
  }
  const oldest = Math.min(...EVENTS.map((event) => lastUsed.get(event.id) ?? -Infinity));
  const available = EVENTS.filter((event) => (lastUsed.get(event.id) ?? -Infinity) === oldest);
  const recentCategories = new Set(history.slice(-3).map((post) => post.eventCategory));
  const distinct = available.filter((event) => !recentCategories.has(event.category));
  const pool = distinct.length ? distinct : available;
  return pool[Math.floor(random() * pool.length)]!;
}
