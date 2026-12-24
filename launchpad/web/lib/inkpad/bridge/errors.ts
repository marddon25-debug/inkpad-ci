// What an error from a wallet or a node means for the money. Wallets wrap errors in errors: all of them are read.
interface E { name?: string; code?: number | string; shortMessage?: string; details?: string; message?: string; cause?: unknown }
const all = (e: unknown): E[] => { const l: E[] = []; for (let x = e; x && l.length < 8; x = (x as E).cause) l.push(typeof x === "object" ? (x as E) : { message: String(x) }); return l.length ? l : [{}]; };
const text = (e: unknown): string => all(e).map((x) => `${x.shortMessage ?? ""} ${x.details ?? ""} ${x.shortMessage || x.details ? "" : x.message ?? ""}`).join(" ");

/** A clear no from the person: nothing was sent. */
export const isNo = (e: unknown): boolean => all(e).some((x) => x.code === 4001 || x.code === 5000 || x.code === "ACTION_REJECTED" || x.name === "UserRejectedRequestError") || /user (rejected|denied|refused|cancel)|(rejected|denied|cancelled|canceled) by (the )?user/i.test(text(e));

/** How the nodes of the seventeen networks say that the wallet cannot pay for it (asked one by one, 2026-12-22). */
const BROKE = /insufficient (funds|balance)|out ?of ?funds/i;
const EARLY = new Set(["ConnectorAccountNotFoundError", "ConnectorChainMismatchError", "ConnectorNotConnectedError", "ConnectorUnavailableReconnectingError", "ChainMismatchError", "ChainNotFoundError", "AccountNotFoundError", "InsufficientFundsError"]);
/** It never left: the wallet was not reached, or no node would take it for lack of money. Everything else that is not a
 *  clear no may have been sent. */
export const notSent = (e: unknown): boolean => all(e).some((x) => EARLY.has(x.name ?? "")) || BROKE.test(text(e));

/** What a dry run's error says: the transfer would fail, the wallet cannot pay for it, or the node did not answer. */
export function trialSays(e: unknown): "reverts" | "poor" | "unread" {
  const t = text(e);
  if (BROKE.test(t) || /exceeds (the |transaction sender account )?balance/i.test(t)) return "poor";
  return /revert|execution (failed|error)|out of gas|invalid opcode|gas required exceeds|always failing|bad instruction/i.test(t) || all(e).some((x) => x.name === "ExecutionRevertedError") ? "reverts" : "unread";
}
/** What the site's guard and the wallet library say in their own words, said plainly. */
const PLAIN: readonly (readonly [RegExp, string])[] = [
  [/account, connector or network changed|current chain of the (wallet|connector)|not found for connector/i, "Your wallet is on another account or network. Nothing was sent."],
  [/connector (not connected|not found|"[^"]*" unavailable)|connect a wallet first|not been authorized by the user/i, "Your wallet is not connected any more. Nothing was sent."],
  [/already pending|resource not available/i, "Your wallet has another question open. Answer that one first."],
  [/attempting to switch chain/i, "Your wallet did not change its network. Nothing was sent."],
  // (only an approval is waited for here, three minutes long: a busy network can take more)
  [/timed out while waiting for transaction/i, "Your approval is still on its way. Press again when it has arrived."],
  [/total cost .*exceeds the balance|insufficient (funds|balance)|out ?of ?funds/i, "Not enough in your wallet, gas included. Nothing was sent."],
];
/** One short line of it for the page. */
export const line = (e: unknown): string => {
  const t = text(e), known = PLAIN.find(([re]) => re.test(t)), m = all(e).find((x) => x.shortMessage || x.message);
  return known?.[1] ?? (String(m?.shortMessage ?? m?.message ?? "").split("\n")[0].slice(0, 140) || "Your wallet gave an error. Nothing was sent.");
};
