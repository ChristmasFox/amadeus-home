import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { StickerAlbum } from '../src/sticker-album.js';

const minute = 60_000;
const hour = 60 * minute;
const info = { description: '打瞌睡', source: 'mayuri' } as const;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'lab-album-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, open: (group = 'group-one') => new StickerAlbum(join(root, 'life.json'), group) };
}

function image(tag = 1) {
  const blob = Buffer.from(
    '524946462e000000574542505650384c220000002fffc17f100750d55695a880018140b2bff70c45f43fe33ffff9cf7ffef39ffffc1f',
    'hex',
  );
  const padded = Buffer.concat([blob, Buffer.from('4a554e4b020000000000', 'hex')]);
  padded.writeUInt32LE(padded.length - 8, 4);
  padded.writeUInt16LE(tag, padded.length - 2);
  return padded;
}

test('group-local album persists an explicit annotation without carrying input blobs in the list', (t) => {
  const { root, open } = fixture(t);
  const id = open().save(image(), info, 10);
  assert.match(id, /^[a-f0-9]{8}$/);
  assert.equal(open().save(image(), { source: 'member', description: '晚安\n猫' }, 20), id);
  assert.equal(open().save(image(), info, 30), id);
  assert.deepEqual(open().list(), [{ id, description: '晚安 猫', source: 'member', uses: 0, lastUsed: 0 }]);
  assert.deepEqual(open().take(id), image());
  assert.equal(open('another').take(id), undefined);
  assert.deepEqual(open('another').list(), []);
  const [file] = readdirSync(root);
  assert.ok(file && !file.includes('group-one'));
  assert.equal(statSync(join(root, file)).mode & 0o777, 0o600);
});

test('reservations gate all accounts and only delivered uses advance counters', (t) => {
  const { open } = fixture(t);
  const a = open().save(image(), info, 0);
  const b = open().save(image(2), info, 0);
  assert.equal(open().reserve('deadbeef', 0), undefined);
  assert.deepEqual(open().reserve(a, 0), image());
  assert.equal(open().reserve(b, 44 * minute), undefined);
  assert.equal(
    open()
      .list()
      .find((item) => item.id === a)?.uses,
    0,
  );
  assert.deepEqual(open().available(44 * minute), []);
  assert.deepEqual(
    open()
      .available(45 * minute)
      .map((item) => item.id),
    [b],
  );
  assert.ok(open().reserve(b, 45 * minute));
  open().markUsed(a, minute);
  assert.equal(open().list(1)[0]?.uses, 1);
  assert.equal(open().reserve(a, 12 * hour), undefined);
  assert.ok(open().reserve(a, 12 * hour + minute));
  assert.equal(open().reserve(b, 23 * hour), undefined);
  assert.ok(open().reserve(b, 24 * hour));
});

test('invalid, oversized and animated containers cannot enter the album', (t) => {
  const { open } = fixture(t);
  const wide = image();
  wide.writeUInt16LE(0x200, 21);
  const animated = Buffer.concat([image(), Buffer.from('414e4d4600000000', 'hex')]);
  animated.writeUInt32LE(animated.length - 8, 4);
  for (const blob of [
    Buffer.alloc(100_001),
    Buffer.from('not an image'),
    image().subarray(0, 35),
    wide,
    animated,
  ]) {
    assert.throws(() => open().save(blob, info), /invalid_static_sticker/);
  }
  assert.deepEqual(open().list(), []);
});

test('eviction keeps member annotations and prefers less-used stickers', (t) => {
  const { open } = fixture(t);
  const album = open();
  const member = album.save(image(), { ...info, source: 'member' }, 1);
  const popular = album.save(image(2), info, 2);
  album.markUsed(popular, 3);
  const cold = album.save(image(3), info, 4);
  for (let n = 4; n < 1000; n++) album.save(image(n), info, n + 2);
  const stock = album.save(image(1000), { ...info, source: 'spontaneous' });
  album.markUsed(stock);
  album.save(image(1001), info);
  assert.equal(album.take(stock), undefined);
  assert.ok(album.take(cold));
  album.save(image(1002), info);
  assert.equal(album.list().length, 1000);
  assert.ok(album.take(member));
  assert.ok(album.take(popular));
  assert.equal(album.take(cold), undefined);
});

test('reissuing a clean sticker protects its original draft without resetting use or member history', t => {
  const { open } = fixture(t);
  const album = open();
  const draft = { source: Buffer.from('original'), options: { text: '早安' } };
  const cover = album.save(image(1), info, 1, draft);
  const member = album.save(image(2), { source: 'member', description: '成员收藏' }, 2);
  const ordinary = album.save(image(3), info, 3, draft);
  for (let i = 4; i <= 1000; i++) album.save(image(i), info, i);
  album.markUsed(album.list().map(entry => entry.id), 1001);
  const reissue = { source: Buffer.from('reissued'), options: { text: '晚安' } };
  assert.equal(album.save(image(1), info, 1002, reissue), cover);
  assert.equal(album.save(image(2), info, 1002, reissue), member);
  assert.equal(album.save(image(3), info, 1002), ordinary);
  album.save(image(1001), info, 1003, draft);

  assert.deepEqual(open().draft(image(1)), { ...draft, description: info.description });
  assert.equal(open().take(ordinary), undefined);
  assert.deepEqual(open().list().find(entry => entry.id === cover),
    { id: cover, ...info, uses: 1, lastUsed: 1001 });
  assert.deepEqual(open().list().find(entry => entry.id === member),
    { id: member, source: 'member', description: '成员收藏', uses: 1, lastUsed: 1001 });
});

for (const members of [5, 994]) {
  test(`full album with ${members} member stickers keeps fresh packs editable`, (t) => {
    const album = fixture(t).open();
    for (let n = 1; n <= members; n++) album.save(image(n), { ...info, source: 'member' }, 1);
    const popular = [];
    for (let n = members + 1; n <= 1000; n++) popular.push(album.save(image(n), info, 1));
    album.markUsed(popular, 2);

    const sources = Array.from({ length: 6 }, (_, i) => Buffer.from([i]));
    for (const start of [1001, 1007]) {
      sources.forEach((source, i) => {
        album.save(image(start + i), info, 3, { source, options: { text: String(start) } });
      });
      assert.deepEqual(sources.map((_, i) => album.draft(image(start + i))?.source), sources);
    }
    if (members === 5) {
      assert.deepEqual(sources.map((_, i) => album.draft(image(1001 + i))?.source), sources);
    }
    const entries = album.list();
    assert.equal(entries.length, 1000);
    assert.equal(entries.filter(entry => entry.source === 'member').length, members);
  });
}

test('daily stock tiers count image calls across restarts and allow at most two replacements', t => {
  const { open } = fixture(t);
  const album = open();
  let size = 0;
  for (const [threshold, minimum, maximum] of [[0, 12, 20], [100, 8, 12], [300, 4, 8]] as const) {
    while (size < threshold) album.save(image(++size), info);
    for (const target of [minimum, maximum]) {
      const day = threshold + '-' + target;
      const random = () => target === minimum ? 0 : 0.9999;
      const formats = album.beginStock(day, hour, random);
      assert.equal(formats.length, target === minimum ? 2 : 5);
      assert.ok(Math.abs(formats.filter(Boolean).length - formats.length / 2) <= 0.5);
      assert.deepEqual(open().beginStock(day, 2 * hour, random), []);
      for (let i = 0; i < target + 2; i++) assert.ok(open().spendStock(day));
      assert.equal(open().spendStock(day), false);
      assert.deepEqual(open().beginStock(day, 4 * hour, random), []);
    }
  }
});

test('stock rebalances from successful saves and rejects another caption on the same source', t => {
  const { open } = fixture(t);
  const day = '2026-12-24';
  assert.deepEqual(open().beginStock(day, 0, () => 0), [true, false]);
  const draft = { stockDay: day, source: Buffer.from('one'), options: { text: '不想动' } };
  const stock = { ...info, source: 'spontaneous' } as const;
  open().save(image(1), stock, 1, draft);
  assert.throws(() => open().save(image(2), stock, 2, { ...draft, options: { text: '换个字' } }), /UNIQUE/);
  assert.deepEqual(open().beginStock(day, 2 * hour, () => 0.75), [true, false, true, false, true]);
  assert.equal(open().list().length, 1);
  assert.deepEqual(open('another').recentStock(), []);
});

test('fresh selections respect local midnight, unseen priority, scope, explicit saves and allow re-sending used stickers', t => {
  const { open } = fixture(t);
  const now = Date.parse('2026-12-24T00:02:00+08:00');
  const album = open();
  const old = album.save(image(1), info, now - hour);
  const saved = album.save(image(2), { ...info, source: 'member' }, now);
  const recent = album.save(image(3), info, now);
  const fresh = { action: 'fresh', count: 6 } as const;
  album.markUsed(old, now - 4 * minute);
  assert.deepEqual(album.fresh(fresh, now), [recent, old]);
  assert.deepEqual(album.fresh({ ...fresh, period: 'today' }, now), [recent]);
  assert.deepEqual(album.fresh({ ...fresh, animated: true }, now), []);
  assert.deepEqual(open('another').fresh(fresh, now), []);
  album.markUsed(recent, now);
  const anyRes = album.fresh({ ...fresh, period: 'any' }, now);
  assert.equal(anyRes[0], saved);
  assert.deepEqual(new Set(anyRes), new Set([saved, recent, old]));
  assert.deepEqual(new Set(album.fresh(fresh, now)), new Set([recent, old]));
});

test('autonomous batches use independent sources, skip repeated or private ideas and yield to user work', async t => {
  const { stockWorkshop, foregroundArt } = await import('../src/sticker-stock.js');
  const { open } = fixture(t);
  const album = open();
  const generated: boolean[] = [];
  const layouts: string[] = [];
  const lines: string[] = [];
  const run = () => stockWorkshop({
    review,
    album, now: () => hour, day: '2026-12-24', ready: () => true, random: () => 0.99,
    names: ['小明'], jokes: ['我先走了'], log: msg => lines.push(msg),
    complete: async prompt => {
      assert.match(prompt, /静态、动态、静态、动态、静态/);
      assert.match(prompt, /2011 年 TV 动画画风.*Q 版/);
      assert.match(prompt, /design\.mode.*image.*local.*画面外排字/u);
      return JSON.stringify({ items: [
        { text: '红莉栖双手捂脸', caption: '别看啦', design: { layout: 'left', font: 'brush' } },
        { text: '红莉栖双手捂脸', caption: '别看啦！' },
        { text: '小明皱眉', caption: '我先走了' },
        { text: '小瓶子跳起来', caption: '我先走了' },
        { text: '冈部仰头大笑', caption: '都在计划中', design: { layout: 'right' } },
      ] });
    },
    generate: async (_prompt, motion) => { generated.push(motion); return Buffer.of(generated.length); },
    render: async (source, options) => { layouts.push(options.layout!); return image(source[0]); },
  });
  await foregroundArt(Promise.resolve().then(run));
  assert.deepEqual(generated, []);
  await run();
  assert.deepEqual(generated, [false, false]);
  assert.deepEqual(layouts, ['left', 'right']);
  assert.deepEqual(lines, []);
  assert.equal(album.recentStock().length, 2);
  assert.notDeepEqual(album.draft(image(1))?.source, album.draft(image(2))?.source);
});

test('stock passes Mayuri’s own scene to both generators unchanged', async t => {
  const { stockWorkshop } = await import('../src/sticker-stock.js');
  const { open } = fixture(t);
  const calls: [string, boolean][] = [];
  const items = [
    { text: '原创研究员推眼镜又滑下来', caption: '看清楚了' },
    { text: '实验助手抱头大笑', caption: '忍不住啦' },
  ];
  await stockWorkshop({
    review,
    album: open(), now: () => hour, day: '2026-12-25', ready: () => true, random: () => 0,
    names: [], jokes: [], log: () => {},
    complete: async () => JSON.stringify({ items }),
    generate: async (prompt, animated) => { calls.push([prompt, animated]); throw Error('capture only'); },
  });
  assert.deepEqual(calls, [[items[0]!.text, true], [items[1]!.text, false]]);
});

test('both stock formats accept optional captions without weakening chat or privacy checks', async t => {
  const { stockWorkshop } = await import('../src/sticker-stock.js');
  const { publicJoke, publicCaption } = await import('../src/sticker-jokes.js');
  assert.equal(publicJoke('啊', []), false);
  for (const unsafe of ['小明', '电话123456789', '啊'.repeat(33), '发给@他']) assert.equal(publicCaption(unsafe, ['小明']), false);
  const { open } = fixture(t);
  for (const caption of [undefined, null, '', '啊', '？！', '...', '今天的实验一定也会非常顺利吧']) {
    const album = open(String(caption) || 'blank');
    const motionCaption = caption ? '！' : caption;
    const rendered: unknown[] = [];
    await stockWorkshop({
      review,
      album, now: () => hour, day: '2026-12-25', ready: () => true, random: () => 0,
      names: [], jokes: [], log: () => {},
      complete: async () => JSON.stringify({ items: [{ text: '茶杯轻轻晃动', caption: motionCaption }, { text: '手捧咖啡', caption }] }),
      generate: async (_, motion) => Buffer.of(Number(motion)),
      render: async (_, options) => {
        rendered.push([options.animated, options.text]);
        if (options.animated) throw Error('capture only');
        return image();
      },
    });
    assert.deepEqual(rendered, [[true, motionCaption ?? ''], [false, caption ?? '']]);
    assert.deepEqual(album.recentStock(), [caption ? caption + ' 手捧咖啡' : '手捧咖啡']);
  }
});

test('stock accepts long scenes, shared captions and expressive lettering while retaining valid fields', async t => {
  const { stockWorkshop } = await import('../src/sticker-stock.js');
  const { captionDesign } = await import('../src/sticker-design.js');
  const { publicArtwork } = await import('../src/sticker-jokes.js');
  assert.deepEqual(captionDesign({ font: 'brush', layout: 'left', tilt: 26, color: 'invalid', shadow: true }),
    { font: 'brush', layout: 'left', tilt: 25, shadow: true });
  for (const unsafe of ['电话123456789', 'https://example.org', '123456789', '小明', '小 明', '小\u200b明', '＠某人', 'a\u0000b'])
    assert.equal(publicArtwork(unsafe, ['小明']), false);
  const { open } = fixture(t);
  const album = open();
  const caption = '計画通り 3秒后';
  const plans: unknown[] = [];
  const items = [
    { text: '两人对视, ' + '窗外有树影。'.repeat(60), caption, quality: 'high', keepBackground: true },
    { text: '白板上落下第3颗星', caption, quality: 'low', design: { layout: 'right' } },
    { text: '小猫举爪', caption: '好耶❤️' },
    { text: '小明笑了' },
    { text: '雨中撑伞', caption: '嘟嘟噜♪', design: { mode: 'image' } },
  ];
  await stockWorkshop({
    review,
    album, now: () => hour, day: '2026-12-25', ready: () => true, random: () => 0.99,
    names: ['小明'], jokes: [], log: () => {},
    complete: async () => JSON.stringify({ items }),
    generate: async (prompt, animated, plan) => { plans.push([prompt, animated, plan]); return Buffer.of(plans.length); },
    render: async source => image(source[0]),
  });
  assert.deepEqual(plans, [
    [items[0]!.text, false, { quality: 'high', keepBackground: true, embedded: '' }],
    [items[1]!.text, true, { quality: 'low', keepBackground: false, embedded: '' }],
    [items[2]!.text, false, { quality: 'auto', keepBackground: false, embedded: '好耶❤️' }],
    [items[4]!.text, false, { quality: 'auto', keepBackground: false, embedded: '嘟嘟噜♪' }],
  ]);
  assert.equal(album.draft(image(1))?.options.text, caption);
  assert.equal(album.draft(image(3)), undefined);
  assert.equal(album.recentStock().length, 3);
});

test('Christmas stock plans festive batches 45 minutes apart with 24 slots and two retries', async t => {
  const { stockWorkshop } = await import('../src/sticker-stock.js');
  const { open } = fixture(t);
  const day = '2026-12-25';
  let prompt = '';
  await stockWorkshop({
    review,
    album: open(), now: () => hour, day, ready: () => true, random: () => 0,
    names: [], jokes: [], log: () => {},
    complete: async p => { prompt = p; return '{"items":[]}'; },
    generate: async () => assert.fail(),
  });
  assert.match(prompt, /圣诞限定系列/);
  assert.match(prompt, /Q 版/);
  assert.deepEqual(open().beginStock(day, hour + 44 * minute), []);
  assert.equal(open().beginStock(day, hour + 45 * minute, () => 0).length, 2);
  for (let n = 0; n < 26; n++) assert.ok(open().spendStock(day));
  assert.equal(open().spendStock(day), false);
  assert.ok(open().beginStock('2026-12-26', 25 * hour).length);
});

test('Mayuri publishes six new local-day stock cards once, then the LLM caption after pack acceptance', async t => {
  const { publishStickers } = await import('../src/sticker-publication.js');
  const { open } = fixture(t);
  const album = open();
  const key = '2026-12-24';
  const start = Date.parse(key + 'T00:00:00+08:00');
  album.beginStock(key, start, () => 0.99);
  const add = (n: number) => album.save(image(n), { source: 'spontaneous', description: '新图' + n },
    start + n, { source: image(n), options: {}, stockDay: key });
  album.save(image(20), info, start);
  album.save(image(21), { source: 'member', description: '旧图' }, start);
  for (let i = 1; i <= 5; i++) add(i);
  const events: string[] = [];
  const group = 'fixture@g.us';
  const job = {
    review,
    album, group, key, names: ['小明'], current: () => true,
    compose: async (prompt: string) => {
      assert.match(prompt, /新图6/);
      assert.doesNotMatch(prompt, /新图7|旧图/);
      return JSON.stringify({ name: '乌帕值日啦', caption: '今天轮到谁呢？' });
    },
    prepare: async (name: string, id: string, stickers: string[]) => {
      assert.equal(stickers.length, 6);
      return { name, stickerPackId: id, stickers: [], trayIconFileName: '', preview: image(), archive: image() };
    },
    sender: () => ({
      async assertSendReady(to: string) { assert.equal(to, group); },
      async publishMainStickerPack(to: string, pack: { name: string }, id: string, line: string) {
        assert.notEqual(id, line);
        events.push(pack.name);
        return { messageId: id, providerAccepted: true };
      },
      async sendStickerCaption(to: string, text: string, id: string) {
        assert.equal(open().shareStatus(key), 'pack_sent');
        events.push(text);
        return { messageId: id, providerAccepted: true };
      },
    }),
  };
  assert.equal(await publishStickers(job), undefined);
  add(6);
  add(7);
  assert.equal(album.dailyCards('2026-12-23').length, 0);
  assert.equal(open('unrelated').dailyCards(key).length, 0);
  await assert.rejects(publishStickers({ ...job, review: async () => undefined }), /invalid_description/);
  assert.equal(album.shareStatus(key), undefined);
  await assert.rejects(publishStickers({ ...job, compose: async () => '{"name":"小明","caption":"你好"}' }), /invalid_publication/);
  assert.equal(album.shareStatus(key), undefined);
  await Promise.all([publishStickers(job), publishStickers({ ...job, album: open() })]);
  assert.equal(open().shareStatus(key), 'complete');
  await publishStickers({ ...job, album: open() });
  assert.deepEqual(events, ['乌帕值日啦', '今天轮到谁呢？']);
  const manual = { ...job, key: 'manual-order', sender: () => ({ ...job.sender(),
    publishMainStickerPack: async () => ({ messageId: 'wrong', providerAccepted: true }),
  }) };
  await assert.rejects(publishStickers(manual, album.dailyCards(key)), /missing_pack_receipt/);
  assert.equal(open().shareStatus(manual.key), 'sending');
  assert.equal(await publishStickers(manual, album.dailyCards(key)), undefined);
  assert.equal(events.length, 2);
});

test('manual pack keeps the approved title and checks it before claiming delivery', async t => {
  const { publishStickers } = await import('../src/sticker-publication.js');
  const { open } = fixture(t);
  const album = open();
  const key = 'manual-fixed';
  const sent: string[] = [];
  const job = {
    review,
    album, group: 'fixture@g.us', key, names: ['小明'], current: () => true,
    compose: async () => JSON.stringify({ name: '另一个标题', caption: '来收藏吧！' }),
    prepare: async (name: string, id: string) => ({
      name, stickerPackId: id, stickers: [], trayIconFileName: '', preview: image(), archive: image(),
    }),
    sender: () => ({
      async assertSendReady() {},
      async publishMainStickerPack(_to: string, pack: { name: string }, id: string) {
        sent.push(pack.name);
        return { messageId: id, providerAccepted: true };
      },
      async sendStickerCaption(_to: string, _text: string, id: string) {
        return { messageId: id, providerAccepted: true };
      },
    }),
  };
  const cards = [1, 2].map(n => ({ bytes: image(n), description: '光影' }));
  for (const invalid of [' ', '小明', 'https://example.org', '长'.repeat(21)]) {
    await assert.rejects(publishStickers(job, cards, invalid), /invalid_publication/);
  }
  const name = '光影「合」';
  await assert.rejects(publishStickers({ ...job, compose: async () => 'invalid' }, cards, name));
  assert.equal(album.shareStatus(key), undefined);
  assert.equal((await publishStickers(job, cards, name))?.name, name);
  assert.equal(await publishStickers(job, cards, name), undefined);
  assert.deepEqual(sent, [name]);
});

test('single main sticker checks readiness, preserves bytes and never retries an uncertain send', async t => {
  const { publishSingleSticker } = await import('../src/sticker-publication.js');
  const { validateStaticSticker } = await import('../src/animated-sticker.js');
  assert.throws(() => validateStaticSticker(Buffer.alloc(100001)), /invalid_sticker_size/);
  const { open } = fixture(t);
  const album = open();
  const group = 'fixture@g.us';
  const bytes = image(1);
  const unexpected = async (): Promise<never> => { throw Error('unexpected'); };
  let calls = 0;
  let active = true;
  const job = {
    album, group, key: 'single-test', current: () => active,
    sender: () => ({
      async assertSendReady(to: string) { assert.equal(to, group); },
      publishMainStickerPack: unexpected, sendStickerCaption: unexpected,
      async sendSticker(to: string, data: Buffer, { messageId }: { messageId: string }) {
        assert.equal(to, group);
        assert.deepEqual(data, bytes);
        return { messageId, providerAccepted: ++calls === 1 };
      },
    }),
  };
  const validate = async (data: Buffer) => { assert.deepEqual(data, bytes); };
  await assert.rejects(publishSingleSticker(job, bytes, unexpected), /unexpected/);
  assert.equal(await publishSingleSticker(job, bytes, async () => { active = false; }), undefined);
  assert.equal(album.shareStatus(job.key), undefined);
  active = true;
  const results = await Promise.all([job, { ...job, album: open() }].map(j => publishSingleSticker(j, bytes, validate)));
  assert.equal(results.filter(r => r?.providerAccepted).length, 1);
  assert.equal(album.shareStatus(job.key), 'complete');
  const failed = { ...job, key: 'single-unconfirmed' };
  await assert.rejects(publishSingleSticker(failed, bytes, validate), /missing_sticker_receipt/);
  assert.equal(await publishSingleSticker({ ...failed, album: open() }, bytes, validate), undefined);
  assert.equal(calls, 2);
});

async function review(_: string, data: object) {
  return { approved: (data as {rows:string[]}).rows.map(() => true) };
}

test('art review rejects ambiguous, missing or conflicting evidence and cannot invent a line', async () => {
  const { approvedArt } = await import('../src/sticker-jokes.js');
  const rows = ['电话亭在跳舞', '这段只留在这里'];
  for (const result of [undefined, {}, {approved:[true]}, {approved:[1,0]}, {approved:[true,true], text:'extra'}])
    assert.equal((await approvedArt(rows, async () => result)).size, 0);
  assert.equal((await approvedArt(rows, async () => { throw Error(); })).size, 0);
  const decide = async () => ({approved:[true,false]});
  assert.deepEqual([...await approvedArt(rows, decide)], [rows[0]]);
  assert.equal((await approvedArt(['相同','相同'], decide)).size, 0);
});
