// The list of transfers, kept in this browser: it survives a reload, and every open tab sees the same list. Nothing of it
// goes anywhere. A tab never writes over what another tab knows better: of two versions of one transfer the later one stays.
import { next, settled, type Event, type Sent } from "./sent";

export const STORE_KEY = "inklauncher:bridge:v1";
/** The list to several wallets that stands in its field: who of them was paid is read from the transfers alone, so these stay
 *  as long as the list does. */
export const LIST_KEY = "inklauncher:bridge:list:v1";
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
/** Let go by the person after the chain showed nothing: watched for half an hour more, in case it is confirmed after all. One
 *  that has a number (the wallet did send it) for a day. */
export const watched = (s: Sent, now: number): boolean => s.at === "dropped" && s.absent && now - s.askedAt < (s.hash ? 86_400_000 : 1_800_000);
/** Newest first. The oldest finished ones make room; one that is not finished, or belongs to the list in its field (`list`), is
 *  never thrown away; one that was refused in the wallet leaves nothing. */
export function trim(all: readonly Sent[], now: number, list: string | null = null): Sent[] {
  const l = [...all].sort((a, b) => b.askedAt - a.askedAt || (a.row ?? 0) - (b.row ?? 0)), stays = (s: Sent) => !settled(s) || !!list && s.group === list;
  let room = MOST - l.filter(stays).length;
  return l.filter((s) => (s.at === "dropped" && !s.hash ? watched(s, now) : stays(s) || room-- > 0));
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
  constructor(shelf: Shelf | null) { this.shelf = shelf; this.list = this.cut(parse(this.read())); }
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
  pull(): void { const l = this.cut(merge(this.list, parse(this.read()))); if (l.length !== this.list.length || l.some((s, i) => s !== this.list[i] && (s.id !== this.list[i].id || s.rev !== this.list[i].rev))) { this.list = l; this.shout(); } }
  /** After a reload, or when its tab was closed, nobody waits for the wallet's answer any more: those are looked for on the
   *  chain. `waited`: all that some page still waits for. `sure`: the browser can tell that of every page; one that cannot
   *  leaves a wallet that was opened in another tab in peace for ten minutes. */
  adopt(tab: string, now: number, waited: ReadonlySet<string> = new Set(), sure = false): void {
    // (a page says that it waits a moment after it wrote the transfer down)
    for (const s of this.list) if (s.at === "asking" && !waited.has(s.id) && (s.tab === tab || now - s.askedAt > (sure ? 5_000 : 600_000))) this.tell(s.id, { t: "lost" });
  }
  private read(): string | null { try { return this.shelf?.getItem(STORE_KEY) ?? null; } catch { return null; } }
  private cut(l: readonly Sent[]): Sent[] {
    let list: unknown = null;
    try { list = (JSON.parse(this.shelf?.getItem(LIST_KEY) ?? "null") as { group?: unknown } | null)?.group; } catch { /* no list */ }
    return trim(l, Date.now(), typeof list === "string" ? list : null);
  }
  private write(changed: readonly Sent[]): void {
    this.list = this.cut(merge(merge(this.list, parse(this.read())), changed));
    try { this.shelf?.setItem(STORE_KEY, JSON.stringify(this.list)); } catch { /* storage off or full: this tab still knows */ }
    this.shout();
  }
  private shout(): void { for (const f of [...this.subs]) f(); }
}
