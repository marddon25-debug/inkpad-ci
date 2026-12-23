#!/bin/zsh
# INK Launcher CI: assemble the source GitHub Actions tests (private marddon25-debug/inkpad-ci) from
#   launchpad/contracts (Solidity + the pad v3.1 rehearsal kit), launchpad/web (whitelist, like the
#   release build's prep) and THIS overlay (INK Launcher's own files + its small edits to shared files),
# then scan it for secrets. Reads the live trees, never writes them. Nothing here builds or tests:
# that runs on GitHub (this Mac serves the site; no heavy jobs here).
#
#   zsh prep.sh            assemble + scan (prints FOUND/PEM/KEYLIKE/TOKEN lines if anything looks secret)
#   PUSH=1 zsh prep.sh     also commit and push (refused if the scan found anything)
#   HELD=<commit> zsh prep.sh <patch ...>   the same without reading the live trees: every shared file as that pushed
#                          commit has it, this overlay's own files, and the named patches (the ones not pushed yet).
#                          What other work is in the middle of changing in the live trees then never gets in here.
set -e
setopt pipefail
O=${0:A:h:h}                                   # the overlay root
P=/Users/shinshi/Desktop/Desktop/pushapp/launchpad
R=${INKPAD_CI_REPO:-/Users/shinshi/inkpad-ci/repo}
mkdir -p $R; cd $R; [[ -d .git ]] || git init -q -b main
find . -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +

if [[ -n $HELD ]]; then
# ── what was pushed: all of it but INK Launcher's own files (deploy/hold.sh lists them), which come from the overlay below ──
OWN=$(sed -n "s/^OWN='\(.*\)'\$/\1/p" $O/deploy/hold.sh); [[ -n $OWN ]] || { echo "deploy/hold.sh names no own files"; exit 1; }
export GIT_INDEX_FILE=$(mktemp -d)/index
git read-tree $HELD
git ls-files -z | grep -zvE "$OWN" | git checkout-index -f -z --stdin
unset GIT_INDEX_FILE
W=launchpad/web; [[ -f $W/package.json ]] || { echo "nothing came out of $HELD"; exit 1; }
echo "shared files as pushed in ${HELD:0:8}"
else
# ── contracts: Solidity, deps, the deploy kit. No env files, no build output, no non-EVM trees. ──
mkdir -p launchpad/contracts
rsync -a \
  --exclude '.git' --exclude '.git/' --exclude '.env*' --exclude '*.env.local' --exclude '.secrets' --exclude '*.local' \
  --exclude 'out' --exclude 'out-*' --exclude 'cache' --exclude 'cache-*' --exclude 'broadcast' --exclude 'node_modules' \
  --exclude 'simulation-results' --exclude 'deployed-snapshots' --exclude 'keeper-fly' --exclude 'operator' \
  --exclude '/aptos' --exclude '/near' --exclude '/solana' --exclude '/stellar' --exclude '/sui' --exclude '/ton' \
  --exclude '/tron' --exclude '/starknet' --exclude '/zksync' --exclude '/zksync-deployed-*' --exclude '/crosschain' \
  --exclude '/mirror' --exclude '/otc' --exclude '/elysium-fastexit' --exclude '/arc-v4-candidate' --exclude '/seeds' \
  --exclude 'target' --exclude '.DS_Store' \
  --exclude 'ops/*' --include 'ops/' \
  $P/contracts/ launchpad/contracts/
# the ops kits: v3.2 (the rehearsal: pad + zero-fee v4 venue) and v3.1 (its rewire.py points the web at a manifest) (its run outputs and the live run's folder stay behind)
mkdir -p launchpad/contracts/ops
rsync -a --exclude 'run-live' --exclude '__pycache__' --exclude 'rehearsal-only/record-*' --exclude 'rehearsal-only/runs-*' \
  --exclude '.env*' --exclude '.DS_Store' \
  $P/contracts/ops/pad-v3.1-2026-10-09 $P/contracts/ops/pad-v3.2-2026-10-16 launchpad/contracts/ops/
[[ -d $P/contracts/ops/pad-v3-2026-09-26/chains-research ]] && { mkdir -p launchpad/contracts/ops/pad-v3-2026-09-26; rsync -a $P/contracts/ops/pad-v3-2026-09-26/chains-research launchpad/contracts/ops/pad-v3-2026-09-26/; }

# ── web: what `next build` and the tests need (the release prep's whitelist) ──
W=launchpad/web; mkdir -p $W
NOT_INK=(--exclude '/public/'{brand,token-kit,starkpad,starknet-market,hyperlane,fastlane,sol,elysium,wasm,dao-epochs,near-community,stellar-proofs}'/' --exclude '/public/logos/stocks/' --exclude '/public/'{unipad,starkpad,zkpad,elyspad,snipe,tonconnect}'*')
for d in app components lib public assets; do rsync -a --exclude '*.tsbuildinfo' --exclude '.DS_Store' $NOT_INK $P/web/$d $W/; done
for f in instrumentation.ts proxy.ts next.config.js next-env.d.ts package.json package-lock.json postcss.config.js tailwind.config.ts .nvmrc eslint.config.mjs AGENTS.md; do
  [[ -f $P/web/$f ]] && cp $P/web/$f $W/
done
cp $P/web/tsconfig*.json $W/
rsync -a --exclude 'keeper*.json' --exclude '*.env' --exclude '.env*' --exclude '.DS_Store' --exclude 'node_modules' $P/web/scripts $W/
# Cairo runtime JSON the server reads (same set as the release build)
for p in $P/web/cairo/*/; do
  n=$(basename $p); [[ -f $p/Scarb.toml ]] || continue
  mkdir -p $W/cairo/$n; [[ -d $p/src ]] && rsync -a $p/src $W/cairo/$n/
  for t in dev release; do [[ -d $p/target/$t ]] || continue; mkdir -p $W/cairo/$n/target/$t
    find $p/target/$t -maxdepth 1 -type f \( -name "*.contract_class.json" -o -name "*.compiled_contract_class.json" -o -name "*.starknet_artifacts.json" \) ! -name "*test*" -exec cp {} $W/cairo/$n/target/$t/ \; ; done
done
mkdir -p $W/cairo/scripts; for f in migration-v3-lib.mjs migration-v3-plan.mjs; do [[ -f $P/web/cairo/scripts/$f ]] && cp $P/web/cairo/scripts/$f $W/cairo/scripts/; done

# the feature list the shared nav test reads (scripts/nav-coverage.test.mjs)
cp $P/*_FEATURES.md launchpad/
fi

# ── the overlay: INK Launcher's own files, then its edits to shared files ──
rsync -a --exclude '.DS_Store' $O/web/ $W/
[[ -d $O/contracts ]] && rsync -a --exclude '.DS_Store' $O/contracts/ launchpad/contracts/
if [[ -n $HELD ]]; then PF=($O/patches/${^@}); else PF=($O/patches/*.patch(N)); fi
for pf in $PF; do
  git apply --directory=launchpad --whitespace=nowarn $pf || { echo "PATCH FAILED: $pf (the shared file moved; refresh the patch)"; exit 1; }
  echo "patched: ${pf:t}"
done
# ── the live deploy's addresses (2026-12-18): the kit's rewire.py writes them into THIS copy of the site config ──
LIVE=${INK_LIVE_MANIFEST:-$O/deploy/live-2026-12-18/manifest.env}
if [[ -f $LIVE ]]; then
  [[ -n $HELD ]] || python3 launchpad/contracts/ops/pad-v3.1-2026-10-09/rewire.py $LIVE --only ink-mainnet --web $W | tail -3
  grep -q "launchpad: \"$(grep -a '^PAD_INK_MAINNET_launchpad=' $LIVE | tail -1 | cut -d= -f2)\"" $W/lib/chains.ts || { echo "REWIRE FAILED: the live pad is not in lib/chains.ts"; exit 1; }
  echo "rewired: live Ink addresses from ${LIVE:t}"
fi
mkdir -p .github/workflows ci
# the always-on host's files (Dockerfile, fly.toml, build settings): ink-host/ in the repo
[[ -d $O/host ]] && rsync -a --delete --exclude '.DS_Store' $O/host/ ink-host/
cp $O/ci/workflows/*.yml .github/workflows/
cp $O/ci/*.sh $O/ci/*.py(N) $O/ci/*.mjs(N) $O/ci/*.json(N) $O/ci/*.patch(N) $O/ci/*.sol(N) $O/ci/inkpad.env $O/ci/live-manifest.env $O/ci/mac-rehearsed.txt ci/ 2>/dev/null || true
cp $O/deploy/pad-next.py ci/   # the site's switch to a new pad, tested by the browser leg of that name

# owner 2026-12-18: one old brand name appears nowhere in what ships or is published (ci/scrub-name.py)
nice python3 $O/ci/scrub-name.py . || exit 1
echo "size $(du -sh . | cut -f1)"
# ── secret scan: env files, PEM keys, key/mnemonic/token assignments with literal values ──
S=$(mktemp)
find . -path ./.git -prune -o \( -name ".env*" -o -name "*.env.local" -o -name "*.pem" -o -name "keeper*.json" -o -name "*.key" -o -name ".secrets" \) -print | sed 's/^/FOUND FILE: /' >> $S
grep -rIlE "BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY" --exclude-dir=.git . | sed 's/^/PEM: /' >> $S || true
# (anvil's public dev keys are allowed: they are in every Foundry install)
grep -rIonE "(PRIVATE_KEY|privateKey|private_key|MNEMONIC|mnemonic|SECRET_KEY|API_SECRET|PK)[\"']?\s*[:=]\s*[\"']?0x[0-9a-fA-F]{64}" --exclude-dir=.git --exclude-dir=lib . \
  | grep -viE "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80|59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d|5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a|7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" \
  | cut -c1-120 | sed 's/^/KEYLIKE: /' >> $S || true
grep -rIonE "(sk-ant-|sk-[A-Za-z0-9]{32,}|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{30,}|xox[bp]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})" --exclude-dir=.git --exclude-dir=lib --exclude=prep.sh . | cut -c1-80 | sed 's/^/TOKEN: /' >> $S || true
if [[ -s $S ]]; then cat $S; echo "scan: FINDINGS above, nothing pushed"; rm -f $S; exit 2; fi
rm -f $S; echo "scan: clean"

if [[ -n $PUSH ]]; then
  git add -A >/dev/null
  git -c user.name=inkpad-ci -c user.email=inkpad-ci@users.noreply.github.com commit -q -m "INK Launcher CI source $(date -u +%Y-%m-%dT%H:%MZ)${SKIP_CI:+ [skip ci]}" || echo "nothing new to commit"
  GH_TOKEN="$(gh auth token -u marddon25-debug 2>/dev/null)" git -c credential.helper= -c credential.helper='!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' push -q -u origin main
  echo "pushed $(git rev-parse --short HEAD)"
fi
