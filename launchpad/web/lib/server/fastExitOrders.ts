import "server-only";
// The open Elysium fast-exit orders a depositor can pay out (lib/bridge/fastExit.ts says what an order is): HYPE orders
// of up to FAST_EXIT_MAX_WEI that are not near their deadline, each with what HyperEVM will still accept. Shared for
// 3 s per process. The browser re-checks every order it is about to pay against both chains itself
// (lib/client/fastExit.ts verifiedOpenOrders), so a wrong answer here can only make a deposit skip orders, never pay a
// stranger.
import { FAST_EXIT_MAX_WEI, FILL_MARGIN_S } from "@/lib/bridge/fastExit";
import { filledOnHyperEvm, pairLive, syncBook } from "@/lib/server/fastExitChain";

export interface OpenOrderJson { id: string; recipient: string; amount: string; deadline: number; remaining: string }

async function read(): Promise<OpenOrderJson[]> {
  if (!(await pairLive("HYPE"))) return [];
  const now = Math.floor(Date.now() / 1000);
  const live = (await syncBook("HYPE")).filter((o) => Number(o.deadline) - now >= FILL_MARGIN_S && o.amount <= FAST_EXIT_MAX_WEI);
  const filled = await filledOnHyperEvm("HYPE", live);
  const out: OpenOrderJson[] = [];
  live.forEach((o, i) => {
    const f = filled[i];
    if (f === null) return; // unknown fill state: leave it out rather than guess
    const remaining = o.amount - f;
    if (remaining > 0n) out.push({ id: o.id.toString(), recipient: o.recipient, amount: o.amount.toString(), deadline: Number(o.deadline), remaining: remaining.toString() });
  });
  return out;
}

const G = globalThis as { __fastExitOrders?: { at: number; p: Promise<OpenOrderJson[]> } };
export function openFastExitOrders(): Promise<OpenOrderJson[]> {
  const hit = G.__fastExitOrders;
  if (hit && Date.now() - hit.at < 3_000) return hit.p;
  const p = read();
  G.__fastExitOrders = { at: Date.now(), p };
  p.catch(() => { if (G.__fastExitOrders?.p === p) G.__fastExitOrders = undefined; });
  return p;
}
