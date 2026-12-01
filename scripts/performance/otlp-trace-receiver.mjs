import { createServer } from 'node:http';
import { once } from 'node:events';

const SAFE_ATTRIBUTE_KEYS = new Set([
  'openclaw.api', 'openclaw.channel', 'openclaw.context.tokens', 'openclaw.delivery.kind',
  'openclaw.errorCategory', 'openclaw.harness.plugin', 'openclaw.history.size',
  'openclaw.model', 'openclaw.outcome', 'openclaw.prompt.size', 'openclaw.provider',
  'openclaw.tool.source', 'openclaw.toolName', 'gen_ai.operation.name', 'gen_ai.request.model',
  'gen_ai.system', 'gen_ai.tool.name',
]);

function readVarint(buffer, cursor) {
  let value = 0n;
  let shift = 0n;
  for (let count = 0; count < 10; count += 1) {
    if (cursor.offset >= buffer.length) throw new Error('otlp_protobuf_truncated');
    const byte = buffer[cursor.offset++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return value;
    shift += 7n;
  }
  throw new Error('otlp_protobuf_varint_invalid');
}

function fields(buffer, visit) {
  const cursor = { offset: 0 };
  while (cursor.offset < buffer.length) {
    const tag = Number(readVarint(buffer, cursor));
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 0) throw new Error('otlp_protobuf_field_invalid');
    if (wire === 0) {
      visit(field, wire, readVarint(buffer, cursor));
    } else if (wire === 1) {
      if (cursor.offset + 8 > buffer.length) throw new Error('otlp_protobuf_truncated');
      const value = buffer.subarray(cursor.offset, cursor.offset + 8);
      cursor.offset += 8;
      visit(field, wire, value);
    } else if (wire === 2) {
      const size = Number(readVarint(buffer, cursor));
      if (!Number.isSafeInteger(size) || size < 0 || cursor.offset + size > buffer.length) {
        throw new Error('otlp_protobuf_length_invalid');
      }
      const value = buffer.subarray(cursor.offset, cursor.offset + size);
      cursor.offset += size;
      visit(field, wire, value);
    } else if (wire === 5) {
      if (cursor.offset + 4 > buffer.length) throw new Error('otlp_protobuf_truncated');
      const value = buffer.subarray(cursor.offset, cursor.offset + 4);
      cursor.offset += 4;
      visit(field, wire, value);
    } else {
      throw new Error('otlp_protobuf_wire_type_invalid');
    }
  }
}

function anyValue(buffer) {
  let value;
  fields(buffer, (field, wire, raw) => {
    if (field === 1 && wire === 2) value = raw.toString('utf8');
    else if (field === 2 && wire === 0) value = raw !== 0n;
    else if (field === 3 && wire === 0) value = Number(BigInt.asIntN(64, raw));
    else if (field === 4 && wire === 1) value = raw.readDoubleLE(0);
  });
  return value;
}

function keyValue(buffer) {
  let key;
  let value;
  fields(buffer, (field, wire, raw) => {
    if (field === 1 && wire === 2) key = raw.toString('utf8');
    else if (field === 2 && wire === 2) value = anyValue(raw);
  });
  if (typeof key !== 'string' || !SAFE_ATTRIBUTE_KEYS.has(key)
    || !['string', 'number', 'boolean'].includes(typeof value)) return undefined;
  if (typeof value === 'string' && (value.length > 160 || /[\r\n\0]/u.test(value))) return undefined;
  if (typeof value === 'number' && !Number.isFinite(value)) return undefined;
  return [key, value];
}

function decodeSpan(buffer) {
  let traceId;
  let spanId;
  let parentSpanId;
  let name;
  let startNs;
  let endNs;
  let statusCode;
  const attributes = {};
  fields(buffer, (field, wire, raw) => {
    if (field === 1 && wire === 2) traceId = raw.toString('hex');
    else if (field === 2 && wire === 2) spanId = raw.toString('hex');
    else if (field === 4 && wire === 2) parentSpanId = raw.toString('hex');
    else if (field === 5 && wire === 2) name = raw.toString('utf8');
    else if (field === 7 && wire === 1) startNs = raw.readBigUInt64LE(0);
    else if (field === 8 && wire === 1) endNs = raw.readBigUInt64LE(0);
    else if (field === 9 && wire === 2) {
      const entry = keyValue(raw);
      if (entry) attributes[entry[0]] = entry[1];
    } else if (field === 15 && wire === 2) {
      fields(raw, (statusField, statusWire, value) => {
        if (statusField === 2 && statusWire === 0) statusCode = Number(value);
      });
    }
  });
  if (!name || !/^[A-Za-z0-9_. -]{1,120}$/u.test(name)
    || !traceId || traceId.length !== 32 || !spanId || spanId.length !== 16
    || startNs === undefined || endNs === undefined || endNs < startNs) return undefined;
  return {
    traceId,
    spanId,
    ...(parentSpanId?.length === 16 ? { parentSpanId } : {}),
    name,
    durationMs: Number(endNs - startNs) / 1e6,
    status: statusCode === 2 ? 'error' : 'ok',
    attributes,
  };
}

function decodeTraceRequest(buffer) {
  const spans = [];
  const decodeScopeSpans = scopeBuffer => {
    fields(scopeBuffer, (field, wire, raw) => {
      if (field === 2 && wire === 2) {
        const span = decodeSpan(raw);
        if (span) spans.push(span);
      }
    });
  };
  const decodeResourceSpans = resourceBuffer => {
    fields(resourceBuffer, (field, wire, raw) => {
      if (field === 2 && wire === 2) decodeScopeSpans(raw);
    });
  };
  fields(buffer, (field, wire, raw) => {
    if (field === 1 && wire === 2) decodeResourceSpans(raw);
  });
  return spans;
}

export async function startOtlpTraceReceiver() {
  const spans = [];
  let requestCount = 0;
  let rejectedRequestCount = 0;
  const server = createServer((request, response) => {
    const remote = request.socket.remoteAddress ?? '';
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!loopback || request.method !== 'POST' || request.url !== '/v1/traces') {
      rejectedRequestCount += 1;
      request.resume();
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) request.destroy();
      else chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        const decoded = decodeTraceRequest(Buffer.concat(chunks, size));
        spans.push(...decoded);
        requestCount += 1;
        response.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
      } catch {
        rejectedRequestCount += 1;
        response.writeHead(400).end();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    snapshot() {
      return { spans: [...spans], requestCount, rejectedRequestCount };
    },
    close() {
      return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
