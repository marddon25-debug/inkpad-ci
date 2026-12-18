#!/bin/zsh
# Fly-era replacement for publish.sh (the site moved off Vercel on 2026-10-15). Same steps 1-2
# (rewire the app to what landed, then tsc + npm test, restoring the web files on failure), then the
# chains are appended to NEXT_PUBLIC_CHAINS in web/fly/starkpad.build.env. It does NOT deploy:
# launchpad/web is shared by several sessions, so the Fly deploy (./fly/deploy.sh) is done by hand
# by whoever coordinates it. It leaves run-live/needs-fly-deploy and a notification, then verifies
# on Sourcify. Use it via watch-step: WATCH_PUBLISH="zsh $PWD/publish-fly.sh" zsh live-run.sh
#
#   zsh publish-fly.sh <chain> [<chain> ...]
#   DRY=1 zsh publish-fly.sh <chain> ...     rewire --dry and the planned chain list; changes nothing
setopt pipefail
HERE=${0:A:h}
LIVE=$HERE/run-live
WEB=/Users/shinshi/Desktop/Desktop/pushapp/launchpad/web
ENVB=$WEB/fly/starkpad.build.env
MAN=${MANIFEST:-$LIVE/manifest.env}
DRY=${DRY:-0}
chains=($@)
note() { print -r -- "$(date -u +%Y-%m-%dT%H:%M:%SZ) publish-fly: $*"; }
fail() { note "STOPPED: $*"; exit 1; }
(( ${#chains} )) || fail "usage: publish-fly.sh <chain> [<chain> ...]"
[[ -s $MAN ]] || fail "no manifest at $MAN"
[[ -f $ENVB ]] || fail "no $ENVB"

# 1-2. Rewire + checks (identical to publish.sh).
if (( DRY )); then
  python3 $HERE/rewire.py $MAN --only ${(j:,:)chains} --keep-from-block --dry || fail "rewire --dry failed"
else
  bak=$LIVE/web-backup-$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p $bak && cp $WEB/lib/chains.ts $WEB/lib/generated/capUnits.json $WEB/lib/generated/robinhood.json $ENVB $bak/ || fail "could not back up the web files"
  python3 $HERE/rewire.py $MAN --only ${(j:,:)chains} --keep-from-block || fail "rewire failed (backup in $bak)"
  if ! ( cd $WEB && npx tsc --noEmit -p . && npm test ) > $LIVE/publish-checks.log 2>&1; then
    cp $bak/chains.ts $WEB/lib/chains.ts; cp $bak/capUnits.json $WEB/lib/generated/capUnits.json; cp $bak/robinhood.json $WEB/lib/generated/robinhood.json
    fail "tsc or npm test failed with the rewired addresses (publish-checks.log); web files restored"
  fi
  note "rewired and checked: ${chains[*]}"
fi

# 3. NEXT_PUBLIC_CHAINS in the Fly build env (append only the chains not listed yet).
cur=$(sed -n 's/^NEXT_PUBLIC_CHAINS="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' $ENVB | head -1)
[[ -n $cur ]] || fail "NEXT_PUBLIC_CHAINS not found in $ENVB"
new=$cur
for K in $chains; do [[ ",$new," == *",$K,"* ]] || new="$new,$K"; done
note "NEXT_PUBLIC_CHAINS: $cur -> $new"
if (( ! DRY )) && [[ $new != $cur ]]; then
  python3 - "$ENVB" "$new" <<'PY' || fail "could not update $ENVB"
import re, sys
p, v = sys.argv[1], sys.argv[2]
s = open(p).read()
s2, n = re.subn(r'^NEXT_PUBLIC_CHAINS=.*$', f'NEXT_PUBLIC_CHAINS="{v}"', s, count=1, flags=re.M)
assert n == 1
open(p, 'w').write(s2)
PY
fi
(( DRY )) && exit 0

# 4. Hand-off: the Fly deploy is coordinated by hand.
print -r -- "${chains[*]}" >> $LIVE/needs-fly-deploy
osascript -e "display notification \"Pad v3.1 live on ${chains[*]}: run ./fly/deploy.sh in launchpad/web (coordinate first)\" with title \"Pad\"" 2>/dev/null
note "needs a Fly deploy: cd $WEB && ./fly/deploy.sh (after tsc + npm test, coordinated with the other sessions)"

# 5. Sourcify (already-verified contracts are skipped).
if zsh $HERE/verify.sh $chains > $LIVE/verify.log 2>&1; then note "Sourcify pass done (verify.log)"; else note "Sourcify pass had failures (verify.log); rerun: zsh verify.sh ${chains[*]}"; fi
exit 0
