#!/bin/zsh
# THE ONE COMMAND FOR THE LIVE PAD v3.1 RUN (with the deployer KEY). Asks for the key ONCE in a hidden
# macOS dialog, proves it derives the deployer, then HOLDS it while gas arrives and deploys each chain
# as soon as it is funded. Same key rules as ../pad-v3-2026-09-27-six-chains/live-run-six.sh: the key
# is a non-exported variable of this one process - never argv, disk or history - and reaches a child's
# environment only for the minutes a deploy step (or the HyperEVM big-blocks switch) runs.
#
# Every minute this sources watch-step.zsh, which reads balances (funding.py, read-only) and acts: a
# funded chain gets `deploy.sh MODE=live ONLY=<chain> RESUME=1`, then publish.sh (rewire the app,
# test, publish, verify). A chain with run-live/done-<chain> (deployed by an earlier holder) or
# run-live/manual-<chain> (left to the browser-wallet path) is never touched. The step sets
# WATCH_DONE=1 when every chain is deployed or has failed; after WATCH_HOURS (default 72) this stops
# anyway. Either way the key is forgotten. watch-step.zsh must never call `exit`.
#
# Start it DETACHED so it outlives the session, from this folder:
#   mkdir -p run-live && python3 -c 'import subprocess; subprocess.Popen(["/bin/zsh","live-run.sh"], start_new_session=True, stdout=open("run-live/watch.log","ab"), stderr=-2)'
#   ONLY="robinhood base-mainnet" ...          a subset
HERE=${0:A:h}
EOA=0xa6274c9b22C127143B201294EDdc51C344444444
VIEM_ACCOUNTS=file:///Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/node_modules/viem/_esm/accounts/index.js
ALL=(robinhood bsc-mainnet monad-mainnet base-mainnet arbitrum-one op-mainnet polygon-mainnet avalanche-mainnet plasma-mainnet hyperevm-mainnet
     ink-mainnet unichain-mainnet worldchain-mainnet xlayer-mainnet mantle-mainnet berachain-mainnet flare-mainnet sei-mainnet)
RUN=(${=ONLY:-$ALL})
LIVE=$HERE/run-live
mkdir -p $LIVE
note() { print -r -- "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }
notify() { osascript -e "display notification \"$1\" with title \"Pad pad v3.1 deploy\"" >/dev/null 2>&1; }

for K in $RUN; do [[ " ${ALL[*]} " == *" $K "* ]] || { note "unknown chain $K: nothing was sent."; exit 2; }; done
# One holder at a time: two would race on the deployer's nonce. run-live/holder.pid names the live one.
if [[ -s $LIVE/holder.pid ]] && kill -0 $(cat $LIVE/holder.pid) 2>/dev/null; then
  note "another live-run holder is running (pid $(cat $LIVE/holder.pid)): nothing was sent."; exit 6
fi
print -r -- $$ > $LIVE/holder.pid
trap 'unset KEY; rm -f $LIVE/holder.pid' EXIT
typeset -a pending done failed
pending=(); done=(); failed=()
for K in $RUN; do
  if [[ -f $LIVE/done-$K ]]; then note "$K: already deployed by an earlier run (run-live/done-$K); skipped"; else pending+=($K); fi
done
(( ${#pending} )) || { note "every chain asked for is already deployed: nothing to do."; exit 0; }

# What the dialog tells the owner to send: funding.py's shortfall per chain, read now (read-only).
FUND=$(python3 $HERE/funding.py --json $pending 2>/dev/null | python3 -c "
import json, sys
sym = {'robinhood':'ETH','bsc-mainnet':'BNB','monad-mainnet':'MON','base-mainnet':'ETH','arbitrum-one':'ETH','op-mainnet':'ETH','polygon-mainnet':'POL','avalanche-mainnet':'AVAX','plasma-mainnet':'XPL','hyperevm-mainnet':'HYPE','ink-mainnet':'ETH','unichain-mainnet':'ETH','worldchain-mainnet':'ETH','xlayer-mainnet':'OKB','mantle-mainnet':'MNT','berachain-mainnet':'BERA','flare-mainnet':'FLR','sei-mainnet':'SEI'}
out = []
for l in sys.stdin:
    r = json.loads(l)
    if r['need'] is None: out.append(f\"{r['chain']}: unread\"); continue
    short = max(0, int(r['need']) - int(r['balance']))
    out.append(f\"{r['chain']}: \" + ('funded' if short == 0 else f\"send {short / 1e18:.6g} {sym[r['chain']]}\"))
print('; '.join(out))")

KEYRAW=$(osascript <<AS
set msg to "Pad pad v3.1 (A-1 fix + custom curves) on ${#pending} chains, rehearsed first on forks of all eighteen (every launch, buy, default-curve and custom-curve graduation passed).

Paste the private key of the deployer 0xa627...4444 for: ${pending[*]}

Robinhood, BNB Chain, Monad and Base get a NEW pad; their current pad stays readable as legacy. After you paste, this keeps running in the background with the key in memory only, and deploys each chain as soon as its gas is there (checked every minute, for up to 72 hours), then points the app at the new contracts, runs the tests, publishes and verifies.

Gas right now: ${FUND:-run python3 funding.py --report}. HyperEVM also needs the address to hold something on HyperCore.

The key is never written to disk. Cancel sends nothing."
try
	set r to display dialog msg default answer "" with hidden answer buttons {"Cancel", "Hold key and deploy"} default button "Hold key and deploy" with title "Pad pad v3.1 deploy" giving up after 2700
	if gave up of r then return ""
	return text returned of r
on error
	return ""
end try
AS
)
KEY=${KEYRAW//[[:space:]]/}
unset KEYRAW
if [[ -z $KEY ]]; then note "NO KEY: cancelled or timed out. Nothing was sent."; exit 3; fi
[[ $KEY == 0x* ]] || KEY=0x$KEY
if [[ ! $KEY =~ '^0x[0-9a-fA-F]{64}$' ]]; then unset KEY; note "NOT A PRIVATE KEY: nothing was sent."; exit 4; fi
ADDR=$(PK="$KEY" node --input-type=module -e "const { privateKeyToAccount } = await import('$VIEM_ACCOUNTS'); console.log(privateKeyToAccount(process.env.PK).address)" 2>/dev/null)
if [[ ${ADDR:l} != ${EOA:l} ]]; then unset KEY; note "WRONG KEY: it derives ${ADDR:-nothing}, not the deployer. Nothing was sent."; exit 5; fi

hours=${WATCH_HOURS:-72}
note "key verified for $ADDR; holding it in memory for up to $hours h; chains: ${pending[*]}"
notify "Key verified. Deploys start as each chain's gas arrives."
deadline=$(( $(date +%s) + hours * 3600 ))
WATCH_DONE=0
last_alive=0
while (( ! WATCH_DONE )) && (( $(date +%s) < deadline )); do
  if [[ -f $HERE/watch-step.zsh ]]; then
    source $HERE/watch-step.zsh || note "watch-step returned $?; next try in a minute"
  elif (( $(date +%s) - last_alive >= 3600 )); then
    note "holding the key; the deploy step is not in place yet, so nothing is sent"
    last_alive=$(date +%s)
  fi
  (( WATCH_DONE )) && break
  sleep 60
done
unset KEY
note "stopped with the key forgotten. deployed: ${done[*]:-none}; failed: ${failed[*]:-none}; never funded: ${pending[*]:-none}"
notify "Stopped. Deployed: ${done[*]:-none}. Failed: ${failed[*]:-none}. Not funded: ${pending[*]:-none}."
