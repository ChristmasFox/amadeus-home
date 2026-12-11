import type { PostedStatusRecord } from './lab-life-state.js';

export interface LabStatusEvent {
  id: string;
  category: string;
  scene: string;
}

const EVENTS: readonly LabStatusEvent[] = [
  { id: 'record-store', category: 'outings', scene: '旧唱片店允许试听，喜欢上的偏偏是没贴标签的那一面。' },
  { id: 'library-cart', category: 'outings', scene: '图书馆推车上有一本封面掉了的书，翻开才发现有人夹了一张旧车票。' },
  { id: 'river-detour', category: 'outings', scene: '临时绕去河边，桥底有人练萨克斯，同一句吹了四遍才过。' },
  { id: 'market-close', category: 'outings', scene: '旧货市集收摊前，一个摊主正把单只耳环配成一对。' },
  { id: 'closed-gallery', category: 'outings', scene: '想去看的展览临时关门，只好改坐慢车回去，在陌生一站下来散步。' },
  { id: 'postcard-stamp', category: 'outings', scene: '去邮局寄明信片，盖偏了一点的纪念戳正好压在画里的月亮上。' },

  { id: 'paper-planes', category: 'labmates', scene: '研究所临时比纸飞机，折得最随便的那架飞进了最高一格书架。' },
  { id: 'room-playlist', category: 'labmates', scene: '大家各放一首歌猜是谁选的，最吵的那首归属出乎意料。' },
  { id: 'chairs', category: 'labmates', scene: '谁都说自己坐哪儿都行，搬完椅子却全挪回原来的位置。' },
  { id: 'drawer-exhibit', category: 'labmates', scene: '整理公用抽屉，大家把谁也认不出的三件小东西排成了临时展品。' },
  { id: 'help-on-stairs', category: 'labmates', scene: '本来打算晚点自己搬重物，出门时发现同伴已经在楼梯平台等着搭把手。' },

  { id: 'wind-receipt', category: 'chance', scene: '一张小票被风卷出两条街，捡到时湿掉的一角恰好是唯一要留的那一行。' },
  { id: 'dryer-sock', category: 'chance', scene: '自助洗衣店的滚筒终于停了，丢了好几天的袜子从另一件衣服的袖口掉出来。' },
  { id: 'wrong-umbrella', category: 'chance', scene: '门边两把伞长得一模一样，靠伞柄上缠的细线才分清。' },
  { id: 'vending-change', category: 'chance', scene: '自动售货机一枚硬币也不肯认，换成口袋里最旧的那枚反而响了。' },
  { id: 'plant-cutting', category: 'chance', scene: '窗台上泡了两周的枝条终于长出第一截白根，腾了个小花盆给它。' },

  { id: 'tiny-repair', category: 'making', scene: '修一把老台灯，开关没坏，真正松掉的是底座里一颗小螺丝。' },
  { id: 'timer-duet', category: 'making', scene: '拿两只旧闹钟计同一段时间，最后响起来像一句没对齐的合唱。' },
  { id: 'contact-print', category: 'making', scene: '拿叶片做日晒印相，最清楚的轮廓来自夹在纸角的透明胶带。' },
  { id: 'cardboard-stand', category: 'making', scene: '用快递盒折手机架，剪到第三版才发现倒过来更稳。' },
  { id: 'zipper-repair', category: 'making', scene: '旧包拉链坏了，换完拉头才发现里袋藏着一张去年的电影票。' },

  { id: 'curry-portion', category: 'food', scene: '本来只想做一人份咖喱，切完最后一颗土豆发现得多拿三个盘子。' },
  { id: 'soup-sample', category: 'food', scene: '店家请试喝一小口汤，那一口里偏偏有最完整的一朵菌菇。' },
  { id: 'toast-pattern', category: 'food', scene: '第一次试着做厚吐司，切开是生的，索性改成一盘蘸果酱的煎面包条。' },
  { id: 'frozen-grapes', category: 'food', scene: '冻葡萄拿出来在碗里滚了一圈，刚好在最硬的时候被人先尝了一颗。' },

  { id: 'rain-map', category: 'quiet', scene: '在站台等车，发现雨打湿的地面把看不见的屋檐形状描了出来。' },
  { id: 'window-reflection', category: 'quiet', scene: '街对面的窗玻璃把一小块太阳反到楼梯上，走完两层回来就已经挪走了。' },
  { id: 'light-out', category: 'quiet', scene: '房间关灯后，桌上那枚旧钥匙扣还在微微发光。' },
  { id: 'film-light', category: 'quiet', scene: '冲出来的胶卷有一张漏光，橘色刚好停在空椅子旁边。' },
  { id: 'first-snow', category: 'quiet', scene: '橱窗里的纸雪落下来一小片，被扫地的人捡起来贴了回去。' },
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
