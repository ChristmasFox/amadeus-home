import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { contentHash } from './memory-store.js';

type Scope = { dir: string; key: string; path: string; hash: string };
type Row = { text: string; line: number };
type Provider = {
  embedBatch(inputs: string[], options: { signal: AbortSignal; inputType: 'document' }): Promise<number[][]>;
  embed(input: string, options: { signal: AbortSignal; inputType: 'query' }): Promise<number[]>;
};

function unit(values: number[], dimension?: number) {
  if (!values.length || (dimension && values.length !== dimension)) throw Error('invalid embedding dimension');
  let norm = 0;
  for (const value of values) norm += value * value;
  if (!(norm > 0) || !Number.isFinite(norm)) throw Error('invalid embedding');
  const scale = 1 / Math.sqrt(norm);
  return Float32Array.from(values, value => value * scale);
}

// Keep only normalized vectors and content hashes between ticks. Publish line references atomically.
export class FactVectors {
  private cache = new Map<string,Float32Array>();
  private published: { hash: string; rows: { line: number; vector: Float32Array }[] } | undefined;
  private dimension = 0;

  async prepare(rows: Row[], hash: string, provider: Provider, trusted: () => Promise<boolean>, batches = 32) {
    if (this.published?.hash === hash && this.published.rows.length === rows.length) return true;
    const keyed = rows.map(row => ({ ...row, id:contentHash(row.text) }));
    const ids = new Set(keyed.map(r => r.id));
    for (const id of this.cache.keys()) if (!ids.has(id)) this.cache.delete(id);
    this.published = undefined;
    const pending = keyed.filter(row => !this.cache.has(row.id));
    for (let i=0; i<pending.length; i+=16) {
      if (batches-- <= 0 || !await trusted()) return false;
      const batch = pending.slice(i,i+16);
      const result = await provider.embedBatch(batch.map(row => row.text), {
        inputType:'document', signal:AbortSignal.timeout(10000),
      });
      if (result.length !== batch.length) throw Error('incomplete embedding batch');
      const vectors = result.map(values => {
        const vector = unit(values,this.dimension);
        this.dimension = vector.length;
        return vector;
      });
      batch.forEach((row,j) => this.cache.set(row.id,vectors[j]!));
    }
    if (!await trusted()) return false;
    this.published = { hash, rows:keyed.map(row => ({line:row.line,vector:this.cache.get(row.id)!})) };
    return true;
  }

  async search(scope: Scope, provider: Provider, query: string, signal: AbortSignal) {
    const index = this.published;
    if (!index || index.hash !== scope.hash) return;
    const target = unit(await provider.embed(query,{ inputType:'query',signal }),this.dimension);
    if (signal.aborted || this.published !== index) return;
    const scores = index.rows.map(({line,vector}) => {
      let dot = 0;
      for (let i=0; i<vector.length; i++) dot += target[i]! * vector[i]!;
      return {line,dot};
    });
    return scores.filter(row => row.dot > 0).sort((a,b) => b.dot-a.dot).slice(0,384)
      .map(({line,dot}) => ({path:scope.path,source:'memory',startLine:line,endLine:line,vectorScore:dot}));
  }
}

type Entry = { key: string; dir: string; path: string; config: unknown; provider: Provider; index: FactVectors };
const indexes = new WeakMap<OpenClawPluginApi,Entry>();

function matches(entry: Entry, scope: Scope, config: unknown) {
  return entry.key === scope.key && entry.dir === scope.dir && entry.path === scope.path && entry.config === config;
}

export async function prepareFacts(api: OpenClawPluginApi, scope: Scope, rows: Row[], trusted: () => Promise<boolean>) {
  if (!rows.length) {
    indexes.delete(api);
    return true;
  }
  const config = api.runtime.config.current();
  const search = config.memory?.search;
  if (!search?.provider || !search.model) return;
  let entry = indexes.get(api);
  if (!entry || !matches(entry,scope,config)) {
    const specifier = 'openclaw/plugin-sdk/embedding-providers';
    const { getEmbeddingProvider } = await import(specifier);
    const adapter = getEmbeddingProvider(search.provider,config);
    if (!adapter) return;
    const { provider } = await adapter.create({
      ...search, config, agentDir:api.runtime.agent.resolveAgentDir(api.config,'main'), fallback:'none',
    });
    if (!provider || !await trusted()) return;
    entry = { key:scope.key, dir:scope.dir, path:scope.path, config, provider, index:new FactVectors() };
    indexes.set(api,entry);
  }
  return entry.index.prepare(rows,scope.hash,entry.provider,trusted);
}

export async function searchFacts(api: OpenClawPluginApi, scope: Scope, query: string, signal: AbortSignal) {
  const entry = indexes.get(api);
  if (entry && matches(entry,scope,api.runtime.config.current())) {
    return entry.index.search(scope,entry.provider,query,signal);
  }
}
