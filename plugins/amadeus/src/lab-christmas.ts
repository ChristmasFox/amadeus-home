export const christmasDay = '2026-12-25';

export const christmasDecor = '秋叶原未来道具研究所圣诞派对，橄榄绿沙发旁挂红白纸链，矮桌散着金色缎带和包装纸，窗边有一棵挂电子零件的小圣诞树。按镜头取舍，保留旧出租屋的生活感。';

const clues = [
  '三只圣诞袜旁多了一只没写名字的红袜。请大家猜它送给谁，先别拆。',
  '红袜口露出一截打结的绿电线。用手边的小玩意交换线索，邀大家给它起个荒唐的发明名。',
  '在矮桌上包交换礼物，偏偏胶带把白大褂袖口也粘进去了。包装纸背面画了扇窗。',
  '用空饮料罐和金色丝带拼树顶星，拿歪歪扭扭的成品跟窗户上的星形贴纸比一比。',
  '草莓蛋糕旁摆了四只杯子，第四只装的竟然是吸盘挂钩。猜猜挂哪儿？',
];
const encore = [
  '星灯下交换手作礼物，拆出一张荒唐但很实用的研究所特权券。',
  '用最后一块草莓蛋糕和纸皇冠给今晚最离谱的发明颁奖。',
  '把纸帽扣在老显示器上，拍一张圣诞散场照，偷偷给明年留一颗星。',
];

export function christmasScene(hour: number, sent: number, previous?: number) {
  const stage = Math.max(sent, (previous ?? -1) + 1, hour >= 18 ? clues.length : 0);
  const reveal = stage === clues.length;
  const ended = stage > clues.length;
  const scene = ended ? encore[(stage - clues.length - 1) % encore.length]
    : reveal ? '三只圣诞袜旁多了一只无名红袜，拆开是给研究所窗户的暖黄星灯。原来收礼的是这间屋子！亮灯、举杯，留一句自己的圣诞祝福。'
    : clues[stage];
  const prompt = [
    '今天主群玩圣诞狂欢「第四只圣诞袜」。图文围绕这一幕，按近期消息和事件接戏，已揭晓就改玩亮灯后的余兴，别重演或假定群友参与过。',
    scene, christmasDecor,
    '只演发言者自己。冈部可以宣布作战代号，红莉栖可以一本正经吐槽，真由理可以给礼物系蝴蝶结。换个机位拍当下的节日道具。',
    ended ? '不再开启同名事件。' : '用 event 记录本次公开进展，标题「第四只圣诞袜」。有同名活跃事件就沿用其 token，' +
      (reveal ? '揭晓时 end；若是首次发言就直接分享，不必建事件。' : 'start 或 advance，durationHours 设为 14。只记已经发生的事，不剧透。'),
  ].join('\n');
  return { stage, prompt };
}
