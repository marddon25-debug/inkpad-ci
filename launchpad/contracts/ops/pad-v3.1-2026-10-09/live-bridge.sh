#!/bin/zsh
# THE ONE COMMAND FOR A LIVE PAD v3.1 DEPLOY FROM THE OWNER'S BROWSER WALLET (no key on this machine),
# one chain per run: deploy.sh SIGNER=bridge MODE=live ONLY=<chain> RESUME=1, then publish.sh.
#
#   zsh live-bridge.sh <chain>                         waits up to BRIDGE_WAIT_MIN (default 720) minutes
#   mkdir -p run-live && python3 -c 'import subprocess,sys; subprocess.Popen(["/bin/zsh","live-bridge.sh",sys.argv[1]], start_new_session=True, stdout=open("run-live/bridge-run.log","ab"), stderr=-2)' <chain>
#                                                      detached, so it outlives the session
#
# It starts wallet-bridge.mjs on 127.0.0.1:8588 and opens its page in Brave (BROWSER_APP=... for
# another browser): connect the wallet once, then confirm each transaction (about 13: library, vault
# factory, launchpad, router, presale vault, graduator and their wiring, pairing assets, bundler, and
# on the six new chains the swap layer's 3). The connected account signs and owns the pad; fees still
# go to each chain's PAD_FEE_RECIPIENT. The pad's admin is whoever signs, so connect 0xa627...4444.
#
# run-live/manual-<chain> is written FIRST, so a key holder (live-run.sh) never races this on the
# same chain, and run-live/done-<chain> once it deployed, so neither path deploys it twice.
HERE=${0:A:h}
K=$1
ALL=" robinhood bsc-mainnet monad-mainnet base-mainnet arbitrum-one op-mainnet polygon-mainnet avalanche-mainnet plasma-mainnet hyperevm-mainnet ink-mainnet unichain-mainnet worldchain-mainnet xlayer-mainnet mantle-mainnet berachain-mainnet flare-mainnet sei-mainnet "
[[ -n $K && $ALL == *" $K "* ]] || { print -r -- "usage: zsh live-bridge.sh <chain>   (one of:$ALL)"; exit 2; }
LIVE=$HERE/run-live
mkdir -p $LIVE
[[ -f $LIVE/done-$K ]] && { print -r -- "$K is already deployed (run-live/done-$K): nothing to do"; exit 0; }
if [[ $K == hyperevm-mainnet ]]; then
  print -r -- "note: HyperEVM needs big blocks ON for the connected account first (five deploy txs exceed 3M gas);"
  print -r -- "      deploy.sh refuses to start until eth_usingBigBlocks says so."
fi
: > $LIVE/manual-$K
note() { osascript -e "display notification \"$1\" with title \"Pad pad v3.1 ($K)\"" >/dev/null 2>&1; }
print -r -- "===== $(date -u +%Y-%m-%dT%H:%M:%SZ) browser-wallet deploy of $K"
SIGNER=bridge BRIDGE_WAIT_MIN=${BRIDGE_WAIT_MIN:-720} MODE=live ONLY=$K RESUME=1 zsh $HERE/deploy.sh
rc=$?
print -r -- "deploy exit=$rc"
note "$K deploy finished with exit $rc.${${rc:#0}:+ Not published.}"
(( rc == 0 )) || exit $rc
: > $LIVE/done-$K
zsh $HERE/publish.sh $K >> $LIVE/publish.log 2>&1
prc=$?
print -r -- "publish exit=$prc (run-live/publish.log)"
note "$K publish finished with exit $prc."
exit $prc
