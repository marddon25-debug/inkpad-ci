"use client";
// Sends one transaction from the connected EVM wallet on ANY chain (the bridge reaches 55, more
// than the app's wagmi chain list): switch the wallet to the chain, adding it first when the
// wallet doesn't know it, then eth_sendTransaction. Raw EIP-1193 so no chain table is needed.
type Eip1193 = { request: (a: { method: string; params?: unknown[] }) => Promise<unknown> };

export interface EvmChainInfo { chainId: number; name: string; native: string; rpcUrls: string[]; explorerTx?: string }

/** Switches the wallet to `chain` (adding it first if unknown) and returns its provider. */
export async function ensureChain(connector: { getProvider: () => Promise<unknown> } | undefined, chain: EvmChainInfo): Promise<Eip1193> {
  if (!connector) throw new Error("connect your wallet first");
  const p = (await connector.getProvider()) as Eip1193;
  const hex = "0x" + chain.chainId.toString(16);
  const current = String(await Promise.resolve().then(() => p.request({ method: "eth_chainId" })).catch(() => ""));
  if (current.toLowerCase() === hex) return p;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    const code = (e as { code?: number })?.code;
    const unknown = code === 4902 || code === -32603 || /unrecognized|not added|unknown chain/i.test(String((e as Error)?.message));
    if (!unknown || !chain.rpcUrls.length) throw e;
    const explorer = chain.explorerTx ? chain.explorerTx.replace(/\/tx\/\{0\}.*$/, "") : undefined;
    await p.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: hex, chainName: chain.name, nativeCurrency: { name: chain.native, symbol: chain.native, decimals: 18 }, rpcUrls: chain.rpcUrls, ...(explorer ? { blockExplorerUrls: [explorer] } : {}) }],
    });
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  }
  return p;
}

/** Waits for a receipt through the wallet's own node (any chain); throws on revert. */
export async function waitReceipt(p: Eip1193, hash: string, timeoutMs = 300_000): Promise<{ logs: { address: string; topics: string[]; data: string }[] }> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = (await Promise.resolve().then(() => p.request({ method: "eth_getTransactionReceipt", params: [hash] })).catch(() => null)) as { status?: string; logs?: { address: string; topics: string[]; data: string }[] } | null;
    if (r && r.status) {
      if (BigInt(r.status) !== 1n) throw new Error("the transaction reverted on chain - nothing was swapped");
      return { logs: r.logs ?? [] };
    }
    await new Promise((res) => setTimeout(res, 2000));
  }
  throw new Error("still waiting for the transaction - check your wallet's activity");
}

/** ERC-20 allowance(owner, spender) through the wallet's node. */
export async function allowance(p: Eip1193, token: string, owner: string, spender: string): Promise<bigint> {
  const data = "0xdd62ed3e" + owner.slice(2).toLowerCase().padStart(64, "0") + spender.slice(2).toLowerCase().padStart(64, "0");
  const r = await p.request({ method: "eth_call", params: [{ to: token, data }, "latest"] });
  return BigInt(String(r) === "0x" ? "0x0" : String(r));
}

/** approve(spender, amount) calldata. */
export const approveData = (spender: string, amount: bigint) => "0x095ea7b3" + spender.slice(2).toLowerCase().padStart(64, "0") + amount.toString(16).padStart(64, "0");

/** The amount of `token` a receipt's Transfer logs moved TO `owner` (exact fill of a swap). */
export function receivedIn(logs: { address: string; topics: string[]; data: string }[], token: string, owner: string): bigint {
  const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const o = owner.slice(2).toLowerCase().padStart(64, "0");
  return logs.filter((l) => l.address.toLowerCase() === token.toLowerCase() && l.topics[0]?.toLowerCase() === T && l.topics[2]?.toLowerCase().endsWith(o)).reduce((s, l) => s + BigInt(l.data), 0n);
}

export async function sendOnChain(
  connector: { getProvider: () => Promise<unknown> } | undefined,
  from: string,
  chain: EvmChainInfo,
  tx: { to: string; data: string; value: string },
): Promise<string> {
  if (!connector) throw new Error("connect your wallet first");
  const p = (await connector.getProvider()) as Eip1193;
  const hex = "0x" + chain.chainId.toString(16);
  const current = String(await Promise.resolve().then(() => p.request({ method: "eth_chainId" })).catch(() => ""));
  if (current.toLowerCase() !== hex) {
    try {
      await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
    } catch (e) {
      const code = (e as { code?: number })?.code;
      const unknown = code === 4902 || code === -32603 || /unrecognized|not added|unknown chain/i.test(String((e as Error)?.message));
      if (!unknown || !chain.rpcUrls.length) throw e;
      const explorer = chain.explorerTx ? chain.explorerTx.replace(/\/tx\/\{0\}.*$/, "") : undefined;
      await p.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: hex, chainName: chain.name, nativeCurrency: { name: chain.native, symbol: chain.native, decimals: 18 }, rpcUrls: chain.rpcUrls, ...(explorer ? { blockExplorerUrls: [explorer] } : {}) }],
      });
      await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
    }
  }
  const hash = await p.request({ method: "eth_sendTransaction", params: [{ from, to: tx.to, data: tx.data, value: tx.value === "0" ? "0x0" : tx.value }] });
  return String(hash);
}

/** Error(string) / Panic reasons out of an eth_call failure, whatever shape the wallet wraps it in. */
function revertReason(e: unknown): string {
  const seen = new Set<unknown>();
  const hexes: string[] = [];
  const texts: string[] = [];
  const walk = (x: unknown) => {
    if (!x || seen.has(x)) return;
    seen.add(x);
    if (typeof x === "string") {
      if (/^0x[0-9a-fA-F]{8,}$/.test(x)) hexes.push(x);
      else texts.push(x);
      return;
    }
    if (typeof x === "object") for (const v of Object.values(x as Record<string, unknown>)) walk(v);
  };
  walk(e);
  walk((e as Error)?.message);
  for (const h of hexes) {
    if (h.startsWith("0x08c379a0") && h.length >= 138) {
      const len = Number(BigInt("0x" + h.slice(74, 138)));
      const bytes = h.slice(138, 138 + len * 2);
      try {
        return new TextDecoder().decode(Uint8Array.from(bytes.match(/../g) ?? [], (b) => parseInt(b, 16)));
      } catch {
        /* fall through */
      }
    }
    if (h.startsWith("0x4e487b71")) return "arithmetic check failed (amount too large?)";
  }
  const t = texts.map((s) => /execution reverted:?\s*([^"\n]{0,90})/i.exec(s)?.[1]).find((s) => s !== undefined);
  return (t ?? "").trim();
}

/**
 * Dry-runs `tx` through the wallet's own node (eth_call from the user) BEFORE the wallet is asked
 * to sign, so a step that would revert is explained here instead of surfacing as MetaMask's
 * "This transaction was reverted during simulation". A just-mined approval can lag on the
 * wallet's node, so a revert is re-checked twice before it counts.
 */
export async function preflight(p: Eip1193, tx: { from: string; to: string; data?: string; value?: string }, what: string): Promise<void> {
  for (let k = 0; k < 3; k++) {
    try {
      await p.request({ method: "eth_call", params: [{ from: tx.from, to: tx.to, data: tx.data ?? "0x", value: tx.value ?? "0x0" }, "latest"] });
      return;
    } catch (e) {
      const code = (e as { code?: number })?.code;
      // Not a revert (node hiccup, method unsupported): let the wallet's own check decide.
      if (code !== undefined && code !== 3 && code !== -32000 && code !== -32603 && code !== -32015) return;
      if (k < 2) {
        await new Promise((r) => setTimeout(r, 2500));
        continue;
      }
      const why = revertReason(e);
      throw new Error(`${what} would fail${why ? ` (${why})` : ""} - nothing was sent.`);
    }
  }
}

/** ERC-20 balanceOf(owner) through the wallet's node. */
export async function tokenBalance(p: Eip1193, token: string, owner: string): Promise<bigint> {
  const r = await p.request({ method: "eth_call", params: [{ to: token, data: "0x70a08231" + owner.slice(2).toLowerCase().padStart(64, "0") }, "latest"] });
  return BigInt(String(r) === "0x" ? "0x0" : String(r));
}

/**
 * `tx` with a gas limit that has room: the node's estimate +30% +30k. Wallets often sign with
 * the bare estimate, and aggregator routes that hand gas down to nested calls (63/64 rule) can
 * then run out mid-swap: a reverted transaction the user still pays for. No estimate = no
 * change (the wallet estimates as before).
 */
export async function withGasRoom<T extends { from: string; to: string; data?: string; value?: string }>(p: Eip1193, tx: T): Promise<T & { gas?: string }> {
  try {
    const est = BigInt(String(await p.request({ method: "eth_estimateGas", params: [{ from: tx.from, to: tx.to, data: tx.data ?? "0x", value: tx.value ?? "0x0" }] })));
    if (est <= 0n) return tx;
    return { ...tx, gas: "0x" + ((est * 13n) / 10n + 30_000n).toString(16) };
  } catch {
    return tx;
  }
}
