import type { NormalizedSymbol } from './types.js';

const indexLabels = new Map([
  ['.IXIC.US', 'NASDAQ Composite'], ['.NDX.US', 'NASDAQ-100'],
  ['.SPX.US', 'S&P 500'], ['.DJI.US', 'Dow Jones'],
]);
export const DEFAULT_INDEX_SYMBOLS = Array.from(indexLabels.keys());

function labelFor(symbol: string): string {
  return symbol.endsWith('.US') ? symbol.slice(0, -3) : symbol;
}

export function normalizeSymbol(input: string): NormalizedSymbol {
  const raw = input.trim();
  if (!raw) throw new Error('market symbol is required');
  const symbol = raw.toUpperCase();
  const index = indexLabels.get(symbol);
  if (index) return { symbol, label: index, market: 'US', kind: 'index' };
  if (!/^[A-Z][A-Z0-9.-]{0,14}\.US$/u.test(symbol)) {
    throw new Error('only explicit US equity symbols (for example AAPL.US) are supported');
  }
  return { symbol, label: labelFor(symbol), market: 'US', kind: 'equity' };
}

export function normalizeSymbols(inputs: string[]): NormalizedSymbol[] {
  const unique = new Map<string, NormalizedSymbol>();
  for (const input of inputs) {
    const normalized = normalizeSymbol(input);
    unique.set(normalized.symbol, normalized);
  }
  if (!unique.size) throw new Error('at least one market symbol is required');
  return [...unique.values()];
}
