#!/bin/zsh
# For a pad deployed BESIDE a live one: with INK_FEE_ROUTER set, a COPY of the pad v3.2 kit's deploy.sh binds the new
# pad's v4 venue to that fee router (the one already live) instead of the one the kit just made. A venue accepts sells
# only from the fee router it was bound to, once, before its first pool; the site names ONE fee router per chain. So one
# router for both pads is what lets old and new tokens trade side by side with no change to the site's trading code.
# The kit's own new router stays unused (its address is kept in the manifest as ..._padFeeRouterUnused).
# The same patched copy runs in the CI rehearsal and live.
#   usage: zsh patch-fee-router.sh <path to the copy of deploy.sh>
set -e
F=$1
[[ -f $F ]] || { echo "no such file: $F"; exit 1; }
python3 - $F <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
old='''  echo "  pad $P (curve floor $floor wei), PlatformSupply $PS, PadFeeRouter $FR"
}
'''
assert s.count(old)==1, "the kit changed: the end of its pad step is not where it was"
new='''  if [[ -n $INK_FEE_ROUTER ]]; then
    [[ "$(rd $K $INK_FEE_ROUTER 'appFeeBps()(uint16)')" == 30 ]] || die "padv3 $K: the live fee router's app fee is not 30 bps"
    same "$(rd $K $INK_FEE_ROUTER 'feeRecipient()(address)')" $(envof $K PAD_FEE_RECIPIENT) || die "padv3 $K: the live fee router pays another wallet"
    rec PAD_${U}_padFeeRouterUnused $FR
    rec PAD_${U}_padFeeRouter $INK_FEE_ROUTER
    FR=$INK_FEE_ROUTER
    echo "FEE ROUTER $K: the live one $FR serves this pad too"
  fi
  echo "  pad $P (curve floor $floor wei), PlatformSupply $PS, PadFeeRouter $FR"
}
'''
s=s.replace(old,new)
# the venue step reads the router from the manifest, so it binds and checks the live one by itself
assert s.count("FEE_ROUTER=$(val PAD_${U}_padFeeRouter)")>=1 and s.count("same \"$(rd $K $V 'feeRouter()(address)')\" $(val PAD_${U}_padFeeRouter)")==1, "the kit's venue step changed"
open(p,"w").write(s)
PY
grep -q 'the live one $FR serves this pad too' $F || { echo "the fee-router step did not apply"; exit 1; }
