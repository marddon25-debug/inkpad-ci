// A list to several wallets, sent one transfer after another from the connected wallet. What was sent is read from the book
// of transfers alone (list.ts sentOf), never from a place in the list or from this run: a reload, a stop half way or a
// corrected line cannot pay anybody twice. A "no" in the wallet ends the run; the rest waits for the next press.
import type { Addr } from "./chains";
import { sentOf, type Row } from "./list";
import { lostPress, type Lost } from "./lost";
import type { Outcome, Stage } from "./send";
import { holding, type Sent } from "./sent";
import type { Figures } from "./sign";
import { amount as show } from "./show";
import type { Ask, Route, Why } from "./types";

export interface Plan { group: string; from: number; coin: Addr; to: number; get: Addr; owner: Addr; rows: readonly Row[] }
/** Why it stands still, and at which row. "same": this very transfer was made outside the list and is not settled yet (`gone`:
 *  as far as anybody can see it was never sent). */
export type Halt = { why: "stopped" | "refused" | "poor" | "changed" | "busy" | "quiet" | "none" | "lost" | "nobody"; row: number } | { why: "same"; row: number; gone?: boolean } | { why: "worse"; row: number; route: Route } | { why: "wallet"; row: number; note: string };
export interface State { on: boolean; row: number | null; stage: Stage | null; halt: Halt | null }
export const REST: State = { on: false, row: null, stage: null, halt: null };

export const askOf = (p: Plan, r: Row): Ask => ({ from: p.from, coin: p.coin, to: p.to, get: p.get, amount: r.amount, owner: p.owner, recipient: r.recipient });
/** The rows still to be paid, each with its place. */
export const left = (p: Plan, all: readonly Sent[]): { i: number; row: Row }[] => p.rows.map((row, i) => ({ i, row })).filter((x) => !sentOf(all, p.group, x.row));
export const sum = (l: readonly { row: Row }[]): bigint => l.reduce((s, x) => s + x.row.amount, 0n);

interface Tools {
  all(): readonly Sent[];
  send(a: Ask, shown: Figures, p: { say(s: Stage): void; total: bigint; list: { group: string; row: number } }): Promise<Outcome>;
}
export class Runner {
  private t: Tools;
  private state: State = REST;
  private subs = new Set<() => void>();
  private quit = false;
  private turn = 0; // (counts the runs: an answer to one that was left says nothing any more)
  constructor(t: Tools) { this.t = t; }
  subscribe = (f: () => void): (() => void) => { this.subs.add(f); return () => { this.subs.delete(f); }; };
  get = (): State => this.state;
  private set(s: Partial<State>): void { this.state = { ...this.state, ...s }; for (const f of [...this.subs]) f(); }
  /** After the transfer that is in the wallet now. */
  stop(): void { this.quit = true; }
  /** At once: the wallet gives no answer, and the person does not wait for it any longer. */
  leave(): void {
    const { on, row, stage } = this.state;
    if (!on) return;
    this.turn++;
    this.set({ on: false, row: null, stage: null, halt: { why: stage === "wallet" ? "lost" : "stopped", row: row ?? 0 } });
  }
  clear(): void { if (!this.state.on) this.set(REST); }

  /** `shown`: what the page says arrives, for each amount. A row without a figure is not sent. */
  async run(p: Plan, shown: (amount: bigint) => Figures | null): Promise<void> {
    if (this.state.on) return;
    const turn = ++this.turn, mine = () => this.turn === turn;
    this.quit = false;
    this.set({ on: true, row: null, stage: null, halt: null });
    let halt: Halt | null = null;
    try {
      // (looked up afresh for every row: another tab may be paying the same list)
      for (let next = left(p, this.t.all())[0]; next && !halt; next = left(p, this.t.all())[0]) {
        const { i, row } = next, a = askOf(p, row), fig = shown(row.amount);
        if (this.quit) { halt = { why: "stopped", row: i }; break; }
        if (!fig) { halt = { why: "none", row: i }; break; }
        const twin = () => ({ why: "same" as const, row: i, gone: holding(this.t.all(), a)?.absent });
        if (holding(this.t.all(), a)) { halt = twin(); break; }
        this.set({ row: i, stage: "quote" });
        const o = await this.t.send(a, fig, { say: (stage) => { if (mine()) this.set({ stage }); }, total: sum(left(p, this.t.all())), list: { group: p.group, row: i } });
        if (!mine()) return;
        // (held: another tab has paid this row in the meantime)
        if (o.k === "sent" || o.k === "approved" || o.k === "held" && sentOf(this.t.all(), p.group, row)) continue;
        halt = o.k === "worse" ? { why: "worse", row: i, route: o.route } : o.k === "wallet" ? { why: "wallet", row: i, note: o.note } : o.k === "none" ? { why: o.why === "busy" ? "busy" : "none", row: i }
          : o.k === "held" ? twin() : { why: o.k === "changed" && this.quit ? "stopped" : o.k, row: i };
      }
    } catch { halt = { why: "busy", row: this.state.row ?? 0 }; }
    if (mine()) this.set({ on: false, row: null, stage: null, halt });
  }
}

export interface ManyFacts {
  /** it is being sent; the network is being switched */
  on: boolean; turning: boolean;
  owner: boolean; onChain: boolean;
  rows: number; left: number; problem: boolean;
  /** how many of them this list has paid before, but not as their lines say now (list.ts paidBefore) */
  again?: number;
  /** how many were not sent after all, as far as anybody can see, and how many are on their way back: their own cards say what
   *  can be done; and whether the one that would be next was made outside the list and never got out of the wallet */
  gone?: number; back?: number; twin?: boolean;
  /** the chain is asked who stands at the addresses; one of them has to be ticked first */
  looking?: boolean; tick?: boolean;
  /** every row that is left has its figure; or why one of them never gets one */
  priced: boolean; stuck: Why | null;
  total: bigint; held: bigint | null; gas: bigint | null; gasHeld: bigint | null; native: boolean;
  coin: string; chain: string; gasCoin: string;
  halt: Halt | null;
  /** the line that loses the most on the way (lost.ts), and whether the person has pressed once and read it */
  lost?: Lost | null; sure?: boolean;
}
export type ManyAct = "connect" | "switch" | "go" | "new" | "anew" | "again" | "see" | "none";
/** The one button of a list: always the next thing to do. */
export function manyStep(f: ManyFacts): { label: string; act: ManyAct; busy: boolean } {
  const say = (label: string, act: ManyAct = "none", busy = false) => ({ label, act, busy });
  if (f.on) return say(`Sending ${Math.min(f.rows, f.rows - f.left + 1)} of ${f.rows}`, "none", true);
  if (f.turning) return say("Switching network", "none", true);
  if (!f.owner) return say("Connect wallet", "connect");
  if (f.problem) return say("Check the list");
  if (!f.rows) return say("Paste a list");
  // (a new list would throw away the place where the one that was not paid stands)
  const see = f.gone ? [f.gone, "not sent"] : f.back ? [f.back, "coming back"] : null;
  if (!f.left && see) return say(`See the ${see[0] === 1 ? "one" : see[0]} ${see[1]}`, "see");
  if (!f.left) return f.again ? say(f.rows === 1 ? "New list with this one" : `New list with these ${f.rows}`, "anew") : say("New list", "new");
  if (f.twin) return say("See the last one", "see");
  if (f.held !== null && f.total > f.held) return say(`Not enough ${f.coin} on ${f.chain}`);
  if (f.gas !== null && (f.native ? f.held !== null && f.total + f.gas > f.held : f.gasHeld !== null && f.gasHeld < f.gas)) return say(f.native ? `Leave some ${f.gasCoin} for gas` : `No ${f.gasCoin} on ${f.chain} for gas`);
  if (!f.priced) return !f.stuck ? say("Finding the best route", "none", true) : f.stuck === "small" ? say("An amount is too small") : f.stuck === "large" ? say("An amount is too large") : say(f.stuck === "busy" ? "Bridges are busy. Try again" : "No route now. Try again", "again");
  if (f.lost?.verdict === "stop") return say("This list is blocked");
  if (!f.onChain) return say(`Switch to ${f.chain}`, "switch");
  if (f.looking) return say("Checking the wallets", "none", true);
  if (f.tick) return say("Tick the box first");
  if (f.sure && f.lost?.verdict === "ask") return say(lostPress(f.lost, "Send"), "go");
  if (f.halt?.why === "worse") return say("Go on at the new price", "go");
  return say(f.again ? `Only the ${f.left} left` : f.left < f.rows ? `Go on with ${f.left} left` : f.rows === 1 ? "Send to 1 wallet" : `Send to ${f.rows} wallets`, "go");
}
/** Why a list stands still, in one line. The rows are counted as the page counts them. `some`: a part of it was sent. */
export function haltLine(h: Halt, chain: string, get: { symbol: string; decimals: number }, some: boolean): string {
  const n = `Wallet ${h.row + 1}`, rest = some ? "The rest was not sent." : "Nothing was sent.";
  switch (h.why) {
    case "stopped": return `Stopped. ${rest}`;
    case "refused": return `Cancelled in your wallet. ${rest}`;
    case "poor": return `Not enough on ${chain}, gas included. ${rest}`;
    case "changed": return `Another wallet is connected. ${rest}`;
    case "busy": return `The bridges did not answer. ${rest}`;
    case "quiet": return `${chain} did not answer. ${rest}`;
    case "none": return `${n}: no bridge took it just now. ${rest}`;
    case "lost": return `${n}: your wallet gave no answer. Looking on ${chain}.`;
    case "same": return h.gone ? `${n}: your wallet was asked for the same before. See that one first.` : `${n}: the same transfer is on its way already.`;
    case "nobody": return `${n}: your own wallet is a contract, and nobody could open it on the other network. ${rest}`;
    case "worse": { const out = show(h.route.out, get.decimals), least = show(h.route.least, get.decimals); return `The price moved. ${n} now gets ${out} ${get.symbol}${least === out ? "" : `, at least ${least}`}.`; }
    case "wallet": return h.note;
  }
}
