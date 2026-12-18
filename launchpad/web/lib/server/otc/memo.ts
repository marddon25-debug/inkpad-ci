import "server-only";
/** Tiny TTL memo with in-flight sharing. */
export function memo<T>(ttlMs: number) {
  const m = new Map<string, { at: number; p: Promise<T> }>();
  return (key: string, f: () => Promise<T>): Promise<T> => {
    const hit = m.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.p;
    const p = f().catch((e) => { m.delete(key); throw e; });
    m.set(key, { at: Date.now(), p });
    if (m.size > 2000) m.delete(m.keys().next().value as string);
    return p;
  };
}
