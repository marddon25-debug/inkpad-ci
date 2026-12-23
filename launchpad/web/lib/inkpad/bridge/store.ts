// The list of transfers, kept in this browser: it survives a reload, and every open tab sees the same list. Nothing of it
// goes anywhere. A tab never writes over what another tab knows better: of two versions of one transfer the later one stays.
import { next, settled, type Event, type Sent } from "./sent";

export const STORE_KEY = "inklauncher:bridge:v1";
const MOST = 60;
export type Shelf = Pick<Storage, "getItem" | "setItem">;

const isSent = (x: unknown): x is Sent => {
  const s = x as Sent | null;
  return !!s && typeof s === "object" && typeof s.id === "string" && typeof s.at === "string" && typeof s.rev === "number" && typeof s.owner === "string" && typeof s.recipient === "string"
    && typeof s.from === "number" && typeof s.to === "number" && /^\d+$/.test(s.amount) && /^\d+$/.test(s.out) && /^\d+$/.test(s.least) && typeof s.askedAt === "number" && (s.hash === null || typeof s.hash === "string");
};
export function parse(raw: string | null): Sent[] {
  try { const j: unknown = JSON.parse(raw ?? "[]"); return Array.isArray(j) ? j.filter(isSent) : []; } catch { return []; }
}
/** Let go by the person after the chain showed nothing: watched for half an hour more, in case it is confirmed after all. */
export const watched = (s: Sent, now: number): boolean => s.at === "dropped" && !s.hash && s.absent && now - s.askedAt < 1_800_000;
/** Newest first. The oldest finished ones make room; one that is not finished is never thrown away; one that was refused in
 *  the wallet leaves nothing. */
export function trim(all: readonly Sent[], now: number): Sent[] {
  const l = [...all].sort((a, b) => b.askedAt - a.askedAt || (a.row ?? 0) - (b.row ?? 0));
  let room = MOST - l.filter((s) => !settled(s)).length;
  return l.filter((s) => (!settled(s) ? true : s.at === "dropped" && !s.hash ? watched(s, now) : room-- > 0));
}
export function merge(a: readonly Sent[], b: readonly Sent[]): Sent[] {
  const m = new Map(a.map((s) => [s.id, s]));
  for (const s of b) { const o = m.get(s.id); if (!o || s.rev > o.rev) m.set(s.id, s); }
  return [...m.values()];
}

export class Book {
  private shelf: Shelf | null;
  private list: readonly Sent[] = [];
  private subs = new Set<() => void>();
  constructor(shelf: Shelf | null) { this.shelf = shelf; this.list = trim(parse(this.read()), Date.now()); }
  all = (): readonly Sent[] => this.list;
  subscribe = (f: () => void): (() => void) => { this.subs.add(f); return () => { this.subs.delete(f); }; };
  add(s: Sent): void { this.write([s]); }
  tell(id: string, e: Event): Sent | undefined {
    this.pull();
    const s = this.list.find((x) => x.id === id);
    if (!s) return undefined;
    const n = next(s, e);
    if (n !== s) this.write([n]);
    return n;
  }
  /** Another tab wrote, or this one came back. */
  pull(): void { const l = trim(merge(this.list, parse(this.read())), Date.now()); if (l.length !== this.list.length || l.some((s, i) => s !== this.list[i] && (s.id !== this.list[i].id || s.rev !== this.list[i].rev))) { this.list = l; this.shout(); } }
  /** After a reload nobody waits for the wallet's answer any more: those are looked for on the chain. A wallet that is open in
   *  another tab is left in peace for ten minutes. */
  adopt(tab: string, now: number): void {
    for (const s of this.list) if (s.at === "asking" && (s.tab === tab || now - s.askedAt > 600_000)) this.tell(s.id, { t: "lost" });
  }
  private read(): string | null { try { return this.shelf?.getItem(STORE_KEY) ?? null; } catch { return null; } }
  private write(changed: readonly Sent[]): void {
    this.list = trim(merge(merge(this.list, parse(this.read())), changed), Date.now());
    try { this.shelf?.setItem(STORE_KEY, JSON.stringify(this.list)); } catch { /* storage off or full: this tab still knows */ }
    this.shout();
  }
  private shout(): void { for (const f of [...this.subs]) f(); }
}
