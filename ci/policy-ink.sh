#!/bin/zsh
# INK Launcher CI, step 2: the platform policy on the pad the rehearsal just deployed on the Ink fork (still running on
# :8641, KEEP_FORKS). Signs with anvil's PUBLIC dev key on the fork only.
# First applies INK Launcher's supply cut (ci/inkpad.env INKPAD_PLATFORM_SUPPLY_BPS) the way it is applied live: the pad
# admin calls PlatformSupply.setPlatformSupplyBps. Then InkPadPolicy checks every launch is stamped with exactly it.
set -e
setopt pipefail
ROOT=${GITHUB_WORKSPACE:?}
source $ROOT/ci/inkpad.env
M=$RUNNER_TEMP/ink-manifest.env
[[ -s $M ]] || { echo "NOT RUN: no fork manifest (the rehearsal step failed before writing it)"; exit 1; }
PAD=$(grep '^PAD_INK_MAINNET_launchpad=' $M | tail -1 | cut -d= -f2)
[[ -n $PAD ]] || { echo "no pad in $M"; exit 1; }
RPC=http://127.0.0.1:8641
PK=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
PS=$(cast call $PAD 'platformSupply()(address)' --rpc-url $RPC)
ADMIN=$(cast call $PAD 'admin()(address)' --rpc-url $RPC)
echo "pad $PAD admin $ADMIN platformSupply $PS (deployed at $(cast call $PS 'platformSupplyBps()(uint16)' --rpc-url $RPC) bps)"
# the deployer on the fork is anvil account 0; live, the owner's admin wallet signs this one call
cast send $PS 'setPlatformSupplyBps(uint16)' $INKPAD_PLATFORM_SUPPLY_BPS --private-key $PK --rpc-url $RPC >/dev/null
echo "INKPAD_PLATFORM_SUPPLY_BPS=$INKPAD_PLATFORM_SUPPLY_BPS set: platformSupplyBps now $(cast call $PS 'platformSupplyBps()(uint16)' --rpc-url $RPC)"
cd $ROOT/launchpad/contracts
# execnew: the v4 pool needs cancun execution, the profile the kit deploys and smokes it with.
# Every check runs and reports; the step fails at the end if any did.
export FOUNDRY_PROFILE=execnew PRIVATE_KEY=$PK PAD=$PAD WANT_SUPPLY_BPS=$INKPAD_PLATFORM_SUPPLY_BPS
forge script script/InkPadPolicy.s.sol:InkPadPolicy --rpc-url $RPC --broadcast --slow 2>&1 | tee $RUNNER_TEMP/policy-ink.log || true
forge script script/InkPadRewards.s.sol:InkPadRewards --rpc-url $RPC --broadcast --slow 2>&1 | tee $RUNNER_TEMP/rewards-ink.log || true
forge script script/InkPadBurn.s.sol:InkPadBurn --rpc-url $RPC --broadcast --slow 2>&1 | tee $RUNNER_TEMP/burn-ink.log || true
# the dev's 30% on the new pad, beside the live pad and its tokens (both are on this fork). The dev's wallet and a trader
# are impersonated: anvil lets any address send on a fork.
DEV=$INKPAD_FEE_WALLET
export OLD_PAD=$(grep '^PAD_INK_MAINNET_launchpad=' $ROOT/ci/live-manifest.env | tail -1 | cut -d= -f2) INK_FEE_ROUTER=$INKPAD_FEE_ROUTER
export TRADER=0x7a11e5c0de00000000000000000000000000b0b5
for A in $DEV $TRADER; do cast rpc anvil_impersonateAccount $A --rpc-url $RPC >/dev/null; cast rpc anvil_setBalance $A 0x56bc75e2d63100000 --rpc-url $RPC >/dev/null; done
forge script script/InkPadDevShare.s.sol:InkPadDevShare --rpc-url $RPC --broadcast --slow --unlocked --sender $DEV 2>&1 | tee $RUNNER_TEMP/devshare-ink.log || true
bad=0
grep -q "POLICY PASS ink-mainnet" $RUNNER_TEMP/policy-ink.log && echo "PASS policy (supply cut, trade fee, zero-fee pool, 90-day lock, pool buy)" || { echo "FAIL policy"; bad=1; }
grep -q "REWARDS PASS ink-mainnet" $RUNNER_TEMP/rewards-ink.log && echo "PASS rewards (vault split, marketing wallet, holder dividend)" || { echo "FAIL rewards"; bad=1; }
grep -q "BURN PASS ink-mainnet" $RUNNER_TEMP/burn-ink.log && echo "PASS burn (burner address named at launch, buyback on the pool, burn, marketing share, who may run)" || { echo "FAIL burn"; bad=1; }
grep -q "DEVSHARE PASS ink-mainnet" $RUNNER_TEMP/devshare-ink.log && grep -q "ONCHAIN EXECUTION COMPLETE" $RUNNER_TEMP/devshare-ink.log && echo "PASS dev share (30% to the dev's own launches only, same opening price, one fee router, old tokens still trade)" || { echo "FAIL dev share"; bad=1; }
exit $bad
