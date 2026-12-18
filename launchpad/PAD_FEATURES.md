# Pad

A launchpad for [Arc](https://0xvault.dev/launchpad), Circle's new chain where USDC is the gas token.

## [Launch a token](https://0xvault.dev/launchpad/create)

- **You set the opening market cap.** Default $5,000. Most launchpads hide this, but if it opens too low then a few dollars buys most of the supply and there was never a market to begin with.
- **Your first buy lands in the same transaction as the launch.** Not the next block, the same one. A bot front-ran one of our test launches three blocks after the pool opened and took 86% of it. Now there is no gap to front-run.
- **Optional allowlist, up to an hour.** Buying is gated, selling never is. A window holders cannot sell out of is a honeypot, not a fair launch.
- **Anti-snipe tax up to 30%,** decaying on your schedule, and it never applies to you.
- **Creator tax capped at 2% for memes, 6% for utility tokens.** Enforced on chain, not suggested.
- **LP locks for at least 90 days, or burns outright.** Burn is the only one that is permanent, and we say so rather than writing "locked forever".

## [Swap](https://0xvault.dev/launchpad/swap)

- Any Arc token with a Uniswap v3 pool.
- Every fee tier priced in one request, best one wins.
- Fee-on-transfer tokens are quoted **net of their tax**, so the number on screen is the number that reaches your wallet.
- 0.5% platform fee.

## [Bridge](https://0xvault.dev/launchpad/bridge)

- USDC in and out of Arc over Circle's CCTP.
- Real burn and mint, no wrapped IOU.

## The rest

- [Portfolio](https://0xvault.dev/launchpad/portfolio) and a [token scanner](https://0xvault.dev/launchpad/scan)
- A [simulator](https://0xvault.dev/launchpad/simulate) for trying a launch before you pay for one
- A [wallet leaderboard](https://0xvault.dev/launchpad/leaderboard)
- [Referrals](https://0xvault.dev/launchpad/referrals) and a live [dApp monitor](https://0xvault.dev/launchpad/dapps)

Every contract is source verified on Sourcify. You can read all of them.

---

## Contracts on Arc (chain 5042)

All source verified on Sourcify, exact match.

| Contract | Address |
| --- | --- |
| Launchpad | `0xc6f9a1B6836787710CB86d949e9e67b2558E56C1` |
| LaunchRouter | `0x4727213D5280B57E3eAE6D1eFF981737A7d695f9` |
| TimelockLocker | `0x5A36d3F7DEE0B1a3cF03A675A18750fb1D6ebC41` |
| LaunchBundler | `0xf44C3E3C66358465A32F141979608D71d7821551` |
| ArcSwapRouter (DEX) | `0xd3cC2Eb49a5bD3498E16458662394268bd865411` |
| CappedSwapRouter (5% impact cap) | `0x927AD86dAEb89738101cb955d5744Adf78FED076` |
| VaultFactory | `0xdce273e711be532dc0a1c9ec667c3e21d5d79c2d` |
| PresaleVault | `0xcf969734f0c179534c3d8be5660f2a303c579d81` |
| LaunchTokenDeployer | `0xcb2024025e234b8c865fe08dbff30ec43f48f93c` |

Two earlier pads are still live and still trade, kept in the feed as read-only history:
`0x059A7842fa9a7167b9a4488be93DCf563c7aa897` (v2) and
`0x7d8089cb104325656f28D40aEa8CF309866Bf167` (v1).

## Notes for whoever edits this next

Deliberately absent, because they would be false or unverifiable today:

- Any volume, TVL or user count. Arc is a day old and the feed has five tokens. It is the
  first thing anyone checks.
- "LP locked forever." A timelocked position is custodied and released after the lock. Only
  burn is permanent.
- Tokenized stocks. Sampled about 55 tokens across all 366 Arc v2 pairs on 2026-09-16 and
  found memecoins, stablecoins and test tokens. No equities.

Every link above returned HTTP 200 when this was written.
