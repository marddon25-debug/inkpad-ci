# Launcher v3 on Robinhood, BNB Chain and Monad (deployed 2026-09-26)

Arc got launcher v3 on 2026-09-16. The other three served chains were still on the 2026-08-07
build, which has no `launchAt`: every V3 pool opened at a fully diluted value of exactly ONE
whole unit of the pairing asset ($1 against a stable, $0.03 against WMON, ~$2,700 against
WETH), the creator could not change it, and the opening buy was a second transaction a bot can
get ahead of. This deploy gives all four chains the same launcher.

## What changed in the contract first: per-asset opening-cap units

Launcher v3 bounds the opening cap as a COUNT of units (min 100, default 5,000, max 10M) and
prices the pool at `count * unit`. With the unit fixed at one whole token, those counts only
mean the same money when the token is worth about a dollar. Measured 2026-09-25:

| Pairing asset | Floor at 100 whole units | Default at 5,000 |
| --- | --- | --- |
| WETH ($2,688) | $268,800 | $13.4M |
| WBNB ($774) | $77,360 | $3.87M |
| WMON ($0.026) | $2.58 | $129 |

`Launchpad.setQuotes(address[], bool, uint256[] units)` / `setQuoteUnit` / `mcapUnitOf` let the
admin set the raw amount one unit stands for, per asset (0 = one whole token, the original
encoding). A unit can never exceed `TOTAL_SUPPLY / MAX_OPEN_MCAP`, so the largest cap cannot
price a token above one raw quote unit per raw token. `test/OpeningCapUnits.t.sol` (12 tests)
pins it; the full suite is 566 passing. Units come from `web/scripts/cap-units.mjs` into
`web/lib/generated/capUnits.json`: every unit is worth $0.95 to $2.35, so every floor sits near
$100 to $235 and every default near $5,000 to $11,000.

## Addresses

Full record: `deployments/2026-09-26-pad-v3-multichain.json`. Admin of every pad and owner of
every locker is the deployer EOA `0xa627…4444` (move to a Safe with `transferAdmin` +
`transferOwnership` before volume). Fees: BNB Chain pays the user's Safe
`0x276BFF753c71Af2eF8649e568c521a08a8EF6005` as before; Robinhood and Monad pay the EOA.

| | Robinhood (4663) | BNB Chain (56) | Monad (143) |
| --- | --- | --- | --- |
| Launchpad | `0xdFF74999Ae4B3D17ae987b9225fA9148B0B1f35E` | `0xe359a4d558543FbFb3e7fa3767d57E612BBaf3B8` | `0x6c784D7ff32A840EA79345691e190De62dDe0670` |
| LaunchRouter | `0x5d51ad1752Ed34409824a21c9f7956A1a50dCF8F` | `0x462f51C081f4Ad191594C1083E8f7C4f39FcFa3C` | `0xE3fd0b99c8D38aCAF850f133E7F945469e234C8A` |
| TimelockLocker | `0x85Cc20d58DC7c9e2b3cDB524A2eD077840E5CB03` | `0xf209aa95E6a6d8f1620c4bC060512cD0485b4E7B` | `0x193FA501f2D55b1C4feFd924c83E9834bbE007fc` |
| PresaleVault | `0xB65A8E9F3e1B1fD2b72c59AD56DF27D8439c87F0` | `0xDDC7a1086bed656cC4C092802E5d78Ad5431AF40` | `0x188B2f018e5401085e28532962Fcd8c054556dA0` |
| LaunchBundler | `0x376aCcd8d57a5B8eB91C71129eFd7487ABA7DCaF` | `0x2a4D0AA92e7Bc3226FD5AaaC5D369097256677EE` | `0x4b8ea933A3Ba283d2A3B1fcB2368b961D502A83f` |
| CurveGraduator (v2) | none (curves graduate to v3) | `0xb6961c195B507A9d0f2aF515DeAE96BA120Cc675` (Pancake v2) | `0xa73f3940Ee3fc3f42B342e356Ae2c814416455a1` (Uniswap v2) |
| Pairing assets | 96 | 16 | 11 |

Also: Robinhood swap layer rebuilt from current source (MiniQuoterV2
`0xc832cD4a4CD6D5f3e117fb9816Dc14973aD602FB`, ArcSwapRouter
`0x3fB8C17D7C5514b5815e9E1F235E9abefa54bB45`, CappedSwapRouter
`0x66486a5BC4C43FD54e7b47F2778EFFCeC7E4beB1`); Monad V2Launcher
`0x462f51C081f4Ad191594C1083E8f7C4f39FcFa3C` with V2DividendRouter
`0x7820C1DEcEFE7F5D3770b67dbe8e14a9ff2B7222` (ANTI_SNIPE_PLATFORM_BPS 10000, ~$100 minimum
opening liquidity per asset); fixed HoodLaunchpads, see `hoodpool/DLMM_DEPLOYMENTS.md`.

The replaced pads are in each chain's `legacyLaunchpads`, so their tokens stay in the feed.

### Base (8453), added 2026-09-27

Same launcher v3, rehearsed on a Base fork first (a WETH pool opened at exactly 2.5 WETH, a USDC
pool at $5,000, an opening buy landed, a curve graduated onto Uniswap v2), then deployed live.

| | Base (8453) |
| --- | --- |
| Launchpad | `0xc589e49fdda6b67896a9cf9A2856CE5a00cfAA9b` |
| LaunchRouter | `0x8b1511B512B74512746Ba46359c2E77ce132109e` |
| TimelockLocker | `0x67AFA2E24493c993f1BE7Fd8d88596A6072b77Ac` |
| PresaleVault | `0x5b81E573320E77471CdEeb82FA20b5B8De155a9D` |
| LaunchBundler | `0x826dC2574381A8470B429bB75a327E452d7BE4BC` |
| CurveGraduator (v2) | `0x25F3ae0FbafCEc8caB79973Eb244723FB157f549` (Uniswap v2), V2LpLocker `0x00A0F7B4f6EA4DBdbFD2022b8B2B746eD2F136B1` |
| Swap layer | MiniQuoterV2 `0xb8885D217fF9785b2B03c940Cc795a9A24bBEd4B`, ArcSwapRouter `0x67156C7440F5D77700973c339072b44D77871cdd`, CappedSwapRouter `0xF678caE009b9df8ab327eb1d145b42b81Cd3f361` |
| Pairing assets | 11 (WETH, USDC, EURC, USDT, DAI, cbBTC, wstETH, cbETH, weETH, rETH, AERO), set in `0xa78cce23…87ef` |

It replaces the 2026-08-22 Base pad `0xD12334077e0f44EF4A467794AaC1cf38312E7e67` (no launches;
kept in `legacyLaunchpads`). Fees go to the deployer EOA. Proof: the app's launch guard passes 7 of
7 Base venue/asset combinations against the live contracts, and all 13 contracts are on Sourcify
(9 `exact_match`, 4 `match`).

## Cost

| Chain | Spent |
| --- | --- |
| Arc | 0.097 USDC |
| Robinhood | ~0.0012 ETH |
| BNB Chain | 0.0012 BNB |
| Monad | 4.9 MON |
| Base | 0.000146 ETH |

## How it was proven

1. **Fork rehearsal of every step** (`ops/pad-v3-2026-09-26/deploy-all.sh MODE=rehearse`), then
   smoke tests on the forks: an ETH-paired launch opened at exactly 2.5 WETH, NVDA at 25 NVDA,
   WBNB at 10 WBNB, USDT at $5,000, WMON at 250,000 WMON, USDC at $5,000; opening buys landed;
   curves graduated onto v3 (Robinhood), a PancakeSwap v2 pair (BNB Chain) and a Uniswap v2 pair
   (Monad); a DLMM curve refused an unlisted asset, filled, and graduated with 7.1 WETH.
2. **Live run**, every address read back before the next step (admin, fee recipient,
   graduator factory, all pairing assets and units, bundler binding, v2 economics).
3. **The app's own launch guard**, run read-only against the live contracts with the rewired
   config: 14 of 14 venue/asset combinations pass on all four chains.
4. **Sourcify**: 38 contracts verified, 34 `exact_match`. The four library-linked ones (the
   Launchpads on Robinhood, BNB Chain and Monad, and Monad's V2Launcher) are `match`: full
   bytecode match, only the metadata hash differs.

## Two traps met on the way

- `forge script` simulates in its own EVM at `evm_version = berlin` and died `NotActivated` on
  Robinhood's USDe inside `setQuotes`, before sending anything. Pairing assets are set with
  `web/scripts/configure-quotes.mjs` (viem, simulation on the real node) instead.
- Robinhood's RPC sits behind Cloudflare and answered a 192-read burst with 403 challenge pages
  AFTER the setQuotes transaction had landed; the read-back is now one Multicall3 request with
  retries. The run was resumed with `RESUME=1 SKIP=...`.
- Base (2026-09-27): `mainnet.base.org` rate-limited the setQuotes simulation right after the pad
  deploy ("over rate limit", nothing sent). publicnode then refused the RECEIPT lookup as an
  "archive request" after setQuotes had landed. `deploy-all.sh` now takes `BASE_RPC`; the
  finishing run used Tenderly's public Base gateway (20 of 20 burst reads clean).

### zkSync Era (324), pad v3.1 on EraVM (native zksolc build), 2026-10-15

Tooling: `ops/pad-v3.1-zksync/` (README inside). Sources: `zksync/` = `src/` + patches P1–P4 (`zksync/sync-from-src.py`).

**v1, deployed 22:41 UTC by `live-run-zk.sh`. Nothing was ever launched on it. Retired, and unused, once v2 is live.**
- Explorer status: all 13 are verified on explorer.zksync.io, but only as PARTIAL matches (`incorrectMetadata`). Its build named OpenZeppelin `../lib/...` and used remappings. The verifier refuses both, and both are hashed into the metadata.
- Exact reproduction: `zksync-deployed-2026-10-15/` (13/13 bytecode hashes).
- Cost: 0.001786 ETH.

| v1 (retired) | Address |
|---|---|
| Launchpad | `0x7f494EaaaFba095719D05b32E22F50C962536031` |
| LaunchRouter | `0x424Cc68AeaD7C121D1CA2a858618195AA5051c3a` |
| TimelockLocker | `0xd603B34b5b8D81aa9Dd748aB9689D60b4F1B0975` |
| PresaleVault | `0xD221cdca57AF22CD92191C8417dE984D8BED6FC9` |
| VaultFactory | `0x711103f4cBf93dd48bfA190246e3C5197C00e797` |
| CurveGraduator / V2LpLocker | `0xf673317bf1aeDf8dd792a73AB95FEDaD1eD92266` / `0xAe83DFF21279CEf8CC3e6722AC92E2444cf43C1D` |
| PoolSnapper | `0x8627bA97BcF838757831dA8fE98Feec6678666dD` |
| CommunityPool (switch) | `0x8a811eb8eacFEaf00Fc0B606F2e008bDD3aCc8Ff` |
| LaunchBundler | `0x8840c7B928ED1739b875A04E5CBa7f89F6A5d068` |
| MiniQuoterV2 / ArcSwapRouter / CappedSwapRouter | `0x95DcCE35967d4Fc791A2bFC800607320E0db3AD4` / `0xE79D48653748F51FD9fE07B9C4BB615a9c757BB2` / `0x59b3174aFd8AA5555C3ff2195fDAe6F816992b51` |

**v2: the VERIFIABLE build (patch P4: OpenZeppelin vendored under `zksync/lib`, imports name it directly, no remappings).**
- Gate: `prove-verifiable.py` passes 16/16 (all 13 deployed contracts plus LaunchToken, RewardsVault and UniV2RewardSwapper): every standard-JSON input passes the verifier's rules and recompiles to its own bytecode hash, so each verifies as a FULL match.
- Fork rehearsal: passed. The holder (`LIVE_DIR=run-live-v2 live-run-zk.sh`) replaces v1 in the web config and reports success only at 13/13 FULL-verified.
- Addresses are filled in here when it runs.

**v2 LIVE 2026-10-16 13:13 UTC** (fromBlock 72522300; 13/13 FULL-verified on explorer.zksync.io; v1 above is retired):

| v2 | Address |
|---|---|
| vaultFactory | `0x2b46bB21Af619aF13cddc97d88E540Da2a1a4F82` |
| launchpad | `0x88d51231356B060B0B6Ae2450fef3f43fEa7A3d0` |
| router | `0x99608689802113C93D4D9d1A4D3f90c1aeBF3B65` |
| presaleVault | `0x28a7dC83E341Ee16e04D2228a4F32bFF41715e4c` |
| curveGraduator | `0xeaf01418144918FE517137864fc661210C14b3C3` |
| locker | `0x9DC9D3aD450591E69230f294c8Ad9d2d40335E68` |
| curveV2Locker | `0x9C3f1D869a69Af80F05C94583F57111b7850a8F8` |
| poolSnapper | `0xFf05102762FfCe576aF90D614A780ce10Ea6dC64` |
| communityImpl | `0xA17eE161304ce4cE76C9F0179c50a143A3756027` |
| bundler | `0x2b37cE442379b52772eC4c05ad2350a7c7772802` |
| quoter | `0x183060a31fd09896A59933884d1e4e1A8dbbD643` |
| swapRouter | `0xE902E1e2b32B106c755db4A914C2033D9D29bd7B` |
| capped | `0x5B01b6190e5D55ca9AD04940d145f63D72c7ADca` |
