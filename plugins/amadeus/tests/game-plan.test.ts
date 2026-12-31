import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atoms, command, executeSteps, observeGame, reviewed, sequence, validSequence, type Atom } from '../src/capabilities/ibm5100/game-plan.js';

const game = { name: 'Orbit', appId: 123, state: 'installed' };
const immediate = async () => {};
const context = () => ({ signal: new AbortController().signal, active: () => true, wait: immediate,
  read: async () => game, run: async () => assert.fail('unexpected command') });

test('all atomic choices survive function transports which select the first anyOf alternative', () => {
  assert.deepEqual(sequence.items.enum, atoms);
  assert.deepEqual(command.properties.next.items.enum, atoms);
  assert.deepEqual(command.properties.action.enum, [...atoms, 'status','shutdown','library','watch_update','boost_status','resume']);
  for (const op of atoms) assert.equal(validSequence([op]), true);
  for (const order of [['wake','update','boost_start','launch'], ['update','boost_open'], ['close','boost_pause'],
    ['boost_pause','boost_exit'], ['close','boost_pause','boost_exit']]) assert.equal(validSequence(order), true);
  for (const order of [[], ['shell'], ['launch','launch'], ['wake','close'], ['boost_start','wake'],
    ['launch','boost_pause'], ['close','update'], ['boost_start','boost_open'], ['boost_exit','boost_pause'],
    ['close','boost_start'], ['boost_pause','shutdown'], ['shutdown','wake'], ['boost_open','update']]) {
    assert.equal(validSequence(order), false, order.join(','));
  }
});

test('an independent review must match every step and can never add a device, skip a step or reorder it', () => {
  const order = ['wake','boost_start','launch'];
  assert.equal(reviewed({action:'wake',next:['boost_start','launch']}, order), true);
  for (const value of [undefined, {}, {action:'wake'}, {action:'wake',next:['launch']},
    {action:'wake',next:['launch','boost_start']}, {action:'wake',next:['boost_start','launch'],personId:'other'}]) {
    assert.equal(reviewed(value, order), false);
  }
});

test('exit needs consecutive stopped observations after a single request, including races with an absent window', async () => {
  for (const acknowledgement of ['close_requested','not_running']) {
    const samples = ['running','installed','running','installed','installed'];
    const order: string[] = [];
    const steps: Record<string, string> = {};
    const result = await executeSteps(['close','boost_pause','boost_exit'], {...game,state:'running'}, {
      ...context(),
      read: async id => { assert.equal(id,123); order.push('read'); return {state:samples.shift()!}; },
      run: async (action,id) => {
        assert.equal(id, 123);
        order.push(action);
        return action === 'close' ? acknowledgement : action === 'boost_pause' ? 'already_paused' : 'booster_exited';
      },
    }, steps);
    assert.equal(result, 'booster_exited');
    assert.deepEqual(order, ['close','read','read','read','read','read','boost_pause','boost_exit']);
    assert.deepEqual(steps, {close:'closed',boost_pause:'already_paused',boost_exit:'booster_exited'});
  }
});

test('missing inventory, an open game, loss of permission or a wrong receipt cannot advance to billing control', async () => {
  for (const state of ['missing','running','unknown','throw','revoke','wrong']) {
    let samples = 0;
    let active = true;
    const ops: string[] = [];
    const status = await executeSteps(['close','boost_pause','boost_exit'], game, {
      ...context(), active: () => active, run: async op => { ops.push(op); return state === 'wrong' ? 'running' : 'close_requested'; },
      read: async () => {
        ++samples;
        if (state === 'throw') throw new Error('disconnected');
        if (state === 'missing') return;
        if (state === 'revoke') { active = false; return game; }
        return { state };
      },
    });
    assert.equal(status, state === 'wrong' ? 'unconfirmed' : 'close_requested');
    assert.deepEqual(ops, ['close']);
    assert.ok(samples <= 10);
  }
  const aborted = AbortSignal.abort();
  assert.equal(await observeGame(123, true, { ...context(), signal: aborted }), 'close_requested');
});

test('Steam readiness is a mandatory gate even if the model never names Steam', async () => {
  for (const steam of ['steam_login','steam_starting','locked','upgrade_required','ready','revoked']) {
    const calls: string[] = [];
    let active = true;
    const result = await executeSteps(['wake','boost_start','launch'], game, {
      ...context(), active: () => active,
      steam: async () => { calls.push('steam'); if (steam === 'revoked') active = false; return steam; },
      run: async op => { calls.push(op); return op === 'boost_start' ? 'accelerated' : 'launch_requested'; },
      read: async () => ({state:'running'}),
    });
    assert.deepEqual(calls, steam === 'ready' ? ['steam','boost_start','launch'] : ['steam']);
    assert.equal(result, steam === 'ready' ? 'running' : steam === 'revoked' ? 'forbidden' : steam);
  }
});

test('current-client pause and exit are independent, idempotent and never treated as game actions', async () => {
  for (const pause of ['paused','already_paused','pause_required','game_running','other_game','client_not_running','unconfirmed']) {
    const actions: Atom[] = [];
    const result = await executeSteps(['boost_pause','boost_exit'], undefined, {
      ...context(), run: async (op,id) => {
        assert.equal(id,0);
        actions.push(op);
        return op === 'boost_pause' ? pause : 'paused_exit_unconfirmed';
      },
    });
    const proceed = pause === 'paused' || pause === 'already_paused';
    assert.deepEqual(actions, proceed ? ['boost_pause','boost_exit'] : ['boost_pause']);
    assert.equal(result, proceed ? 'paused_exit_unconfirmed' : pause);
  }
  assert.equal(await executeSteps(['boost_start'], undefined, context()), 'ambiguous');
  assert.equal(await executeSteps(['close','launch'], game, context()), 'forbidden');
});

test('cold update waits for Steam before touching downloads and confirms readiness again before charging', async () => {
  for (const initial of ['steam_login','ready']) {
    const calls: string[] = [];
    const status = await executeSteps(['wake','update','boost_start','launch'], {...game,state:'update_required'},{
      ...context(), steam: async () => { calls.push('steam'); return initial; },
      run: async op => {
        calls.push(op);
        return op === 'update' ? 'update_requested' : op === 'boost_start' ? 'accelerated' : 'running';
      },
    });
    assert.equal(status,initial === 'ready' ? 'running' : 'steam_login');
    assert.deepEqual(calls,initial === 'ready' ? ['steam','update','steam','boost_start','launch'] : ['steam']);
  }
});
