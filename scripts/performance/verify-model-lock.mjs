#!/usr/bin/env node
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyModelLockEvidence } from '../../packages/performance/dist/src/model-lock.js';

const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const inputPath = process.argv[2];
if (!inputPath || !isAbsolute(inputPath)) {
  process.stderr.write('usage: node scripts/performance/verify-model-lock.mjs /absolute/private/model-audit.jsonl\n');
  process.exit(2);
}

const requestedPath = resolve(inputPath);
let actualPath;
try {
  actualPath = resolve(realpathSync(dirname(requestedPath)), basename(requestedPath));
} catch {
  process.stderr.write('model_lock_evidence_unreadable\n');
  process.exit(2);
}
const relativePath = relative(repositoryRoot, actualPath);
if (relativePath === '' || (relativePath !== '..' && !relativePath.startsWith('..' + sep) && !isAbsolute(relativePath))) {
  process.stderr.write('model_lock_evidence_must_be_outside_repository\n');
  process.exit(2);
}

let records;
try {
  const stat = lstatSync(actualPath);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error('model_lock_evidence_permissions_invalid');
  }
  records = readFileSync(actualPath, 'utf8').split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'model_lock_evidence_unreadable') + '\n');
  process.exit(2);
}

const shapeErrors = [];
for (const record of records) {
  if (!record || typeof record !== 'object' || Array.isArray(record)
    || record.schema !== 'amadeus-model-lock-evidence/v1'
    || !['model_request', 'model_response'].includes(record.event)
    || !['outbound_request', 'upstream_response'].includes(record.source)
    || typeof record.requestId !== 'string'
    || typeof record.modelId !== 'string'
    || !(typeof record.reasoningLevel === 'string' || record.reasoningLevel === null)
    || !['primary', 'embedding', 'reranker', 'summary', 'compaction', 'other'].includes(record.callKind)
    || typeof record.fallback !== 'boolean') {
    shapeErrors.push('evidence_record_invalid');
  }
}
if (shapeErrors.length) {
  process.stdout.write(JSON.stringify({
    schema: 'amadeus-model-lock-result/v1',
    valid: false,
    evidenceCount: records.length,
    violations: [...new Set(shapeErrors)],
  }) + '\n');
  process.exit(1);
}

const result = verifyModelLockEvidence(records);
process.stdout.write(JSON.stringify({ schema: 'amadeus-model-lock-result/v1', ...result }) + '\n');
if (!result.valid) process.exit(1);
