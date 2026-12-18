#!/bin/zsh
# Adds an OPTIONAL step to a COPY of the pad v3.2 kit's deploy.sh (never the kit itself): with INK_AIRDROP set, deploy
# PadAirdrop (contracts/src/inkpad/PadAirdrop.sol: no owner, no constructor arguments, holds nothing) right after the
# supply-cut step and record it as AIRDROP_<CHAIN> in the manifest. One transaction. The site shows the Airdrop page
# only when NEXT_PUBLIC_INK_AIRDROP is set to that address. Apply after patch-supply-cut.sh.
#   usage: zsh patch-airdrop.sh <path to the copy of deploy.sh>
set -e
F=$1
[[ -f $F ]] || { echo "no such file: $F"; exit 1; }
python3 - $F <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
old='''    echo "SUPPLY CUT $K: platformSupplyBps $INK_SUPPLY_BPS"
  fi
'''
assert s.count(old)==1, "apply patch-supply-cut.sh first"
new=old+'''  local AKEY=AIRDROP_${${(U)K}//-/_}
  if [[ -n $INK_AIRDROP && -z "$(val $AKEY)" ]]; then
    echo "### airdrop contract on $K (PadAirdrop: one transaction, no owner)"
    local AJ=$LP/out-execnew/PadAirdrop.sol/PadAirdrop.json
    [[ -f $AJ ]] || AJ=$LP/out/PadAirdrop.sol/PadAirdrop.json
    [[ -f $AJ ]] || die "airdrop $K: PadAirdrop is not in the build output"
    local AB=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['bytecode']['object'])" $AJ) AA
    local addr='import json,sys;print(json.load(sys.stdin)["contractAddress"])'
    if [[ $SIGNER == key ]]; then
      [[ $MODE == rehearse ]] || die "airdrop $K: live runs sign in the wallet (SIGNER=bridge)"
      AA=$(cast send --private-key $KEY --rpc-url $(rpc $K) --json --create $AB | python3 -c "$addr") || die "airdrop $K: send"
    else
      AA=$(cast send --unlocked --from $SENDER --rpc-url $(rpc $K) --timeout 900 --json --create $AB | python3 -c "$addr") || die "airdrop $K: send"
    fi
    [[ "$(rd $K $AA "MAX_RECIPIENTS()(uint256)")" == 500* ]] || die "airdrop $K: the contract at $AA does not answer as PadAirdrop"
    rec $AKEY $AA
  fi
'''
s=s.replace(old,new)
open(p,"w").write(s)
PY
grep -q 'airdrop contract on $K' $F || { echo "the airdrop step did not apply"; exit 1; }
