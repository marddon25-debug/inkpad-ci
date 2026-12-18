#!/bin/zsh
# Makes a COPY of the pad v3.2 kit's deploy.sh (never the kit itself) use contracts COMPILED IN CI instead of compiling
# on the machine that runs it. With INK_PREBUILT=<ink-contracts.tgz> set, the copy:
#   1. checks this machine's forge is the version that built the archive (another version would recompile),
#   2. unpacks out/, out-execnew/ and cache/ into the contracts tree,
#   3. checks every source file against the archive's SOURCES.sha256 (the bytecode belongs to exactly these sources),
#   4. starts a watcher that STOPS the run the moment any forge log of the run says it is compiling.
# Without INK_PREBUILT the copy behaves as the kit does. The same patched copy runs in CI job "wallet-mac" and live.
#   usage: zsh patch-prebuilt.sh <path to the copy of deploy.sh>
set -e
F=$1
[[ -f $F ]] || { echo "no such file: $F"; exit 1; }
python3 - $F <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
old='( cd $LP && forge build > $OUT/build.log 2>&1 ) || { LC_ALL=C tail -30 $OUT/build.log; die "forge build"; }'
assert s.count(old)==1, "the kit's forge build line changed"
new='''if [[ -n $INK_PREBUILT ]]; then
  echo "### prebuilt contracts from CI: $INK_PREBUILT (nothing is compiled on this machine)"
  [[ -f $INK_PREBUILT ]] || die "INK_PREBUILT is not a file"
  mkdir -p $OUT/prebuilt && tar -xzf $INK_PREBUILT -C $OUT/prebuilt FORGE_VERSION SOURCES.sha256
  [[ "$(forge --version | head -1)" == "$(cat $OUT/prebuilt/FORGE_VERSION)" ]] || die "this machine has $(forge --version | head -1), the archive was built by $(cat $OUT/prebuilt/FORGE_VERSION): forge would recompile"
  tar -xzf $INK_PREBUILT -C $LP out out-execnew cache/solidity-files-cache.json
  ( cd $LP && shasum -a 256 -c $OUT/prebuilt/SOURCES.sha256 > $OUT/sources-check.log 2>&1 ) || { LC_ALL=C grep -av ': OK$' $OUT/sources-check.log | head -20; die "the sources here are not the sources CI compiled"; }
  echo "  sources match the CI build ($(wc -l < $OUT/prebuilt/SOURCES.sha256 | tr -d ' ') files)"
  # Ink is a Uniswap-v4 chain: every deploy script of this kit runs on the execnew profile (fprof), so that is the one
  # profile whose build must be up to date. The kit's default-profile build is not needed and is not run.
  [[ $(fprof ${RUN[1]}) == execnew && ${#RUN} == 1 ]] || die "INK_PREBUILT is for a single v4 chain (execnew)"
  # No build step runs here. Each deploy script is compiled-or-not by its own "forge script" call (forge builds only
  # that script's files, and all of them are in the archive's cache). A watcher reads every log of this run and, the
  # moment forge says it is compiling, stops forge and this run: nothing heavy is allowed to start on this machine.
  INK_MAIN_PID=$$
  ( while kill -0 $INK_MAIN_PID 2>/dev/null; do
      HIT=$(LC_ALL=C grep -la "Compiling [0-9]* files" $OUT/*.log 2>/dev/null | head -1)
      if [[ -n $HIT ]]; then
        echo "FAILED: forge started to compile on this machine ($HIT); stopping"
        kids() { local c; for c in $(pgrep -P $1 2>/dev/null); do kids $c; echo $c; done; }
        ME=$(sh -c 'echo $PPID')
        for P1 in $(kids $INK_MAIN_PID); do [[ $P1 != $ME ]] && kill $P1 2>/dev/null; done
        kill $INK_MAIN_PID 2>/dev/null; exit 0
      fi
      sleep 0.3
    done ) &
  echo "  compile watcher on (this run stops if forge compiles)"
else
  ''' + old + '''
fi'''
s=s.replace(old,new)
# live: the contracts tree is a staged copy (INK_LP), never the working tree
old2='  LP=/Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts\n'
if s.count(old2)==1: s=s.replace(old2,'  LP=${INK_LP:-/Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts}\n')
open(p,"w").write(s)
PY
grep -q 'prebuilt contracts from CI' $F || { echo "the prebuilt step did not apply: the kit changed"; exit 1; }
