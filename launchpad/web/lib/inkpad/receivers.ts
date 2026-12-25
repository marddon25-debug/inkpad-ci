// Which of the receivers on a list is no wallet, or one that nobody can use?
//
// Tokens sent to a pool, to a token's own address or to a burn address stay there for good. A list is pasted, often from an
// explorer's list of holders, and there exactly those stand on top; among five hundred lines nobody sees them. So the whole list is
// looked at once, when it is about to be sent, with a question to a node that sends nothing. It is only asked about: somebody may
// want to burn tokens, or to fill a contract of his own. A launch asks as well: it buys the tokens for them first.
//
// Tested in scripts/inkpad-receivers.test.mjs.
import type { InkAirdropRow } from "./airdrop";
import { inkFaultOf, inkUnpaid } from "./payable";
import { doorsOf, UNISWAP } from "./swap/houses";

/** `why` goes on after "Line 3: ". */
export interface InkDoubt { line: number; wallet: string; why: string }

const CONTRACT = "a contract, not a wallet. Tokens sent there are usually lost.";
/** Contracts that stand on every list of holders and do take ETH, so that the question below does not tell them: wrapped ETH, the two
 *  houses that hold the pools' money, and the ones that trades go through. */
const PLACES = new Set(["0x4200000000000000000000000000000000000006", "0x000000000022d473030f116ddee9f6b43ac78ba3", "0x0000000085e102724e78ecd2f45dc9ca239affad", ...[UNISWAP, doorsOf("calamari")].flatMap((d) => [d.manager, d.router])].map((a) => a.toLowerCase()));

/** What the addresses alone tell: burn addresses, wallets whose key everybody has, and those places. (The keys are a long list: it is
 *  fetched now and not with the page. When it does not come, that is said, as it is for the code that sends: client/tradeConsts.ts
 *  execNow.) */
export async function inkNoWallets(rows: readonly { wallet: string; line: number }[]): Promise<InkDoubt[]> {
  const { recipientBlockReason } = await import("../recipientSafety").catch(() => { throw new Error("The page could not load what this needs. Check your connection, then press again."); });
  return rows.flatMap(({ wallet, line }) => {
    const w = wallet.toLowerCase(), no = recipientBlockReason(w), why = no ? no[0].toLowerCase() + no.slice(1) : PLACES.has(w) ? CONTRACT : "";
    return why ? [{ line, wallet, why }] : [];
  });
}

/** What speaks against each receiver, by its line in the list. Nothing where no node answers: a list is not held up for that. */
export async function inkDoubts(rows: readonly InkAirdropRow[], token: { address: string; symbol: string }): Promise<InkDoubt[]> {
  const by = new Map((await inkNoWallets(rows)).map((d) => [d.line, d.why])), self = rows.find((r) => r.wallet.toLowerCase() === token.address.toLowerCase());
  if (self) by.set(self.line, `the address of $${token.symbol} itself. What is sent there is lost.`);
  const open = rows.filter((r) => !by.has(r.line));
  if (open.length) await inkUnpaid(open.map((r) => ({ who: `Line ${r.line}`, wallet: r.wallet })), token).catch(() => null);
  for (const r of open) { const f = inkFaultOf(token.address, r.wallet); if (f) by.set(r.line, f === "eth" ? CONTRACT : `$${token.symbol} refuses it, and the whole airdrop with it.`); }
  return rows.flatMap((r) => (by.has(r.line) ? [{ line: r.line, wallet: r.wallet, why: by.get(r.line)! }] : []));
}

/** The list without those lines; every other one stays as it was typed. */
export function inkWithout(text: string, lines: readonly number[]): string {
  const off = new Set(lines);
  return text.split(/\r?\n/).filter((_, i) => !off.has(i + 1)).join("\n");
}
