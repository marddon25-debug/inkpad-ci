#!/bin/zsh
# After a live pad v3.1 deploy: point the web app at what landed (rewire.py: the four live chains'
# current pads move to legacyLaunchpads, every chain gets curveCustom), test it, add the chains that
# are not listed yet to production NEXT_PUBLIC_CHAINS, deploy 0xvault.dev/launchpad, and verify the
# contracts on Sourcify. No key is involved. watch-step.zsh calls it with every chain whose deploy
# FINISHED; it is safe to rerun by hand.
#
#   zsh publish.sh <chain> [<chain> ...]
#   DRY=1 zsh publish.sh <chain> ...     rewire --dry (with its diff) and the planned chain list; changes nothing
#   MANIFEST=<file> ...                  another manifest (default run-live/manifest.env)
#
# Production traps this handles (ignite-launchpad memory): a NEXT_PUBLIC_* variable stored as
# "sensitive" builds as the literal "[SENSITIVE]" (so it is checked in the pulled BUILD env, not
# `vercel env ls`), `vercel` eats stdin (every call gets </dev/null), and the pulled env file holds
# server secrets, so it is deleted as soon as it has been read.
setopt pipefail
HERE=${0:A:h}
LIVE=$HERE/run-live
WEB=/Users/shinshi/Desktop/Desktop/pushapp/launchpad/web
MAN=${MANIFEST:-$LIVE/manifest.env}
DRY=${DRY:-0}
chains=($@)
note() { print -r -- "$(date -u +%Y-%m-%dT%H:%M:%SZ) publish: $*"; }
fail() { note "STOPPED: $*"; exit 1; }
(( ${#chains} )) || fail "usage: publish.sh <chain> [<chain> ...]"
[[ -s $MAN ]] || fail "no manifest at $MAN"

# 1. Rewire the app to the deployed contracts (only the chains named here).
if (( DRY )); then
  # --keep-from-block: launches on the legacy pads keep their trade history visible (2026-10-09 decision).
  python3 $HERE/rewire.py $MAN --only ${(j:,:)chains} --keep-from-block --dry || fail "rewire --dry failed"
else
  bak=$LIVE/web-backup-$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p $bak && cp $WEB/lib/chains.ts $WEB/lib/generated/capUnits.json $WEB/lib/generated/robinhood.json $bak/ || fail "could not back up the web files"
  python3 $HERE/rewire.py $MAN --only ${(j:,:)chains} --keep-from-block || fail "rewire failed (web files untouched or partly written; backup in $bak)"
  # 2. The app must still typecheck and pass its tests with the new addresses.
  if ! ( cd $WEB && npx tsc --noEmit -p . && npm test ) > $LIVE/publish-checks.log 2>&1; then
    cp $bak/chains.ts $WEB/lib/chains.ts; cp $bak/capUnits.json $WEB/lib/generated/capUnits.json; cp $bak/robinhood.json $WEB/lib/generated/robinhood.json
    fail "tsc or npm test failed with the rewired addresses (publish-checks.log); the three web files restored, nothing published"
  fi
  note "rewired and checked: ${chains[*]}"
fi

# 3. The production chain list, read from the pulled BUILD env and deleted right after.
cd $WEB || fail "no web dir"
ENVF=$WEB/.vercel/.env.production.local
forget_env() { [[ -f $ENVF ]] && { rm -P $ENVF 2>/dev/null || rm -f $ENVF; }; }
trap forget_env EXIT
envval() { grep -E "^$1=" $ENVF | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
vercel pull --environment=production --yes </dev/null >/dev/null 2>&1 || fail "vercel pull failed"
cur=$(envval NEXT_PUBLIC_CHAINS)
base=$(envval NEXT_PUBLIC_BASE_PATH)
sensitive=$(grep -E '^NEXT_PUBLIC_[A-Z0-9_]+=' $ENVF | grep -c 'SENSITIVE')
# web/lib/chains.ts lets NEXT_PUBLIC_CURVE_GRADUATOR_<CHAIN> OVERRIDE the rewired curveGraduator: one
# left pointing at a replaced pad's graduator would shadow the new one, so it must be absent or equal.
shadow=()
for K in $chains; do
  U=${${K//-/_}:u}
  g=$(envval NEXT_PUBLIC_CURVE_GRADUATOR_$U)
  m=$(grep -a "^PAD_${U}_curveGraduator=" $MAN | tail -1 | cut -d= -f2)
  [[ -z $g || ${g:l} == ${m:l} ]] || shadow+=("NEXT_PUBLIC_CURVE_GRADUATOR_$U=$g")
done
forget_env
[[ -n $cur && $cur != *SENSITIVE* ]] || fail "production NEXT_PUBLIC_CHAINS is empty or sensitive ('$cur')"
(( ${#shadow} == 0 )) || fail "production env overrides the new curve graduator: ${shadow[*]} (remove or update it first)"
(( sensitive == 0 )) || fail "$sensitive NEXT_PUBLIC_* variables build as [SENSITIVE] in production; repair them first"
[[ $base == /launchpad ]] || fail "production NEXT_PUBLIC_BASE_PATH is '$base', expected /launchpad"
# Only chains that are NOT listed yet are appended (the four live chains already are; their new pads
# reach production through the rewired chains.ts and the redeploy below, not through this list).
new=$cur
for K in $chains; do [[ ",$new," == *",$K,"* ]] || new="$new,$K"; done
note "NEXT_PUBLIC_CHAINS: $cur -> $new"
if (( DRY )); then note "dry run: nothing changed"; exit 0; fi

if [[ $new != $cur ]]; then
  vercel env rm NEXT_PUBLIC_CHAINS production --yes </dev/null >/dev/null 2>&1 || fail "vercel env rm failed"
  vercel env add NEXT_PUBLIC_CHAINS production --no-sensitive --force --yes --value "$new" </dev/null >/dev/null 2>&1 || fail "vercel env add failed: production NEXT_PUBLIC_CHAINS may now be MISSING; set it to: $new"
  vercel pull --environment=production --yes </dev/null >/dev/null 2>&1 || fail "vercel pull (confirm) failed"
  got=$(envval NEXT_PUBLIC_CHAINS)
  forget_env
  [[ $got == $new ]] || fail "production NEXT_PUBLIC_CHAINS reads '$got' after the update, expected '$new'; not deployed"
fi

# 4. Deploy: Vercel builds the uploaded source with the project's own env (.vercelignore keeps
#    .env*, .vercel, .next and node_modules out of the upload).
url=$(vercel deploy --prod --yes </dev/null 2>>$LIVE/publish-vercel.log | tail -1)
[[ $url == https://* ]] || fail "vercel deploy did not return a URL (publish-vercel.log)"
note "deployed $url"

# 5. The live site must list the chains (its CDN can lag: up to about 5 minutes).
listed=0
for i in {1..30}; do
  live=$(curl -s -m 15 "https://0xvault.dev/launchpad/api/chains?cb=$(date +%s)$i" | python3 -c "import sys,json; print(' '.join(c.get('key','') for c in json.load(sys.stdin).get('chains',[])))" 2>/dev/null)
  listed=1; for K in $chains; do [[ " $live " == *" $K "* ]] || listed=0; done
  (( listed )) && break
  sleep 10
done
(( listed )) && note "live on 0xvault.dev/launchpad: ${chains[*]}" || note "WARNING: 0xvault.dev/launchpad/api/chains does not list all of ${chains[*]} yet (it lists: $live)"

# 6. Sourcify. Already-verified contracts are skipped, so rerunning costs nothing.
if zsh $HERE/verify.sh $chains > $LIVE/verify.log 2>&1; then note "Sourcify pass done (verify.log)"; else note "Sourcify pass had failures (verify.log); rerun: zsh verify.sh ${chains[*]}"; fi
exit 0
