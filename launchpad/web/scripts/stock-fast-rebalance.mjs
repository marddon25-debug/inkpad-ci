#!/usr/bin/env node
// STARKPad stocks fast lane: FLOAT REBALANCE between the Starknet side (hot solver USDC + escrow USDC inventory) and the
// Robinhood desk float (USDG at the hot Robinhood solver). Plans with the float module's one rule set (rebalance under
// 70% of the target T on one side), prints the legs, and with --send sends ONLY the automatable leg: Starknet USDC from
// the hot account to the solver's own Arc address via Circle CCTP V2 fast (forwarded). Every Relay and Arc leg, and
// anything touching the escrow inventory (withdraw_inventory pays the cold address), is printed as owner commands.
//
//   node scripts/stock-fast-rebalance.mjs                       dry run (default): read, plan, journal; sends nothing
//   node scripts/stock-fast-rebalance.mjs --send                needs STOCK_FAST_ROLE=rebalance, kill switch off
//   node scripts/stock-fast-rebalance.mjs --done 2              the owner ran leg 2 by hand: clear the in-flight mark
//   [--target 1500] [--json]
// env: STOCK_FAST_ESCROW, STOCK_FAST_SN_ACCOUNT (hot Starknet), STOCK_FAST_RH_SOLVER (hot Robinhood address),
//      STOCK_FAST_OWN_ARC (the solver's own Arc address; without it nothing is automatable), STARKNET_RPC_URL, RH_RPC;
//      --send also STOCK_FAST_SN_KEY. Journal: STOCK_FAST_OPS_JOURNAL (default the solver's journal).
import { O, parseArgs, env, kill, journal, alarmer, snBalance, snCall, sel, rhErc20Balance, snSender, fileState, show } from "./stock-fast-ops-cli.mjs";
const a = parseArgs();
const { cctpOutCalls, cctpOutFees, cctpOutSplit, SN_USDC } = await import("../lib/server/starknet/cctpOut.ts");
const { cctpBurnTx } = await import("../lib/server/starknet/cctp.ts");
const { ARC_DOMAIN, ARC_USDC, CCTP_V2 } = await import("../lib/cctp.ts");
const { decodeHoldings } = await import("../lib/starknet/stockFastAbi.ts");
const { encodeFunctionData, parseAbi } = await import("viem");

const escrow = env("STOCK_FAST_ESCROW"), snHot = env("STOCK_FAST_SN_ACCOUNT"), rhHot = env("STOCK_FAST_RH_SOLVER"), arc = env("STOCK_FAST_OWN_ARC") || null;
if (!escrow || !snHot || !rhHot) { console.error("set STOCK_FAST_ESCROW, STOCK_FAST_SN_ACCOUNT and STOCK_FAST_RH_SOLVER"); process.exit(2); }
const log = journal(undefined, "rebalance");
const st = fileState("rebalance", O.emptyRebalanceState);
const rails = {
  cctpOutCalls: ({ burn6, arcRecipient, maxFee6 }) => cctpOutCalls({ burn: burn6, domain: ARC_DOMAIN, recipient: arcRecipient, mode: "fast", maxFee: maxFee6 }),
  cctpOutMaxFee6: async (burn6) => { const q = cctpOutSplit(burn6, await cctpOutFees(ARC_DOMAIN), "fast"); return q ? q.maxFee : null; },
  cctpInTxs: ({ amount6, snRecipient }) => {
    const b = cctpBurnTx({ chainId: 5042, usdc: ARC_USDC, amount: amount6, starknet: snRecipient, mode: "fast", maxFee: amount6 / 1000n + 1n });
    return [{ to: ARC_USDC, data: encodeFunctionData({ abi: parseAbi(["function approve(address,uint256)"]), functionName: "approve", args: [CCTP_V2.tokenMessenger, amount6] }) }, { to: b.tx.to, data: b.tx.data }];
  },
};
const r = await O.rebalancePass({
  now: Date.now, log, alarm: alarmer(log), kill, ...st,
  read: async () => {
    const [hot, hold, rh] = await Promise.all([
      snBalance(SN_USDC, snHot).catch(() => null),
      snCall(escrow, sel("holdings"), [SN_USDC]).then((x) => decodeHoldings(x)?.inventory ?? null).catch(() => null),
      rhErc20Balance(O.RH_USDG, rhHot).catch(() => null),
    ]);
    return { snHotUsdc6: hot, snInvUsdc6: hold, rhUsdg6: rh };
  },
  snSendHot: async (calls) => (await snSender("STOCK_FAST_SN_ACCOUNT", "STOCK_FAST_SN_KEY", snHot))(calls),
}, { send: !!a.send, own: { snHot, rhHot, arc, cold: null }, rails, target6: a.target ? BigInt(Math.round(Number(a.target) * 1e6)) : undefined, done: a.done ? String(a.done).split(",").map(Number) : undefined });
if (a.json) console.log(show(r));
else {
  console.log(`plan: ${r.plan.map((x) => x.type).join(", ") || "nothing to do"}${r.unread.length ? ` (unread: ${r.unread.join(", ")})` : ""}`);
  for (const l of r.legs) {
    console.log(`\nleg ${l.n}: ${l.what} via ${l.rail}: ${l.amount6} raw (6 dp) to ${l.recipient}  [${l.auto ? "automatable" : "OWNER"}; signer ${l.signer}]${l.why ? `\n  why owner: ${l.why}` : ""}`);
    for (const c of l.commands ?? []) console.log(`  $ ${c}`);
  }
  console.log(`\n${r.sent.length ? `sent: ${r.sent.map((s) => `leg ${s.leg} ${s.ref}`).join(", ")}` : `not sent: ${r.refused ?? "nothing to send"}`}`);
}
process.exit(0);
