#!/bin/zsh
# Rehearse watch-step.zsh exactly as live-run.sh sources it, minute by minute, with simulated balances
# (funding.py FUNDING_SIM) and recording stubs instead of deploy.sh, publish.sh and
# hyperevm-big-blocks.mjs. Sends nothing; the "key" is anvil's public test key.
#   zsh rehearsal-only/watch-step-test.zsh [path/to/watch-step.zsh]
HERE=${0:A:h:h}
STEP=${1:-$HERE/watch-step.zsh}
T=$(mktemp -d)
LIVE=$T/live; mkdir -p $LIVE
CALLS=$T/calls; : > $CALLS
KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 # anvil account 0, public
note() { print -r -- "note: $*" >> $T/notes; }
notify() { print -r -- "notify: $1" >> $T/notes; }
typeset -a pending done failed
RUN=(robinhood bsc-mainnet monad-mainnet base-mainnet arbitrum-one op-mainnet polygon-mainnet avalanche-mainnet plasma-mainnet hyperevm-mainnet)
pending=($RUN); done=(); failed=()
WATCH_DONE=0
fails=0
check() { if eval "$2"; then print -r -- "  ok   $1"; else print -r -- "  FAIL $1"; fails=$((fails + 1)); fi; }

cat > $T/deploy <<'EOF'
#!/bin/zsh
print -r -- "deploy ONLY=$ONLY MODE=$MODE RESUME=$RESUME KEY=${KEY:+set}" >> $CALLS
[[ $ONLY == polygon-mainnet ]] && exit 1
exit 0
EOF
cat > $T/publish <<'EOF'
#!/bin/zsh
print -r -- "publish $* KEY=${KEY:+set} PK=${PK:+set}" >> $CALLS
exit 0
EOF
cat > $T/big <<'EOF'
#!/bin/zsh
print -r -- "big ${*:-on} PK=${PK:+set}" >> $CALLS
exit 0
EOF
chmod +x $T/deploy $T/publish $T/big
export CALLS WATCH_DEPLOY=$T/deploy WATCH_PUBLISH=$T/publish WATCH_BIGBLOCKS=$T/big FUNDING_SIM=$T/sim.json
sim() { print -r -- $1 > $T/sim.json; }
Z18=000000000000000000 # balances are written as digit strings: 10 * 10^18 overflows zsh's 64-bit arithmetic
minute() { source $STEP; }
POLY_NEED=$(cd $HERE && python3 -c "import funding as f; print(f'{f.need_for(\"polygon-mainnet\", 10**9, 0)/1e18:.6f}')")

print "minute 1: nothing funded"
sim '{}'
minute > $T/minute1.out 2>&1
check "no deploy while unfunded" '[[ ! -s $CALLS ]]'
check "status note written" 'grep -q "waiting for gas" $T/notes'
check "simulated, not read from the network (Polygon's need at the default 1 gwei + 30 gwei tip = $POLY_NEED)" 'grep -q "wait polygon-mainnet have=0.000000 need=$POLY_NEED" $T/minute1.out'
check "every chain has a measured gas table (none reads 'no measured gas')" '! grep -q "no measured gas" $T/minute1.out'
check "still waiting on all ten" '(( ${#pending} == 10 && WATCH_DONE == 0 ))'

print "minute 2: Robinhood and Base funded, HyperEVM funded but not a HyperCore user"
sim "{\"robinhood\": {\"balance\": 1$Z18, \"gasPrice\": 20000000}, \"base-mainnet\": {\"balance\": 1$Z18, \"gasPrice\": 6000000}, \"hyperevm-mainnet\": {\"balance\": 1$Z18, \"gasPrice\": 100000000, \"role\": \"missing\"}}"
minute
check "Robinhood then Base deployed, live, resumable, with the key" '[[ "$(grep ^deploy $CALLS)" == "deploy ONLY=robinhood MODE=live RESUME=1 KEY=set"$'"'"'\n'"'"'"deploy ONLY=base-mainnet MODE=live RESUME=1 KEY=set" ]]'
check "publish ran after each, with every finished chain and no key" '[[ "$(grep ^publish $CALLS)" == "publish robinhood KEY= PK="$'"'"'\n'"'"'"publish robinhood base-mainnet KEY= PK=" ]]'
check "done markers written for both" '[[ -f $LIVE/done-robinhood && -f $LIVE/done-base-mainnet ]]'
check "HyperEVM held: not a HyperCore user" '! grep -q hyperevm $CALLS && (( ${pending[(Ie)hyperevm-mainnet]} ))'
check "done = robinhood base-mainnet" '[[ "${done[*]}" == "robinhood base-mainnet" ]]'

print "minute 3: HyperEVM becomes a HyperCore user, Polygon funded (its deploy fails)"
: > $CALLS
sim "{\"hyperevm-mainnet\": {\"balance\": 1$Z18, \"gasPrice\": 100000000, \"role\": \"user\"}, \"polygon-mainnet\": {\"balance\": 100$Z18, \"gasPrice\": 30000000000}}"
minute
check "Polygon failed, not published, not retried, no done marker" '[[ "${failed[*]}" == "polygon-mainnet" ]] && ! (( ${pending[(Ie)polygon-mainnet]} )) && [[ "$(grep -c "^deploy ONLY=polygon" $CALLS)" == 1 && ! -f $LIVE/done-polygon-mainnet ]]'
check "HyperEVM: big blocks on with the key, deploy, big blocks off" '[[ "$(grep -E "^(big|deploy ONLY=hyperevm)" $CALLS)" == "big on PK=set"$'"'"'\n'"'"'"deploy ONLY=hyperevm-mainnet MODE=live RESUME=1 KEY=set"$'"'"'\n'"'"'"big --off PK=set" ]]'
check "publish after HyperEVM lists all three finished chains" 'grep -q "^publish robinhood base-mainnet hyperevm-mainnet KEY= PK=$" $CALLS'

print "minute 4: everything else funded; OP was handed to the browser wallet (manual-op-mainnet)"
: > $CALLS
: > $LIVE/manual-op-mainnet
sim "{\"bsc-mainnet\": {\"balance\": 1$Z18, \"gasPrice\": 50000000}, \"monad-mainnet\": {\"balance\": 100$Z18, \"gasPrice\": 102000000000}, \"arbitrum-one\": {\"balance\": 1$Z18, \"gasPrice\": 20000000}, \"op-mainnet\": {\"balance\": 1$Z18, \"gasPrice\": 1000000}, \"avalanche-mainnet\": {\"balance\": 10$Z18, \"gasPrice\": 5000000000}, \"plasma-mainnet\": {\"balance\": 10$Z18, \"gasPrice\": 10000000}}"
minute
check "OP left to the manual deploy, never deployed here" '! grep -q "ONLY=op-mainnet" $CALLS && grep -q "op-mainnet: left to the manual deploy" $T/notes'
check "the other five deployed and published" '[[ "$(grep -c ^deploy $CALLS)" == 5 && "${done[*]}" == "robinhood base-mainnet hyperevm-mainnet bsc-mainnet monad-mainnet arbitrum-one avalanche-mainnet plasma-mainnet" ]]'
check "nothing pending, WATCH_DONE set" '(( ${#pending} == 0 && WATCH_DONE == 1 ))'

print "a key-free world: the key never reached a publish, and KEY is not exported by the step"
check "no publish ever saw KEY or PK" '! grep -E "^publish .*(KEY=set|PK=set)" $CALLS'
check "KEY is not in this shell's exported environment" '! env | grep -q "^KEY="'

rm -rf $T
if (( fails )); then print "$fails check(s) FAILED"; else print "all checks passed"; fi
(( fails == 0 ))
