import { createInterface } from 'node:readline';

type Task = {
  hostCalls: number;
  deviceCalls: number;
  hostErrors: number;
  agentCompleted: boolean;
  tools: number;
  denied: number;
  pending: Set<string>;
  received: Set<string>;
  unknown: number;
  deliveryFailures: number;
  anyDeliverySucceeded: boolean;
};

const tasks = new Map<string, Task>();
let unlinked = 0;
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  let row;
  try { row = JSON.parse(line); } catch { throw new Error('Invalid trace JSON'); }
  if (row?.schema !== 'amadeus-performance-span/v1' || !/^[a-f0-9]{32}$/u.test(row.traceId)) {
    throw new Error('Invalid Lab span');
  }
  const { traceId, name, attributes: attrs, status } = row;
  if (attrs?.traceCorrelation === 'untraced') { unlinked++; continue; }
  const task = tasks.get(traceId) ?? {
    hostCalls: 0, deviceCalls: 0, hostErrors: 0, agentCompleted: false, tools: 0, denied: 0,
    pending: new Set<string>(), received: new Set<string>(), unknown: 0, deliveryFailures: 0, anyDeliverySucceeded: false,
  };
  tasks.set(traceId, task);
  if (name === 'model.wait') {
    task.hostCalls++;
    if (status === 'error') task.hostErrors++;
  }
  if (name === 'device.model') task.deviceCalls++;
  if (name === 'agent.total') task.agentCompleted = status === 'ok';
  if (name === 'tool.execution') {
    task.tools++;
    if (attrs.status === 'forbidden') task.denied++;
    if (attrs.status === 'in_progress' && !task.received.has(attrs.toolExecutionId)) task.pending.add(attrs.toolExecutionId);
    if (attrs.status === 'unknown') task.unknown++;
  }
  if (name === 'device.receipt') {
    task.received.add(attrs.toolExecutionId);
    task.pending.delete(attrs.toolExecutionId);
    if (attrs.status?.split('.')[0] === 'unknown') task.unknown++;
  }
  if (name === 'device.delivery' || name === 'delivery.transport_send' || name === 'delivery.send_result') {
    if (status === 'error') task.deliveryFailures++;
    else if (status === 'ok') task.anyDeliverySucceeded = true;
  }
}
console.log(JSON.stringify({ unlinked, tasks: Array.from(tasks, ([traceId, {received, ...task}]) => ({
  traceId, ...task, observedCalls: task.hostCalls + task.deviceCalls, pending: task.pending.size,
  noToolObserved: task.agentCompleted && task.hostCalls > 0 && !task.tools,
})) }, null, 2));
