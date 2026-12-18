// A Map with a size bound and least-recently-used eviction (2026-12-07 perf audit: in-memory caches keyed by any token
// address grew without bound on a long-lived server). Drop-in for `new Map()`: `get` marks the entry as just used,
// `set` puts it last and drops the least recently used entries past `max`. Iteration order = least recent first.
// Pure (no imports): scripts/lruMap.test.mjs.
export class LruMap<K, V> extends Map<K, V> {
  readonly max: number;
  constructor(max: number) {
    super();
    this.max = Math.max(1, Math.floor(max));
  }
  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined;
    const v = super.get(key) as V;
    super.delete(key);
    super.set(key, v);
    return v;
  }
  override set(key: K, value: V): this {
    // (the base constructor never calls set here: no entries are passed to it)
    if (super.has(key)) super.delete(key);
    super.set(key, value);
    while (super.size > this.max) super.delete(super.keys().next().value as K);
    return this;
  }
}
