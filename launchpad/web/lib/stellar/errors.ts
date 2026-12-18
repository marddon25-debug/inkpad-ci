// Plain-English reasons for what Soroban, the pad, its tokens, the XLM asset contract and the
// wallets refuse. A host error names the contract that raised it in its diagnostic log, so the
// code is mapped by WHO raised it (pad #5 is BadName, a launch token's #5 is GuardedRecipient).
// Pure: no SDK import.

export const PAD_ERRORS: Record<number, string> = {
  1: "The pad's configuration refuses this launch (graduation fee vs. starting liquidity).",
  2: "New launches are paused on this pad right now. Trading still works.",
  3: "Only the pad admin can do that.",
  4: "There is no pending admin to accept.",
  5: "Name: 1 to 32 plain characters without < > \" ' `, no leading, trailing or double spaces, and not a reserved name (XLM, USDC, Stellar, Tether…).",
  6: "Ticker: 1 to 10 letters or digits, and not a reserved one (XLM, USDC, USDT, EURC, PYUSD, AQUA… or those plus digits/E).",
  7: "Image: an https://, ipfs:// or ar:// link of at most 256 plain characters.",
  8: "Website: empty, or an https://, ipfs:// or ar:// link of at most 256 plain characters.",
  9: "Description: at most 500 plain characters (no emoji, accented letters or < > \" ' `).",
  10: "The create fee went up since you opened this page. Reload to see the new fee.",
  11: "Starting virtual liquidity must be whole XLM, at least the pad's floor.",
  12: "This token was not launched on this pad.",
  13: "This market has graduated: it now trades on its Soroswap pool.",
  14: "Enter an amount above zero.",
  15: "That amount is too small to trade.",
  16: "The price moved past your slippage limit. Nothing was spent; get a fresh quote and try again.",
  17: "The curve does not hold enough XLM for that sale. Sell less.",
  18: "That amount is too large.",
  19: "The pad refused a state that would break its accounting. Nothing was spent.",
  20: "The pool was seeded by someone else; the pad refuses to graduate into it. Sells keep working.",
  21: "Too many markets requested at once.",
  22: "The pad's launch terms changed since you reviewed them. Reload to see the new terms.",
  29: "That bundle is malformed: 1 to 200 wallets, one amount and one minimum each, and the pad itself cannot be a recipient.",
  30: "A market's platform fee can only be lowered, never raised.",
  31: "This market has not graduated yet: sell on the bonding curve.",
};

export const TOKEN_ERRORS: Record<number, string> = {
  1: "Negative amounts are not allowed.",
  2: "You hold fewer tokens than that.",
  3: "The allowance is too small.",
  4: "That allowance expiry is in the past.",
  5: "Before graduation, nobody can send this token into its future pool.",
  6: "Only the launchpad can do that.",
  7: "That amount is too large.",
  8: "The platform fee is above the 6% cap.",
  9: "This token's platform fee can only be lowered, never raised.",
  10: "This token pays its on-chain platform fee on top of every sell into its Soroswap pool, so a sell through a router or aggregator must leave room for it: sell a little less than your whole balance, or sell 100% on this site (the fee then comes out of the amount).",
};

/** The Stellar Asset Contract (native XLM) error codes. */
export const SAC_ERRORS: Record<number, string> = {
  4: "The wallet did not authorise the XLM transfer.",
  6: "This account does not exist on the network yet. Fund it with XLM first.",
  8: "Negative amounts are not allowed.",
  9: "The XLM allowance is too small.",
  10: "Not enough XLM in this account for that amount (the network keeps a minimum balance per account).",
  11: "This account's XLM is frozen.",
  12: "That XLM amount is too large.",
  13: "This account cannot hold that asset.",
};

/** Soroswap router / pair errors that matter to a trader. */
const SOROSWAP_HINTS: [RegExp, string][] = [
  [/insufficient.?output|InsufficientOutputAmount|#(?:4|5)\b/i, "The pool price moved past your slippage limit. Nothing was spent; get a fresh quote and try again."],
  [/expired|deadline/i, "The swap's deadline passed. Try again."],
];

export interface HostErrorInfo {
  kind: string; // Contract | Auth | Budget | Storage | Value | WasmVm | Context | ...
  code: number | null;
  detail: string | null;
  /** The contract that first raised it (the oldest error event), when the log names one. */
  contract: string | null;
}

/** Parse "HostError: Error(Contract, #16)" plus its diagnostic log. */
export function parseHostError(text: string): HostErrorInfo | null {
  const head = /Error\((\w+), (?:#(\d+)|(\w+))\)/.exec(text);
  if (!head) return null;
  const kind = head[1];
  const code = head[2] ? Number(head[2]) : null;
  const detail = head[3] ?? null;
  // Log lines are newest first: the LAST matching line is where the error started.
  let contract: string | null = null;
  const re = /contract:(C[A-Z2-7]{55}), topics:\[error, Error\((\w+), (?:#(\d+)|(\w+))\)\]/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[2] === kind && (code === null || Number(m[3]) === code)) contract = m[1];
  }
  return { kind, code, detail, contract };
}

export interface ErrorContext {
  padId: string;
  xlmSac: string;
  router?: string;
  /** What was being attempted: picks the map when the log names no contract. */
  action?: "create" | "trade" | "swap" | "view" | "claim";
}

function messageOf(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object") {
    const o = e as { message?: unknown; error?: unknown; code?: unknown };
    if (typeof o.message === "string" && o.message) return o.message;
    if (typeof o.error === "string") return o.error;
    try { return JSON.stringify(e); } catch { /* fallthrough */ }
  }
  return String(e);
}

const TX_RESULTS: [RegExp, string][] = [
  [/txInsufficientBalance|tx_insufficient_balance/i, "Not enough XLM to pay the network fee."],
  [/txBadSeq|tx_bad_seq/i, "Your account sent another transaction meanwhile. Try again."],
  [/txInsufficientFee|tx_insufficient_fee/i, "The network is busy and the fee was too low. Try again."],
  [/txTooLate|tx_too_late/i, "The transaction expired before it was included. Try again."],
  [/txNoAccount|tx_no_account|account not found|not found.*account/i, "This account does not exist on the network yet. Fund it with XLM first."],
  [/resource.*(limit|exceed)|ExceededLimit/i, "The transaction needs more resources than the network allows."],
];

/** One plain sentence for any failure on the Stellar path. */
export function explainStellarError(e: unknown, ctx: ErrorContext): string {
  const text = messageOf(e);
  if (/reject|declin|denied|cancel|closed the|user refused|not allowed by the user/i.test(text) && !/HostError/.test(text)) {
    return "You declined in your wallet. Nothing was sent.";
  }
  const h = parseHostError(text);
  if (h) {
    if (h.kind === "Contract" && h.code !== null) {
      const by = h.contract;
      if (by === ctx.padId) return PAD_ERRORS[h.code] ?? `The pad refused (error ${h.code}).`;
      if (by === ctx.xlmSac) return SAC_ERRORS[h.code] ?? `The XLM contract refused (error ${h.code}).`;
      if (by && ctx.router && by === ctx.router) {
        for (const [re, msg] of SOROSWAP_HINTS) if (re.test(text)) return msg;
        return `Soroswap refused the swap (error ${h.code}).`;
      }
      if (by) {
        // a launch token's levy refusal inside a swap (token codes are 1-10, Soroswap pair codes 101+)
        if (ctx.action === "swap" && h.code >= 8 && h.code <= 10) return TOKEN_ERRORS[h.code];
        if (ctx.action === "swap") return `Soroswap refused the swap (error ${h.code}).`;
        return TOKEN_ERRORS[h.code] ?? `The token contract refused (error ${h.code}).`;
      }
      // No contract named: pick by what was attempted.
      if (ctx.action === "swap") return `Soroswap refused the swap (error ${h.code}).`;
      return PAD_ERRORS[h.code] ?? `The contract refused (error ${h.code}).`;
    }
    if (h.kind === "Auth") return "The transaction was not authorised by the right account. Reconnect your wallet and try again.";
    if (h.kind === "Budget") return "The transaction needs more resources than the network allows.";
    if (h.kind === "Storage" && /Archived|archived/.test(text)) return "Some of this market's data is archived on the network; it needs restoring first (try again in a moment).";
    return `The network refused the transaction (${h.kind}${h.code !== null ? ` #${h.code}` : h.detail ? `, ${h.detail}` : ""}).`;
  }
  for (const [re, msg] of TX_RESULTS) if (re.test(text)) return msg;
  if (/timed? ?out|could not be reached|no RPC answered|HTTP 5\d\d|without JSON|latency/i.test(text)) {
    return "The Stellar network could not be reached right now. Nothing was sent; try again in a moment.";
  }
  return text.length > 220 ? `${text.slice(0, 220)}…` : text;
}
