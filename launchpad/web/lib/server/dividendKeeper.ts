import "server-only";
import { createWalletClient, formatUnits, getAddress, http, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { clientsFor } from "@/lib/server/client";
import { getDividends } from "@/lib/server/arcDividends";
import { taxRows } from "@/lib/server/creatorTax";
import { kvClaim, kvLoad, kvSave, KV_ENABLED } from "@/lib/server/kv";
import os from "node:os";
import { quoteAmount } from "@/lib/arcQuoteFees";

// AUTO PAYOUTS. A gas-only keeper wallet (DIVIDEND_KEEPER_KEY, a Fly secret; never the platform fee
// wallet) pushes every holder's dividends to them on an interval: `claimFor(holder)` on the token's
// vault, which pays the HOLDER (never the caller) and runs `distribute()` first. The keeper holds only
// the USDC it spends on gas and can't touch dividends. Holders below the minimum payout are left for
// the next run (or their own Claim), so gas never eats a payout. Off when the key is not set.
const VAULT = parseAbi([
  "function claimFor(address holder) returns (uint256, uint256)",
  "function distribute()",
]);
const HOOK_ESCROW = parseAbi(["function redeemEscrow(address currency, address to) returns (uint256)"]);
// Older pads' RewardsVault: same calls, USDC-only (claimFor returns one amount).
const LEGACY_VAULT = parseAbi([
  "function claimFor(address holder) returns (uint256)",
  "function distribute()",
]);
// Owner rule (2026-10-24): once an hour, and only for a token whose dividend pool (unclaimed + waiting, USDC plus
// the token at market price) is worth at least $100. Then every holder owed at least $0.01 is paid (below that
// the gas costs more than the payout). Otherwise nothing is sent.
const MIN_USDC = BigInt(Math.round((Number(process.env.DIVIDEND_AUTO_MIN_USDC) || 0.01) * 1e6)); // per holder, 6 dp
const POOL_MIN_USD = Number(process.env.DIVIDEND_AUTO_POOL_USD) || 100;
const EVERY_MIN = Math.max(2, Number(process.env.DIVIDEND_AUTO_EVERY_MIN) || 60);
const MAX_PER_RUN = 40;
const MIN_GAS = 2n * 10n ** 16n; // 0.02 USDC (18-dp native gas)
/** A holder is paid only when the payout is worth at least this many times its gas: 526 payouts in a week cost 30 USDC
 *  of gas (~0.057 each) against a 0.01 USDC minimum, so the keeper spent more than many payouts were worth (audit R5T-5).
 *  The rest keep accruing and can still claim themselves. */
const PAYOUT_GAS_MULT = Number(process.env.DIVIDEND_GAS_MULT) || 10;

export type KeeperStatus = {
  enabled: boolean; address: string | null; gasUsdc: number | null;
  minUsdc: number; everyMin: number; poolMinUsd: number;
  lastRunAt: number | null; lastPaid: number; lastError: string | null; paidSinceBoot: number;
};
const st: KeeperStatus = {
  enabled: false, address: null, gasUsdc: null, minUsdc: Number(MIN_USDC) / 1e6, everyMin: EVERY_MIN, poolMinUsd: POOL_MIN_USD,
  lastRunAt: null, lastPaid: 0, lastError: null, paidSinceBoot: 0,
};
let running = false;

function account() {
  const k = process.env.DIVIDEND_KEEPER_KEY?.trim();
  if (!k || !/^0x[0-9a-fA-F]{64}$/.test(k)) return null;
  return privateKeyToAccount(k as Hex);
}

export function keeperAddress(): Address | null {
  return account()?.address ?? null;
}

let statusAt = 0;
export async function keeperStatus(): Promise<KeeperStatus> {
  // Read at most every 15 s: every /dividends answer includes it, and it costs a store read + an RPC call.
  if (Date.now() - statusAt < 15_000) return { ...st };
  statusAt = Date.now();
  // After the first read, refresh in the background and answer from memory (it cost ~0.5 s per page load).
  if (statusRead) { void refreshStatus().catch(() => {}); return { ...st }; }
  await refreshStatus();
  return { ...st };
}
let statusRead = false;
async function refreshStatus(): Promise<void> {
  statusRead = true;
  const acct = account();
  st.enabled = !!acct;
  st.address = acct?.address ?? null;
  // The run happens on whichever server claimed it: every server reports the last run from the store.
  if (KV_ENABLED) {
    const saved = await kvLoad<{ lastRunAt: number | null; lastPaid: number; lastError: string | null } | null>("dividend-keeper:status", null).catch(() => null);
    if (saved?.lastRunAt && (!st.lastRunAt || saved.lastRunAt > st.lastRunAt)) Object.assign(st, saved);
  }
  if (acct) {
    try { st.gasUsdc = Number(formatUnits(await clientsFor("arc-mainnet").publicClient.getBalance({ address: acct.address }), 18)); } catch { /* keep last */ }
  }
}

/** One pass: distribute waiting fees, then pay every holder at or above the minimum. */
export async function keeperTick(): Promise<{ paid: number; distributed: number; skipped?: string }> {
  const acct = account();
  if (!acct) return { paid: 0, distributed: 0, skipped: "no keeper key" };
  if (running) return { paid: 0, distributed: 0, skipped: "already running" };
  // Several servers run this app: only the one holding the lease pays out, so two never send the same
  // payouts. The lease expires on its own, so another server takes over if this one goes down.
  if (KV_ENABLED) {
    const me = process.env.FLY_MACHINE_ID || os.hostname();
    // One run per interval across all servers: the first to claim this interval's key runs it (the key
    // expires on its own). A renewing lease is not needed and can't lapse mid-run.
    const slot = Math.floor(Date.now() / (EVERY_MIN * 60_000));
    const ok = await kvClaim(`dividend-keeper:run:${slot}`, me, EVERY_MIN * 60 * 3).catch(() => false);
    if (!ok) return { paid: 0, distributed: 0, skipped: "another server holds the keeper lease" };
  }
  running = true;
  st.lastRunAt = Date.now();
  try {
    const pub = clientsFor("arc-mainnet").publicClient;
    // Blockdaemon: the public Arc RPC rate-limits (429) bursts of sends.
    const wallet = createWalletClient({ account: acct, chain: pub.chain, transport: http("https://rpc.blockdaemon.mainnet.arc.io") });
    const gas = await pub.getBalance({ address: acct.address });
    if (gas < MIN_GAS) { st.lastError = "keeper wallet is out of gas"; return { paid: 0, distributed: 0, skipped: "out of gas" }; }
    // The nonce advances only when a transaction was actually sent; after a failed send it is re-read, so a
    // send that died before broadcast never leaves a gap that strands the rest of the run.
    const resync = () => pub.getTransactionCount({ address: acct.address, blockTag: "pending" }).catch(() => nonce);
    let nonce = await pub.getTransactionCount({ address: acct.address, blockTag: "pending" });
    const gasPrice = await pub.getGasPrice();
    const data = await getDividends({ fresh: true });
    const hashes: Hex[] = [];
    let paid = 0, distributed = 0;
    const errors: string[] = [];
    // Never silent: every failed payout is logged and surfaced on /dividends (keeper.lastError).
    const note = (what: string, e: unknown) => {
      const m = `${what}: ${e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.message).slice(0, 140) : String(e).slice(0, 140)}`;
      errors.push(m); console.error(`[dividend-keeper] ${m}`);
    };
    const due0 = data.tokens.reduce((n, t) => n + (t.holders ?? []).length, 0);
    console.log(`[dividend-keeper] run: ${data.tokens.length} vaults, ${due0} holders read`);

    for (const t of data.tokens) {
      const tokUsd = (raw: string) => (Number(BigInt(raw) / 10n ** 12n) / 1e6) * t.priceUsd;
      // the quote side is USDC, or the Uni stock a pair trades against (its own decimals, at its USD price)
      const qDec = t.quoteDecimals ?? 6, qUsd = t.quoteUsd ?? 1;
      const qUsdOf = (raw: string) => quoteAmount(raw, qDec) * qUsd;
      const poolUsd = qUsdOf(t.unclaimedUsdc) + qUsdOf(t.waitingUsdc) + tokUsd(t.unclaimedToken) + tokUsd(t.waitingToken);
      if (poolUsd < POOL_MIN_USD) { console.log(`[dividend-keeper] ${t.symbol}: pool $${poolUsd.toFixed(2)} < $${POOL_MIN_USD}, nothing sent`); continue; }
      // Due = what the holder is owed, USDC plus the token dividends at market price, at or above the minimum.
      let min = Number(MIN_USDC) / 1e6;
      const owed = (h: { claimUsdc: string; claimToken: string }) => qUsdOf(h.claimUsdc) + (Number(BigInt(h.claimToken) / 10n ** 12n) / 1e6) * t.priceUsd;
      const candidates = (t.holders ?? []).filter((h) => owed(h) >= min);
      // never pay out less than PAYOUT_GAS_MULT x what the claim costs in gas (Arc gas is USDC: 18-dp native)
      if (candidates.length) {
        try {
          const g = await pub.estimateContractGas({ account: acct, address: t.vault, abi: t.kind === "rewards" ? LEGACY_VAULT : VAULT, functionName: "claimFor", args: [getAddress(candidates[0].holder)] });
          min = Math.max(min, (PAYOUT_GAS_MULT * Number(g * gasPrice)) / 1e18);
        } catch { /* the per-holder simulate below still guards each send */ }
      }
      const due = candidates.filter((h) => owed(h) >= min);
      // Fees waiting in the vault with nobody due yet: distribute so they show as claimable now.
      if (!due.length && qUsdOf(t.waitingUsdc) >= min) {
        try {
          await pub.simulateContract({ account: acct, address: t.vault, abi: VAULT, functionName: "distribute" });
          hashes.push(await wallet.writeContract({ address: t.vault, abi: VAULT, functionName: "distribute", nonce, chain: wallet.chain }));
          nonce++; distributed++;
        } catch (e) { note(`distribute ${t.symbol}`, e); nonce = await resync(); }
      }
      for (const h of due) {
        if (paid >= MAX_PER_RUN) break;
        const holder = getAddress(h.holder);
        try {
          const sim = t.kind === "rewards"
            ? await pub.simulateContract({ account: acct, address: t.vault, abi: LEGACY_VAULT, functionName: "claimFor", args: [holder] })
            : await pub.simulateContract({ account: acct, address: t.vault, abi: VAULT, functionName: "claimFor", args: [holder] });
          hashes.push(await wallet.writeContract({ ...(sim.request as Parameters<typeof wallet.writeContract>[0]), nonce, chain: wallet.chain }));
          nonce++; paid++;
        } catch (e) { note(`claimFor ${t.symbol} ${holder.slice(0, 8)}`, e); nonce = await resync(); } // that holder only; the rest still run
      }
    }
    // CREATOR TAX + PLATFORM FEES (owner rule 2026-10-26, same $100 bar): a launch's vault holding $100+ of undistributed
    // creator tax (incl. what the hook holds for it) is distributed - paid to its creator / marketing, holders credited;
    // platform fees the hook holds in kind ($100+) are redeemed to the platform wallet. Both calls can only pay those
    // receivers; the keeper only pays the gas.
    const touched = new Set(data.tokens.map((t) => t.vault.toLowerCase()));
    const tax = await taxRows(true).catch((e) => { note("creator-tax read", e); return []; });
    for (const r of tax) {
      if (r.creatorSideUsd >= POOL_MIN_USD && !touched.has(r.vault.toLowerCase())) {
        try {
          await pub.simulateContract({ account: acct, address: r.vault, abi: VAULT, functionName: "distribute" });
          hashes.push(await wallet.writeContract({ address: r.vault, abi: VAULT, functionName: "distribute", nonce, chain: wallet.chain }));
          nonce++; distributed++;
          console.log(`[dividend-keeper] ${r.symbol}: creator tax $${r.creatorSideUsd.toFixed(2)} distributed`);
        } catch (e) { note(`creator tax ${r.symbol}`, e); nonce = await resync(); }
      }
      if (r.platformSideUsd >= POOL_MIN_USD) {
        for (const [cur, held] of [[r.token, r.heldPlatformToken], [r.quote, r.heldPlatformUsdc]] as const) {
          if (BigInt(held) === 0n) continue;
          try {
            await pub.simulateContract({ account: acct, address: r.hook, abi: HOOK_ESCROW, functionName: "redeemEscrow", args: [cur, r.platform] });
            hashes.push(await wallet.writeContract({ address: r.hook, abi: HOOK_ESCROW, functionName: "redeemEscrow", args: [cur, r.platform], nonce, chain: wallet.chain }));
            nonce++; distributed++;
          } catch (e) { note(`platform fees ${r.symbol}`, e); nonce = await resync(); }
        }
      }
    }
    // Wait for every payout so the next read (and the page) reflects them.
    await Promise.all(hashes.map((hash) => pub.waitForTransactionReceipt({ hash, pollingInterval: 500, timeout: 60_000 }).catch(() => null)));
    const rcs = await Promise.all(hashes.map((hash) => pub.getTransactionReceipt({ hash }).catch(() => null)));
    const reverted = rcs.filter((r) => r && r.status !== "success").length;
    const unconfirmed = rcs.filter((r) => !r).length;
    if (reverted) errors.push(`${reverted} payout transaction(s) reverted`);
    if (unconfirmed) errors.push(`${unconfirmed} payout transaction(s) not confirmed yet`);
    const confirmed = rcs.filter((r) => r && r.status === "success").length - distributed;
    st.lastPaid = Math.max(0, confirmed);
    st.paidSinceBoot += Math.max(0, confirmed);
    st.lastError = errors.length ? errors.slice(0, 3).join(" · ") : null;
    console.log(`[dividend-keeper] paid ${st.lastPaid}, distributed ${distributed}, errors ${errors.length}`);
    void kvSave("dividend-keeper:status", { lastRunAt: st.lastRunAt, lastPaid: st.lastPaid, lastError: st.lastError }).catch(() => {});
    if (hashes.length) await getDividends({ fresh: true }).catch(() => null);
    return { paid, distributed };
  } catch (e) {
    st.lastError = e instanceof Error ? e.message.slice(0, 160) : "keeper run failed";
    throw e;
  } finally {
    running = false;
  }
}

export const KEEPER_EVERY_MS = EVERY_MIN * 60_000;
