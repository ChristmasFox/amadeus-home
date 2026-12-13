const MAX_READS = 128;
export type Visibility = Map<string, 'open' | 'revoked'>;
type Entry<T> = { at: number; visibility: Visibility | undefined } & ({ pending: Promise<T> } | { value: T });
type PersonalRead = { visibility: Visibility; observed: Set<Visibility> };

function available(value: unknown): boolean {
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map) return value.size > 0;
  return !(typeof value === 'object' && 'known' in value && value.known === false);
}

/** Keys include the Steam endpoint. Keep only source data after the request settles. */
export class SteamReadCache {
  private readonly entries = new Map<string, Entry<unknown>>();
  private readonly active = new Set<Set<Visibility>>();

  watch(observed: Set<Visibility>): () => void {
    this.active.add(observed);
    return () => this.active.delete(observed);
  }

  revokeProfile(id: string): void {
    this.revoke(`profile:${id}`);
    this.revoke(`owned:${id}`);
    this.revoke(`friends:${id}`);
  }

  revoke(source: string): void {
    for (const observed of this.active) {
      for (const read of observed) if (read.has(source)) read.set(source, 'revoked');
    }
    this.discard(source);
  }

  discard(source: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.visibility?.has(source)) this.entries.delete(key);
    }
  }

  async read<T>(key: string, now: number, ttl: number, load: () => Promise<T>, options?: { staleOr: T } | PersonalRead): Promise<T> {
    const hit = this.entries.get(key) as Entry<T> | undefined;
    const personal = options && 'visibility' in options ? options : undefined;
    const fallback = options && 'staleOr' in options ? options : undefined;
    if (hit && now >= hit.at && now - hit.at <= ttl) {
      if (hit.visibility) personal?.observed.add(hit.visibility);
      return 'pending' in hit ? hit.pending : hit.value;
    }
    const visibility = personal?.visibility;
    if (personal) personal.observed.add(personal.visibility);
    this.entries.delete(key);
    if (this.entries.size >= MAX_READS) this.entries.delete(this.entries.keys().next().value!);

    const pending: Promise<T> = load().then((value) => {
      if (this.entries.get(key) === entry) {
        if (available(value)) this.entries.set(key, { at: now, visibility, value });
        else this.entries.delete(key);
      }
      return value;
    }, (error) => {
      const stale = fallback && hit && 'value' in hit ? hit : undefined;
      if (this.entries.get(key) === entry) {
        if (stale) this.entries.set(key, stale);
        else this.entries.delete(key);
      }
      if (!fallback) throw error;
      return stale?.value ?? fallback.staleOr;
    });
    const entry = { at: now, visibility, pending };
    this.entries.set(key, entry);
    return pending;
  }
}
