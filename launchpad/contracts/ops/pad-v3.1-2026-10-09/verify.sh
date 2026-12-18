#!/bin/zsh
# Verify on Sourcify every contract the LIVE pad v3.1 run created (plan: verify-plan.py), including
# the ones made inside constructors (PoolSnapper, TimelockLocker, V2LpLocker). A contract that already
# matches is skipped, so running this again only retries what failed.
#
#   zsh verify.sh [--dry] [chain ...]   default: every chain the run has a padv3-<chain>.json for
#   RUN_DIR=... zsh verify.sh --dry      plan against another run directory (e.g. a rehearsal)
export PATH="$HOME/.foundry/bin:$PATH"
HERE=${0:A:h}
RUN=${RUN_DIR:-$HERE/run-live}
ROOT=/Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts
typeset -A CID
CID=(robinhood 4663 bsc-mainnet 56 monad-mainnet 143 base-mainnet 8453 arbitrum-one 42161 op-mainnet 10 polygon-mainnet 137 avalanche-mainnet 43114 plasma-mainnet 9745 hyperevm-mainnet 999
    ink-mainnet 57073 unichain-mainnet 130 worldchain-mainnet 480 xlayer-mainnet 196 mantle-mainnet 5000 berachain-mainnet 80094 flare-mainnet 14 sei-mainnet 1329)
DRY=0
if [[ $1 == --dry ]]; then DRY=1; shift; fi

chains=($@)
if (( ! ${#chains} )); then
  for f in $RUN/padv3-*.json(N); do chains+=(${${f:t:r}#padv3-}); done
fi
(( ${#chains} )) || { echo "nothing to verify: no padv3-<chain>.json in $RUN"; exit 1; }
specs=()
for K in $chains; do
  [[ -n ${CID[$K]} ]] || { echo "unknown chain $K"; exit 1; }
  specs+=($K:${CID[$K]})
done

PLAN=$(python3 $HERE/verify-plan.py $RUN $ROOT $specs) || exit 1
if (( DRY )); then print -r -- $PLAN; exit 0; fi

# verify <root> <chainId> <address> <path:Contract> <constructor-args-hex or ""> [libraries]
# (the 09-26 verify.sh, inlined so this folder stands alone)
LOGS=$RUN/verify
mkdir -p $LOGS
status() { curl -s -m 25 "https://sourcify.dev/server/v2/contract/$1/$2" | python3 -c "
import sys,json
try: d=json.load(sys.stdin); print(d.get('match') or 'none')
except Exception: print('unreachable')"; }
verify() {
  local R=$1 ID=$2 A=$3 C=$4 ARGS=$5 LIBS=$6 M=none
  M=$(status $ID $A)
  if [[ $M != exact_match && $M != match ]]; then
    local -a extra=()
    [[ -n $ARGS ]] && extra+=(--constructor-args $ARGS)
    [[ -n $LIBS ]] && extra+=(--libraries $LIBS)
    for i in 1 2 3; do
      ( cd $R && forge verify-contract $A $C --chain-id $ID --verifier sourcify --retries 6 --delay 10 "${extra[@]}" ) > $LOGS/verify-$ID-${A:0:10}.log 2>&1
      sleep 15
      M=$(status $ID $A)
      [[ $M == exact_match || $M == match ]] && break
      sleep 20
    done
  fi
  printf "  %-5s %-44s %-20s %s\n" $ID $A ${C##*:} $M
}
print -r -- $PLAN | grep '^#' || true
print -r -- $PLAN | grep '^verify ' | while read -r l; do eval $l; done
