// EVM + Starknet adapter: one /api/fees row (lib/fees.ts FeeRow, read server-side by
// lib/server/fees.ts) as the connected creator's view. Pure: no wallet, no fetch.
//
// What pays the creator, per the contracts (nothing here invents a call):
//  - LP fees: TimelockLocker.collectFees(token) (contracts/src/TimelockLocker.sol) pays the creator's
//    cut (creatorFeeBps less the platform's platformShareBps) and the platform's; permissionless.
//    STARKPad lockers' collect(id) / the curve pad's collect_lp_fees(token): the server builds the calls.
//  - Creator tax / trading-fee share: distribute() on the token's RewardsVault, or on the Arc v4
//    launch's ArcSplitVault (contracts/src/arc/v2/ArcSplitVault.sol), which first pulls the hook's
//    escrowed cuts; it pays the creator (or payee) and CREDITS the holders' slice to the holders.
//  - F-1 escrow: TimelockLocker.claimEscrow(asset, to) pays a fee booked when the transfer to `to`
//    failed. Router escrows are listed but not sent (router ABIs differ: claimEscrow(asset) vs (asset, to)).
import { encodeFunctionData, getAddress, parseAbi } from "viem";
import type { FeeAmount, FeeRow } from "@/lib/fees";
import {
  addTotals, itemsAsTotals, rawPositive, sameAddr,
  type ClaimAction, type CreatorFeeItem, type CreatorFeesView, type FeeSource, type FeeTotal,
} from "./types";

const COLLECT = parseAbi(["function collectFees(address token) returns (uint256, uint256)"]);
const DISTRIBUTE = parseAbi(["function distribute()"]);
const CLAIM_ESCROW = parseAbi(["function claimEscrow(address asset, address to) returns (uint256)"]);

const total = (a: FeeAmount): FeeTotal => ({ asset: a.asset, symbol: a.symbol, amountRaw: a.raw, decimals: a.decimals, usd: a.usd });

/** Is `wallet` the launch's creator or one of the addresses its creator share is paid to? */
export function isFeeRecipient(row: Pick<FeeRow, "creatorAddress" | "payees">, wallet: string | null | undefined): boolean {
  if (!wallet) return false;
  return sameAddr(wallet, row.creatorAddress) || (row.payees ?? []).some((p) => sameAddr(wallet, p));
}

/** Why there is nothing to claim, from the launch's LP state and what holds the creator share. */
export function whyNothingFeeRow(row: FeeRow): string {
  const sn = row.chain === "starknet";
  const vault = row.creator.vault;
  switch (row.lp.state) {
    case "unread":
      return "Could not be read right now. This is not zero: try again in a minute.";
    case "on-curve":
      if (sn) return "On the bonding curve: your creator fee is paid to you inside every trade. Nothing waits. LP fees start after graduation.";
      return vault
        ? "On the bonding curve: your tax share collects in the rewards vault as people trade. Nothing waiting yet. LP fees start after graduation."
        : "On the bonding curve: no LP fees until it graduates. Curve fees are paid out on each trade.";
    case "trade-fee":
      return "Accrues on every trade into the launch's split vault. Nothing waiting right now.";
    case "in-pool":
      return "LP fees compound inside the v2 pair. They cannot be claimed separately.";
    case "burned":
      return "The LP is burned. Its fees can never be collected by anyone.";
    case "withdrawn":
      return "The LP lock was released. Its fees go with the LP position.";
    case "none":
      return vault ? "No locked LP for this launch. Your tax share collects in the rewards vault as people trade. Nothing waiting yet." : "No locked LP position was found for this launch.";
    case "ok":
      if (row.lp.creatorTo === "community") return "Your LP fee share is routed to the holders (community mode). It is not yours to claim.";
      return "Accrues on trades. Nothing waiting yet.";
    default:
      return "Nothing waiting yet.";
  }
}

/** The creator's view of one fee row. `chainId` is the EVM chain id (absent on Starknet). */
export function fromFeeRow(row: FeeRow, opts: { wallet: string | null | undefined; chainId?: number }): CreatorFeesView {
  const items: CreatorFeeItem[] = [];
  const notes: string[] = [];
  const lp = row.lp;

  // ── LP fees (the creator's share) ──
  if (lp.state === "ok" && lp.creatorTo !== "community" && lp.collect) {
    let action: ClaimAction | undefined;
    if (lp.collect.kind === "evm" && opts.chainId !== undefined) {
      action = {
        kind: "evm", id: `collect:${lp.collect.to.toLowerCase()}:${row.token.toLowerCase()}`, label: `Collect LP fees (${row.symbol})`,
        chainId: lp.collect.chainId, to: lp.collect.to,
        data: encodeFunctionData({ abi: COLLECT, functionName: "collectFees", args: [getAddress(lp.collect.args[0])] }),
      };
    } else if (lp.collect.kind === "starknet") {
      action = { kind: "starknet", id: `collect:${row.token.toLowerCase()}`, label: `Collect LP fees (${row.symbol})`, calls: lp.collect.calls };
    }
    pushAmounts(items, "lp-fees", lp.creatorAmounts, lp.usd.creator, action);
    if (lp.creatorTo === "reassigned") notes.push("Your LP fee share is paid to the address the launch reassigned it to.");
  }

  // ── creator tax / trading-fee share waiting in the vault ──
  const vault = row.creator.vault;
  if (vault && vault.distribute && opts.chainId !== undefined && /^0x[0-9a-fA-F]{40}$/.test(vault.address)) {
    const source: FeeSource = lp.state === "trade-fee" ? "trade-fee" : "tax";
    const action: ClaimAction = {
      kind: "evm", id: `distribute:${vault.address.toLowerCase()}`, label: source === "trade-fee" ? `Pay out the split vault (${row.symbol})` : `Distribute the rewards vault (${row.symbol})`,
      chainId: opts.chainId, to: vault.address, data: encodeFunctionData({ abi: DISTRIBUTE, functionName: "distribute" }),
    };
    pushAmounts(items, source, vault.creatorAmounts, vault.creatorUsd, action);
    notes.push("Paying out the vault also credits the holders' slice to the holders. That slice is theirs, not yours, and is not counted here.");
  }

  // ── F-1 escrow booked to this wallet ──
  for (const e of row.creator.escrow?.entries ?? []) {
    if (!rawPositive(e.raw) || !sameAddr(e.holder, opts.wallet ?? "")) continue;
    const isLocker = e.kind === "locker" && opts.chainId !== undefined;
    items.push({
      source: "escrow", asset: e.asset, symbol: e.symbol, amountRaw: e.raw, decimals: e.decimals, usd: e.usd,
      claim: isLocker ? {
        kind: "evm", id: `escrow:${e.contract.toLowerCase()}:${e.asset.toLowerCase()}:${e.holder.toLowerCase()}`, label: `Retry held payout (${e.symbol})`,
        chainId: opts.chainId!, to: e.contract,
        data: encodeFunctionData({ abi: CLAIM_ESCROW, functionName: "claimEscrow", args: [getAddress(e.asset), getAddress(e.holder)] }),
      } : undefined,
    });
    if (!isLocker) notes.push(`A ${e.symbol} payout is held by the router for you. Claim it from the router contract.`);
  }

  if (row.creator.holdersUnclaimed) notes.push("Holder rewards and dividends belong to the holders. They are not shown as yours.");

  // ── earned / claimed ──
  let earned: FeeTotal[] | null = null;
  let claimed: FeeTotal[] | null = null;
  if (row.paid.state === "synced") {
    if (lp.state === "trade-fee") {
      earned = row.paid.creator.map(total);
      notes.push("Earned is the creator side of the trade fee to date, before the vault's holder and marketing split.");
    } else {
      claimed = row.paid.creator.map(total);
      earned = addTotals(claimed, itemsAsTotals(items));
    }
  } else if (row.paid.state === "syncing" && row.paid.progress > 0) {
    notes.push(`Fee history is still syncing (${Math.floor(row.paid.progress * 100)}%). Earned and claimed show once it is complete.`);
  }

  const claimable = items.some((i) => i.amountRaw === null || rawPositive(i.amountRaw));
  return {
    chain: row.chain, token: row.token, symbol: row.symbol,
    isRecipient: isFeeRecipient(row, opts.wallet),
    readable: row.unread.length === 0 && lp.state !== "unread",
    unread: row.unread,
    items: items.filter((i) => i.amountRaw === null || rawPositive(i.amountRaw)),
    earned, claimed,
    whyNothing: claimable ? null : whyNothingFeeRow(row),
    notes,
  };
}

/** Per-asset creator amounts when the server sent them; else one USD-only line (amount "-"). */
function pushAmounts(items: CreatorFeeItem[], source: FeeSource, amounts: FeeAmount[] | undefined, usd: number | null, claim: ClaimAction | undefined) {
  if (amounts) {
    for (const a of amounts) if (rawPositive(a.raw)) items.push({ source, asset: a.asset, symbol: a.symbol, amountRaw: a.raw, decimals: a.decimals, usd: a.usd, claim });
    return;
  }
  // an older server without per-asset creator amounts: only the USD of the creator share is known
  if (usd === 0) return;
  items.push({ source, asset: "", symbol: "", amountRaw: null, decimals: 0, usd, claim });
}
