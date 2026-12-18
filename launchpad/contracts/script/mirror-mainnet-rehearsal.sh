#!/usr/bin/env bash
# Full rehearsal of script/mirror-mainnet.mjs against MAINNET STATE, spending nothing:
#   anvil forks of Arc (5042), Base (8453) and Robinhood Chain (4663) - the real CCIP routers, Arc's
#   real Uniswap v4 PoolManager and USDC - and a local Solana validator that clones every listed
#   real mint (xStocks with their scaled-UI multipliers, stables, coins) from mainnet.
# Throwaway keys; fake multisig addresses; state in deployments/mirrors-mainnet.rehearsal.json (wiped).
#   bash script/mirror-mainnet-rehearsal.sh            (then run it again: the deploy must resume as a no-op)
set -euo pipefail
cd "$(dirname "$0")/.."
WORK="${MIRROR_REHEARSAL_DIR:-/tmp/mirror-rehearsal}"
mkdir -p "$WORK"
ARC_UP="${ARC_UPSTREAM:-https://rpc.mainnet.arc.io}"
BASE_UP="${BASE_UPSTREAM:-https://base.gateway.tenderly.co}"
RH_UP="${RH_UPSTREAM:-https://rpc.mainnet.chain.robinhood.com}"

# throwaway deployer (anvil's account #0) and a throwaway Solana keypair
EVM_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
printf 'PRIVATE_KEY=%s\n' "$EVM_KEY" > "$WORK/evm.key"
[ -f "$WORK/sol.json" ] || solana-keygen new --no-bip39-passphrase -s -o "$WORK/sol.json" >/dev/null

pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT

anvil --fork-url "$ARC_UP" --port 18545 --chain-id 5042 --fork-retry-backoff 2000 --retries 10 --compute-units-per-second 50 --silent & pids+=($!)
anvil --fork-url "$BASE_UP" --port 18546 --chain-id 8453 --silent & pids+=($!)
anvil --fork-url "$RH_UP" --port 18547 --chain-id 4663 --silent & pids+=($!)

export MIRROR_SOURCES="${MIRROR_SOURCES:-solana,robinhood}"
# Solana: clone the real mints the catalog lists (MIRROR_ASSETS narrows it)
MINTS=$(node -e '
const a = require("../web/lib/generated/mirrors.json").assets.filter((x) => x.source === "solana");
const w = process.env.MIRROR_ASSETS ? new Set(process.env.MIRROR_ASSETS.split(",").map((s) => s.trim().toUpperCase())) : null;
console.log(a.filter((x) => !w || w.has(x.symbol.toUpperCase())).map((x) => x.underlying).join(" "))')
CLONES=()
for m in $MINTS; do CLONES+=(--clone "$m"); done
rm -rf "$WORK/ledger"
if [[ "$MIRROR_SOURCES" == *solana* ]]; then
solana-test-validator --ledger "$WORK/ledger" --url https://api.mainnet-beta.solana.com "${CLONES[@]}" --rpc-port 18899 --faucet-port 19900 --gossip-port 18001 --dynamic-port-range 18100-18200 --quiet --reset & SOLPID=$!; pids+=($SOLPID)

until solana cluster-version --url http://127.0.0.1:18899 >/dev/null 2>&1; do
  kill -0 "$SOLPID" 2>/dev/null || { echo "solana-test-validator exited: see $WORK/ledger/validator.log"; exit 1; }
  sleep 1
done
fi
for port in 18545 18546 18547; do
  until cast chain-id --rpc-url "http://127.0.0.1:$port" >/dev/null 2>&1; do sleep 1; done
done
DEP=$(cast wallet address "$EVM_KEY")
for port in 18545 18546 18547; do cast rpc anvil_setBalance "$DEP" 0x3635C9ADC5DEA00000 --rpc-url "http://127.0.0.1:$port" >/dev/null; done
[[ "$MIRROR_SOURCES" == *solana* ]] && solana airdrop 500 "$(solana-keygen pubkey "$WORK/sol.json")" --url http://127.0.0.1:18899 >/dev/null

export MIRROR_REHEARSAL=1
export MIRROR_STATE="$WORK/state.json"
export MIRROR_APP_FILE="$WORK/mirrors-mainnet.json"
export MIRROR_EVM_KEY_FILE="$WORK/evm.key" MIRROR_SOL_KEYPAIR="$WORK/sol.json"
export ARC_RPC_URL=http://127.0.0.1:18545 BASE_RPC_URL=http://127.0.0.1:18546 RH_RPC_URL=http://127.0.0.1:18547 SOLANA_RPC_URL=http://127.0.0.1:18899
export MIRROR_OWNER=0x00000000000000000000000000000000000a11CE MIRROR_GUARDIAN=0x000000000000000000000000000000000000B0b0
export MIRROR_QUOTE_SIGNER=0x000000000000000000000000000000000000C0DE MIRROR_PRICE_REPORTER=0x000000000000000000000000000000000000Fee1
export MIRROR_SOL_OWNER="$(solana-keygen pubkey "$WORK/sol.json")"
export MIRROR_POOLS="${MIRROR_POOLS:-TSLA,NVDA}"
rm -f "$MIRROR_STATE"

node script/mirror-mainnet.mjs --plan
node script/mirror-mainnet.mjs
echo "=== second run: must resume as a no-op ==="
node script/mirror-mainnet.mjs
node script/mirror-mainnet-verify.mjs
node script/mirror-mainnet.mjs --handoff
echo "rehearsal OK: $MIRROR_APP_FILE"
