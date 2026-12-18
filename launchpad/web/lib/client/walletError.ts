"use client";
/**
 * Wallet and RPC errors, readable. Wallets pass node errors through verbatim (a Starknet fee
 * estimate failure is several KB of nested JSON and contract traces); a person needs the one
 * line that says what happened. Cancels stay recognisable to callers (they match /reject/).
 * Messages this app wrote itself ("… - nothing was sent.") are already readable: kept as is.
 */
export function walletError(e: unknown): string {
  const raw = String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e ?? "");
  const code = typeof (e as { code?: unknown })?.code === "string" ? String((e as { code: string }).code) : "";
  if (/user (rejected|denied)|rejected the request|request rejected|cancel|USER_REFUSED_OP/i.test(raw + " " + code)) return "Request rejected in your wallet";
  // Starknet wallet API catch-alls (Argent: "An error occurred (UNKNOWN_ERROR)"): the wallet stopped before signing
  if (/UNKNOWN_ERROR/.test(raw + " " + code)) return "Your wallet stopped before signing (it reported an unknown error) - nothing was sent. Unlock the wallet, check it is on Starknet Mainnet with this account selected, then try again.";
  if (/^(Error:\s*)?Timeout\b/i.test(raw.trim()) || /request timed out/i.test(raw)) return "Your wallet didn't answer in time - nothing was sent. Open the wallet, approve or close any waiting request, then try again.";
  // Braavos / OKX one-liners when the request is closed or their own check fails
  if (/^(Error:\s*)?Execute failed\.?$/i.test(raw.trim())) return "Your wallet didn't send it (it said \"Execute failed\") - nothing was sent. If you didn't close it, unlock the wallet and try again.";
  if (/^(Error:\s*)?Signature failed\.?$/i.test(raw.trim())) return "Your wallet didn't sign (closed or failed) - nothing was sent.";
  if (/NOT_ALLOWED|not authorized|unauthorized/i.test(raw) && raw.length < 200) return "This site isn't connected in your wallet yet - reconnect the wallet, then try again.";
  if (/nothing was sent|nothing was swapped/i.test(raw) && raw.length < 400) return raw;
  // EVM first: viem / MetaMask wrappers.
  const evm = /execution reverted(?::\s*([^"\\\n]{1,90}))?/i.exec(raw);
  if (evm) return `The transaction would revert${evm[1] ? ` (${evm[1].trim()})` : ""} - nothing was sent.`;
  if (/insufficient funds/i.test(raw)) return "Not enough native coin in this wallet to pay the network fee.";
  // Starknet: only when the error really comes from a Starknet node or wallet.
  const starknet = /starknet_|STARKNET|execution_error|Transaction execution has failed|contract address: 0x[0-9a-f]{50,}|class hash/i.test(raw);
  if (starknet) {
    const felt = [...raw.matchAll(/\('([^']{2,40})'\)/g)].map((m) => m[1]).pop();
    const cairo = /(u256_sub Overflow|Insufficient [a-z ]+balance|ERC20: [a-z ]+)/i.exec(raw)?.[1];
    const why = cairo ?? felt;
    return `The transaction would fail on Starknet${why ? ` (${why.replace(/u256_sub Overflow/i, "not enough balance")})` : ""} - nothing was sent. Try again in a moment, or try a smaller amount.`;
  }
  const line = raw.split("\n")[0].replace(/^(Error:\s*)+/, "").trim();
  return line.length > 220 ? line.slice(0, 200) + "…" : line || "Something went wrong - try again.";
}
