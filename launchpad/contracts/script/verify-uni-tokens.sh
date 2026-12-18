#!/bin/zsh
# Verify every live Uni stock token (MirrorToken) on Arc's Etherscan: the prerequisite for its token logo and info
# (arc.etherscan.io "Update Token Info"). The repo build matches the deployed bytecode exactly (checked 2026-11-01,
# solc 0.8.35, via-IR, 40 runs, berlin), so each comes back as an Exact Match.
#   ETHERSCAN_API_KEY=<free key from etherscan.io/myapikey> script/verify-uni-tokens.sh
# Reads each token's constructor arguments from the chain; addresses from ../web/lib/generated/mirrors-mainnet.json.
set -euo pipefail
cd "${0:A:h}/.."
: "${ETHERSCAN_API_KEY:?set ETHERSCAN_API_KEY (a free etherscan.io API key; V2 keys cover Arc, chain 5042)}"
RPC="${ARC_RPC_URL:-https://arc.drpc.org}"
tokens=("${(@f)$(node -e 'const d=require("../web/lib/generated/mirrors-mainnet.json");for(const [s,a] of Object.entries(d.assets))console.log(s+" "+a.token)')}")
for row in "${tokens[@]}"; do
  sym="${row%% *}"; tok="${row##* }"
  name=$(cast call --rpc-url "$RPC" "$tok" "name()(string)")
  symbol=$(cast call --rpc-url "$RPC" "$tok" "symbol()(string)")
  dec=$(cast call --rpc-url "$RPC" "$tok" "decimals()(uint8)")
  und=$(cast call --rpc-url "$RPC" "$tok" "underlying()(bytes32)")
  hub=$(cast call --rpc-url "$RPC" "$tok" "hub()(address)")
  args=$(cast abi-encode "constructor(string,string,uint8,bytes32,address)" "${name//\"/}" "${symbol//\"/}" "$dec" "$und" "$hub")
  echo "== $sym $tok (${symbol//\"/})"
  forge verify-contract "$tok" src/mirror/MirrorToken.sol:MirrorToken \
    --chain 5042 --verifier etherscan --etherscan-api-key "$ETHERSCAN_API_KEY" \
    --compiler-version 0.8.35 --num-of-optimizations 40 --via-ir --evm-version berlin \
    --constructor-args "$args" --watch || echo "!! $sym failed (rerun is safe: an already-verified token reports so)"
done
