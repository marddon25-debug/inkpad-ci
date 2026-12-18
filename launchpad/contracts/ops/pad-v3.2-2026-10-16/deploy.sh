#!/bin/zsh
# ═══ PAD v3.2 (2026-10-16): THE ON-CHAIN PLATFORM FEE ON EVERY ROUTE ═══
# Copied from ../pad-v3.1-2026-10-09/deploy.sh (that file is left as it was). Changes:
#   - DeployMainnet runs with PAD_V32 (its default): per-launch platform fee (TRADE_FEE_BPS, 1%), the
#     v3-only router NOT wired, the v2 graduator REQUIRED, `setV3lpOff()` (V3LP refused), graduation LP
#     burned (locked forever).
#   - Every chain graduates into a Uniswap-v2-shape pair. Robinhood + HyperEVM now use the canonical
#     Uniswap v2 deployments (measured, padv3-*.env); Plasma has none, so CANON_V2=1 deploys the
#     canonical Uniswap v2 factory + Router02 first (script/DeployCanonicalV2.s.sol, feeToSetter 0xdead).
#   - Smoke: v3off (refusals), curve, custom, bundle (app bundle fee 0), powers (curve launch), and
#     fee at 0 / 100 / 600 bps on the chain's REAL v2 router (FEES="0 100 600").
# PAD v3.1 ON TEN EVM MAINNETS (2026-10-09): the same stack on every chain.
#   Already live with pad v3 since 2026-09-26, getting a new pad: robinhood, bsc-mainnet, monad-mainnet,
#   base-mainnet. Never deployed: arbitrum-one, op-mainnet, polygon-mainnet, avalanche-mainnet,
#   plasma-mainnet, hyperevm-mainnet.
# Pad v3.1 = src/Launchpad.sol since 2026-10-09: the A-1 fix (a pre-initialized V3LP pool is snapped to
# the intended price) and per-launch custom curves (launchCurve / launchCurveAndBuy / curveOf, floor =
# the immutable MIN_CURVE_VIRTUAL_BASE from padv3-<chain>.env, graduation at 4 x the virtual base).
# Built on ../pad-v3-2026-09-27-six-chains/deploy-six.sh (MODE, SIGNER, ONLY, RESUME/SKIP, the bridge)
# with the 09-26 chains' facts from ../pad-v3-2026-09-26 (deploy-all.sh + padv3-*.env).
#
#   MODE=rehearse  every step on a local anvil FORK of each chain, signed with anvil's PUBLIC test
#                  key, from a scratch COPY of the contract tree (the real broadcast/ and
#                  simulation-results/ folders are never written), then smoke launches. Sends nothing.
#   MODE=live      the same steps on the real chains. $KEY comes from live-run.sh's hidden dialog,
#                  exported only inside subshells: never argv, disk or history.
#
#   ONLY="arbitrum-one op-mainnet" limits the run; RESUME=1 SKIP="padv3:op-mainnet ..." continues one.
#   Steps per chain: padv3 (DeployMainnet: pad, router, locker, presale vault, curve graduator + its
#   V2LpLocker where the chain has a v2 venue), quotes (pairing assets + cap units), bundler, and swap
#   (the swap layer: only on the six new chains; the four live chains keep theirs, which does not
#   depend on the pad - WITH_SWAP=1 deploys a fresh one there too).
#
# PER-CHAIN FACTS THIS SCRIPT ACTS ON (measured 2026-09-27 .. 2026-10-09):
#   - BNB Chain's public nodes keep ~2 minutes of state (bsc-dataseed answers 'missing trie node' 400
#     blocks back at 0.45 s blocks, measured 2026-10-09), so its FORK reads from blastapi (keeps
#     history, rate-limits: anvil is throttled and retries). Live sends use bsc-dataseed (head only).
#   - Robinhood's own RPC keeps ~4,000 blocks (~7 min at 0.1 s blocks) and rate-limits bursts (the
#     2026-09-26 run stopped on a read AFTER a send landed): forks read dRPC, reads here retry.
#   - Polygon: publicnode answers 403 to any historical read, so forks read dRPC. Live sends pay a
#     30 gwei priority fee (Polygon refuses < 25 gwei).
#   - Avalanche: publicnode/dRPC prune within minutes; forks read api.avax.network.
#   - OP Mainnet caps a transaction at 2^24 gas; the biggest step here is the Launchpad CREATE (~10.6M
#     limit), under it.
#   - Monad charges the gas LIMIT, not the gas used (funding.py budgets for that).
#   - HyperEVM: 3M-gas small blocks, 30M big blocks only for an address that opted in. Five deploy
#     transactions exceed 3M, so the live run refuses to start there until eth_usingBigBlocks(deployer)
#     is true. Its fork gets a 30M block gas limit to match big blocks.
#   - Arbitrum: block.number inside the EVM is the L1 block, so fromBlock always comes from the
#     Launchpad's creation receipt.
#   - Each chain is FORKED JUST BEFORE ITS OWN STEPS and the fork is stopped after them (the 09-30
#     rehearsal forked all six up front and the last one's endpoint had pruned its block by the time
#     it was used). A fork that does not come up is retried on the next endpoint.
set -e
setopt pipefail
export PATH="$HOME/.foundry/bin:$PATH"
HERE=${0:A:h}
SP=${SP:-/private/tmp/claude-501/-Users-shinshi-Desktop-Desktop-pushapp/6c23fd83-e2fa-4fea-93c4-521cfcc76fc3/scratchpad/onchain-fee/evm/padv32}
MODE=${MODE:-rehearse}
EOA=0xa6274c9b22C127143B201294EDdc51C344444444
SIGNER=${SIGNER:-key}
[[ $SIGNER == (key|unlocked|bridge) ]] || { echo "SIGNER must be key, unlocked (rehearsal of the wallet path) or bridge"; exit 1; }
[[ $MODE == live && $SIGNER == unlocked ]] && { echo "SIGNER=unlocked is a rehearsal of the wallet path; live wallet runs use SIGNER=bridge"; exit 1; }
# A live run's manifest holds the REAL addresses, so it lives next to this script (a reboot wipes the
# session scratchpad), and a new live run sets the previous manifest aside instead of deleting it.
if [[ $MODE == live ]]; then OUT=$HERE/run-live
elif [[ $SIGNER == key ]]; then OUT=$SP/run-$MODE
else OUT=$SP/run-$MODE-$SIGNER; fi
MAN=$OUT/manifest.env
if [[ -n $RESUME ]]; then mkdir -p $OUT; touch $MAN
elif [[ $MODE == live ]]; then
  mkdir -p $OUT
  if [[ -s $MAN ]]; then mv $MAN $OUT/manifest.$(date -u +%Y%m%dT%H%M%SZ).env; fi
  : > $MAN
else rm -rf $OUT; mkdir -p $OUT; : > $MAN; fi
want() { [[ " $SKIP " != *" $1 "* ]]; }
# Who signs. SIGNER=key (default): $KEY from live-run.sh's dialog.
# SIGNER=bridge: the owner's browser wallet through wallet-bridge.mjs (one chain per run): forge and
# cast send --unlocked to the bridge, whose page hands each transaction to the wallet. The owner
# connects once and confirms each transaction in the wallet; the connected account becomes the signer.
# In a rehearsal, BROWSER_APP=none lets rehearsal-only/fake-wallet.mjs play the page with anvil's
# unlocked account, so the bridge itself is rehearsed end to end.
# SIGNER=unlocked: anvil's own unlocked account, to rehearse the wallet path without a bridge.
WEB=/Users/shinshi/Desktop/Desktop/pushapp/launchpad/web

if [[ $MODE == live ]]; then
  LP=/Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts
  if [[ $SIGNER == key ]]; then
    [[ -n "$KEY" ]] || { echo "KEY not set"; exit 1; }
    SENDER=$EOA
  else
    SENDER= # the account the owner connects on the bridge page (below)
    KEY=
  fi
elif [[ $MODE == rehearse ]]; then
  ANVIL0=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 # anvil account 0, public
  SENDER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
  if [[ $SIGNER == key ]]; then KEY=$ANVIL0; else KEY=; fi
  LP=$SP/rehearse-tree/launchpad-contracts
  mkdir -p $LP
  # REHEARSE_EXCLUDE="script/X.s.sol ..." leaves files another builder has mid-edit (and broken) out of
  # the scratch copy (2026-10-15: script/DeployDaoPad.s.sol, a bad address checksum, failed forge build).
  # The scratch copy must match the real sources (plus the rehearsal-only smoke script). The non-EVM
  # trees (near/stellar/tron/sui/aptos/solana, ~3 GB of Rust/Move build output other builders rewrite
  # while this copies: rsync exit 23 stopped the 2026-10-12 Unichain rehearsal) are not Solidity and are
  # left out. out/ and cache/ are excluded, so they survive between rehearsals and forge only recompiles what changed.
  rx=(); for f in ${=REHEARSE_EXCLUDE}; do rx+=(--exclude $f); done
  rsync -a --delete --exclude broadcast --exclude simulation-results --exclude cache --exclude out --exclude out-v4 --exclude out-execnew \
    --exclude ops --exclude 'script/SmokePad.s.sol' --exclude 'script/SmokePadV4.s.sol' \
    --exclude /near --exclude /stellar --exclude /tron --exclude /sui --exclude /aptos --exclude /solana --exclude target \
    ${rx[@]} \
    /Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts/ $LP/
  cp $HERE/rehearsal-only/SmokePad.s.sol $LP/script/SmokePad.s.sol
  cp $HERE/rehearsal-only/SmokePadV4.s.sol $LP/script/SmokePadV4.s.sol
  mkdir -p $LP/simulation-results # excluded above, and DeployMainnet writes its plan there
else
  echo "MODE must be rehearse or live"; exit 1
fi

typeset -A REAL ALT FORKSRC FORKFLAGS PORT CID EXTRA_FORGE STABLE BUY
REAL=(
  robinhood https://rpc.mainnet.chain.robinhood.com
  bsc-mainnet https://bsc-dataseed.bnbchain.org
  monad-mainnet https://rpc.monad.xyz
  base-mainnet https://mainnet.base.org
  arbitrum-one https://arb1.arbitrum.io/rpc
  op-mainnet https://mainnet.optimism.io
  polygon-mainnet https://polygon.drpc.org
  avalanche-mainnet https://api.avax.network/ext/bc/C/rpc
  plasma-mainnet https://rpc.plasma.to
  hyperevm-mainnet https://rpc.hyperliquid.xyz/evm
  unichain-mainnet https://mainnet.unichain.org
  worldchain-mainnet https://worldchain-mainnet.g.alchemy.com/public
  ink-mainnet https://rpc-gel.inkonchain.com
  xlayer-mainnet https://rpc.xlayer.tech
  mantle-mainnet https://rpc.mantle.xyz
  berachain-mainnet https://rpc.berachain.com
  flare-mainnet https://flare-api.flare.network/ext/C/rpc
  sei-mainnet https://evm-rpc.sei-apis.com
)
# A second endpoint for when the first does not answer as the right chain. Each was checked
# (2026-10-09) to serve the right chain. Picked once, before anything is sent, so a run never switches
# endpoints mid-way. Plasma has no free alternate; HyperEVM stays on its official RPC, the one that
# answers eth_usingBigBlocks.
ALT=(
  robinhood https://robinhood.drpc.org
  bsc-mainnet https://bsc-rpc.publicnode.com
  monad-mainnet https://rpc1.monad.xyz
  base-mainnet https://base-mainnet.public.blastapi.io
  arbitrum-one https://arbitrum-one-rpc.publicnode.com
  op-mainnet https://optimism-rpc.publicnode.com
  polygon-mainnet https://polygon-bor-rpc.publicnode.com
  avalanche-mainnet https://avalanche-c-chain-rpc.publicnode.com
  unichain-mainnet https://unichain.gateway.tenderly.co
  worldchain-mainnet https://worldchain-mainnet.gateway.tenderly.co
  ink-mainnet https://rpc-qnd.inkonchain.com
  xlayer-mainnet https://xlayerrpc.okx.com
  mantle-mainnet https://mantle.drpc.org
  berachain-mainnet https://berachain-rpc.publicnode.com
  flare-mainnet https://rpc.ankr.com/flare
  sei-mainnet https://evm-rpc-sei.stingray.plus
)
# Rehearsal fork sources: a fork reads the fork block's state for every account it touches later, so
# it needs an endpoint that KEEPS history (measured 2026-10-09, eth_getBalance N blocks back):
#   bsc-dataseed* / nodereal: 'missing trie node' at 400 back; blastapi: 6,000 back ok (but 429s)
#   robinhood official: 4,000 ok, 10,000 refused; dRPC: 20,000 ok
#   polygon publicnode: 403 on any past block; dRPC ok. avalanche publicnode: missing trie node.
#   op publicnode: 403 on past blocks; mainnet.optimism.io rate-limits (throttled below), then dRPC.
FORKSRC=(
  op-mainnet "https://mainnet.optimism.io https://optimism.drpc.org"
  # 2026-10-29: dRPC answers "Unknown state. First available state is 1" (or nothing) for Robinhood now; the
  # official node keeps ~5-10k blocks (~9-17 min), enough when the build is cached before forking
  robinhood "https://rpc.mainnet.chain.robinhood.com https://robinhood.drpc.org"
  bsc-mainnet https://bsc-mainnet.public.blastapi.io
  polygon-mainnet https://polygon.drpc.org
  avalanche-mainnet https://api.avax.network/ext/bc/C/rpc
  # 2026-10-12 (chains-research-8.md): publicnode refuses history on Unichain; Tenderly's gateways keep it.
  unichain-mainnet https://unichain.gateway.tenderly.co
  worldchain-mainnet https://worldchain-mainnet.gateway.tenderly.co
  ink-mainnet https://rpc-qnd.inkonchain.com
  # official endpoints keep state on these four; Flare's official node prunes (missing trie node
  # 1,000 blocks back), Ankr's keyless Flare endpoint keeps 500k+ (2026-10-15)
  xlayer-mainnet https://rpc.xlayer.tech
  mantle-mainnet https://rpc.mantle.xyz
  berachain-mainnet https://rpc.berachain.com
  flare-mainnet https://rpc.ankr.com/flare
  # Sei: publicnode first (keeps 100k+ blocks of state and answers faster; the official RPC
  # timed out anvil's fee-history reads with "server busy" on 2026-10-15), then the official one
  sei-mainnet "https://sei-evm-rpc.publicnode.com https://evm-rpc.sei-apis.com"
)
# Throttle anvil: fewer requests per second, more and slower retries. An anvil fork whose upstream
# answers 429 past its retries PANICS and takes the fork's state with it (seen 2026-10-09 on OP:
# mainnet.optimism.io "exceeded its requests per second capacity" mid-smoke), so every fork is
# throttled, the rate-limited free tiers harder.
FORK_DEFAULT_FLAGS="--compute-units-per-second 100 --retries 12 --fork-retry-backoff 2000"
FORKFLAGS=(
  robinhood "--compute-units-per-second 60 --retries 12 --fork-retry-backoff 2000"
  bsc-mainnet "--compute-units-per-second 40 --retries 12 --fork-retry-backoff 2000"
  op-mainnet "--compute-units-per-second 40 --retries 15 --fork-retry-backoff 3000"
  polygon-mainnet "--compute-units-per-second 60 --retries 12 --fork-retry-backoff 2000"
  # Ink's history-keeping endpoint (QuickNode) answers 429 above 20 requests/second (2026-10-12)
  ink-mainnet "--compute-units-per-second 40 --retries 15 --fork-retry-backoff 3000"
  # Sei's official RPC answers "rate limit: server busy" to bursts (2026-10-15)
  sei-mainnet "--compute-units-per-second 80 --retries 15 --fork-retry-backoff 3000"
  flare-mainnet "--compute-units-per-second 60 --retries 12 --fork-retry-backoff 2000"
)
# (Mantle's fork moved from 8645 to 8659 on 2026-10-15: a local http.server holds 8645.)
PORT=(robinhood 8631 bsc-mainnet 8632 monad-mainnet 8633 base-mainnet 8634 arbitrum-one 8635 op-mainnet 8636 polygon-mainnet 8637 avalanche-mainnet 8638 plasma-mainnet 8639 hyperevm-mainnet 8640
  ink-mainnet 8641 unichain-mainnet 8642 worldchain-mainnet 8643 xlayer-mainnet 8644 mantle-mainnet 8659 berachain-mainnet 8646 flare-mainnet 8647 sei-mainnet 8648)
CID=(robinhood 4663 bsc-mainnet 56 monad-mainnet 143 base-mainnet 8453 arbitrum-one 42161 op-mainnet 10 polygon-mainnet 137 avalanche-mainnet 43114 plasma-mainnet 9745 hyperevm-mainnet 999
  ink-mainnet 57073 unichain-mainnet 130 worldchain-mainnet 480 xlayer-mainnet 196 mantle-mainnet 5000 berachain-mainnet 80094 flare-mainnet 14 sei-mainnet 1329)
# Live-only transaction pricing: Polygon refuses tips under 25 gwei.
EXTRA_FORGE=(robinhood "" bsc-mainnet "" monad-mainnet "" base-mainnet "" arbitrum-one "" op-mainnet "" polygon-mainnet "--priority-gas-price 30000000000" avalanche-mainnet "" plasma-mainnet "" hyperevm-mainnet "")
# Rehearsal smoke: the stable a V3LP launch pairs against (the 09-26 smoke's choices for the four
# live chains, USDC for the six), and the opening buy in base wei (~$2-$30 of base).
STABLE=(
  robinhood 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC bsc-mainnet 0x55d398326f99059fF775485246999027B3197955
  monad-mainnet 0x754704Bc059F8C67012fEd69BC8A327a5aafb603 base-mainnet 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
)
BUY=(polygon-mainnet 10000000000000000000 plasma-mainnet 10000000000000000000 monad-mainnet 1000000000000000000000)
# The four chains that already run a swap layer (deployed 2026-09-21/26; its sources are unchanged
# since 2026-09-21 and it is not bound to a pad).
KEEP_SWAP=" robinhood bsc-mainnet monad-mainnet base-mainnet "
ALL="robinhood bsc-mainnet monad-mainnet base-mainnet arbitrum-one op-mainnet polygon-mainnet avalanche-mainnet plasma-mainnet hyperevm-mainnet"
# 2026-10-12: eight more (chains-research-8.md), first pad there, each gets the swap layer too.
NEW8="ink-mainnet unichain-mainnet worldchain-mainnet xlayer-mainnet mantle-mainnet berachain-mainnet flare-mainnet sei-mainnet"
ALL="$ALL $NEW8"
RUN=(${=ONLY:-$ALL})
for K in $RUN; do [[ -n ${CID[$K]} ]] || { echo "unknown chain $K"; exit 1; }; done
for K in $RUN; do
  if [[ "$(cast chain-id --rpc-url ${REAL[$K]} 2>/dev/null)" != ${CID[$K]} && -n ${ALT[$K]} ]]; then
    echo "$K: ${REAL[$K]} did not answer as chain ${CID[$K]}, using ${ALT[$K]}"
    REAL[$K]=${ALT[$K]}
  fi
done
envof() { ( set -a; . $HERE/padv3-$1.env; set +a; print -r -- ${(P)2} ) } # chainKey VAR
# The signer's part of each forge run: its environment (PRIVATE_KEY, or SIGNER_ADDRESS for a wallet
# forge was given) and its flags.
wenv() { if [[ $SIGNER == key ]]; then export PRIVATE_KEY=$KEY; else unset PRIVATE_KEY; export SIGNER_ADDRESS=$SENDER; fi; }
wflags() { case $SIGNER in
  unlocked) print -r -- "--unlocked --sender $SENDER" ;;
  bridge) print -r -- "--unlocked --sender $SENDER --rpc-timeout 900" ;; # a person confirms each one
esac; }
frpc() { print -r -- http://127.0.0.1:${PORT[$1]}; }
rpc() { if [[ -n $BRIDGE_RPC ]]; then print -r -- $BRIDGE_RPC; elif [[ $MODE == live ]]; then print -r -- ${REAL[$1]}; else frpc $1; fi }
# Reads go straight to the chain (or fork), never through the bridge, and retry: public endpoints
# rate-limit bursts of reads right after a send lands.
rrpc() { if [[ $MODE == live ]]; then print -r -- ${REAL[$1]}; else frpc $1; fi }
rd() { # chainKey cast-call-args...: a read with retries
  local K=$1 i out; shift
  for i in 1 2 3 4 5 6; do
    if out=$(cast call "$@" --rpc-url $(rrpc $K) 2>/dev/null); then print -r -- $out; return 0; fi
    sleep $(( i * 3 ))
  done
  return 1
}
fx() { [[ $MODE == live ]] && print -r -- ${EXTRA_FORGE[$1]}; print -r -- ${GASMULT[$1]}; }
# Live AND rehearsal: Sei's block gas limit (12.5M) is the per-tx ceiling, and since the receiver
# powers (2026-10-15) the Launchpad CREATE uses ~9.72M gas - forge's default 1.3x limit (12.63M) no
# longer fits a block. 1.2x (11.66M) does, with the CREATE's own gas measured on every fork.
typeset -A GASMULT
# pad v3.2 2026-10-17: the pad's constructor also builds its PlatformSupply (the 1% cut), so the Launchpad CREATE
# uses ~10.7M (measured on the Polygon fork): 1.2x (12.86M) is over Sei's 12.5M block, 1.15x (12.33M) fits.
GASMULT=(sei-mainnet "--gas-estimate-multiplier 115")
# Chains whose third-party contracts use opcodes newer than berlin (Berachain's WBERA uses PUSH0): forge
# script's own simulation EVM must run them, so their forge steps use foundry.toml's [profile.execnew]
# (executes on cancun, compiles every deployed contract byte-identically to the default berlin build,
# measured 2026-10-15). Without it DeployMainnet dies NotActivated on WBERA.decimals() before sending.
EXEC_NEW=" berachain-mainnet "
# Rehearsal smokes only: Flare's WFLR (WNat, vote-power checkpoints) costs more gas for deposit() on the
# fork than forge's simulation measured - the 750,000-WFLR deposit of the custom smoke ran OutOfGas at
# its 1.3x limit (129,347) on 2026-10-15. Smoke txs there get 3x. (No deploy step calls WFLR.)
typeset -A SMOKEGAS
SMOKEGAS=(flare-mainnet "--gas-estimate-multiplier 300")
# (Sei's smoke txs cannot go under forge's 1.3x: it sizes limits from SIMULATED gasUsed, and a
# bundle tx that resets its balances to zero needs ~1.28x that as a limit - the EIP-3529 refund
# comes after execution. At 1.1x the over-filled bundleBuyCurve ran out of gas, 2026-10-15.)
typeset -A BUNDLEGAS
# pad v3.2: Flare's bundle smoke at 2.5x (the 1-leg worst-case launchAndBuy with a holders vault uses
# ~9.65M; 3x = 28.9M is over Flare's 28M block, measured 2026-10-16; WFLR deposit still clears at 2.5x)
# Sei: the worst-case 1-leg launchAndBuy (holders vault + 30% launch tax) estimates ~9.9M (uses ~8.8M) and
# forge's 1.3x (12.85M) is over its 12.5M block, but 1.25x starves the zero-balance chunks (EIP-3529
# refund): the two launch txs get an explicit 12M limit instead (LAUNCHGAS), measured 2026-10-16.
BUNDLEGAS=(flare-mainnet "--gas-estimate-multiplier 250")
typeset -A LAUNCHGAS
LAUNCHGAS=(sei-mainnet 12000000) # see SmokePad._curveChunks
# bundle() smoke (2026-10-15, 200-wallet bundles): its biggest tx is a launchAndBuy with 21 opening
# legs (~10.5M gas); Sei's block (12.5M, forge's 1.3x) and Flare's (28M, the 3x above) take fewer.
typeset -A BUNDLELEGS
BUNDLELEGS=(sei-mainnet 2 flare-mainnet 2)
typeset -A CHUNKLEGS
CHUNKLEGS=(flare-mainnet 15) # pad v3.2: see SmokePad._curveChunks
# pad v3.2: the Uniswap-v4 chains (measured: developers.uniswap.org v4 deployments, 2026-10-16). Their
# curves graduate - and their direct launches open - into a v4 pool carrying PadFeeHook, through the
# PadV4Venue (script/DeployV4Venue.s.sol). Every step there runs on the execnew profile: the PoolManager
# needs a cancun EVM to simulate, and execnew compiles every pad contract byte-identical to out/.
typeset -A V4PM
V4PM=(base-mainnet 0x498581fF718922c3f8e6A244956aF099B2652b2b bsc-mainnet 0x28e2Ea090877bF75740558f6BFB36A5ffeE9e9dF
  arbitrum-one 0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32 op-mainnet 0x9a13F98Cb987694C9F086b1F5eB990EeA8264Ec3
  polygon-mainnet 0x67366782805870060151383F4BbFF9daB53e5cD6 unichain-mainnet 0x1F98400000000000000000000000000000000004
  worldchain-mainnet 0xb1860D529182ac3BC1F51Fa2ABd56662b7D13f33 xlayer-mainnet 0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32
  ink-mainnet 0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32 avalanche-mainnet 0x06380C0e0912312B5150364B9DC4542BA0DbBc85
  monad-mainnet 0x188d586Ddcf52439676Ca21A244753fA19F9Ea8e robinhood 0x8366a39cc670b4001a1121b8f6a443a643e40951
  hyperevm-mainnet 0x12D4Fd9C5DeDd00ab8a0bCe2CF0167bbf94b6B1F)
isv4() { [[ -n ${V4PM[$1]} ]]; }
fprof() { { [[ $EXEC_NEW == *" $1 "* ]] || isv4 $1; } && print -r -- execnew || print -r -- default; }

die() { echo "FAILED: $*"; exit 1; }
landed() { LC_ALL=C grep -qa "ONCHAIN EXECUTION COMPLETE" "$1" || { LC_ALL=C tail -40 "$1"; die "$2"; } }
created() { python3 -c "import json,sys;d=json.load(open(sys.argv[1]));print(next(t['contractAddress'] for t in d['transactions'] if t.get('transactionType') in ('CREATE','CREATE2') and t.get('contractName')==sys.argv[2]))" "$1" "$2"; }
rec() { echo "$1=$2" | tee -a $MAN; }
val() { LC_ALL=C grep -a "^$1=" $MAN | tail -1 | cut -d= -f2; }
same() { [[ "${1:l}" == "${2:l}" ]]; }
spent() { python3 -c "
import json,sys
d=json.load(open(sys.argv[1])); t=0
for r in d.get('receipts',[]):
    t+=int(r['gasUsed'],16)*int(r.get('effectiveGasPrice','0x0'),16)
print(f'{t/1e18:.8f}')" "$1"; }
maxgas() { python3 -c "
import json,sys
d=json.load(open(sys.argv[1])); g=[int(r['gasUsed'],16) for r in d.get('receipts',[])]
print(max(g) if g else 0)" "$1"; }
cost() { echo "COST $1 $(spent $2) native, biggest tx $(maxgas $2) gas" | tee -a $OUT/costs.txt; }

# ── build once, before anything is forked or sent (the solc 0.7.6 vendor files build natively) ──
echo "### forge build ($LP)"
( cd $LP && forge build > $OUT/build.log 2>&1 ) || { LC_ALL=C tail -30 $OUT/build.log; die "forge build"; }

# ── live preflight: every chain answers, the deployer is funded, HyperEVM big blocks are on ──
preflight() { # chainKey (SENDER known)
  local K=$1
  [[ "$(cast chain-id --rpc-url ${REAL[$K]})" == ${CID[$K]} ]] || die "$K: the RPC serves another chain"
  local bal=$(cast balance $SENDER --rpc-url ${REAL[$K]})
  [[ $bal != 0 ]] || die "$K: the deployer holds no gas there"
  echo "preflight $K: chain ${CID[$K]}, deployer $SENDER balance $bal wei"
  if [[ $K == hyperevm-mainnet ]]; then
    local big=$(curl -s -X POST -H 'content-type: application/json' --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_usingBigBlocks\",\"params\":[\"$SENDER\"]}" ${REAL[$K]} | python3 -c "import sys,json;print(json.load(sys.stdin).get('result'))")
    [[ $big == True ]] || die "hyperevm: the deployer is not on big blocks (eth_usingBigBlocks=$big). Five deploy txs exceed the 3M small block: run hyperevm-big-blocks.mjs first."
  fi
}
if [[ $MODE == live && $SIGNER == key ]]; then for K in $RUN; do preflight $K; done; fi

# ── rehearsal forks: one chain at a time, forked right before its steps ──────────────────────
: > $OUT/anvil.pids
cleanup() { # each kill on its own and never fatal: under set -e one dead pid would skip the rest
  # KEEP_FORKS=1 (rehearsal debugging): leave the forks up so a failed tx can be traced (cast run).
  [[ $MODE == rehearse && -n $KEEP_FORKS ]] && { echo "KEEP_FORKS: forks left running ($OUT/anvil.pids)"; return 0; }
  local f p
  for f in $OUT/anvil.pids $OUT/bridge.pid $OUT/fakewallet.pid; do
    [[ -s $f ]] || continue
    for p in $(cat $f); do kill $p 2>/dev/null || true; done
  done
  return 0
}
trap cleanup EXIT
fork() { # chainKey url: HyperEVM's fork gets a big block's gas limit, as the live deploy lands in big blocks
  local -a gl=(); [[ $1 == hyperevm-mainnet ]] && gl=(--gas-limit 30000000)
  ! lsof -nP -iTCP:${PORT[$1]} -sTCP:LISTEN >/dev/null 2>&1 || die "port ${PORT[$1]} is taken: another rehearsal is running"
  anvil --fork-url $2 --port ${PORT[$1]} ${gl[@]} ${=${FORKFLAGS[$1]:-$FORK_DEFAULT_FLAGS}} --silent > $OUT/anvil-$1.log 2>&1 &
  echo $! > $OUT/anvil-$1.pid; echo $! >> $OUT/anvil.pids
}
up() { local i; for i in {1..60}; do cast chain-id --rpc-url $(frpc $1) >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }
unfork() { [[ -n $KEEP_FORKS ]] && return 0; [[ -f $OUT/anvil-$1.pid ]] && { kill $(cat $OUT/anvil-$1.pid) 2>/dev/null; rm -f $OUT/anvil-$1.pid; }; true; }
forkup() { # chainKey: the history-keeping source first, then the chain's own endpoints
  local K=$1 u
  for u in ${=FORKSRC[$K]} ${REAL[$K]} ${ALT[$K]}; do
    fork $K $u
    if up $K; then
      cast rpc anvil_setBalance $SENDER 0xD3C21BCECCEDA1000000 --rpc-url $(frpc $K) >/dev/null
      # anvil's PUBLIC account 0 carries an EIP-7702 delegation on real chains (Unichain, Ink, Base,
      # ... measured 2026-10-15: code 0xef0100...), whose fallback sweeps or rejects native - the
      # bundler's refund to it reverted "refund" on the Unichain fork. The real deployer 0xa627...4444
      # has no code anywhere, so the fork clears account 0's to match it.
      cast rpc anvil_setCode $SENDER 0x --rpc-url $(frpc $K) >/dev/null
      # v3.2 fee smoke: anvil's PUBLIC account 1 is the plain seller - same treatment
      cast rpc anvil_setCode 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 0x --rpc-url $(frpc $K) >/dev/null
      cast rpc anvil_setBalance 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 0x56BC75E2D63100000 --rpc-url $(frpc $K) >/dev/null
      echo "fork $K up from $u: chain $(cast chain-id --rpc-url $(frpc $K)) block $(cast block-number --rpc-url $(frpc $K))"
      return 0
    fi
    echo "fork $K from $u did not come up; next endpoint"
    unfork $K
  done
  die "fork $K did not come up (anvil-$K.log)"
}

# ── SIGNER=bridge: start wallet-bridge.mjs for the one chain, open its page, wait for the wallet ──
typeset -A BLABEL BEXPLORER
BLABEL=(robinhood "Robinhood Chain" bsc-mainnet "BNB Chain" monad-mainnet "Monad" base-mainnet "Base" arbitrum-one "Arbitrum One" op-mainnet "OP Mainnet" polygon-mainnet "Polygon PoS" avalanche-mainnet "Avalanche C-Chain" plasma-mainnet "Plasma" hyperevm-mainnet "HyperEVM"
  ink-mainnet "Ink" unichain-mainnet "Unichain" worldchain-mainnet "World Chain" xlayer-mainnet "X Layer" mantle-mainnet "Mantle" berachain-mainnet "Berachain" flare-mainnet "Flare" sei-mainnet "Sei EVM")
BEXPLORER=(robinhood https://robinhoodchain.blockscout.com bsc-mainnet https://bscscan.com monad-mainnet https://monadscan.com base-mainnet https://basescan.org arbitrum-one https://arbiscan.io op-mainnet https://optimistic.etherscan.io polygon-mainnet https://polygonscan.com avalanche-mainnet https://snowtrace.io plasma-mainnet https://plasmascan.to hyperevm-mainnet https://hyperevmscan.io
  ink-mainnet https://explorer.inkonchain.com unichain-mainnet https://uniscan.xyz worldchain-mainnet https://worldscan.org xlayer-mainnet https://www.oklink.com/xlayer
  mantle-mainnet https://mantlescan.xyz berachain-mainnet https://berascan.com flare-mainnet https://flarescan.com sei-mainnet https://seiscan.io)
bridge_up() { # chainKey
  local BK=$1 up_url=$(rrpc $1)
  # Live, the page accepts only the deployer 0xa627...4444 (the pad's admin is whoever signs);
  # BRIDGE_ANY_ACCOUNT=1 lifts that for a deliberate other owner.
  local expect=; [[ $MODE == live && -z $BRIDGE_ANY_ACCOUNT ]] && expect=$EOA
  ! lsof -nP -iTCP:8588 -sTCP:LISTEN >/dev/null 2>&1 || die "port 8588 is taken: another wallet bridge is running"
  UPSTREAM=$up_url CHAIN_ID=${CID[$BK]} LABEL="${BLABEL[$BK]}" EXPLORER=${BEXPLORER[$BK]} TOKEN=$(openssl rand -hex 16) EXPECT_ACCOUNT=$expect \
    node $HERE/wallet-bridge.mjs > $OUT/bridge-$BK.log 2>&1 &
  echo $! > $OUT/bridge.pid
  local i; for i in {1..50}; do LC_ALL=C grep -q "^BRIDGE_STATUS=" $OUT/bridge-$BK.log 2>/dev/null && break; sleep 0.2; done
  local bpage=$(LC_ALL=C grep -a "^BRIDGE_PAGE=" $OUT/bridge-$BK.log | cut -d= -f2-)
  local bstatus=$(LC_ALL=C grep -a "^BRIDGE_STATUS=" $OUT/bridge-$BK.log | cut -d= -f2-)
  local brpc=$(LC_ALL=C grep -a "^BRIDGE_RPC=" $OUT/bridge-$BK.log | cut -d= -f2-)
  [[ -n $bpage && -n $brpc ]] || die "the wallet bridge did not start (bridge-$BK.log)"
  echo "CONNECT YOUR WALLET: $bpage (keep the tab open; confirm each transaction in the wallet)"
  if [[ ${BROWSER_APP:-Brave Browser} != none ]]; then open -a "${BROWSER_APP:-Brave Browser}" "$bpage"
  elif [[ $MODE == rehearse ]]; then
    # No browser: the rehearsal's stand-in for the page signs with the fork's unlocked account 0.
    PAGE=$bpage WALLET_RPC=$(frpc $BK) ACCOUNT=$SENDER node $HERE/rehearsal-only/fake-wallet.mjs > $OUT/fakewallet-$BK.log 2>&1 &
    echo $! > $OUT/fakewallet.pid
  fi
  local acct= wait_min=${BRIDGE_WAIT_MIN:-30} # nothing is sent while it waits, so a long wait costs nothing
  for i in {1..$(( wait_min * 30 ))}; do
    acct=$(curl -s $bstatus | python3 -c "import sys,json; print(json.load(sys.stdin).get('account') or '')" 2>/dev/null)
    [[ -n $acct ]] && break
    sleep 2
  done
  [[ -n $acct ]] || die "no wallet connected on the bridge page within $wait_min minutes; nothing was sent"
  if [[ $MODE == live ]]; then SENDER=$acct; else same $acct $SENDER || die "rehearsal: the page connected $acct, not $SENDER"; fi
  echo "wallet connected: $SENDER"
  BRIDGE_RPC=$brpc # from here on every send of this run goes through the bridge
}
if [[ $SIGNER == bridge ]]; then (( ${#RUN} == 1 )) || die "SIGNER=bridge deploys one chain per run: set ONLY=<chain>"; fi

# ── steps ────────────────────────────────────────────────────────────────────────────────
padv3() { # chainKey
  local K=$1 L=$OUT/padv3-$1.log
  local BLK=$(cast block latest --json --rpc-url $(rrpc $K))
  local BN=$(print -r -- $BLK | python3 -c "import sys,json;d=json.load(sys.stdin);n=d['number'];print(int(n,16) if isinstance(n,str) else n)")
  local BH=$(print -r -- $BLK | python3 -c "import sys,json;print(json.load(sys.stdin)['hash'])")
  echo "### pad v3.2 on $K (block $BN)"
  ( set -a; . $HERE/padv3-$K.env; set +a
    [[ -n $MIN_CURVE_VIRTUAL_BASE ]] || { echo "padv3-$K.env has no MIN_CURVE_VIRTUAL_BASE"; exit 1; }
    cd $LP; wenv; export PLAN_SOURCE_BLOCK=$BN PLAN_SOURCE_HASH=$BH FEE_RECIPIENT=$PAD_FEE_RECIPIENT \
      PLATFORM_MULTISIG=$SENDER PLATFORM_OWNER=$SENDER ALLOW_EOA_PLATFORM_OWNER=true ALLOW_EOA_TREASURY=true MIN_BALANCE_WEI=1
    if isv4 $K; then
      export PAD_V4_VENUE=true; unset V2_FACTORY # the v4 venue graduates; DeployV4Venue wires it next
    else
      [[ -n $V2_FACTORY_FOR_CURVE ]] && export V2_FACTORY=$V2_FACTORY_FOR_CURVE
      [[ -z $V2_FACTORY_FOR_CURVE && -n $CANON_V2 ]] && export V2_FACTORY=$(val CANONV2_${${K//-/_}:u}_factory)
      [[ -n $V2_FACTORY ]] || { echo "pad v3.2 needs a v2 venue on $K"; exit 1; }
    fi
    export PAD_V32=true TRADE_FEE_BPS=${TRADE_FEE_BPS:-100}
    FOUNDRY_PROFILE=$(fprof $K) forge script script/DeployMainnet.s.sol ${=$(wflags)} --rpc-url $(rpc $K) --broadcast --slow ${=$(fx $K)} > $L 2>&1 ) || { LC_ALL=C tail -40 $L; die "padv3 $K"; }
  landed $L "padv3 $K"
  local J=$LP/broadcast/DeployMainnet.s.sol/${CID[$K]}/run-latest.json; cp $J $OUT/padv3-$K.json; cost padv3-$K $J
  cp $LP/simulation-results/v3-replacement-$K-latest.json $OUT/plan-$K.json
  local U=${${K//-/_}:u}
  python3 - $OUT/plan-$K.json $U >> $MAN <<'PY'
import json,sys
d=json.load(open(sys.argv[1])); k=sys.argv[2]
for n,v in d['contracts'].items(): print(f"PAD_{k}_{n}={v}")
print(f"PAD_{k}_fromBlock={d['fromBlock']}")
print(f"PAD_{k}_minCurveVirtualBase={d['minCurveVirtualBase']}")
PY
  local P=$(val PAD_${U}_launchpad)
  same "$(created $J Launchpad)" $P || die "padv3 $K: planned and broadcast Launchpad addresses differ"
  # The indexer's fromBlock is the chain's OWN block height: on Arbitrum `block.number` inside the
  # EVM (what the plan recorded) is Ethereum's, so the height is taken from the Launchpad creation
  # receipt instead, on every chain.
  local RB=$(python3 -c "
import json,sys
d=json.load(open(sys.argv[1])); pad=sys.argv[2].lower()
for r in d.get('receipts',[]):
    if (r.get('contractAddress') or '').lower()==pad: print(int(r['blockNumber'],16)); break" $J $P)
  [[ -n $RB ]] || die "padv3 $K: no receipt for the Launchpad creation"
  rec PAD_${U}_fromBlock $RB
  same "$(rd $K $P 'admin()(address)')" $SENDER || die "padv3 $K: admin is not the signer"
  same "$(rd $K $P 'feeRecipient()(address)')" $(envof $K PAD_FEE_RECIPIENT) || die "padv3 $K: fee recipient"
  local floor=$(rd $K $P 'MIN_CURVE_VIRTUAL_BASE()(uint256)'); floor=${floor%% *}
  [[ $floor == $(envof $K MIN_CURVE_VIRTUAL_BASE) && $floor == $(val PAD_${U}_minCurveVirtualBase) ]] || die "padv3 $K: MIN_CURVE_VIRTUAL_BASE is $floor"
  local V2F=$(envof $K V2_FACTORY_FOR_CURVE)
  [[ -z $V2F ]] && V2F=$(val CANONV2_${U}_factory)
  isv4 $K && V2F= # graduates through the v4 venue (v4venue step)
  [[ "$(rd $K $P 'v3lpOff()(bool)')" == true ]] || die "padv3 $K: v3lpOff is not set"
  [[ "$(rd $K $P 'tokenFeeBps()(uint16)')" == ${TRADE_FEE_BPS:-100} ]] || die "padv3 $K: platform rate"
  if [[ -n $V2F ]]; then
    local G=$(rd $K $P 'graduator()(address)')
    [[ $G != 0x0000000000000000000000000000000000000000 ]] || die "padv3 $K: no v2 graduator wired"
    same "$(rd $K $G 'factory()(address)')" $V2F || die "padv3 $K: graduator factory"
    same $G $(val PAD_${U}_curveGraduator) || die "padv3 $K: the plan names another graduator"
  fi
  # owner decisions 2026-10-17: 1% supply cut (vault built by the pad), app fee router at 30 bps
  local PS=$(rd $K $P 'platformSupply()(address)')
  same $PS $(val PAD_${U}_platformSupply) || die "padv3 $K: platformSupply"
  [[ "$(rd $K $PS 'platformSupplyBps()(uint16)')" == 50 ]] || die "padv3 $K: platform supply cut is not 0.5%"
  same "$(rd $K $PS 'pad()(address)')" $P || die "padv3 $K: PlatformSupply names another pad"
  local FR=$(val PAD_${U}_padFeeRouter)
  [[ "$(rd $K $FR 'appFeeBps()(uint16)')" == 30 ]] || die "padv3 $K: app fee is not 30 bps"
  same "$(rd $K $FR 'feeRecipient()(address)')" $(envof $K PAD_FEE_RECIPIENT) || die "padv3 $K: fee router recipient"
  echo "  pad $P (curve floor $floor wei), PlatformSupply $PS, PadFeeRouter $FR"
}

canonv2() { # chainKey: the canonical Uniswap v2 factory + Router02 on a chain that has no v2 venue
  local K=$1 L=$OUT/canonv2-$1.log U=${${1//-/_}:u}
  echo "### canonical Uniswap v2 on $K"
  ( set -a; . $HERE/padv3-$K.env; set +a
    cd $LP; wenv; export WRAPPED_NATIVE=$BASE_ASSET
    FOUNDRY_PROFILE=$(fprof $K) forge script script/DeployCanonicalV2.s.sol:DeployCanonicalV2 ${=$(wflags)} --rpc-url $(rpc $K) --broadcast --slow ${=$(fx $K)} > $L 2>&1 ) || { LC_ALL=C tail -40 $L; die "canonv2 $K"; }
  landed $L "canonv2 $K"
  local J=$LP/broadcast/DeployCanonicalV2.s.sol/${CID[$K]}/run-latest.json; cp $J $OUT/canonv2-$K.json; cost canonv2-$K $J
  local F=$(python3 -c "import json,sys;d=json.load(open(sys.argv[1]));c=[t['contractAddress'] for t in d['transactions'] if t.get('transactionType') in ('CREATE','CREATE2') or t.get('contractAddress')];print(c[0])" $J)
  local R=$(python3 -c "import json,sys;d=json.load(open(sys.argv[1]));c=[t['contractAddress'] for t in d['transactions'] if t.get('transactionType') in ('CREATE','CREATE2') or t.get('contractAddress')];print(c[1])" $J)
  [[ "$(cast keccak $(cast code $F --rpc-url $(rrpc $K)))" == 0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0 ]] || die "canonv2 $K: factory runtime is not Uniswap's"
  same "$(rd $K $R 'factory()(address)')" $F || die "canonv2 $K: router names another factory"
  rec CANONV2_${U}_factory $F; rec CANONV2_${U}_router $R
}

v4venue() { # chainKey pad: PadV4Venue + PadFeeHook (CREATE2-mined, flags 0x2044), wired as router + graduator
  local K=$1 P=$2 L=$OUT/v4venue-$1.log U=${${1//-/_}:u}
  echo "### v4 venue + fee hook on $K"
  [[ -n "$(cast code 0x4e59b44847b379578588920cA78FbF26c0B4956C --rpc-url $(rrpc $K))" && "$(cast code 0x4e59b44847b379578588920cA78FbF26c0B4956C --rpc-url $(rrpc $K))" != 0x ]] || die "v4venue $K: no CREATE2 deployer"
  ( cd $LP; wenv; export PAD=$P POOL_MANAGER=${V4PM[$K]} FEE_ROUTER=$(val PAD_${U}_padFeeRouter)
    FOUNDRY_PROFILE=execnew forge script script/DeployV4Venue.s.sol:DeployV4Venue ${=$(wflags)} --rpc-url $(rpc $K) --broadcast --slow ${=$(fx $K)} > $L 2>&1 ) || { LC_ALL=C tail -40 $L; die "v4venue $K"; }
  landed $L "v4venue $K"
  local J=$LP/broadcast/DeployV4Venue.s.sol/${CID[$K]}/run-latest.json; cp $J $OUT/v4venue-$K.json; cost v4venue-$K $J
  local V=$(LC_ALL=C grep -a "PadV4Venue " $L | tail -1 | awk '{print $NF}') H=$(LC_ALL=C grep -a "PadFeeHook " $L | tail -1 | awk '{print $NF}')
  same "$(rd $K $P 'router()(address)')" $V || die "v4venue $K: router"
  same "$(rd $K $P 'graduator()(address)')" $V || die "v4venue $K: graduator"
  same "$(rd $K $V 'hook()(address)')" $H || die "v4venue $K: hook"
  same "$(rd $K $V 'feeRouter()(address)')" $(val PAD_${U}_padFeeRouter) || die "v4venue $K: fee router not bound before any pool"
  rec V4VENUE_$U $V; rec V4HOOK_$U $H
}

configure() { # chainKey pad
  local K=$1 P=$2 L=$OUT/quotes-$1.log H
  echo "### pairing assets + cap units on $K"
  if [[ $SIGNER == key ]]; then
    # Node + viem, not forge: forge simulates in its own berlin EVM and refuses PUSH0 tokens
    # (Robinhood's USDe) that the real chain runs fine. See web/scripts/configure-quotes.mjs.
    ( set -a; . $HERE/padv3-$K.env; set +a
      export PK=$KEY RPC=$(rpc $K) PAD=$P QUOTES=$CFG_QUOTES UNITS=$CFG_UNITS
      node $WEB/scripts/configure-quotes.mjs > $L 2>&1 ) || { LC_ALL=C tail -30 $L; die "quotes $K"; }
    LC_ALL=C grep -qa "^CONFIGURED" $L || { LC_ALL=C tail -30 $L; die "quotes $K"; }
    H=$(LC_ALL=C grep -a "^TX " $L | tail -1 | cut -d' ' -f2)
  else
    # A wallet signs the same setQuotes through cast (eth_estimateGas on the node, no local EVM, so
    # no PUSH0 trap); configure-quotes.mjs --verify-only then reads every asset back.
    ( set -a; . $HERE/padv3-$K.env; set +a
      same "$(rd $K $P 'admin()(address)')" $SENDER || { echo "the signer is not the pad admin"; exit 1; }
      cast send $P 'setQuotes(address[],bool,uint256[])' "[$CFG_QUOTES]" true "[$CFG_UNITS]" \
        --unlocked --from $SENDER --rpc-url $(rpc $K) --timeout 900 ${=$( [[ $MODE == live && $K == polygon-mainnet ]] && print -r -- "--priority-gas-price 30000000000")} --json > $OUT/quotes-$K.send.json 2>>$L ) || { LC_ALL=C tail -30 $L; die "quotes $K"; }
    H=$(python3 -c "import json,sys;d=json.load(open(sys.argv[1]));assert d['status'] in ('0x1',1,'1'),'reverted';print(d['transactionHash'])" $OUT/quotes-$K.send.json) || die "quotes $K: setQuotes reverted"
    echo "TX $H" >> $L
    ( set -a; . $HERE/padv3-$K.env; set +a
      export RPC=$(rrpc $K) PAD=$P QUOTES=$CFG_QUOTES UNITS=$CFG_UNITS
      node $WEB/scripts/configure-quotes.mjs --verify-only >> $L 2>&1 ) || { LC_ALL=C tail -30 $L; die "quotes $K: read-back"; }
    LC_ALL=C grep -qa "^CONFIGURED" $L || { LC_ALL=C tail -30 $L; die "quotes $K: read-back"; }
  fi
  # The transaction and its receipt, for the gas record (fork-gas.py) and the verify plan.
  local i; for i in 1 2 3 4 5; do
    cast tx $H --json --rpc-url $(rrpc $K) > $OUT/quotes-$K.tx.json 2>/dev/null && cast receipt $H --json --rpc-url $(rrpc $K) > $OUT/quotes-$K.rcpt.json 2>/dev/null && break
    sleep $(( i * 3 ))
  done
  echo "COST quotes-$K $(python3 -c "
import json,sys
r=json.load(open(sys.argv[1])); t=json.load(open(sys.argv[2]))
g=int(r['gasUsed'],16); p=int(r.get('effectiveGasPrice','0x0'),16)
print(f'{g*p/1e18:.8f} native, gas {g}, limit {int(t[\"gas\"],16)}')" $OUT/quotes-$K.rcpt.json $OUT/quotes-$K.tx.json)" | tee -a $OUT/costs.txt
  LC_ALL=C grep -a "^CONFIGURED\|^TX" $L | sed 's/^/  /'
}

bundler() { # chainKey pad
  local K=$1 P=$2 L=$OUT/bundler-$1.log
  echo "### opening-buy bundler on $K"
  ( cd $LP; wenv; export PAD=$P
    FOUNDRY_PROFILE=$(fprof $K) forge script script/DeployBundler.s.sol:DeployBundler ${=$(wflags)} --rpc-url $(rpc $K) --broadcast --slow ${=$(fx $K)} > $L 2>&1 ) || { LC_ALL=C tail -40 $L; die "bundler $K"; }
  landed $L "bundler $K"
  local J=$LP/broadcast/DeployBundler.s.sol/${CID[$K]}/run-latest.json; cp $J $OUT/bundler-$K.json; cost bundler-$K $J
  local A=$(created $J LaunchBundler); rec BUNDLER_${${K//-/_}:u} $A
  same "$(rd $K $A 'pad()(address)')" $P || die "bundler $K: pad"
}

swap3() { # chainKey
  local K=$1 L=$OUT/swap-$1.log
  local F=$(envof $K V3_FACTORY)
  echo "### swap layer on $K"
  ( cd $LP; wenv; export EXPECT_CHAIN_ID=${CID[$K]} V3_FACTORY=$F FEE_RECIPIENT=$EOA
    FOUNDRY_PROFILE=$(fprof $K) forge script script/DeployChainSwap.s.sol:DeployChainSwap ${=$(wflags)} --rpc-url $(rpc $K) --broadcast --slow ${=$(fx $K)} > $L 2>&1 ) || { LC_ALL=C tail -40 $L; die "swap $K"; }
  landed $L "swap $K"
  local J=$LP/broadcast/DeployChainSwap.s.sol/${CID[$K]}/run-latest.json; cp $J $OUT/swap-$K.json; cost swap-$K $J
  local U=${${K//-/_}:u}
  rec QUOTER_$U $(created $J MiniQuoterV2); rec SWAPROUTER_$U $(created $J ArcSwapRouter); rec CAPPED_$U $(created $J CappedSwapRouter)
  local cap=$(rd $K $(val CAPPED_$U) 'MAX_IMPACT_BPS()(uint256)'); cap=${cap%% *}
  [[ "$cap" == 500 ]] || die "swap $K: cap is $cap"
}

# rehearsal-only smoke tests: these LAUNCH TOKENS, so they never run live. They sign with anvil's
# public key straight on the fork, whichever SIGNER deployed the pad.
smoke_v3() { # chainKey pad quote(0=base) units buyIn
  local K=$1 L=$OUT/smoke-v3-$1-${3:0:8}.log
  ( export PK=$ANVIL0 RPC=$(frpc $K) PAD=$2 QUOTE=$3 CAP_UNITS=$4 BUY_IN=$5
    node --experimental-strip-types --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON $HERE/rehearsal-only/smoke-v3.mjs > $L 2>&1 ) || { LC_ALL=C tail -30 $L; die "smoke v3 $K $3"; }
  LC_ALL=C grep -a "SMOKE\|GAS" $L | sed 's/^/  /'
}
smoke_curve() { # chainKey pad expectV2 sig [VB]
  local K=$1 S=$4 L=$OUT/smoke-$4-$1.log
  local sg=${SMOKEGAS[$K]}; [[ $S == bundle && -n ${BUNDLEGAS[$K]} ]] && sg=${BUNDLEGAS[$K]}
  # fee: setTokenFeeBps(0) is a refunded SSTORE-to-zero, and forge's estimate (gas used AFTER the
  # refund, 20,956 measured on Plasma) lands under the 21k intrinsic floor: always pad the fee smoke
  # powers/fee: Plasma ReentrancySentryOOG at the bare estimate; BSC: the 100% sell zeroes the seller's
  # balance (EIP-3529 refund) and reverted on-chain at forge's 1.3x limit (measured 2026-10-16)
  [[ ( $S == fee* || $S == powers* || $S == direct4 ) && $sg != *300* ]] && sg="--gas-estimate-multiplier 200"
  local LF=$OUT/smoke-$4-$1${FEE_BPS:+-$FEE_BPS}.log; L=$LF
  ( cd $LP; export PRIVATE_KEY=$ANVIL0 PAD=$2 EXPECT_V2=$3 VB=${5:-0} V2_ROUTER=$V2R FEE_BPS=${FEE_BPS:-100} TAX_BPS=${TAX_BPS:-200} BUNDLER=${6:-0x0000000000000000000000000000000000000000} BUNDLE_LAUNCH_LEGS=${BUNDLELEGS[$K]:-21} BUNDLE_CHUNK_LEGS=${CHUNKLEGS[$K]:-21} BUNDLE_LAUNCH_GAS=${LAUNCHGAS[$K]:-0} FEE_ROUTER=${FEE_ROUTER:-0x0000000000000000000000000000000000000000}
    local SS=${SMOKE_SCRIPT:-SmokePad}
    FOUNDRY_PROFILE=$(fprof $K) forge script script/$SS.s.sol:$SS --sig "$S()" --rpc-url $(frpc $K) --broadcast --slow ${=sg} > $L 2>&1 ) || { LC_ALL=C tail -30 $L; die "smoke $S $K"; }
  LC_ALL=C grep -a "SMOKE\|pool\|onto v2\|curveOf\|realBase\|floor\|spent\|reserve\|bundle fee\|leg\|community\|holder claimed" $L | sed 's/^/  /'
  local J=$LP/broadcast/${SMOKE_SCRIPT:-SmokePad}.s.sol/${CID[$K]}/$S-latest.json
  if [[ -f $J ]]; then echo "  GAS $S smoke: biggest tx $(maxgas $J)"; cp $J $OUT/smoke-$S-$K${FEE_BPS:+-$FEE_BPS}.json; fi
}

# ── the run ──────────────────────────────────────────────────────────────────────────────
for K in $RUN; do
  U=${${K//-/_}:u}
  [[ $MODE == rehearse ]] && forkup $K
  [[ $SIGNER == bridge ]] && bridge_up $K
  [[ $MODE == live && $SIGNER == bridge ]] && preflight $K
  if [[ -n $(envof $K CANON_V2) ]] && want canonv2:$K; then canonv2 $K; fi
  if want padv3:$K; then padv3 $K; fi
  P=$(val PAD_${U}_launchpad)
  [[ -n $P ]] || die "no $K pad in the manifest"
  if isv4 $K && want v4venue:$K; then v4venue $K $P; fi
  if want quotes:$K; then configure $K $P; fi
  if want bundler:$K; then bundler $K $P; fi
  if [[ $KEEP_SWAP != *" $K "* || -n $WITH_SWAP ]]; then
    if want swap:$K; then swap3 $K; fi
  else
    echo "### swap layer on $K: kept (this chain already runs one; WITH_SWAP=1 deploys a fresh one)"
  fi
  if [[ $MODE == rehearse ]]; then
    v2=true # v3.2: every curve graduates through the pad's graduator (a v2 pair, or the v4 venue)
    V2R=$(envof $K V2_ROUTER_FOR_CURVE); [[ -z $V2R ]] && V2R=$(val CANONV2_${U}_router)
    if isv4 $K; then
      export EXPECT_V4=true
      SMOKE_SCRIPT=SmokePadV4 smoke_curve $K $P $v2 v4venue
      smoke_curve $K $P $v2 curve
      smoke_curve $K $P $v2 custom $(envof $K MIN_CURVE_VIRTUAL_BASE)
      smoke_curve $K $P $v2 bundle 0 $(val BUNDLER_$U)
      SMOKE_SCRIPT=SmokePadV4 smoke_curve $K $P $v2 direct4 0 $(val BUNDLER_$U)
      SMOKE_SCRIPT=SmokePadV4 smoke_curve $K $P $v2 powers4
      FEE_ROUTER=$(val PAD_${U}_padFeeRouter) smoke_curve $K $P $v2 feerouter
      for FB in ${=${FEES:-0 100 600}}; do FEE_BPS=$FB TAX_BPS=$([[ $FB == 600 ]] && print 600 || print 200) SMOKE_SCRIPT=SmokePadV4 smoke_curve $K $P $v2 fee4; done
      unset EXPECT_V4
      echo "SMOKE PASS $K"
      unfork $K
      echo "CHAIN DONE $K"
      continue
    fi
    smoke_curve $K $P $v2 v3off
    smoke_curve $K $P $v2 curve
    smoke_curve $K $P $v2 custom $(envof $K MIN_CURVE_VIRTUAL_BASE)
    # 2026-10-15: the fixed LaunchBundler (taxed curve, over-filled bundle, a skipped leg, refunds)
    smoke_curve $K $P $v2 bundle 0 $(val BUNDLER_$U)
    # 2026-10-15: the platform receiver powers (reassign / community / claim; LP untouched)
    smoke_curve $K $P $v2 powers
    FEE_ROUTER=$(val PAD_${U}_padFeeRouter) smoke_curve $K $P $v2 feerouter
    for FB in ${=${FEES:-0 100 600}}; do FEE_BPS=$FB TAX_BPS=$([[ $FB == 600 ]] && print 600 || print 200) smoke_curve $K $P $v2 fee; done
    echo "SMOKE PASS $K"
    unfork $K
  fi
  echo "CHAIN DONE $K"
done
echo "### ALL DONE ($MODE). Manifest:"; cat $MAN
echo "### Costs:"; cat $OUT/costs.txt 2>/dev/null || true
