export type Person = {
  accountId: string;
  teamId: number;
  name: string;
  health: number;
  isDBNO?: boolean;
  location?: { x: number; y: number };
};
export type Event = {
  _T: string;
  _D: string;
  characters?: { character: Person }[];
  gameResultOnFinished?: { results: { accountId: string; rank: number; teamId?: number }[] };
  victimGameResult?: { accountId: string; teamId: number; rank: number };
  attacker?: Person;
  victim?: Person;
  killer?: Person;
  reviver?: Person;
  character?: Person;
  attackId?: number;
  dBNOId?: number;
  damage: number;
  damageTypeCategory?: string;
  damageCauserName?: string;
  killerDamageInfo?: { damageCauserName?: string; damageTypeCategory?: string };
  weapon?: { itemId: string };
  phase: number;
  common?: { isGame: number };
  playersInWhiteCircle?: string[];
};
const weapons = new Map<string, string>();
for (const [kind, names] of Object.entries({
  AR: 'AUG BerylM762 ACE32 HK416 AK47 FamasG2 Groza K2 SCAR-L QBZ95 M16A4 Mk47Mutant G36C',
  SR: 'M24 Kar98k AWM MosinNagant L6 LynxAMR Winchester',
  DMR: 'SKS Mini14 Mk12 FNFal Mk14 VSS Dragunov QBU88 SLR',
  rocket: 'PanzerFaust100M PanzerFaust100M_Projectile',
}))
  for (const name of names.split(' ')) weapons.set(name.toLowerCase(), kind);
export function weapon(id = '') {
  return weapons.get(id.replace(/^(Item_Weapon_|Weap)|_C$/gu, '').toLowerCase()) ?? 'other';
}
export function side() {
  return {
    kills: 0,
    AR: 0,
    SR: 0,
    DMR: 0,
    rocket: 0,
    shots: 0,
    hits: 0,
    fights: 0,
    first: 0,
    started1: 0, started2: 0, started3: 0, started4: 0,
    downFirst: 0, downLoss: 0, rescued: 0, rescuedLoss: 0, afterRescueLoss: 0,
    knockFirst: 0, knockLoss: 0,
    outside3: 0, outside4: 0, outside5: 0,
    survived3: 0, survived4: 0, survived5: 0,
    outsideFightDeaths: 0, outsideGunDeaths: 0,
    mutual: 0,
    mutualIntact: 0,
    intact: 0,
    outside: 0,
    survived: 0,
    inside: 0,
  };
}
function individual() {
  return {
    knocks: 0,
    converted: 0,
    revived: 0,
    otherCredit: 0,
    opening: 0,
    down: 0,
    rockets: 0,
    close: 0,
    far: 0,
    isolated: 0,
    sampled: 0,
  };
}
export type Analysis = {
  rankTeamRef?: string;
  view?: 'events' | 'positions' | 'encounters' | 'opponents' | 'compute';
  phase?: number;
  weapon?: string;
  minDistance?: number;
  maxDistance?: number;
};
export function distance(a: Person, b: Person) {
  if (a.location && b.location) return Math.hypot(a.location.x - b.location.x, a.location.y - b.location.y) / 100;
}
export function battle(events: Event[], tracked: string[], filter: Analysis = {}) {
  const start = events.find((e) => e._T === 'LogMatchStart');
  const roster = start?.characters?.map((c) => c.character) ?? [];
  const team = roster.find((c) => tracked.includes(c.accountId))?.teamId;
  const squad = roster.filter((c) => c.teamId === team).map((c) => c.accountId);
  const results = events.find((e) => e._T === 'LogMatchEnd')?.gameResultOnFinished?.results;
  const winners = results?.filter((r) => r.rank === 1)
    .map((r) => r.accountId);
  if (!start || !winners?.length || team === undefined || !tracked.length || !tracked.every((id) => squad.includes(id)))
    return;
  // MatchEnd can contain only the winners. Early deaths can have rank zero.
  const placements = new Map<number, number>();
  for (const { victimGameResult: result } of events) {
    if (result && Number.isInteger(result.rank) && result.rank > 0) placements.set(result.teamId, result.rank);
  }
  for (const result of results ?? []) {
    if (result.teamId !== undefined && result.rank > 0) placements.set(result.teamId, result.rank);
  }
  const players = new Map(tracked.map((id) => [id, individual()]));
  const us = side(),
    champion = side();
  const groups: [string[], typeof us][] = [
    [squad, us],
    [winners, champion],
  ];
  for (const [ids, s] of groups) {
    const size = roster.filter(p => ids.includes(p.accountId)).length;
    if (size === ids.length && (size === 1 || size === 2 || size === 3 || size === 4)) s[`started${size}`]++;
  }
  const knocks: { t: number; attacker: Person; victim: Person; id?: number }[] = [];
  const rescues = new Map<string, number>();
  const gunDeaths = new Set<string>();
  const windows = new Map([[us, [] as [number, number][]], [champion, [] as [number, number][]]]);
  const positions = new Map<string, { t: number; person: Person }>();
  const circles = new Map<number, { t: number; white: Set<string>; alive: string[] }>();
  const deaths = new Map<string, number[]>();
  const pending = new Map<string, { id: number; attacker: string }>();
  const attacks = new Set<string>();
  const fights = new Map<string, { enemyTeam: number; team: typeof us; ids: string[]; hits: [number, boolean][] }>();
  const opponents = new Map<number, { kills: number; damageToUs: number; damageFromUs: number; champion: boolean }>();
  const since = Date.parse(start._D);
  let phase = 0,
    opened = false,
    down = false;
  for (const e of events) {
    const t = (Date.parse(e._D) - since) / 1000;
    if (!(t >= 0)) continue;
    const a = e.attacker,
      v = e.victim,
      k = e.killer,
      c = e.character;
    if (e._T === 'LogPlayerPosition' && c) {
      if (c.health > 0) positions.set(c.accountId, { t, person: c });
      else positions.delete(c.accountId);
    }
    if (e._T === 'LogPhaseChange' && e.common?.isGame === e.phase && e.playersInWhiteCircle) {
      phase = e.phase;
      circles.set(phase, {
        t,
        white: new Set(e.playersInWhiteCircle),
        alive: [...positions].filter(([, p]) => t - p.t <= 12).map(([id]) => id),
      });
    }
    const eligible = filter.phase === undefined || phase === filter.phase;
    const selects = (kind: string, d?: number) =>
      eligible &&
      (!filter.weapon || filter.weapon === kind) &&
      (filter.minDistance === undefined || (d !== undefined && d >= filter.minDistance)) &&
      (filter.maxDistance === undefined || (d !== undefined && d < filter.maxDistance));
    const key = a?.accountId + '/' + e.attackId;
    if (e._T === 'LogPlayerAttack' && a && e.attackId != null && weapon(e.weapon?.itemId) === 'AR' && eligible) {
      for (const [ids, s] of groups)
        if (ids.includes(a.accountId)) {
          s.shots++;
          attacks.add(key);
        }
    }
    if (!v) continue;
    const target = v.accountId;
    if (e._T === 'LogPlayerRevive' || e._T === 'LogPlayerKillV2') {
      if (e._T === 'LogPlayerRevive' && e.dBNOId != null) rescues.set(target + '/' + e.dBNOId, t);
      if (e._T === 'LogPlayerKillV2' && e.killerDamageInfo?.damageTypeCategory === 'Damage_Gun')
        gunDeaths.add(target + '/' + t);
      const prior = pending.get(target);
      if (prior) {
        const p = players.get(prior.attacker)!;
        if (e._T === 'LogPlayerRevive') p.revived++;
        else if (prior.id === e.dBNOId && k) {
          if (k.accountId === prior.attacker) p.converted++;
          else p.otherCredit++;
        }
        pending.delete(target);
      }
      if (e._T === 'LogPlayerKillV2') {
        deaths.set(target, [...(deaths.get(target) ?? []), t]);
        if (k && k.teamId !== v.teamId) {
          const kind = weapon(e.killerDamageInfo?.damageCauserName);
          if (selects(kind, distance(k, v)))
            for (const [ids, s] of groups)
              if (ids.includes(k.accountId)) {
                s.kills++;
                if (kind === 'AR' || kind === 'SR' || kind === 'DMR' || kind === 'rocket') s[kind]++;
              }
        }
      }
    }
    if (!a?.accountId || !v.accountId || a.teamId == null || v.teamId == null || a.teamId === v.teamId) continue;
    const d = distance(a, v),
      kind = weapon(e.damageCauserName);
    if (!selects(kind, d)) continue;
    if (e._T === 'LogPlayerMakeGroggy') {
      knocks.push({ t, attacker: a, victim: v, id: e.dBNOId });
      const p = players.get(a.accountId),
        victim = players.get(target);
      if (p) {
        p.knocks++;
        if (kind === 'rocket') p.rockets++;
        if (d !== undefined && d < 50) p.close++;
        if (d !== undefined && d >= 100) p.far++;
        if (!opened) p.opening++;
        opened = true;
        if (e.dBNOId != null) pending.set(target, { id: e.dBNOId, attacker: a.accountId });
      }
      if (victim) {
        if (!down) victim.down++;
        down = true;
        const mates = squad
          .filter((id) => id !== target)
          .flatMap((id) => {
            const pos = positions.get(id);
            return pos && t - pos.t <= 12 && !pos.person.isDBNO && !(deaths.get(id) ?? []).some((time) => time >= pos.t)
              ? (distance(v, pos.person) ?? [])
              : [];
          });
        if (mates.length) {
          victim.sampled++;
          if (Math.min(...mates) > 100) victim.isolated++;
        }
      }
    }
    if (e._T !== 'LogPlayerTakeDamage' || !(e.damage > 0) || v.isDBNO) continue;
    if (kind === 'AR' && attacks.delete(key)) for (const [ids, s] of groups) if (ids.includes(a.accountId)) s.hits++;
    if (e.damageTypeCategory !== 'Damage_Gun') continue;
    for (const [ids, s] of groups) {
      const dealt = ids.includes(a.accountId);
      if (!dealt && !ids.includes(target)) continue;
      const enemy = dealt ? v : a;
      if (s === us) {
        const row = opponents.get(enemy.teamId) ?? {
          kills: 0,
          damageToUs: 0,
          damageFromUs: 0,
          champion: winners.includes(enemy.accountId),
        };
        row[dealt ? 'damageFromUs' : 'damageToUs'] += e.damage;
        opponents.set(enemy.teamId, row);
      }
      const id = String(s === us) + '/' + enemy.teamId;
      const fight = fights.get(id) ?? { enemyTeam: enemy.teamId, team: s, ids, hits: [] as [number, boolean][] };
      fight.hits.push([t, dealt]);
      fights.set(id, fight);
    }
  }
  for (const { enemyTeam, team: s, ids, hits } of fights.values()) {
    for (let i = 0; i < hits.length;) {
      const first = hits[i][0],
        dealt = hits[i][1];
      let mutual = false;
      while (++i < hits.length && hits[i][0] - hits[i - 1][0] <= 30) if (hits[i][1] !== dealt) mutual = true;
      s.fights++;
      if (dealt) s.first++;
      const end = hits[i - 1][0] + 30;
      const losses = ids.flatMap(id => deaths.get(id) ?? []).filter(t => t >= first && t <= end);
      if (mutual) {
        s.mutual++;
        windows.get(s)!.push([first, end]);
        const opening = knocks.find(k => k.t >= first && k.t <= end && (
          (ids.includes(k.victim.accountId) && k.attacker.teamId === enemyTeam) ||
          (ids.includes(k.attacker.accountId) && k.victim.teamId === enemyTeam)
        ));
        if (opening && ids.includes(opening.victim.accountId)) {
          s.downFirst++;
          if (losses.length) s.downLoss++;
          const rescue = rescues.get(opening.victim.accountId + '/' + opening.id);
          if (rescue !== undefined && rescue >= opening.t && rescue <= opening.t + 90) {
            s.rescued++;
            if (losses.length) s.rescuedLoss++;
            if (losses.some(t => t > rescue)) s.afterRescueLoss++;
          }
        } else if (opening) {
          s.knockFirst++;
          if (losses.length) s.knockLoss++;
        }
      }
      if (!losses.length) {
        s.intact++;
        if (mutual) s.mutualIntact++;
      }
    }
  }
  for (const [n, circle] of circles) {
    const next = circles.get(n + 1);
    if (!next || (n !== 3 && n !== 4 && n !== 5) || (filter.phase !== undefined && filter.phase !== n)) continue;
    for (const [ids, s] of groups)
      for (const id of ids) {
        const dead = deaths.get(id) ?? [];
        if (!circle.alive.includes(id) || dead.some((t) => t <= circle.t && circle.t - t <= 12)) continue;
        if (circle.white.has(id)) s.inside++;
        else {
          s.outside++;
          s[`outside${n}`]++;
          const death = dead.find(t => t > circle.t && t <= next.t);
          if (death === undefined) {
            s.survived++;
            s[`survived${n}`]++;
          } else {
            // Multiple opponents can share a death window. Count each person-phase only once.
            if (windows.get(s)!.some(([from, to]) => from <= death && death <= to)) s.outsideFightDeaths++;
            if (gunDeaths.has(id + '/' + death)) s.outsideGunDeaths++;
          }
        }
      }
  }
  for (const e of events)
    if (e._T === 'LogPlayerKillV2' && e.killer && e.victim && e.killer.teamId !== e.victim.teamId) {
      const row = opponents.get(e.killer.teamId);
      if (row) row.kills++;
    }
  return {
    players,
    us,
    champion,
    team,
    roster,
    placements,
    opponents: [...opponents].map(([teamId, r]) => ({
      teamId,
      ...r,
      damageToUs: Math.round(r.damageToUs),
      damageFromUs: Math.round(r.damageFromUs),
    })),
  };
}
export type Battle = NonNullable<ReturnType<typeof battle>>;
export function add<T extends Record<string, number>>(total: T, row: T) {
  for (const k of Object.keys(row) as (keyof T)[]) (total[k] as number) += row[k];
}
