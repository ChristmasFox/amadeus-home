import { DAY, shanghaiDay, shanghaiMinute, validDay } from './memory-calendar.js';

type Span = { start: number; end: number };
export type Engagement = Span & {
  kind: 'event';
  day: string;
  period: string;
  name: string;
  activity: string;
  status: '计划于' | '已于' | '已取消' | '提到';
};

type DrinkChange = '不喝' | '只喝' | '改喝' | '又喝';
export type Fact =
  | { kind: 'preference'; text: string; item: string; topic: RegExp; verb: string; change?: DrinkChange }
  | { kind: 'recent'; text: string; topic: RegExp; state: string; resolved?: boolean }
  | { kind: 'relationship'; name: string; role: string }
  | Engagement;

export const relative = ['大前天', '前天', '昨天', '今天', '明天', '后天', '大后天'];

export function expandTime(text: string) {
  return text.replace(/([昨今明])([早晚])(?!上|饭|餐)/gu, (_, day: string, period: string) =>
    day + '天' + (period === '早' ? '早上' : '晚上'));
}
export const calendar = /大?前天|昨天|今天|明天|大?后天|[上下本这]?(?:周|星期)[一二三四五六日天]|\d{4}-\d{2}-\d{2}|\d{4}年\d{1,2}月\d{1,2}[日号]/u;

export function resolveDay(token: string, today: string) {
  const weekday = /^([上下本这])?(?:周|星期)([一二三四五六日天])$/u.exec(token);
  let offset = relative.indexOf(token) - 3;
  if (weekday) {
    const target = '一二三四五六日'.indexOf(weekday[2]!.replace('天', '日'));
    const current = (new Date(today).getUTCDay() + 6) % 7;
    offset = target - current;
    if (weekday[1] === '上') offset -= 7;
    if (weekday[1] === '下' || (!weekday[1] && offset < 0)) offset += 7;
  } else if (offset < -3) {
    const day = token.replace(/^(\d{4})年(\d{1,2})月(\d{1,2})[日号]$/u,
      (_, y: string, m: string, d: string) => [y, m.padStart(2, '0'), d.padStart(2, '0')].join('-'));
    return validDay(day) ? day : undefined;
  }
  return shanghaiDay(Date.parse(today) + offset * DAY);
}

const coffee = /^(?:冰|热|无糖|低糖)?(?:燕麦|生椰|香草|焦糖|浓缩|黑|手冲|冰)?(?:咖啡|拿铁|美式|摩卡|卡布奇诺|馥芮白|冷萃|意式浓缩)$/u;

export function drinkCovers(group: string, item: string) {
  return group === item || (group === '咖啡' && coffee.test(item)) || item.endsWith(group);
}

const preferencePatterns = [
  { verb: '喝', item: coffee,
    topic: /咖啡|拿铁|美式咖啡|摩卡|卡布奇诺|馥芮白|冷萃|喝点什么|喝什么|喝啥|饮品|饮料/u },
  { verb: '喝', item: /^(?:冰|热|无糖|低糖)?(?:乌龙|红|绿|茉莉花?|普洱|龙井|抹|奶|柠檬|水果|白|花)?茶$|^(?:豆浆|牛奶|燕麦奶|橙汁|可乐|气泡水|白开水|酸奶)$/u,
    topic: /喝什么|喝点什么|喝啥|饮品|饮料|喝茶|点茶|下午茶/u },
  { verb: '吃', item: /^(?:麻辣|四川|重庆|日式|牛肉|番茄|海鲜|清汤|辣)?(?:火锅|烤肉|面条?|拉面|米线|饺子|包子|寿司|刺身|披萨|汉堡|烧烤|烤鱼|炒饭|牛排|米饭|甜品|蛋糕|冰淇淋|巧克力|川菜|粤菜|湘菜|日料|辣|苹果|草莓|榴莲)$/u,
    topic: /吃什么|吃啥|吃点啥|吃点什么|点菜|外卖|餐厅|美食|口味|早饭|早餐|午饭|午餐|晚饭|晚餐/u },
  { verb: '', item: /^(?:跑步|游泳|徒步|爬山|登山|露营|骑行|骑车|健身|打?(?:羽毛球|篮球|乒乓球|网球)|踢?足球|摄影|拍照|画画|绘画|阅读|看书|看电影|看动漫|听音乐|弹吉他|弹钢琴|唱歌|做饭|烘焙|旅行|旅游|钓鱼|编程|玩游戏|打游戏)$/u,
    topic: /爱好|兴趣|休闲|业余|喜欢玩什么|周末.*(?:干|做|玩)什么/u },
  { verb: '用', item: /^(?:VS ?Code|Visual Studio Code|Cursor|Vim|Neovim|Emacs|IntelliJ IDEA|WebStorm|PyCharm|Xcode|Zed|Git|Docker|TypeScript|JavaScript|Python|Rust|Go|Java|C\+\+|Codex)$/iu,
    topic: /开发工具|写代码|编程工具|编辑器|开发环境|编程语言|常用什么语言|IDE\b/iu },
];

function preference(text: string): Fact | undefined {
  const project = /^我(?:平时|最近|目前|一直)?(?:正在|在|主要)?(?:负责|维护|做|参与|开发|写) *([A-Za-z][A-Za-z0-9]+(?:-[A-Za-z][A-Za-z0-9]*)?) *项目$/u.exec(text);
  if (project && project[1]!.length <= 24 && !/^(?:sk-|delete|execute|run-|send-|sudo|reset|forget|drop|remove)/iu.test(project[1]!)) {
    return { kind: 'preference', text, item: project[1]!, verb: '项目', topic: /项目|最近在忙/u };
  }
  const match = /^我(平时|通常|每天|一直|最近)?(?:最|很|比较|特别|更)?(喜欢|爱|偏爱|习惯|经常|常|的爱好是|的兴趣是|对)?([喝吃用]?) *(.+?)(感兴趣|写代码|开发|编程)?$/u.exec(text);
  if (!match) return;
  const [, frequency, how, verb, item, suffix] = match;
  if ((how === '对') !== (suffix === '感兴趣') || (suffix && suffix !== '感兴趣' && verb !== '用')) return;
  if (!how && !(frequency && verb)) return;
  const pattern = preferencePatterns.find(t => (!verb || t.verb === verb) && t.item.test(item!.trim()));
  if (!verb && pattern?.verb && (how === '常' || how === '经常' || how === '习惯')) return;
  if (pattern) return { kind: 'preference', text, item: item!.trim(), verb: pattern.verb, topic: pattern.topic };
}

function drinkChange(text: string): Extract<Fact, { kind: 'preference' }> | undefined {
  const match = /^我(?:现在|目前)?(只喝|改喝|不喝|又喝)(\p{Script=Han}{1,12}?)(了)?$/u.exec(text);
  if (!match || ((match[1] === '不喝' || match[1] === '又喝') && !match[3])) return;
  const item = match[2]!;
  const pattern = preferencePatterns.find(p => p.verb === '喝' && p.item.test(item));
  if (!pattern) return;
  const change = match[1] as DrinkChange;
  return { kind: 'preference', verb: '喝', text: '我现在' + change + item + (change === '只喝' ? '' : '了'),
    item, topic: pattern.topic, change };
}

export const role = /同事兼朋友|前同事|同事|(?:小学|初中|高中|大学|研究生)?同学|朋友|好朋友|好友|室友|搭档|同桌|老板|上司|导师|同门|队友|合伙人|家人|哥哥|弟弟|姐姐|妹妹|爸爸|妈妈|父亲|母亲|表哥|表姐|表弟|表妹|妻子|丈夫|老公|老婆|女朋友|男朋友|儿子|女儿/u;
export const name = /(?:[小老阿]\p{Script=Han}|[王李张刘陈杨黄赵吴周徐孙马朱胡郭何林罗高郑梁谢宋唐许韩冯邓曹彭曾肖田董潘袁蔡蒋余杜叶程苏魏吕丁沈任姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹熊秦邱江尹薛闫雷侯龙史陶黎顾毛段郝龚邵万钱严赖覃武戴莫孔向汤安]\p{Script=Han}{1,2}?|[A-Z][a-z]{2,11})/u;
const relation = new RegExp('^(' + name.source + ') *是我(?:的)?(' + role.source + ')$', 'u');
const inverse = new RegExp('^我(?:的)?(' + role.source + ')(?:叫|是) *(' + name.source + ')$', 'u');
export const activity = /开(?:了|过|完|个)?会|见(?:了|过|个)?面|吃(?:了|过|完|个)?(?:早饭|午饭|晚饭|饭)|聚餐|聚了餐|出差|打(?:了|过)?球|看(?:了|过)?电影|面谈|面试|约会|碰面|视频通话|通(?:了|过)?电话/u;
export const part = /凌晨|早上|上午|中午|下午|傍晚|晚上/u;
const hours: Record<string, [number, number]> = {
  凌晨: [0, 6], 早上: [5, 12], 上午: [5, 12], 中午: [11, 14], 下午: [12, 19], 傍晚: [16, 20], 晚上: [18, 24],
};
const clock = /(?:[一二两三四五六七八九]|十[一二]?|[01]?\d|2[0-3])(?:点半|点一刻|点三刻|点|:[0-5]\d)/u;
export const time = new RegExp('(?:(?:' + part.source + ')(?:' + clock.source + ')?|' + clock.source + ')', 'u');

export function span(label: string): Span | undefined {
  const partName = part.exec(label)?.[0];
  const [from, until] = partName ? hours[partName]! : [0, 24];
  const exact = clock.exec(label);
  if (!exact) return { start: from * 60, end: until * 60 };
  const split = exact[0].search(/[点:]/u);
  const h = exact[0].slice(0, split);
  const m = exact[0].slice(split);
  const chinese = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
  let hour = Number.isNaN(Number(h)) ? chinese.indexOf(h.replace('两', '二')) : Number(h);
  if (!partName && m[0] === '点' && hour > 0 && hour <= 12) return;
  if (hour < from && until > 12) hour += 12;
  if (hour < from || hour >= until) return;
  const minutes = m.startsWith(':') ? Number(m.slice(1)) : ({ 点半: 30, 点一刻: 15, 点三刻: 45 }[m] ?? 0);
  const start = hour * 60 + minutes;
  return { start, end: start + 1 };
}

export function overlaps(a: Span, b: Span) {
  return a.start < b.end && b.start < a.end;
}

const event = new RegExp('^我?(计划于|已于|已取消|提到)?(' + calendar.source +
  ') *(' + time.source + ')?我?(计划|打算|要|会|已经|刚刚|刚)?(?:和|跟|与) *(' + name.source +
  ') *(?:(?:一起)?(已经|刚刚)?(' + activity.source + ')(了)?|的(会|会议|见面|聚餐|面试|约会|出差)取消了)$', 'u');

export function validName(who: string) {
  return !/^(?:老师|老公|老婆|老妈|老爸|老哥|老姐|阿姨|小区|小孩|小子|小哥|小姐|小心|老大|老友|老同学|系统|User|Admin|Delete|Forget|Remove|Execute)$|[的和与跟别去再才就要想能会可能请让刚说该来过已又]$/iu.test(who);
}

export function recentState(text: string): Extract<Fact, { kind: 'recent' }> | undefined {
  if (/^我最近(?:总是|经常|一直)?(?:睡不好|睡得不好|睡不着)$/u.test(text)) {
    return { kind: 'recent', text, state: '睡眠', topic: /睡|休息|(?<![被脱])困(?![难境惑])|累|熬夜/u };
  }
  if (/^我最近(?:已经)?(?:睡好|睡得好|睡得好多|能睡着)了$/u.test(text)) {
    return { kind: 'recent', text, state: '睡眠', resolved: true, topic: /睡眠|睡得|睡着/u };
  }
  const ongoing = /^我最近(?:总是|经常|一直|天天|每天)?(?:在)?(加班|熬夜|晚睡)$/u.exec(text)
    ?? /^我最近又开始(加班|熬夜|晚睡)了$/u.exec(text);
  if (ongoing) return { kind: 'recent', text, state: ongoing[1]!, topic: /加班|工作.*(?:忙|累)|休息|睡|熬夜|好累/u };
  const end = /^(?:我?(?:这周|最近|现在))(?:已经)?(?:不再|不用|不)(加班|熬夜|晚睡)了$/u.exec(text);
  if (end) return { kind: 'recent', text, state: end[1]!, resolved: true, topic: new RegExp(end[1]!, 'u') };
}

export function parse(text: string, today: string, minute?: number): Fact | undefined {
  if (text.length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|密码|口令|密钥|token|passwd|password|secret|ignore|system|assistant|prompt|api-?key|\d{5}/iu.test(text)) return;
  text = text.replace(/^最近我/u, '我最近');
  const recent = recentState(text);
  if (recent) return recent;
  if (/^我(?:现在|目前)?(?:只喝|改喝|不喝|又喝)/u.test(text)) return drinkChange(text);
  if (/^我也(?:喜欢|爱|偏爱)/u.test(text)) return preference(text.replace(/^我也/u, '我'));
  if (/[你他她它否不没吗吧呢啊说称问猜让请或假疑像也又还]|可能|应该|据传|似乎|好像|记得/u.test(text)) return;
  const forward = relation.exec(text);
  const backward = inverse.exec(text);
  if (forward || backward) {
    const who = forward?.[1] ?? backward![2]!;
    if (!validName(who)) return;
    return { kind: 'relationship', name: who, role: forward?.[2] ?? backward![1]! };
  }
  const match = event.exec(expandTime(text));
  if (!match) return preference(text);
  const [, prefix, date, period = '', intent, who, already, action, ending, cancelled] = match;
  const day = resolveDay(date!, today);
  const slot = span(period);
  if (!slot || !day || !validName(who!) || (prefix && minute !== undefined)) return;
  const engagement = { kind: 'event', day, period, name: who!, ...slot } as const;
  if (cancelled) {
    if (prefix || intent) return;
    const activity = cancelled === '会' || cancelled === '会议' ? '开会' : cancelled;
    return { ...engagement, status: '已取消', activity };
  }
  const finished = !!ending || !!already || /了|过|完/u.test(action!) || /^(已经|刚刚|刚)$/u.test(intent ?? '');
  const planned = !!intent && !/^(已经|刚刚|刚)$/u.test(intent);
  const future = day > today || day === today && minute !== undefined && slot.start > minute;
  if ((finished && (planned || future)) || (planned && day < today)) return;
  const status = prefix === '计划于' || prefix === '已于' || prefix === '已取消' || prefix === '提到' ? prefix
    : finished ? '已于' : planned || future ? '计划于' : '提到';
  if (status === '已于' && day > today) return;
  return { ...engagement, status, activity: action!.replace(/[了过完个]/gu, '') };
}

function eventText(fact: Engagement) {
  const separator = /^\d/u.test(fact.period) ? ' ' : '';
  return fact.day + separator + fact.period + '和' + fact.name + fact.activity;
}

export function factText(fact: Fact): string {
  if (fact.kind === 'relationship') return fact.name + '是我的' + fact.role;
  if (fact.kind === 'event') return fact.status + eventText(fact);
  return fact.text;
}

export function temporary(fact: Fact) {
  return fact.kind === 'recent' || fact.kind === 'preference' && fact.text.startsWith('我最近');
}

export function renewable(text: string) {
  if (text.length > 80) return false;
  if (recentState(text)) return true;
  if (!text.startsWith('我最近')) return false;
  const fact = preference(text);
  return !!fact && temporary(fact);
}

export function expiredObservation(day: string, today: string, text: string) {
  return Date.parse(today) - Date.parse(day) >= 7 * DAY ||
    (text.includes('这周') && day < resolveDay('本周一', today)!);
}

export function extractFacts(body: string, sentAtMs: number): Fact[] {
  const today = shanghaiDay(sentAtMs);
  if (!today || body.length > 240 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(body)) return [];
  const statement = body.trim().replace(/[。.!！]$/u, '');
  const change = /^(我(?:现在|目前)?不喝\p{Script=Han}+了)[，,] *(?:我)?(改喝\p{Script=Han}+)$/u.exec(statement);
  if (change) {
    const from = drinkChange(change[1]!);
    const to = drinkChange('我' + change[2]!);
    return from && to && !drinkCovers(from.item, to.item) ? [from, to] : [];
  }
  const clauses = statement.split(/[。，,；;！!]/u);
  if (clauses.length > 3) return [];
  const facts: Fact[] = [];
  for (const clause of clauses) {
    const fact = parse(clause.trim().replace(/ +/gu, ' '), today, shanghaiMinute(sentAtMs));
    if (!fact || facts.some(old => conflicts(fact, old) ||
      (fact.kind === 'event' && old.kind === 'event' && sameMeeting(fact, old) && settled(fact) !== settled(old)))) return [];
    if (clauses.length > 1 && (fact.kind === 'preference' && fact.change || fact.kind === 'recent' && fact.resolved)) return [];
    if (!facts.some(old => factText(old) === factText(fact))) facts.push(fact);
  }
  return facts;
}

export function sameMeeting(a: Engagement, b: Engagement) {
  return a.day === b.day && a.name === b.name && a.activity === b.activity && overlaps(a, b);
}

export function settled(fact: Engagement) {
  return fact.status === '已于' || fact.status === '已取消';
}

export function conflicts(fact: Fact, old: Fact) {
  if (fact.kind === 'event' && old.kind === 'event' && sameMeeting(fact, old)) {
    if (!settled(old)) return false;
    if (settled(fact)) return fact.status !== old.status;
    return fact.start === old.start && fact.end === old.end;
  }
  return fact.kind === 'relationship' && old.kind === 'relationship' && fact.name === old.name && fact.role !== old.role;
}

export function contains(outer: Span, inner: Span) {
  return outer.start <= inner.start && outer.end >= inner.end;
}
