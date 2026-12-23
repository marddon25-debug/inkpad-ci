// What a trade or a launch is waiting for, said by the code that asks the wallet and shown on the button that was pressed:
// "Confirm in your wallet", then "Landing on Ink", with "1 of 3" in front when there is more than one step.
// No imports. The two halves meet through an event on the page, so that neither has to know the other.
export type Step = "wrap" | "allow" | "trade" | "unwrap";
export interface TradeStep { /** 1 for the first question to the wallet */ at: number; plan: readonly Step[]; stage: "switch" | "price" | "ask" | "look" | "land" }
export const TRADE_STEP = "ink:trade-step";
let now: TradeStep = { at: 1, plan: [], stage: "price" }, asked = false;

const say = (next: Partial<TradeStep>) => {
  now = { ...now, ...next };
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent<TradeStep>(TRADE_STEP, { detail: now }));
};
/** Where the trade stands, for a button that begins to listen after the first word was said (a change of network is asked
 *  for in the same moment as the press). */
export const stepNow = (): TradeStep => now;
/** A trade begins. What it will ask for is not known yet. */
export const newTrade = () => { asked = false; say({ at: 1, plan: [], stage: "price" }); };
/** Every question this trade will put to the wallet, in order. */
export const tellPlan = (plan: readonly Step[]) => { asked = false; say({ at: 1, plan, stage: "price" }); };
/** The wallet is being asked. The function returned is called when it has answered. A question asked inside a question
 *  (the write itself inside the trade's guard) is the same one: it is told once. */
export function askingWallet(): (sent: boolean) => void {
  if (now.stage === "ask") return () => {};
  say({ at: asked ? now.at + 1 : now.at, stage: "ask" });
  asked = true;
  return (sent) => say({ stage: sent ? "land" : "price" });
}

/** The wallet's answer was an error, and the chain is asked whether it sent it all the same. The function returned is called
 *  with what the chain says. */
export const checkingSent = (): ((sent: boolean) => void) => { say({ stage: "look" }); return (sent) => say({ stage: sent ? "land" : "price" }); };

/** A function that asks the wallet (wagmi's writes), telling when the question goes out and when it is answered. */
export function telling<F extends (...a: never[]) => Promise<unknown>>(send: F): F {
  const told = async (...a: never[]) => {
    const answered = askingWallet();
    try { const r = await send(...a); answered(true); return r; } catch (e) { answered(false); throw e; }
  };
  return told as unknown as F;
}

/** The wallet is on another network and is asked to change over: no step of the trade itself. */
export async function whileSwitching<T>(ask: () => Promise<T>): Promise<T> {
  say({ stage: "switch" });
  try { return await ask(); } finally { say({ stage: "price" }); }
}

const ASK: Record<Step, string> = { wrap: "Confirm in your wallet", allow: "Allow it in your wallet", trade: "Confirm in your wallet", unwrap: "Unwrap it to ETH in your wallet" };
/** `ready`: the words while nothing is asked and nothing is on its way. */
export function stepText({ at, plan, stage }: TradeStep, ready = "Getting the price…"): string {
  if (stage === "switch") return "Switch to Ink in your wallet";
  if (stage === "look") return "Checking if it was sent…";
  const n = plan.length > 1 && at <= plan.length ? `${at} of ${plan.length} · ` : "";
  if (stage === "ask") return `${n}${ASK[plan[at - 1] ?? "trade"]}`;
  return stage === "land" ? `${n}Landing on Ink…` : ready;
}
