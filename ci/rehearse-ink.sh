#!/bin/zsh
# INK Launcher CI, step 1: the pad v3.2 rehearsal kit (ops/pad-v3.2-2026-10-16), unchanged, on an anvil FORK of Ink
# mainnet, with the CURRENT contracts/src. On Ink the kit deploys the pad, then the Uniswap v4 venue (PadV4Venue +
# PadFeeHook, pool fee 0: the pad's hook charges the whole fee) and wires it as the pad's router and graduator.
# Its smokes: venue wiring, curve + custom curve graduating onto the hooked pool, bundle, direct v4 launch with
# an opening buy and a bundle, fee-rights powers, the app fee router, and the fee split at 0 / 1% / 6%.
# Runs on GitHub Actions only. deploy.sh names this Mac's paths; a copy with them pointed at the checkout runs here.
# Signs with anvil's PUBLIC dev key on the fork; nothing touches a real chain.
set -e
setopt pipefail
ROOT=${GITHUB_WORKSPACE:?}
K=ops/pad-v3.2-2026-10-16
cd $ROOT/launchpad/contracts/$K
# every file of the CI copy that names this Mac's tree (the kit's helpers too: configure-quotes.mjs ...)
grep -rlI --exclude-dir=lib --exclude-dir=node_modules --exclude-dir=out --exclude-dir=cache /Users/shinshi/Desktop/Desktop/pushapp $ROOT/launchpad/contracts $ROOT/launchpad/web/scripts 2>/dev/null \
  | while read -r f; do perl -pi -e "s#/Users/shinshi/Desktop/Desktop/pushapp#$ROOT#g" "$f"; done   # (perl: the same on Linux and macOS)
cp deploy.sh deploy-ci.sh
# The fork reads the real chain through Tenderly's public gateway, rpc-qnd second: rpc-qnd refuses at 20 requests a second and the
# fork then pauses 3 s and more. The Bundler's 19 buys at once took 27, 60, 61, 105 and 214 s on the fresh leg that way (at 214 s
# most of them had run into their 40 s), and 20 s through Tenderly (2026-12-23). CI copy only.
perl -0pi -e 's#(\nFORKSRC=\(.*?\n  ink-mainnet )https://rpc-qnd\.inkonchain\.com\n#$1"https://ink.gateway.tenderly.co https://rpc-qnd.inkonchain.com"\n#s' deploy-ci.sh
grep -q 'ink-mainnet "https://ink.gateway.tenderly.co https://rpc-qnd.inkonchain.com"' deploy-ci.sh
# Every smoke runs and every failure is listed (the kit stops at the first): a failed smoke is recorded, its log
# tail printed, and the run goes on; the step still fails at the end if any did. Output filters never end a run.
perl -pi -e 's/die "smoke v3 \$K \$3"/{ echo "FAILED: smoke v3 \$K \$3"; SMOKE_FAILED="\$SMOKE_FAILED v3:\$3"; return 0; }/; s/die "smoke \$S \$K"/{ echo "FAILED: smoke \$S\${FEE_BPS:+-\$FEE_BPS} \$K"; SMOKE_FAILED="\$SMOKE_FAILED \$S\${FEE_BPS:+-\$FEE_BPS}"; return 0; }/; s/(LC_ALL=C grep -a "SMOKE[^\n]*\| sed .s\/\^\/  \/.)$/$1 || true/; s/^(\s*)echo "SMOKE PASS \$K"$/$1if [[ -z \$SMOKE_FAILED ]]; then echo "SMOKE PASS \$K"; else echo "SMOKES FAILED \$K:\$SMOKE_FAILED"; fi/' deploy-ci.sh
[[ $(grep -c 'SMOKE_FAILED="' deploy-ci.sh) == 2 && $(grep -c 'sed .s/^/  /. || true' deploy-ci.sh) == 2 && $(grep -c 'SMOKES FAILED' deploy-ci.sh) == 2 ]]
# The kit's bundle smoke (October) asks for a 1 hour anti-snipe window on a curve; the pad's cap is now 10 minutes
# (Launchpad.MAX_CURVE_LAUNCH_TAX_DURATION), so the launch reverts LtWin. The newer kits (pad-v3.2-testnets-2026-11-07)
# carry this same line; applied to the CI copy only.
perl -pi -e 's/p\.launchTaxDuration = 1 hours;/p.launchTaxDuration = mode == Launchpad.Mode.CURVE ? 10 minutes : 1 hours;/' rehearsal-only/SmokePad.s.sol
grep -q 'Launchpad.Mode.CURVE ? 10 minutes : 1 hours' rehearsal-only/SmokePad.s.sol
# The fee smoke checks "a raise is refused" with a pranked call FROM the broadcasting key. Current forge counts that
# simulated call in the key's nonce, so the next broadcast is numbered one ahead of the chain and never sends
# ("provider nonce is still behind expected nonce", every time, only at a fee above 0). The check stays; the key's
# nonce is put back after it. CI copy only.
perl -0pi -e 's/(            vm\.prank\(c\.me\);\n            try ITokenS\(c\.token\)\.lowerPlatformFee\(c\.f \+ 1\) \{ revert\("a raise was accepted"\); \} catch \{\}\n)/            uint64 n0 = vm.getNonce(c.me);\n$1            if (vm.getNonce(c.me) != n0) vm.setNonceUnsafe(c.me, n0);\n/' rehearsal-only/SmokePadV4.s.sol
grep -q 'vm.setNonceUnsafe(c.me, n0)' rehearsal-only/SmokePadV4.s.sol
# The fork node sometimes reports a stale nonce right after a broadcast ("provider nonce ... is still behind"), and a
# broadcast cut short that way leaves "unfinished operations": those two cases are retried from a fresh broadcast
# file, up to three times. Any other failure is not retried.
perl -pi -e 's/(FOUNDRY_PROFILE=\$\(fprof \$K\) forge script script\/\$SS\.s\.sol:\$SS --sig "\$S\(\)" [^>]*)> \$L 2>&1 \) \|\|/$1> \$L 2>&1 || { RETRIED=1; for TRY in 1 2 3; do grep -qE "still behind expected nonce|unfinished operations" \$L || break; sleep 15; echo "retry \$TRY after a fork-node nonce lag: \$S"; if $1--start-fresh > \$L 2>&1; then RETRIED=0; break; fi; done; [[ \$RETRIED == 0 ]]; } ) ||/' deploy-ci.sh
grep -q 'after a fork-node nonce lag' deploy-ci.sh
# NO_SMOKES=1 (the e2e job's own fork): deploy only, no smoke launches; the e2e drives the pad itself.
perl -0pi -e 's/(smoke_curve\(\) \{[^\n]*\n)/$1  [[ -n \$NO_SMOKES ]] && return 0\n/' deploy-ci.sh
grep -q 'NO_SMOKES ]] && return 0' deploy-ci.sh
# INK Launcher's supply-cut step, the same patch the live wrapper applies (deploy/ink-go-live.zsh). The kit's smokes
# assert the kit's own 0.5%, so the step runs only on the fork that has no smokes (NO_SMOKES=1, the browser test's
# fork: deployed exactly as live, with the supply-cut wallet named); the smoke fork gets the cut afterwards, in
# policy-ink.sh.
zsh $ROOT/ci/patch-supply-cut.sh deploy-ci.sh
# INK_PREBUILT=<archive>: use the contracts compiled by CI job "prebuilt" and refuse to compile here: the path the live
# wrapper takes on the Mac (deploy/ink-go-live.zsh applies the same patch). Unset, the kit compiles as always.
zsh $ROOT/ci/patch-prebuilt.sh deploy-ci.sh
# the optional airdrop (multisend) contract step, rehearsed on every deploy-only fork (INK_AIRDROP=1 below)
zsh $ROOT/ci/patch-airdrop.sh deploy-ci.sh
# the next pad goes beside the live one and shares its fee router: every fork deploy binds the router that is live now
zsh $ROOT/ci/patch-fee-router.sh deploy-ci.sh
export INK_FEE_ROUTER=$(grep '^INKPAD_FEE_ROUTER=' $ROOT/ci/inkpad.env | cut -d= -f2)
[[ $INK_FEE_ROUTER == 0x???????????????????????????????????????? ]]
if [[ -n $NO_SMOKES ]]; then
  source $ROOT/ci/inkpad.env
  export INK_SUPPLY_BPS=$INKPAD_PLATFORM_SUPPLY_BPS SUPPLY_RECIPIENT=$INKPAD_SUPPLY_RECIPIENT
  export INK_AIRDROP=1
fi
# INK_SIGNER=bridge rehearses the path the owner uses live: every transaction goes through the kit's wallet bridge and
# is confirmed by a stand-in wallet page (the kit's fake-wallet.mjs) instead of a key. The v3.2 folder calls
# wallet-bridge.mjs but does not carry it; the v3.1 folder's copy is used, as the live wrapper does.
[[ -f wallet-bridge.mjs ]] || cp ../pad-v3.1-2026-10-09/wallet-bridge.mjs .
export SP=$RUNNER_TEMP/padv32 MODE=rehearse SIGNER=${INK_SIGNER:-key} ONLY=ink-mainnet BROWSER_APP=none KEEP_FORKS=1
RUN_DIR=$SP/run-rehearse$([[ $SIGNER == key ]] || print -r -- -$SIGNER)
mkdir -p $SP
zsh deploy-ci.sh 2>&1 | tee $SP/rehearse-ink.log || echo "REHEARSAL STOPPED: deploy-ci.sh exited non-zero (see above)"
# the manifest exists once the pad is deployed: keep it so the policy, web and e2e steps still run and report
[[ -s $RUN_DIR/manifest.env ]] && cp $RUN_DIR/manifest.env $RUNNER_TEMP/ink-manifest.env && echo "manifest: $RUNNER_TEMP/ink-manifest.env"
grep -a "^FAILED\|^SMOKES FAILED\|^SMOKE PASS\|REHEARSAL STOPPED\|^COST" $SP/rehearse-ink.log || true
# the venue must be wired either way
grep -q "^V4VENUE_INK_MAINNET=0x" $RUNNER_TEMP/ink-manifest.env
if [[ -n $NO_SMOKES ]]; then grep -q "^CHAIN DONE ink-mainnet" $SP/rehearse-ink.log; else grep -q "^SMOKE PASS ink-mainnet" $SP/rehearse-ink.log; fi
