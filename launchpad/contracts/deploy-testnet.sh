#!/usr/bin/env bash
# One-command testnet deploy for IGNITE.
#
#   ./deploy-testnet.sh base-sepolia          # deploy contracts only (recommended)
#   ./deploy-testnet.sh base-sepolia --seed   # also seed 6 demo tokens (needs 60 base of gas)
#
# Reads secrets/config from .env.testnet.local (see .env.example). The named preset
# supplies the RPC + real Uniswap-v3 factory + WETH; anything already set in the env wins.
set -euo pipefail
cd "$(dirname "$0")"

PRESET="${1:-}"
[ -z "$PRESET" ] && { echo "usage: ./deploy-testnet.sh <base-sepolia|eth-sepolia|robinhood|custom> [--seed]"; exit 1; }
[ "${2:-}" = "--seed" ] && export SEED_DEMO=true

# Arc's native USDC already has a 6-decimal ERC-20 interface and its official docs
# explicitly say no wrapped-native contract is deployed or supported. Self-deploying WETH9
# would create a different asset and make the v3 curve's 18-decimal accounting misleading.
# Refuse before reading a key: Arc remains V2-only until a verified venue is public.
if [ "$PRESET" = "arc" ]; then
  echo "Arc v3 deployment is disabled: use the 6-decimal native USDC interface through the V2 path after a verified factory/router is published." >&2
  exit 2
fi

[ -f .env.testnet.local ] && set -a && . ./.env.testnet.local && set +a
: "${PRIVATE_KEY:?set PRIVATE_KEY in .env.testnet.local (a funded throwaway key)}"

case "$PRESET" in
  base-sepolia)
    export CHAIN_KEY=base-sepolia
    : "${RPC_URL:=https://sepolia.base.org}"
    : "${V3_FACTORY:=0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24}"
    : "${BASE_ASSET:=0x4200000000000000000000000000000000000006}"
    : "${BASE_SYMBOL:=WETH}" ;;
  eth-sepolia)
    export CHAIN_KEY=eth-sepolia
    : "${RPC_URL:=https://ethereum-sepolia-rpc.publicnode.com}"
    : "${V3_FACTORY:=0x0227628f3F023bb0B980b67D528571c95c6DaC1c}"
    : "${BASE_ASSET:=0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14}"
    : "${BASE_SYMBOL:=WETH}" ;;
  robinhood|custom)
    # self-deploys v3-core + WETH9 unless you supply V3_FACTORY / BASE_ASSET.
    export CHAIN_KEY="$PRESET"
    : "${RPC_URL:?set RPC_URL for $PRESET in .env.testnet.local}"
    : "${BASE_SYMBOL:=WETH}" ;;
  *) echo "unknown preset: $PRESET"; exit 1 ;;
esac
# The custom-curve floor (Launchpad.MIN_CURVE_VIRTUAL_BASE, wei of base, ~$1,000 of it).
# Required: DeployChain reads it with no default, and the pad bakes it in as an immutable.
: "${MIN_CURVE_VIRTUAL_BASE:?set MIN_CURVE_VIRTUAL_BASE (wei of base, ~\$1,000 worth) in .env.testnet.local}"
export RPC_URL BASE_SYMBOL MIN_CURVE_VIRTUAL_BASE
: "${PUBLIC_RPC_URL:=$RPC_URL}"; export PUBLIC_RPC_URL

echo "Deploying IGNITE → $CHAIN_KEY  (rpc: $RPC_URL, seed: ${SEED_DEMO:-false})"
forge script script/DeployChain.s.sol --rpc-url "$RPC_URL" --private-key "$PRIVATE_KEY" --broadcast --slow

echo
echo "Wrote deployments/$CHAIN_KEY.json. Next: copy it into web/lib/generated/ and register the chain in web/lib/chains.ts."
