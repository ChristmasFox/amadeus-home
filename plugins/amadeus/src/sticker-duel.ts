// A round is driven only by an admitted human WhatsApp message. The same
// provider event can reach all linked accounts, including out of order.
type Account = 'secondary' | 'okabe' | 'mayuri';
type Round = {
  account: Account; number: number; expires: number;
  sticker: boolean; match: { stopped: boolean };
};
const idle = 3 * 60_000;
const maxRounds = 12;

export class StickerDuel {
  private readonly games = new Map<string, Round>();
  private readonly turns = new Map<string, Round>();

  active(group: string, now = Date.now()) {
    return (this.games.get(group)?.expires ?? 0) > now;
  }

  turn(group: string, id: string, now = Date.now()) {
    const round = this.turns.get(JSON.stringify([group, id]));
    if (round && round.expires > now) return round;
  }

  route(group: string, id: string, decision: string | undefined, sticker: boolean, accounts: Account[], target?: Account, now = Date.now()) {
    if (!id || !accounts.length) return;
    const prior = this.turn(group, id, now);
    if (prior) return prior.account;
    const start = decision === 'start';
    const game = this.games.get(group);
    const active = game && game.expires > now;
    const stop = decision === 'stop';
    if (!start && (!active || (!stop && !sticker && decision !== 'continue'))) return;
    const previous = active && !start ? accounts.indexOf(game.account) : -1;
    const account = target && accounts.includes(target) ? target : accounts[(previous + 1) % accounts.length]!;
    const number = stop ? 0 : previous < 0 ? 1 : game!.number + 1;
    if (game && (start || stop)) game.match.stopped = true;
    const round = {
      account, number, expires: now + idle,
      sticker: sticker && !decision,
      match: active && !start ? game.match : { stopped: false },
    };
    if (!number || number >= maxRounds) this.games.delete(group);
    else this.games.set(group, round);
    for (const [key, item] of this.turns) if (item.expires <= now) this.turns.delete(key);
    this.turns.set(JSON.stringify([group, id]), round);
    if (this.turns.size > 512) this.turns.delete(this.turns.keys().next().value!);
    return account;
  }
}
