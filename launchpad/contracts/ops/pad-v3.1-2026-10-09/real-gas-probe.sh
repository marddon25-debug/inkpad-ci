#!/bin/zsh
# READ-ONLY: what the chain's OWN node says the biggest deploy transaction (the Launchpad CREATE,
# ~8.4M gas on every anvil fork) costs in gas units, next to what an anvil fork of it says. Sends
# nothing, needs no key: eth_estimateGas from the deployer address (balance-free: no gas price).
#
#   zsh real-gas-probe.sh <chain> [...]
#
# Why: anvil runs a plain EVM, so on a chain whose node prices gas differently the fork's numbers
# are not what the deploy will be charged. Measured 2026-10-12 for the eight new chains; the ratio
# real/fork feeds funding.py's GAS_FACTOR (chains-research-8.md has the table).
export PATH="$HOME/.foundry/bin:$PATH"
HERE=${0:A:h}
ROOT=/Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts
EOA=0xa6274c9b22C127143B201294EDdc51C344444444
ART=$ROOT/out/Launchpad.sol/Launchpad.json
[[ -f $ART ]] || { echo "no $ART: forge build first"; exit 1; }
# The LaunchTokenDeployer library placeholder is linked to a stand-in address: the constructor never
# calls it, so the estimate is the same as for the real link.
CODE=$(python3 -c 'import json,sys,re; print(re.sub(r"__[$][0-9a-f]{34}[$]__", "a6274c9b22c127143b201294eddc51c344444444", json.load(open(sys.argv[1]))["bytecode"]["object"]))' $ART)
rpcof() { python3 - $HERE/deploy.sh $1 <<'PY'
import re,sys
s=open(sys.argv[1]).read(); k=sys.argv[2]
for name in ("REAL","ALT"):
    m=re.search(r"\n%s=\(\n(.*?)\n\)"%name, s, re.S)
    for line in m.group(1).splitlines():
        p=line.split()
        if len(p)==2 and p[0]==k: print(p[1])
PY
}
for K in $@; do
  ( set -a; . $HERE/padv3-$K.env; set +a
    ARGS=$(cast abi-encode 'c(address,address,address,uint16,uint256,uint16,address,uint256)' $V3_FACTORY $BASE_ASSET $EOA 10 0 5000 $EOA $MIN_CURVE_VIRTUAL_BASE)
    for U in $(rpcof $K); do
      [[ "$(cast chain-id --rpc-url $U 2>/dev/null)" == $EXPECT_CHAIN_ID ]] || { echo "$K $U: not chain $EXPECT_CHAIN_ID"; continue; }
      G=$(cast rpc eth_estimateGas "{\"from\":\"$EOA\",\"data\":\"${CODE}${ARGS#0x}\"}" --rpc-url $U 2>&1 | tail -1 | cut -c1-200)
      [[ $G == \"0x* ]] && G=$(( ${${G//\"/}} ))
      GL=$(cast block latest --field gasLimit --rpc-url $U 2>/dev/null)
      GP=$(cast gas-price --rpc-url $U 2>/dev/null)
      echo "$K launchpad-create estimate=$G blockGasLimit=$GL gasPrice=$GP via $U"
      break
    done )
done
