# Uni stocks on Starknet, direct: the owner's deploy kit

Companion to `STARKNET_STOCK_ROUTE.md` (the design). Every step below was rehearsed on 2026-12-09 on an Arc mainnet
fork (`test/StarknetStockBoxArcFork.t.sol`) and on the live Arc node with `eth_simulateV1`
(`script/starknet-stock-box-simulate.mjs`). Nothing was broadcast. `$DEPLOYER` is a shell variable you set yourself in
the terminal right before step 2. Never write a key into a file.

## 0. Preconditions (read on Arc mainnet, 2026-12-09)

| Check | Result |
|---|---|
| Deterministic CREATE2 deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C` | present |
| Circle CCTP V2 `TokenMessenger` `0x28b5a0e9…cf5d`, remote for Starknet (domain 25) | `0x07d421b9…a20f2a`, `getMinFeeAmount` = 0 |
| Uni stock hub `0x30FF8E3c…8A49`, `sellRouter()` | `0xB0e2f613…fD4c` |
| Relay router `0x0729E2a4…97f7` and Relay depository `0x4cD00E38…BC31` | both deployed |
| v5 buy route: Robinhood vault `depositsPaused()` | false |
| v6 queue router in `web/lib/generated/mirrors-mainnet.json` | absent (`QUEUE_LIVE = false`). Starknet buys are not refused today. |
| Uni stocks with a Starknet copy (`UniWarpHub.routesOf`, all 16) | none yet. Do step 4 before you open any order. |

## 1. Build and test (no network writes)

```sh
cd launchpad/contracts
forge build
forge test --match-path 'test/StarknetStockBox*.t.sol'          # unit + audit + Arc fork
# the fork reads ARC_RPC_URL (default https://arc.drpc.org) and ARC_FORK_BLOCK (0 = latest). What passed on 2026-12-09:
#   ARC_RPC_URL=https://arc.gateway.tenderly.co ARC_FORK_BLOCK=35500200 forge test --match-path test/StarknetStockBoxArcFork.t.sol
node script/starknet-stock-box-simulate.mjs                      # the USDC legs on the live Arc node, mock-free
```

Expected results:
- Every test passes. `test_fork_buy_liveRelayQuote` skips unless you pass a live quote (see section 7).
- The script ends with `all passed`.

If another session's unfinished contracts don't compile (on 2026-12-09 that was `src/stockroute/**` and
`script/StockRouteBDeploy.s.sol`), add `--skip '*/stockroute/*' '*StockRouteB*'` to the `forge` commands.

The fork suite reads a lot of live state. If it fails with `operation timed out`, run it again: a paused process or a
busy dRPC causes that, not the code.

## 2. Deploy the factory (Arc, any wallet)

```sh
# dry run: simulates, prints the address, sends nothing
forge script script/StarknetStockBoxDeploy.s.sol --rpc-url https://arc.drpc.org
# deploy
forge script script/StarknetStockBoxDeploy.s.sol --rpc-url https://arc.drpc.org --broadcast --private-key $DEPLOYER
```

- The factory goes through the CREATE2 deployer with the salt `keccak256("UniPad StarknetStockBoxFactory v1")`, so its
  address depends only on the bytecode. With this tree's `foundry.toml` and sources the addresses are:
  - factory: `0xBb74Da53e68829Bbd2e93e173325Ae860A43a02f`
  - implementation (the factory's first CREATE): `0x0E37A928A18DBF61A64f389316580c28694307C8`

  Any change to `src/mirror/StarknetStockBox.sol` (even a comment), the compiler version or `foundry.toml` moves them.
  Trust the address the dry run prints, and make sure the broadcast prints the same one.
- Idempotent. If the factory is already at that address (anyone can deploy the same bytes there), nothing is sent. The
  script then runs `check()`: the implementation is this build's bytecode, it is locked, and its constants are Arc's.
- Cost: **≈ 1.25M gas** (1,251,217 as a transaction in `eth_simulateV1` on live Arc; 1,160,833 execution gas on the
  fork). At Arc's price on 2026-12-09 (30 gwei, base fee 20 gwei) that is **≈ 0.04 USDC**. Keep ~0.1 USDC in the
  wallet: forge's dry run reserves 1,829,015 gas at 50 gwei, so it wants **0.0915 USDC** on hand before it sends.
  Arc's per-transaction gas cap is 2^24 ≈ 16.7M, well above this.
- The dry run passed on 2026-12-09. It printed the factory and implementation above, then `checks: ok`.
- The wallet keeps no rights. The factory and every box are ownerless.

## 3. Server env (names only; set them in the server's secret store, never in git)

| Name | What | Needed for |
|---|---|---|
| `STARKNET_STOCK_BOX_FACTORY` | the factory address from step 2 | everything (unset = the route is off) |
| `NEXT_PUBLIC_STARKNET_STOCK_ROUTE` | `1`, BUILD env (`fly/starkpad.build.env`) | the panel on starkpad.fun |
| `MIRROR_RELAYER_KEY` (or `MIRROR_RELAYER_KEY_FILE`) | the Arc keeper: gas, the Hyperlane fee into Starknet, the sale's CCIP fee. Already set for the Arc route | everything |
| `MIRROR_FAST_KEY` (or `_FILE`), `MIRROR_COSIGNER_URL`, `COSIGNER_HMAC` | the Arc route's fast signer and cosigner. Already set for Arc | buys (courier delivery), sells (cosigned sale) |
| `STARKPAD_CCTP_RELAYER_ADDRESS`, `STARKPAD_CCTP_RELAYER_KEY` (optional `STARKPAD_CCTP_RELAYER_HOURLY_CAP`) | Starknet account that mints USDC coming home | **sells and refunds**: the panel has no self-mint button |
| `MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET`, `MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET` (optional `MULTICHAIN_FASTLANE_ARC`, `MULTICHAIN_FASTLANE_STARKNET`) | UniPad's Hyperlane fast lane into Starknet (29 to 48 s instead of Hyperlane's ~67 s) | optional |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` (or `LOCAL_KV`) | the order store | everything (already set) |
| `STARKNET_RPC_URL` (optional `STARKNET_RPC_TIMEOUT_MS`), `MULTICHAIN_RELAY_ARC_RPC` | RPCs | already set |

Then ship the web through the staged zero-downtime switch only. No restart of :3990, the tunnel or ~/unipad-selfhost
outside that method.

## 4. Per stock: its Starknet copy (owner decision 2026-12-09: "S-" names)

Each Uni stock needs one Arc ⇄ Starknet Hyperlane route: the Arc home router (UniWarpHub `deployRoute`, ownerless,
locks the Uni stock) and the copy on Starknet (Hyperlane's synthetic class, renounced, UniPad's ISM
`0x00e643f8…b2fc`, the protocol-fee hook). The copy's name and symbol are fixed when it is constructed.

**Naming (owner):** the Starknet copy is `name = "S-" + company`, `symbol = "S-" + ticker`. The Arc side is unchanged.
The hub checks the HOME router's spec against the Arc token (`WrongMetadata`), so `spec.name/symbol` stay the Arc
token's ("Uni NVIDIA" / "UniNVDA"). Only the copy's constructor takes the S- names.

| Ticker | Arc token (spec name / symbol) | Starknet copy name | Starknet copy symbol |
|---|---|---|---|
| TSLA | Uni Tesla / UniTSLA `0x5d5226bf…8115` | S-Tesla | S-TSLA |
| NVDA | Uni NVIDIA / UniNVDA `0x902E4bfa…947d` | S-NVIDIA | S-NVDA |
| AAPL | Uni Apple / UniAAPL `0x3711A356…5e68` | S-Apple | S-AAPL |
| MSFT | Uni Microsoft / UniMSFT `0x1472f60E…6a15` | S-Microsoft | S-MSFT |
| GOOGL | Uni Alphabet / UniGOOGL `0x70A304C8…797A` | S-Alphabet | S-GOOGL |
| META | Uni Meta / UniMETA `0x33558d8A…bF23` | S-Meta | S-META |
| MSTR | Uni MicroStrategy / UniMSTR `0x5aA2dF78…8561` | S-MicroStrategy | S-MSTR |
| CRCL | Uni Circle / UniCRCL `0xaE0E5030…6926` | S-Circle | S-CRCL |
| COIN | Uni Coinbase / UniCOIN `0x965cD45a…395f` | S-Coinbase | S-COIN |
| PLTR | Uni Palantir / UniPLTR `0x8b0152dB…D0C5` | S-Palantir | S-PLTR |
| SPY | Uni SP500 / UniSPY `0xffbaF1F0…0B28` | S-SP500 | S-SPY |
| QQQ | Uni Nasdaq / UniQQQ `0xd3Cd28fd…25cD` | S-Nasdaq | S-QQQ |
| MU | Uni Micron Technology / UniMU `0xf38C5eB0…0Fa4` | S-Micron Technology | S-MU |
| COST | Uni Costco / UniCOST `0x69F95006…78F7` | S-Costco | S-COST |
| TSM | Uni Taiwan Semiconductor Manufacturing / UniTSM `0x0d65C37B…5A39` | S-Taiwan Semiconductor Manufacturing | S-TSM |
| SGOV | Uni iShares 0-3 Month Treasury Bond / UniSGOV `0x847e295c…1A7E` | S-iShares 0-3 Month Treasury Bond | S-SGOV |

("Company" = the Arc name without "Uni ". Confirm the fund rows SPY/QQQ/SGOV and the long names before you deploy:
a copy's name can never be changed.)

**Today's setup code does not do this. Flagged, not changed (another session ships `web/`):**
1. `web/lib/multichain/starknet.ts:181` `copyCtor` takes `name`/`symbol` from the Arc token. Its callers pass the
   spec's names: `components/multichain/StarknetMember.tsx:107` (`planCopy(..., name: p.spec.name, symbol: p.spec.symbol ...)`)
   and `components/multichain/MultiChainPanel.tsx:152` (`...meta`). Today the Mirror tab or "Other chains" would make
   "Uni NVIDIA" / "UniNVDA" copies.
2. `web/lib/multichain/starknet.ts:266` `checkStarknetMember` refuses a copy whose name or symbol differs from the
   spec (`"Its name or symbol differs from home's."`), and `web/lib/server/starknet/mirrors.ts:105` expects the spec's
   names. An S- copy would therefore not be listed, and `stockRouteBuyQuote`/`stockRouteSellQuote` answer "This Uni
   stock has no Starknet copy yet." Both places need the Uni-stock S- rule before the first S- copy is created.
3. The copy's address depends on its constructor (`copyAddress` hashes the calldata, names included). The S- names
   must be in the plan before the Arc route is deployed, because the Arc router enrolls that exact address.

**Order per stock** (once the web change above is in):
1. Starknet: ONE multicall from the setup account. UDC-deploy the copy with the S- name and symbol, decimals 18, the
   mailbox, the protocol-fee hook and UniPad's ISM; enroll the Arc router address (computed from the spec); set its
   gas (250,000); renounce. About **0.3 STRK** (measured 0.246 STRK on mainnet).
2. Arc: `UniWarpHub(0x5944E9c5…585B).deployRoute(HypERC20Collateral, HypERC20, spec)` from `spec.deployer`, with
   `spec = {home: 5042, homeToken: <Uni stock>, deployer: <platform owner>, name/symbol/decimals: the Arc token's,
   evm: [5042], ext: [{domain: 358974494, router: <copy>, gas: 64000}]}`. **≈ 4.9M gas**
   (4,852,015 measured on the fork; ≈ 0.15 USDC).
   Use the platform owner as `deployer`: `mirrors.ts` prefers the platform owner's route.
3. Check, read-only: `routesOf(bytes32(<Uni stock>))` has the salt; the router's `routers(358974494)` is the copy;
   `quoteGasPayment(358974494)` > 0; the Starknet copy passes `checkStarknetMember` (owner 0, ISM, hook, the Arc
   router, gas 250,000) and shows up in `/api/starknet/stock-route` quotes.
4. Prove it once with dust (≈ $5 buy, then sell it back) before the stock is announced.

## 5. Costs (measured on the fork, 2026-12-09, Arc gas 30 gwei)

Transaction gas is from `eth_simulateV1` on live Arc where it was measured there; the rest is fork execution gas plus
about 25k for the transaction itself.

| Step | Gas | Who pays | ≈ USDC |
|---|---|---|---|
| Factory deploy (once) | 1,251,217 | owner | 0.04 |
| Arc home route, per stock (`deployRoute`) | ≈ 4,875,000 | owner (`spec.deployer`) | 0.15 |
| Starknet S- copy, per stock | n/a | owner (Starknet setup account) | ≈ 0.3 STRK |
| `open` a box | 95,316 to 96,036 | keeper | 0.003 |
| `run` (Relay `depositNative`) | 68,343 | keeper | 0.002 |
| `forward` (Hyperlane to Starknet) | ≈ 238,000 + **Hyperlane fee 0.1896 USDC** (live IGP quote via the fork) | keeper | **≈ 0.197** |
| `sell` (`hub.redeem` + CCIP) | ≈ 426,000 + CCIP fee fronted (0.12 USDC live, repaid by `home`) | keeper | 0.013 |
| `home` (CCTP fast burn) | 146,970 to 179,427 | keeper | 0.005 |

- **Per buy the keeper spends ≈ 0.21 USDC:** two `open`s, `run` and `forward`, almost all of it Hyperlane's fee.
- **Per sale ≈ 0.02 USDC net:** `open`, `sell` and `home`. The 0.12 CCIP fee comes back in `home`.
- **Correction to `STARKNET_STOCK_ROUTE.md`.** Its "$0.01 to $0.02 per buy, 5 USDC ≈ 300 orders" leaves out
  Hyperlane's Arc → Starknet fee. With the fee, 5 USDC covers about 23 buys. Fund the keeper with ≥ 20 USDC, or have
  the quote charge the user the Hyperlane fee (a web change; not done here).
- The Starknet relayers need a few STRK a day.

## 6. Post-deploy verification (read-only `cast` calls)

```sh
ARC=https://arc.drpc.org
F=<factory>
cast code $F --rpc-url $ARC | wc -c                                         # > 2
cast call $F "implementation()(address)" --rpc-url $ARC                     # = the implementation above
I=$(cast call $F "implementation()(address)" --rpc-url $ARC)
cast call $I "orderHash()(bytes32)" --rpc-url $ARC                          # 0x…0001: locked
cast call $I "USDC()(address)" --rpc-url $ARC                               # 0x3600000000000000000000000000000000000000
cast call $I "TOKEN_MESSENGER()(address)" --rpc-url $ARC                    # 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d
cast call $I "HUB()(address)" --rpc-url $ARC                                # 0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49
cast call $I "SELL_ROUTER()(address)" --rpc-url $ARC                        # 0xB0e2f613448c893b6D92D18A3fe260069574fD4c
cast call $I "RELAY_A()(address)" --rpc-url $ARC                            # 0x0729E2a4716d9f7dD17858d5d504426D228697f7
cast call $I "RELAY_B()(address)" --rpc-url $ARC                            # 0x4cD00E387622C35bDDB9b4c962C136462338BC31
cast call $I "MAX_CCTP_FEE_BPS()(uint16)" --rpc-url $ARC                    # 50
cast call $I "REPAY_GAS()(uint256)" --rpc-url $ARC                          # 50000 (the audit-fixed build)
cast call 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d "remoteTokenMessengers(uint32)(bytes32)" 25 --rpc-url $ARC   # 0x07d421b9…
cast call 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d "getMinFeeAmount(uint256)(uint256)" 1000000 --rpc-url $ARC   # 0 (if not 0: see Limits)
cast call 0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49 "sellRouter()(address)" --rpc-url $ARC                       # 0xB0e2…fD4c
# per stock, after step 4:
cast call 0x5944E9c52e1278FFa66D42b8DEc7D643cE6b585B "routesOf(bytes32)(bytes32[])" 0x000000000000000000000000<stock> --rpc-url $ARC
cast call <router> "routers(uint32)(bytes32)" 358974494 --rpc-url $ARC      # the S- copy
cast call <router> "quoteGasPayment(uint32)(uint256)" 358974494 --rpc-url $ARC
cast call 0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49 "minRedeem(address)(uint256)" <stock> --rpc-url $ARC         # sells below this can't run
# the factory and the web agree on a box (the unit test vector; any order works):
cast call $F "boxOf((bytes32,bool,address,address,address,bytes32,uint256,uint64,uint16,bytes32))(address)" \
  "(0x0000000000000000000000000000000000000000000000000000000000000123,true,0x0000000000000000000000000000000000001111,0x0000000000000000000000000000000000002222,0x0729E2a4716d9f7dD17858d5d504426D228697f7,$(cast keccak 0xabcd),10000000000000000000,1800000000,3,0x000000000000000000000000000000000000000000000000000000000000002a)" --rpc-url $ARC
#   equals web boxAddress($F, <implementation>, ORDER) from web/scripts/starknet-stock-route.test.mjs
```

## 7. Optional: a live Relay deposit on the fork

The box pays whatever Relay quotes, byte for byte. To replay a fresh quote's deposit on a fork (sends nothing):

```sh
curl -s -X POST https://api.relay.link/quote -H 'content-type: application/json' --data \
 '{"user":"0x000000000000000000000000000000000000bEEF","originChainId":5042,"destinationChainId":4663,"originCurrency":"0x0000000000000000000000000000000000000000","destinationCurrency":"0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168","amount":"10000000000000000000","tradeType":"EXACT_INPUT","slippageTolerance":"5","refundTo":"0x000000000000000000000000000000000000bEEF"}' > /tmp/q.json
RELAY_QUOTE_TO=$(jq -r '.steps[0].items[0].data.to' /tmp/q.json) RELAY_QUOTE_DATA=$(jq -r '.steps[0].items[0].data.data' /tmp/q.json) \
RELAY_QUOTE_VALUE=$(jq -r '.steps[0].items[0].data.value' /tmp/q.json) forge test --match-test test_fork_buy_liveRelayQuote -vv
```

## 8. Limits and what is not proven

- **Fork stand-in for Arc's USDC precompile.** Arc's USDC predeploy moves native balance through a node precompile
  (`0x1800…`, code `0xef`) that forge cannot execute. The fork test replaces only that precompile with a mock that
  moves balance the same way. Everything else is live Arc state: the hub, Circle's TokenMessenger, Relay's
  depository and router, UniWarpHub and Hyperlane. `script/starknet-stock-box-simulate.mjs` covers the USDC legs
  (Relay deposit, Relay refund, three CCTP burns, keeper repayment) on Arc's own execution with no mock.
- **Not proven end to end.** The following were not run with real money:
  - the Relay solver filling on Robinhood;
  - the courier's delivery;
  - the cosigned sale on Robinhood;
  - Circle's attestation and the Starknet mint;
  - Hyperlane delivery into an S- copy (no copy exists yet).

  Step 4.4, the $5 dust round trip per stock, is the end-to-end proof.
- **v6.** Today `queueRoute()` is null: no `queueRouter`, and `QUEUE_LIVE = false`. So v5 serves Starknet buys and
  nothing has to be deployed on Robinhood. When v6 goes live, the server refuses Starknet buys
  (`lib/server/starknet/stockRoute.ts:124`), because a v6 refund pays out on Robinhood, where an Arc box has no code
  (and this box hardcodes Arc's USDC and CCTP). Deploying the same factory on Robinhood would not fix that on its own:
  either keep Starknet buys on v5, or add a Robinhood refund path in a new contract.
- **Circle's fee.** `home` caps Circle's fast fee at the order's `cctpFeeBps` (≤ 50). If Circle raises its
  on-chain minimum above that, `home` reverts until Circle lowers it. Funds stay in the box; nothing is lost.
- **Server-chosen fields.** The server is trusted to put the right `warp` (the stock's Starknet route) and `stock`
  in each order. The box checks that the order hashes to itself, not that the warp belongs to the stock. A wrong
  pair makes `forward` revert or send the wrong thing. The user's Starknet address and the USDC amount are fixed by
  the user's own signed burn and transfer.
- **`transfer`/`send` into an opened box fails.** The clone's DELEGATECALL needs more than the 2,300-gas stipend.
  Circle mints, Relay refunds, the hub's refunds and plain `call`s all work (tested).
- **Dust.** CCTP burns whole 6-dp units, so under 1e12 wei (< $0.000001) can stay in a box.
- **Keeper progress (web bugs, described, not fixed: another session ships `web/`).**
  `lib/server/starknet/stockRoute.ts` tracks progress only through tx hashes the keeper sent itself:
  - `tickSell` (lines 283 to 294): if a third party calls `sell`, or the keeper's own `sell` receipt times out
    (60 s), `o.txs.sell` stays unset while the box shows `fronter != 0` and no stock. `routeSell` then never runs,
    and the sale waits at the Robinhood sell router until someone recovers it by hand.
  - `goHome` (line 215): if a third party calls `home`, or the keeper's `home` times out, `cctpRelay` never runs,
    and the panel has no self-mint button.
  - A third-party `forward` means the order never reaches "done" and the fast lane is skipped.
  - The sell quote does not check the hub's `minRedeem` (1e15 for UniTSLA), so a sale below it can't run and
    returns after 1 h.

  Fix: derive the stage from the box's events (`Ran`/`Sold`/`Forwarded`/`Home`, and the hub's `Redeemed` by `from`).
- **Keeper fee semantics after the audit fix (F1).** `forward` now needs `msg.value >= quoteGasPayment` and refunds
  the rest. The server already sends `value = fee` (`forwardOut`), so no web change is needed. The design doc's old
  line "the fee comes from the USDC kept back" no longer holds.
