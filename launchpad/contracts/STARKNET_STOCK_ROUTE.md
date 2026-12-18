# Uni stocks on Starknet, direct (no reserve)

Owner 2026-12-07: "we don't need stock reserve, we need to go directly for it .. just like arc".
This replaces the UniStockDesk reserve (`web/cairo/stock_desk`, now hidden from users).
There is no inventory and nothing to fund: every buy buys the real stock on Robinhood Chain through the live Arc instant route, and every sale sells it there.

Relay has no Starknet route (`api.relay.link/chains`, read 2026-12-07), so each order goes through ownerless Arc boxes (`src/mirror/StarknetStockBox.sol`). Each box is an EIP-1167 clone at a CREATE2 address fixed by its order.

## Flow

**Buy: one Starknet signature, about 1.5 to 2 minutes**
1. Starknet multicall: approve USDC, then a CCTP V2 fast burn with Circle forwarding to the **pay box** on Arc. Circle mints `burn - maxFee` exactly, in about 40 s, and nobody pays gas.
2. Keeper calls `box.run` with the **exact** quoted Relay deposit. The target, calldata hash and value are in the order hash, so no keeper choice is involved. Relay's solver delivers USDG on Robinhood, `MirrorBuyRouter.buyAndLock` buys the stock on Kyber and locks it, and `courier.deliver` fast-mints the Uni stock to the **deliver box**. This is the same code path as Arc, about 10 s.
3. Keeper calls `box.forward` and pays the Hyperlane fee as `msg.value`: Hyperlane takes the stock to the user's Starknet address. UniPad's fast lane takes 29 to 48 s; Hyperlane's own relayer takes about 67 s.

**Sell: one Starknet signature, about 1 to 1.5 minutes**
1. Starknet multicall: approve the STRK Hyperlane fee, then `transfer_remote` of the copy to the **sell box** on Arc (about 6 to 10 s).
2. Keeper calls `box.sell`, which runs `hub.redeem` into the instant sell router with payee = the box. The cosigned sale on Robinhood follows, and Relay pays USDC to the box (about 10 s).
3. Keeper calls `box.home`: CCTP fast to the user's Starknet address, then the USDC mint on Starknet by the CCTP relayer (about 40 s).

**Two boxes per buy.** The Relay request names its recipient, and the box that pays it commits to the request, so one box can't do both. The deliver box carries no Relay data; it is Relay's `user`, `refundTo` and `arcTo`. The pay box carries the deposit.

**Refunds**
- If the deposit isn't made within 5 min, or Relay refunds, the USDC goes home to the same Starknet wallet. The pay box sends right after its deadline; the deliver box sends 1 h after the quote.
- A sale not sold by its deadline (1 h) can no longer be sold; `forward` returns the copy to Starknet.

**Trust.** There is no owner and no admin. USDC leaves a box only to the quoted Relay deposit or by CCTP to `snUser`. Uni stocks leave only over Hyperlane to `snUser`, or into `hub.redeem` to the sell router. The hub, sell router, Circle messenger, Relay targets and Arc USDC are constants in the bytecode. The keeper only pays gas and fees. `forward`'s Hyperlane fee comes from the caller's `msg.value`, never from the box (audit F1). The one value the keeper picks, the CCIP fee it fronts to `sell`, works like this:
- `sell` hands back right away whatever the hub didn't keep (audit F4);
- `home` repays exactly what the hub kept, with 50k gas and no revert, so a fronter can't block `home` (audit F2);
- `sell` closes at the deadline (audit F5).

The audit details are in `test/StarknetStockBoxAudit.t.sol` and `STARKNET_STOCK_ROUTE_DEPLOY.md`.

## Owner steps (Arc, from the deployer wallet)
The full kit is **`STARKNET_STOCK_ROUTE_DEPLOY.md`**: exact commands, the deterministic address, costs, env names, the per-stock S- naming and a cast checklist.
1. Deploy the factory (it deploys its own implementation). It goes through the deterministic CREATE2 deployer, so the address is fixed:
   `forge script script/StarknetStockBoxDeploy.s.sol --rpc-url https://arc.drpc.org --broadcast --private-key $DEPLOYER`
2. Give each stock a Starknet copy:
   - **Route setup:** the existing Arc ⇄ Starknet route (Mirror tab or "Other chains" on the Uni stock). Each costs about **0.3 STRK** plus Arc gas.
   - **Delivery ISM:** each route uses UniPad's ISM (Hyperlane's own Starknet ISM refuses Arc).
3. Server env, then deploy the web through the staged zero-downtime switch:
   - `STARKNET_STOCK_BOX_FACTORY=<factory>`
   - `NEXT_PUBLIC_STARKNET_STOCK_ROUTE=1` (build env, `fly/starkpad.build.env`)
   - Already set for Arc: `MIRROR_RELAYER_KEY` (the Arc sender: gas, the Hyperlane fee into Starknet and the sale's CCIP fee).
   - `STARKPAD_CCTP_RELAYER_ADDRESS` + `_KEY`: mints sale proceeds on Starknet. **Required for sells**; the panel has no self-mint button yet.
   - `MULTICHAIN_STARKNET_RELAYER_*` (optional): the 29 to 48 s fast lane instead of Hyperlane's 67 s.
4. Keep the relayer funded:
   - **Arc:** a buy costs the keeper about **0.21 USDC**, almost all of it Hyperlane's Arc → Starknet fee (0.19 USDC, live quote 2026-12-09). A sale costs about 0.02 USDC; the CCIP fee is repaid. Keep at least 20 USDC on hand (about 90 buys).
   - **Starknet relayer:** a few STRK per day at expected volume. Each delivery is a `Mailbox.process`; each sale is a CCTP mint.

## Costs per order (user)
- **Buy:** Circle's fast fee Starknet to Arc (a few bps plus forwarding delivery), plus the Arc route's own costs (Relay cut, Chainlink fee, hub 0.4%). The platform fee is 0, same as Arc. $5 minimum.
- **Sell:** the Hyperlane protocol fee out of Starknet (**about 10.2 STRK**, read live), the Arc sell route, and Circle's fast fee Arc to Starknet (the box caps it at 50 bps).

## Reused vs new
**Reused, unchanged:**
- the Arc route: `mirrorBuyRoute.routeBuyQuote` / `routeDeliver`, `mirrorSellRoute.routeSellQuote` / `routeSell`, the courier, the cosigner, the hub v6, the vault and the sell router;
- Circle CCTP: `cctpOut` fees, the `cctp` relayer;
- the Hyperlane Starknet copies and the fast lane relay;
- the StockDeskPanel layout.

**New:**
- `src/mirror/StarknetStockBox.sol` with 11 unit tests (including a TS vector), 8 audit repro tests and an Arc mainnet fork suite (`test/StarknetStockBoxArcFork.t.sol`);
- `script/starknet-stock-box-simulate.mjs`: the USDC legs on the live Arc node with `eth_simulateV1`, mock-free;
- `web/lib/starknet/stockRoute.ts` with 6 node tests;
- `web/lib/server/starknet/stockRoute.ts`;
- `web/app/api/starknet/stock-route`;
- `web/components/starknet/StockRoutePanel.tsx`.

## Limits, said plainly
- **Buys run only on the v5 route.** v6's queue router refunds on Robinhood Chain, where the deliver box has no code, so the server refuses Starknet buys while `queueRouter` is set.
  - Checked 2026-12-09: `mirrors-mainnet.json` has no `queueRouter`/`batchCourier` and `QUEUE_LIVE = false`, so `queueRoute()` is null and **Starknet buys are not refused today**. v5 is live and the vault is not paused.
  - When v6 ships, deploying this factory on Robinhood is **not** enough: the box hardcodes Arc's USDC predeploy and CCTP. Either keep Starknet buys on v5, or add a Robinhood refund path (a new contract).
- **The Relay quote is taken at signing and run about 40 to 60 s later.** If the price or Relay moved, Relay refunds, and the USDC returns to Starknet about 1 h after the quote.
- **Orders advance when ticked.** The open page ticks them, and the order list nudges up to 3. A server sweep for abandoned pages is a follow-up.
