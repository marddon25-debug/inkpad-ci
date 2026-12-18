// Arc v4 bundle: ArcV4Launcher makes ONE opening buy to the creator (launch tx, atomic, no
// front-run). The bundle is that buy sized to the sum of the rows, then plain token.transfer
// calls from the creator, pro-rata. No approvals anywhere: an approval to Multicall3 (or any
// public contract) lets anyone pull the tokens with transferFrom.
import { encodeFunctionData, getAddress, isAddress, parseAbi, type Address, type Hex } from "viem";
import { recipientBlockReason } from "@/lib/recipientSafety";

function arcUsdcUnits(value: string, label: string): bigint {
  if (!/^(?:0|[1-9]\d{0,15})(?:\.\d{1,6})?$/.test(value.trim())) throw new Error(`${label} must be a USDC amount with at most 6 decimals.`);
  const [w, f = ""] = value.trim().split(".");
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0"));
}

export const ERC20_TRANSFER_ABI = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);
export interface ArcBundleRow { address: string; amount: string } // amount: USDC, or % when pct
export interface ArcBundleLeg { to: Address; usdc: bigint; tokens: bigint }

/** Rows → USDC per wallet (6 dp). `pct` rows split `totalUsdc` by percent (dust to the last row). */
export function arcBundleUsdc(rows: ArcBundleRow[], pct = false, totalUsdc = "0"): { to: Address; usdc: bigint }[] {
  if (!rows.length) throw new Error("Add at least one bundle wallet.");
  const seen = new Set<string>();
  const addrs = rows.map((r, i) => {
    if (!isAddress(r.address.trim())) throw new Error(`Row ${i + 1}: not an address.`);
    { const blocked = recipientBlockReason(r.address.trim()); if (blocked) throw new Error(`Row ${i + 1}: ${blocked}`); }
    const a = getAddress(r.address.trim());
    if (seen.has(a)) throw new Error(`Row ${i + 1}: duplicate wallet.`);
    seen.add(a);
    return a;
  });
  if (!pct) return addrs.map((to, i) => ({ to, usdc: arcUsdcUnits(rows[i].amount || "0", `Row ${i + 1}`) }));
  const total = arcUsdcUnits(totalUsdc, "Bundle total");
  const bps = rows.map((r, i) => {
    const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(r.amount.trim());
    if (!m) throw new Error(`Row ${i + 1}: % with at most 2 decimals.`);
    return BigInt(m[1]) * 100n + BigInt((m[2] ?? "").padEnd(2, "0"));
  });
  if (bps.reduce((a, b) => a + b, 0n) !== 10_000n) throw new Error("Percentages must add up to 100%.");
  const out = addrs.map((to, i) => ({ to, usdc: (total * bps[i]) / 10_000n }));
  out[out.length - 1].usdc += total - out.reduce((a, b) => a + b.usdc, 0n);
  return out;
}

/** initialBuyUsdc for the launch = the sum of the bundle. */
export const arcBundleTotal = (legs: { usdc: bigint }[]) => legs.reduce((a, b) => a + b.usdc, 0n);

/** Pro-rata token split of what the opening buy returned; floor rounding dust stays with the creator. */
export function arcBundleSplit(legs: { to: Address; usdc: bigint }[], tokensOut: bigint): { legs: ArcBundleLeg[]; dust: bigint } {
  const total = arcBundleTotal(legs);
  if (total === 0n) throw new Error("The bundle is empty.");
  const out = legs.map((l) => ({ ...l, tokens: (tokensOut * l.usdc) / total }));
  return { legs: out, dust: tokensOut - out.reduce((a, b) => a + b.tokens, 0n) };
}

/** Max-wallet cap (LaunchToken.maxWalletTokens, 0 = off): null when fine, else the binding message. */
export function arcBundleCapError(amounts: bigint[], maxWalletTokens: bigint, fmt: (v: bigint) => string = String): string | null {
  if (maxWalletTokens === 0n) return null;
  const over = amounts.findIndex((a) => a > maxWalletTokens);
  return over < 0 ? null : `Max wallet is ${fmt(maxWalletTokens)} tokens; wallet ${over + 1} would get ${fmt(amounts[over])}.`;
}

/** Bundle fee: 3% of the bundle USDC in total by default (owner rule 2026-10-29; was 1%). The opening buy already paid `inTxBps`
 *  (the fee router's live app fee) inside the launch tx, so only the difference is sent; never
 *  double-charged.
 *
 *  A LIVE binding, not a const: the platform owner sets it at runtime (0-10%) through the
 *  durable store (lib/server/platformSettings.ts), and the browser writes the session's value in
 *  with `setArcBundleFeeBps` (lib/client/appFeeLive.ts). Both callers - this module's own
 *  `arcBundleFee`, and the create page that imports it - read this binding, so one update reaches
 *  them with no redeploy. Starts at 3% until the live value is known. */
export let ARC_BUNDLE_FEE_BPS = 300n;

/** Replace the live Arc bundle fee (bps). Clamped to 0-10% (1000 bps); a non-integer or negative
 *  value is ignored, leaving the current rate (fail closed: never a silent wrong fee). Returns the
 *  rate now in force, in bps. */
export function setArcBundleFeeBps(raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,7}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (Number.isInteger(n) && n >= 0) ARC_BUNDLE_FEE_BPS = BigInt(Math.min(n, 1000));
  return Number(ARC_BUNDLE_FEE_BPS);
}

/** The live Arc bundle fee, in bps. */
export function getArcBundleFeeBps(): number {
  return Number(ARC_BUNDLE_FEE_BPS);
}

export function arcBundleFee(totalUsdc: bigint, inTxBps: number | bigint): bigint {
  const inTx = BigInt(inTxBps);
  return inTx >= ARC_BUNDLE_FEE_BPS ? 0n : (totalUsdc * (ARC_BUNDLE_FEE_BPS - inTx)) / 10_000n;
}
export interface ArcBundleFee { usdc: Address; recipient: Address; amount: bigint }

/** The only calls the distribution ever makes: token.transfer(to, amount), plus the bundle fee as a
 *  USDC transfer FIRST (its status slot is `legs.length`). Zero legs are skipped. */
export function arcBundleCalls(token: Address, legs: ArcBundleLeg[], fee?: ArcBundleFee | null): { to: Address; data: Hex; leg: number }[] {
  const feeCall = fee && fee.amount > 0n
    ? [{ to: fee.usdc, data: encodeFunctionData({ abi: ERC20_TRANSFER_ABI, functionName: "transfer", args: [fee.recipient, fee.amount] }), leg: legs.length }]
    : [];
  return [...feeCall, ...legs.flatMap((l, i) => l.tokens > 0n
    ? [{ to: token, data: encodeFunctionData({ abi: ERC20_TRANSFER_ABI, functionName: "transfer", args: [l.to, l.tokens] }), leg: i }]
    : [])];
}

/** Bulk paste: one wallet per line, "0xaddr" or "0xaddr amount" (space, comma or tab).
 *  Lines without an amount take `fallback`. Bad lines are returned, never silently dropped. */
export function parseBulkWallets(text: string, fallback = ""): { rows: { address: string; amount: string }[]; bad: string[] } {
  const rows: { address: string; amount: string }[] = [];
  const bad: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [addr, amt] = line.split(/[\s,;]+/);
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr ?? "") || (amt !== undefined && amt !== "" && !/^\d+(\.\d+)?$/.test(amt))) { bad.push(line); continue; }
    rows.push({ address: addr, amount: amt ?? fallback });
  }
  return { rows, bad };
}
