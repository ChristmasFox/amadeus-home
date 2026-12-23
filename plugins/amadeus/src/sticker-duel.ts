// A round is driven only by an admitted human WhatsApp message. The same
// provider event can reach all linked accounts, including out of order.
type Account = 'secondary' | 'okabe' | 'mayuri';
type Round = { account: Account; number: number; expires: number };
const idle = 3 * 60_000;
const maxRounds = 12;

export class StickerDuel {
  private readonly games = new Map<string, Round>();
  private readonly turns = new Map<string, Round>();

  turn(group: string, id: string, now = Date.now()) {
    const round = this.turns.get(JSON.stringify([group, id]));
    if (round && round.expires > now) return round;
  }

  route(group: string, id: string, body: string, sticker: boolean, accounts: Account[], target?: Account, now = Date.now()) {
    if (!id || !accounts.length) return;
    const prior = this.turn(group, id, now);
    if (prior) return prior.account;
    const text = body.trim().replace(/[！!。～~？?]+$/u, '').trim();
    const start = /^(?:一起)?(?:来|开始|开一局)?斗图(?:吧|啦|啊|吗|不)?$/u.test(text);
    const game = this.games.get(group);
    const active = game && game.expires > now;
    const stop = /^(?:不斗了|不玩了|结束斗图|停止斗图|停战|收手吧|斗图结束)$/u.test(text);
    const themed = /^.{1,60}主题(?:的)?[，,、\s]*继续斗图(?:吧)?$/u.test(text);
    if (!start && (!active || (!stop && !sticker && !themed && !/^(?:继续斗图|再来一张|接招|换你了)$/u.test(text)))) return;
    const previous = active && !start ? accounts.indexOf(game.account) : -1;
    const account = target && accounts.includes(target) ? target : accounts[(previous + 1) % accounts.length]!;
    const number = stop ? 0 : previous < 0 ? 1 : game!.number + 1;
    const round = { account, number, expires: now + idle };
    if (!number || number >= maxRounds) this.games.delete(group);
    else this.games.set(group, round);
    for (const [key, item] of this.turns) if (item.expires <= now) this.turns.delete(key);
    this.turns.set(JSON.stringify([group, id]), round);
    if (this.turns.size > 512) this.turns.delete(this.turns.keys().next().value!);
    return account;
  }
}
