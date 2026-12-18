#!/bin/zsh
# Adds INK Launcher's supply-cut step to a COPY of the pad v3.2 kit's deploy.sh (never the kit itself): right after the
# pad is deployed and checked at the kit's 0.5%, the pad admin sets PlatformSupply to INK_SUPPLY_BPS and it is read
# back. The same patched copy runs in the CI rehearsal and live, so the step the owner signs is the step that was
# rehearsed. Live it is signed in the owner's wallet (SIGNER=bridge); a private key is never put on a command line.
#   usage: zsh patch-supply-cut.sh <path to the copy of deploy.sh>
set -e
F=$1
[[ -f $F ]] || { echo "no such file: $F"; exit 1; }
perl -0pi -e 's/(  echo "### pairing assets \+ cap units on \$K"\n)/$1  if [[ -n \$INK_SUPPLY_BPS ]]; then\n    local PS0=\$(rd \$K \$P "platformSupply()(address)")\n    if [[ "\$(rd \$K \$PS0 "platformSupplyBps()(uint16)")" != \$INK_SUPPLY_BPS ]]; then\n      echo "### supply cut on \$K: setPlatformSupplyBps(\$INK_SUPPLY_BPS)"\n      if [[ \$SIGNER == key ]]; then\n        [[ \$MODE == rehearse ]] || die "supply cut \$K: live runs sign in the wallet (SIGNER=bridge), never with a key on a command line"\n        cast send \$PS0 "setPlatformSupplyBps(uint16)" \$INK_SUPPLY_BPS --private-key \$KEY --rpc-url \$(rpc \$K) >\/dev\/null || die "supply cut \$K: send"\n      else\n        cast send \$PS0 "setPlatformSupplyBps(uint16)" \$INK_SUPPLY_BPS --unlocked --from \$SENDER --rpc-url \$(rpc \$K) --timeout 900 >\/dev\/null || die "supply cut \$K: send"\n      fi\n    fi\n    [[ "\$(rd \$K \$PS0 "platformSupplyBps()(uint16)")" == \$INK_SUPPLY_BPS ]] || die "supply cut \$K: platformSupplyBps is not \$INK_SUPPLY_BPS"\n    echo "SUPPLY CUT \$K: platformSupplyBps \$INK_SUPPLY_BPS"\n  fi\n/' $F
grep -q 'SUPPLY CUT $K: platformSupplyBps' $F || { echo "the supply-cut step did not apply: the kit changed"; exit 1; }
