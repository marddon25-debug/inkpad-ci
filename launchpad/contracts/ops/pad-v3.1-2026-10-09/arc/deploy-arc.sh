#!/bin/zsh
# PAD v3.1 ON ARC MAINNET (5042), 2026-10-15. Arc-only sibling of ../deploy.sh (which stays the 18-chain
# script): Arc's base is 6-dp USDC, so the pad is V3LP-only and the curve/bundler/swap/smoke steps of
# deploy.sh do not apply. One step: DeployMainnet.s.sol (pad + router + locker + presale vault +
# CommunityPool impl), then read-backs. The A-1 behaviour itself is proven by
# test/PadV31PreInitFork.t.sol on a fork (v3.1 defused, the live v3 pad still exploitable).
#
#   MODE=rehearse  (default) anvil fork of Arc, the REAL deployer 0xa627…4444 impersonated (so the fork
#                  creates the exact addresses a live run from its current nonce will), scratch copy of
#                  the tree (no broadcast/ artifact under chain 5042 in the real tree). Sends nothing.
#   MODE=live      the real chain. SIGNER=bridge (default live): the owner's browser wallet through
#                  ../wallet-bridge.mjs, which only accepts 0xa627…4444. SIGNER=key: $KEY in the
#                  environment (never argv/disk), must derive 0xa627…4444.
#
# Arc facts this acts on: rpc.mainnet.arc.io (Tenderly gateway as alternate); rpc.arc-scan.org is dead.
# Arc USDC's approve/transfer consult a node precompile at 0x1800…0001 (code 0xef) that anvil cannot run:
# the fork stubs it to "not blocklisted" (0x60206000f3), ONLY on the fork. Per-tx gas cap 2^24.
set -e
setopt pipefail
export PATH="$HOME/.foundry/bin:$PATH"
HERE=${0:A:h}
MODE=${MODE:-rehearse}
EOA=0xa6274c9b22C127143B201294EDdc51C344444444
REAL=${ARC_RPC:-https://rpc.mainnet.arc.io}
ALT=https://arc.gateway.tenderly.co
SP=${SP:-/private/tmp/claude-501/-Users-shinshi-Desktop-Desktop-pushapp/82cc56a8-dcb6-4b46-bb79-fbe01e38f693/scratchpad/padv31-arc}
PORT=${PORT:-8762}
die() { echo "FAILED: $*"; exit 1; }
[[ "$(cast chain-id --rpc-url $REAL 2>/dev/null)" == 5042 ]] || { echo "$REAL did not answer as 5042, using $ALT"; REAL=$ALT; }
[[ "$(cast chain-id --rpc-url $REAL)" == 5042 ]] || die "no Arc RPC answers"

if [[ $MODE == live ]]; then
  OUT=$HERE/run-live; mkdir -p $OUT
  [[ -s $OUT/manifest.env ]] && mv $OUT/manifest.env $OUT/manifest.$(date -u +%Y%m%dT%H%M%SZ).env
  LP=/Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts
  SIGNER=${SIGNER:-bridge}
  RPC=$REAL
elif [[ $MODE == rehearse ]]; then
  OUT=$SP/run-rehearse; rm -rf $OUT; mkdir -p $OUT
  LP=$SP/tree; mkdir -p $LP
  rsync -a --delete --exclude broadcast --exclude simulation-results --exclude cache --exclude out --exclude out-v4 \
    --exclude ops --exclude /near --exclude /stellar --exclude /tron --exclude /sui --exclude /aptos --exclude /solana --exclude target \
    /Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts/ $LP/
  mkdir -p $LP/simulation-results
  SIGNER=unlocked
  ! lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1 || die "port $PORT is taken"
  anvil --fork-url $REAL --port $PORT --compute-units-per-second 100 --retries 12 --fork-retry-backoff 2000 --silent > $OUT/anvil.log 2>&1 &
  APID=$!; trap "kill $APID 2>/dev/null || true" EXIT
  for i in {1..60}; do cast chain-id --rpc-url http://127.0.0.1:$PORT >/dev/null 2>&1 && break; sleep 1; done
  RPC=http://127.0.0.1:$PORT
  cast rpc anvil_setCode 0x1800000000000000000000000000000000000001 0x60206000f3 --rpc-url $RPC >/dev/null
  cast rpc anvil_impersonateAccount $EOA --rpc-url $RPC >/dev/null
  # FORK ONLY: the real balance is recorded below and compared with the measured cost; the fork gets
  # 1,000 USDC so the rehearsal measures the deploy rather than the shortfall.
  cast rpc anvil_setBalance $EOA 0x3635C9ADC5DEA00000 --rpc-url $RPC >/dev/null
  echo "fork up: block $(cast block-number --rpc-url $RPC), deployer nonce $(cast nonce $EOA --rpc-url $RPC)"
else die "MODE must be rehearse or live"; fi
MAN=$OUT/manifest.env; : > $MAN
rec() { echo "$1=$2" | tee -a $MAN; }
same() { [[ "${1:l}" == "${2:l}" ]]; }

BAL=$(cast balance $EOA --rpc-url $REAL); GP=$(cast gas-price --rpc-url $REAL); NONCE=$(cast nonce $EOA --rpc-url $REAL)
echo "real Arc: deployer $EOA balance $BAL wei (18-dp USDC), gas price $GP, nonce $NONCE"
rec PREDICTED_LAUNCHPAD $(cast compute-address $EOA --nonce $(( NONCE + 2 )) | awk '{print $NF}') # N = LaunchTokenDeployer (CREATE2 via the deployer proxy, still a nonce), N+1 = VaultFactory, N+2 = Launchpad
# Live: refuse to start under 1.2 USDC. The deploy spends ~0.44 USDC (22.1M gas at 20 gwei, rehearsed 2026-10-15) and forge
# prices each tx at up to 2x base fee; running dry between the pad and its router would leave a half-wired pad on mainnet.
if [[ $MODE == live ]]; then MINBAL=1200000000000000000; (( BAL >= MINBAL )) || die "deployer holds $BAL wei on Arc, needs >= $MINBAL (1.2 USDC): fund $EOA on Arc first"; else MINBAL=1; fi

SENDER=$EOA
case $SIGNER in
  unlocked) WFLAGS=(--unlocked --sender $SENDER) ;;
  key) [[ -n $KEY ]] || die "KEY not set"; same "$(cast wallet address --private-key $KEY)" $EOA || die "KEY is not $EOA"; export PRIVATE_KEY=$KEY; WFLAGS=() ;;
  bridge)
    ! lsof -nP -iTCP:8588 -sTCP:LISTEN >/dev/null 2>&1 || die "port 8588 is taken: another wallet bridge is running"
    UPSTREAM=$RPC CHAIN_ID=5042 LABEL="Arc" EXPLORER=https://explorer.arc.io TOKEN=$(openssl rand -hex 16) EXPECT_ACCOUNT=$EOA \
      node $HERE/../wallet-bridge.mjs > $OUT/bridge.log 2>&1 &
    BPID=$!; trap "kill $BPID 2>/dev/null || true" EXIT
    for i in {1..50}; do LC_ALL=C grep -q "^BRIDGE_STATUS=" $OUT/bridge.log 2>/dev/null && break; sleep 0.2; done
    BPAGE=$(LC_ALL=C grep -a "^BRIDGE_PAGE=" $OUT/bridge.log | cut -d= -f2-); BSTATUS=$(LC_ALL=C grep -a "^BRIDGE_STATUS=" $OUT/bridge.log | cut -d= -f2-)
    RPC=$(LC_ALL=C grep -a "^BRIDGE_RPC=" $OUT/bridge.log | cut -d= -f2-)
    [[ -n $BPAGE && -n $RPC ]] || die "the wallet bridge did not start"
    echo "CONNECT 0xa627…4444: $BPAGE"; open -a "${BROWSER_APP:-Brave Browser}" "$BPAGE" || true
    for i in {1..900}; do acct=$(curl -s $BSTATUS | python3 -c "import sys,json; print(json.load(sys.stdin).get('account') or '')" 2>/dev/null); [[ -n $acct ]] && break; sleep 2; done
    same "$acct" $EOA || die "the bridge connected '$acct', not $EOA"
    WFLAGS=(--unlocked --sender $SENDER --rpc-timeout 900) ;;
  *) die "SIGNER must be unlocked (rehearsal), key or bridge" ;;
esac

BLK=$(cast block latest --json --rpc-url $REAL)
BN=$(print -r -- $BLK | python3 -c "import sys,json;d=json.load(sys.stdin);n=d['number'];print(int(n,16) if isinstance(n,str) else n)")
BH=$(print -r -- $BLK | python3 -c "import sys,json;print(json.load(sys.stdin)['hash'])")
echo "### pad v3.1 on arc-mainnet ($MODE, signer $SIGNER)"
( set -a; . $HERE/padv3-arc-mainnet.env; set +a
  cd $LP; [[ $SIGNER != key ]] && export SIGNER_ADDRESS=$SENDER
  export PLAN_SOURCE_BLOCK=$BN PLAN_SOURCE_HASH=$BH FEE_RECIPIENT=$PAD_FEE_RECIPIENT \
    PLATFORM_MULTISIG=$SENDER PLATFORM_OWNER=$SENDER ALLOW_EOA_PLATFORM_OWNER=true ALLOW_EOA_TREASURY=true MIN_BALANCE_WEI=${MIN_BALANCE_WEI:-$MINBAL}
  forge script script/DeployMainnet.s.sol ${WFLAGS[@]} --rpc-url $RPC --broadcast --slow --skip 'lib/v3-core/**' --skip 'src/vendor/**' > $OUT/padv3.log 2>&1 ) || { LC_ALL=C tail -40 $OUT/padv3.log; die "padv3"; }
LC_ALL=C grep -qa "ONCHAIN EXECUTION COMPLETE" $OUT/padv3.log || { LC_ALL=C tail -40 $OUT/padv3.log; die "padv3 did not land"; }
J=$LP/broadcast/DeployMainnet.s.sol/5042/run-latest.json; cp $J $OUT/padv3.json
cp $LP/simulation-results/v3-replacement-arc-mainnet-latest.json $OUT/plan.json
python3 - $OUT/plan.json >> $MAN <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
for n,v in d['contracts'].items(): print(f"PAD_ARC_MAINNET_{n}={v}")
PY
python3 - $J $GP $BAL <<'PY' | tee -a $OUT/costs.txt
import json,sys
d=json.load(open(sys.argv[1])); gp=int(sys.argv[2]); g=[int(r['gasUsed'],16) for r in d.get('receipts',[])]
bal=int(sys.argv[3]); need=sum(g)*gp; budget=int(need*1.3*2) # forge sends limits at 1.3x and prices at up to 2x base fee
print(f"COST padv3 {len(g)} txs, gas {sum(g):,} (biggest {max(g):,}), at today's real gas price {gp/1e9:.1f} gwei = {need/1e18:.6f} USDC")
print(f"FUNDING deployer holds {bal/1e18:.6f} USDC on real Arc; forge needs up to {budget/1e18:.6f} USDC in flight -> " + ("FUNDED" if bal>=budget else f"SHORT {(budget-bal)/1e18:.6f} USDC"))
PY
P=$(LC_ALL=C grep -a "^PAD_ARC_MAINNET_launchpad=" $MAN | cut -d= -f2)
RB=$(python3 -c "
import json,sys
d=json.load(open(sys.argv[1])); pad=sys.argv[2].lower()
for r in d.get('receipts',[]):
    if (r.get('contractAddress') or '').lower()==pad: print(int(r['blockNumber'],16)); break" $J $P)
rec PAD_ARC_MAINNET_fromBlock $RB
RRPC=$([[ $MODE == live ]] && print -r -- $REAL || print -r -- http://127.0.0.1:$PORT)
same "$(cast call $P 'admin()(address)' --rpc-url $RRPC)" $EOA || die "admin is not the deployer"
same "$(cast call $P 'feeRecipient()(address)' --rpc-url $RRPC)" $EOA || die "fee recipient"
[[ "$(cast call $P 'BASE_IS_18()(bool)' --rpc-url $RRPC)" == false ]] || die "BASE_IS_18 should be false"
[[ "$(cast call $P 'tradeFeeBps()(uint16)' --rpc-url $RRPC)" == 10 ]] || die "trade fee"
[[ "$(cast call $P 'FEE_TIER()(uint24)' --rpc-url $RRPC)" == 3000 ]] || die "fee tier"
[[ "$(cast call $P 'mcapUnitOf(address)(uint256)' 0x3600000000000000000000000000000000000000 --rpc-url $RRPC | awk '{print $1}')" == 1000000 ]] || die "USDC cap unit should be 1e6 (whole dollars)"
same $P "$(LC_ALL=C grep -a '^PREDICTED_LAUNCHPAD=' $MAN | cut -d= -f2)" || echo "NOTE: launchpad $P differs from the nonce prediction (deployer nonce moved)"
echo "### arc-mainnet pad v3.1 $MODE OK: launchpad $P (from block $RB)"; cat $MAN
if [[ $MODE == live ]]; then
  # Wire Herd (pushapp/herd/shared/pad.ts) to the new pad; the server re-verifies it on chain (/api/launch/arc/info).
  R=$(LC_ALL=C grep -a "^PAD_ARC_MAINNET_router=" $MAN | cut -d= -f2)
  python3 - /Users/shinshi/Desktop/Desktop/pushapp/herd/shared/pad.ts $P $R $RB <<'PY'
import re,sys
p,pad,router,blk=sys.argv[1:]; s=open(p).read()
s=re.sub(r'launchpad: (null|"0x[0-9a-fA-F]{40}"),', f'launchpad: "{pad}",', s, count=1)
s=re.sub(r'router: (null|"0x[0-9a-fA-F]{40}"),', f'router: "{router}",', s, count=1)
s=re.sub(r'fromBlock: (null|\d+),', f'fromBlock: {blk},', s, count=1)
open(p,'w').write(s); print(f"herd/shared/pad.ts -> pad {pad}, router {router}, fromBlock {blk}")
PY
  echo "NEXT: cd ../../../../herd && npx tsx scripts/arc-launch-sim.mts && npm test, then redeploy Herd (web/dist + fly deploy -a herd-trade-api)."
fi
