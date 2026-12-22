// The simple connect path (owner 2026-11-11: "M even struggling with connecting my crypto wallet, it's not simple ..
// needs to be simple"). Pure rules, no wallet SDK: which network a page wants, whether one tap can connect it straight
// away, and what a wallet's refusal means in words with the next step.
import { connectChoices, type Network, type WalletGroup } from "./core";
import { walletNetworksOnly } from "@/lib/walletChains";

/** The network the page you're on trades with: STARKPad is Starknet, a Solana / Sui / Aptos page its own, else EVM
 *  (one EVM connection covers every EVM chain). */
export function preferredNetwork(o: { starkpad?: boolean; chainKey?: string | null; kind?: string | null }): Network {
  if (o.starkpad) return "starknet";
  const k = (o.chainKey ?? "").toLowerCase();
  if (k.startsWith("solana")) return "solana";
  if (k.startsWith("starknet")) return "starknet";
  if (o.kind === "move" || k.startsWith("sui") || k.startsWith("aptos")) return k.startsWith("aptos") ? "aptos" : "sui";
  return "evm";
}

/** The networks a wallet can connect here (allowlist applied), the page's own first. */
export function choicesFor(g: Pick<WalletGroup, "networks" | "entries">, filter: Network | null, prefer: Network | null): Network[] {
  const all = walletNetworksOnly(connectChoices(g, filter));
  return prefer && all.includes(prefer) ? [prefer, ...all.filter((n) => n !== prefer)] : all;
}

/** What one tap on a wallet connects: the page's network when the wallet has it, its only network when it has one,
 *  else null (the wallet asks which). */
export function oneTapNetwork(g: Pick<WalletGroup, "networks" | "entries">, filter: Network | null, prefer: Network | null): Network | null {
  const c = choicesFor(g, filter, prefer);
  if (!c.length) return null;
  if (filter) return c.includes(filter) ? filter : null;
  if (prefer && c.includes(prefer)) return prefer;
  return c.length === 1 ? c[0] : null;
}

/** "Connect" with exactly ONE installed wallet that can connect the page's network: connect it with no list at all.
 *  Web wallets (WalletConnect) never count: they open a QR, a choice the visitor makes. */
export function autoPick(groups: readonly WalletGroup[], filter: Network | null, prefer: Network | null): { g: WalletGroup; net: Network } | null {
  const can = groups.filter((g) => !g.web && oneTapNetwork(g, filter, prefer) !== null);
  if (can.length !== 1) return null;
  return { g: can[0], net: oneTapNetwork(can[0], filter, prefer)! };
}

export type ConnectProblem = "declined" | "pending" | "locked" | "unsupported" | "other";

/** A wallet's error, sorted. (EIP-1193 4001 declined, -32002 a request already open, 4902 / 4200 chain or method the
 *  wallet lacks; every wallet words these differently, so the text is matched too.) */
export function classifyConnectError(e: unknown): ConnectProblem {
  const o = (e ?? {}) as { code?: unknown; cause?: { code?: unknown }; message?: unknown; shortMessage?: unknown };
  const code = Number(o.code ?? o.cause?.code);
  const m = `${String(o.shortMessage ?? "")} ${String(o.message ?? e ?? "")}`;
  if (code === 4001 || /reject|denied|declin|cancel|user (closed|abort)/i.test(m)) return "declined";
  if (code === -32002 || /already pending|already processing|request.*pending/i.test(m)) return "pending";
  if (/locked|unlock/i.test(m)) return "locked";
  if (code === 4902 || code === 4200 || /unrecognized chain|unsupported (chain|network)|not supported/i.test(m)) return "unsupported";
  return "other";
}

/** The line shown under the wallet, with the next step. `raw` is the wallet's own text, kept for "other". */
export function connectProblemText(p: ConnectProblem, wallet: string, raw = ""): string {
  switch (p) {
    case "declined": return `You declined in ${wallet}. Tap Connect to try again.`;
    case "pending": return `${wallet} already has a request waiting. Open ${wallet} and approve it there.`;
    case "locked": return `${wallet} is locked. Unlock it, then tap Connect again.`;
    case "unsupported": return `${wallet} can't connect this network. Pick another wallet below.`;
    default: return raw ? `${wallet}: ${raw}` : `${wallet} did not answer. Tap Connect to try again.`;
  }
}

/** Seconds of silence before the sheet says "open your wallet" (a locked or hidden wallet popup never answers). */
export const NO_ANSWER_HINT_MS = 10_000;

/** Phone with no wallet in the browser: reopen THIS page inside a wallet app (published deep-link formats only). */
export const MOBILE_HANDOFF: readonly { name: string; nets: readonly Network[]; link: (u: string) => string }[] = [
  { name: "MetaMask", nets: ["evm"], link: (u) => `https://link.metamask.io/dapp/${u.replace(/^https?:\/\//, "")}` }, // (the form its docs give, 2026-12-22)
  { name: "Phantom", nets: ["solana", "evm", "sui"], link: (u) => `https://phantom.app/ul/browse/${encodeURIComponent(u)}?ref=${encodeURIComponent(new URL(u).origin)}` },
  { name: "OKX Wallet", nets: ["evm", "solana", "sui", "aptos", "starknet"], link: (u) => `https://www.okx.com/download?deeplink=${encodeURIComponent(`okx://wallet/dapp/url?dappUrl=${encodeURIComponent(u)}`)}` },
  { name: "Trust Wallet", nets: ["evm", "solana"], link: (u) => `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(u)}` },
  { name: "Coinbase Wallet", nets: ["evm", "solana"], link: (u) => `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(u)}` },
];

/**
 * Wallet apps with a published scheme that OPENS THE APP but no published link that opens a page in its browser
 * (checked 2026-12-08: Ready documents `ready://`, docs.ready.co "Argent Mobile for your React Native app"; Braavos
 * publishes neither). One tap copies this page's link and opens the app; the visitor pastes it in the app's browser.
 */
export const APP_OPEN: readonly { name: string; nets: readonly Network[]; scheme: string }[] = [
  { name: "Ready", nets: ["starknet"], scheme: "ready://" },
];
export const appOpensFor = (net: Network) => APP_OPEN.filter((h) => h.nets.includes(net));

/** The hand-offs that can connect `net`, in that order. */
export const handoffsFor = (net: Network) => MOBILE_HANDOFF.filter((h) => h.nets.includes(net));

/** Right after an EVM connect from the sheet (≤ 15 s) on a page whose chain the wallet is not on: switch once. */
export function shouldAutoSwitch(jc: { net: Network; at: number } | null | undefined, wrong: boolean, doneAt: number, now: number): boolean {
  return !!jc && jc.net === "evm" && wrong && jc.at !== doneAt && now - jc.at <= 15_000;
}
