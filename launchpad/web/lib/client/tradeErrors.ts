// Plain-words reasons for the trade reverts people actually hit. viem surfaces a custom error the ABI
// does not declare as "reverted with the following signature: 0x…" - match the selector anywhere in
// the message chain (or the raw revert data) and say what happened and what to do about it.

const KNOWN: Record<string, string> = {
  // Uniswap v4 Pool.swap: the venue swaps with the widest price limit, so this only fires when the pool's
  // price already sits at the floor - every USDC in it has been sold out and there is nothing to sell into.
  "0x7c9c6e8f": "Nothing to sell into right now: the pool's USDC is used up and its price is at the floor. Sells work again after the next buy.",
  "0x9e4d7cc7": "The pool rejected the price limit. Refresh and try again.",
  "0x8b063d73": "The price moved past your slippage limit. Try again, or raise slippage.",
  "0x8199f5f3": "The price moved past your slippage limit. Try again, or raise slippage.",
  "0xc9f52c71": "The price moved past your slippage limit. Try again, or raise slippage.",
};

/** A selector of a known revert in this error (message chain or revert data), or null. */
export function revertSelector(e: unknown): string | null {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; cur && i < 6; i++) {
    const x = cur as { message?: unknown; shortMessage?: unknown; details?: unknown; data?: unknown; cause?: unknown };
    for (const v of [x.shortMessage, x.message, x.details, typeof x.data === "string" ? x.data : (x.data as { data?: unknown } | undefined)?.data]) if (typeof v === "string") parts.push(v);
    cur = x.cause;
  }
  const text = parts.join(" ").toLowerCase();
  for (const sel of Object.keys(KNOWN)) if (text.includes(sel)) return sel;
  return null;
}

/** True when the pool has no quote left to sell into (its price sits at the floor). */
export const isPoolEmptyError = (e: unknown): boolean => revertSelector(e) === "0x7c9c6e8f";

/** A refused request anywhere in the chain: viem's InvalidInputRpcError (-32000, "Missing or invalid parameters. Double
 *  check you have provided the correct parameters.") or InvalidParamsRpcError (-32602, "Invalid parameters were
 *  provided to the RPC method."). Neither text says anything a person can act on; the real reason is the wallet's or
 *  node's own message in `details`. Returns that reason (trimmed), "" when there is none, or null. */
const REFUSED = /^(Missing or invalid parameters|Invalid parameters were provided)/;
export function invalidParamsDetail(e: unknown): string | null {
  let cur: unknown = e, hit = false, detail = "";
  for (let i = 0; cur && i < 8; i++) {
    const x = cur as { code?: unknown; name?: unknown; shortMessage?: unknown; details?: unknown; cause?: unknown };
    if (x.code === -32602 || x.name === "InvalidParamsRpcError" || x.name === "InvalidInputRpcError" || (typeof x.shortMessage === "string" && REFUSED.test(x.shortMessage))) hit = true;
    if (!detail && typeof x.details === "string" && !REFUSED.test(x.details)) detail = x.details.trim();
    cur = x.cause;
  }
  return hit ? detail.replace(/\s+/g, " ").slice(0, 300) : null;
}

/** A refused request in plain words: what most likely happened and what to do. */
function explainInvalidParams(detail: string, method: string): string {
  // Elysium / geth answer a gas estimate the wallet can't pay with -32000 "insufficient funds for gas * price + value: ...
  // have X want Y" - which viem shows as "Missing or invalid parameters" (a bundle user's report, 2026-11-05)
  const funds = /insufficient funds[^:]*(?::.*?have (\d+) want (\d+))?/i.exec(detail);
  if (funds) {
    const short = funds[1] && funds[2] ? ` (needs ${(Number(funds[2]) / 1e18).toPrecision(4)}, has ${(Number(funds[1]) / 1e18).toPrecision(4)})` : "";
    return `Not enough balance for this transaction plus its gas${short}. Lower the amount or add funds, then try again.`;
  }
  // ElysPad's relay refuses with its own plain words (nonce gap, balance, rate): show them as they are
  if (/nonce gap|Not enough HYPE|Too many transactions|relay unavailable/i.test(detail)) return detail;
  if (/chain ?id|active chain|network/i.test(detail)) {
    // the chain the request was for is the first id in the wallet's text ('Provided chainId "5042" must match …')
    const id = /(\d{3,})/.exec(detail)?.[1];
    const name = id === "5042" ? "Arc" : id === "99901" ? "Elysium" : "the network this page trades on";
    return `Your wallet is on a different network. Switch it to ${name}, then try again.`;
  }
  if (/gasPrice|maxFeePerGas|fee/i.test(detail)) return "The network refused the gas settings. Try again; the fee is re-read each time.";
  if (/account|from|address/i.test(detail)) return "Your wallet refused the request for this account. Reconnect the wallet shown on the page, then try again.";
  const why = [method, detail].filter(Boolean).join(": ");
  return `The wallet or network refused the request${why ? ` (${why})` : ""}. Reload the page and try again; if it repeats, make sure your wallet is on the right network.`;
}

/** Ink's nodes say "EVM error: OutOfFunds", under an error number for which viem only has "Transaction creation failed.". */
function outOfFunds(e: unknown): boolean {
  for (let x = e as { details?: unknown; message?: unknown; cause?: unknown } | null | undefined, i = 0; x && i < 8; x = x.cause as typeof x, i++) if (/OutOfFunds/i.test(`${x.details ?? ""} ${x.message ?? ""}`)) return true;
  return false;
}

/** The message to show for a failed trade: a known revert in plain words, else the wallet/RPC's own short text. */
export function explainTradeError(e: unknown): string {
  const sel = revertSelector(e);
  if (sel) return KNOWN[sel];
  if (outOfFunds(e)) return "Not enough balance for this transaction plus its gas. Lower the amount or add funds, then try again.";
  const bad = invalidParamsDetail(e);
  if (bad !== null) {
    // viem's long message carries the request body: name the method, so a report says which request it was
    const method = /"method":"(\w+)"/.exec(e instanceof Error ? e.message : "")?.[1] ?? "";
    return explainInvalidParams(bad, method);
  }
  const m = e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message : String(e);
  // A custom error viem decoded as text ("Execution reverted with reason: \u0004\K\u0002."): bytes, not words.
  const reason = /reverted with reason:\s*(.*)$/is.exec(m)?.[1] ?? "";
  if (reason && unreadable(reason)) return "The token or pool refused this trade without a readable reason. Refresh balances and try again; if it repeats, the token may limit trading right now.";
  return m.slice(0, 200);
}

/** A revert reason that is binary, not words (control characters, or under half letters/spaces). */
export function unreadable(reason: string): boolean {
  const r = reason.replace(/[.\s]+$/, "");
  if (!r) return true;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\ufffd]/.test(r)) return true;
  return (r.match(/[A-Za-z ]/g)?.length ?? 0) < r.length / 2;
}
