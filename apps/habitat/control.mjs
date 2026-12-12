import { serviceCall, validateAction } from './devices.mjs';

function stateFields(read) {
  const { state, source, observedAt, lastUpdatedAt } = read;
  return { state, source, observedAt, lastUpdatedAt };
}

export function habitatControl({ devices, ha, journal, settleMs = 350 }) {
  const active = new Map();
  let queued = 0;

  async function settledState(device) {
    if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
    return ha.state(device);
  }

  async function execute(device, base, value, { deadline, signal }) {
    const operation = serviceCall(device, base.action, value);
    const fingerprint = JSON.stringify([base.device, base.action, value]);
    const claim = journal.claim(base.requestId, fingerprint);
    if (claim.kind === 'completed') return claim.response;
    if (claim.kind === 'conflict') return { ...base, status: 'rejected', reason: 'request_id_conflict' };
    if (claim.kind === 'full') return { ...base, status: 'rejected', reason: 'journal_full' };

    const prior = operation.expected ? await ha.state(device) : undefined;
    if (prior?.status === 'available' && operation.expected(prior.state)) {
      return journal.finish(base.requestId, { ...base, ...stateFields(prior), status: 'confirmed' });
    }
    // A previous process may have sent the HA call before recording its result.
    // Reconcile by readback only, including for commands without readback.
    if (claim.kind === 'pending') {
      return journal.finish(base.requestId, {
        ...base, ...stateFields(prior ?? base), status: 'unknown', reason: 'interrupted_command',
      });
    }
    if (signal?.aborted || Date.now() >= deadline) {
      return journal.finish(base.requestId, { ...base, status: 'rejected', reason: 'request_expired' });
    }
    if (base.action === 'set_preset_mode' && value !== 'none' && prior?.state?.presetMode !== 'none') {
      if (prior?.status !== 'available') {
        return journal.finish(base.requestId, { ...base, status: 'unknown', reason: 'preset_state_unavailable' });
      }
      // Midea represents these presets with independent flags. Enabling a
      // different flag leaves the old preset visible until it is cleared.
      const clear = serviceCall(device, base.action, 'none');
      const clearResponse = await ha.command(clear);
      if (clearResponse === 'rejected') {
        return journal.finish(base.requestId, { ...base, status: 'rejected', reason: 'ha_rejected' });
      }
      const cleared = await settledState(device);
      if (cleared.status !== 'available' || !clear.expected(cleared.state) || signal?.aborted || Date.now() >= deadline) {
        return journal.finish(base.requestId, {
          ...base, ...stateFields(cleared), status: clearResponse, reason: 'preset_transition_incomplete',
        });
      }
    }
    const response = await ha.command(operation);
    if (response === 'rejected') {
      return journal.finish(base.requestId, { ...base, status: 'rejected', reason: 'ha_rejected' });
    }
    if (!operation.expected) {
      return journal.finish(base.requestId, { ...base, status: response, reason: 'no_readback' });
    }

    let after = await settledState(device);
    if (device.playbackEntity && ['play', 'pause'].includes(base.action)) {
      // The cloud action can complete before the local transport updates.
      while (!signal?.aborted && Date.now() < deadline
        && (after.status !== 'available' || !operation.expected(after.state))) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(300, Math.max(0, deadline - Date.now()))));
        if (signal?.aborted || Date.now() >= deadline) break;
        after = await ha.state(device);
      }
    }
    if (after.status === 'available' && operation.expected(after.state)) {
      return journal.finish(base.requestId, { ...base, ...stateFields(after), status: 'confirmed' });
    }
    return journal.finish(base.requestId, {
      ...base, ...stateFields(after), status: response, reason: 'target_not_confirmed',
    });
  }

  return {
    devices() {
      return [...devices.values()].map(({ device, actions }) => ({ device, actions: [...actions.keys()] }));
    },
    status(device) {
      const mapped = devices.get(device);
      return mapped
        ? ha.state(mapped, true).then((result) => ({ device, ...result }))
        : Promise.resolve({ device, status: 'rejected', reason: 'unknown_device' });
    },
    async command({ device, action, value, requestId }, { signal, deadline = Date.now() + 4500 } = {}) {
      const mapped = devices.get(device);
      const base = { device, action, requestId, source: mapped?.source };
      const problem = mapped ? validateAction(mapped, action, value) : 'unknown_device';
      if (problem) return { ...base, status: 'rejected', reason: problem };
      if (queued >= 32) return { ...base, status: 'rejected', reason: 'busy' };

      // Only one unfinished write per mapped device. Requests for different
      // devices can make progress while a slow HA or cloud call settles.
      const prior = active.get(device) ?? Promise.resolve();
      const result = prior.then(() => execute(mapped, base, value, { deadline, signal }));
      const settled = result.catch(() => {});
      queued += 1;
      active.set(device, settled);
      try {
        return await result;
      } finally {
        queued -= 1;
        if (active.get(device) === settled) active.delete(device);
      }
    },
  };
}
