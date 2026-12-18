# watch-step.zsh: sourced by live-run.sh once a minute. Never run it directly, and never `exit`
# here: it runs inside the process that holds the key. In scope from the holder: HERE, LIVE, KEY,
# the arrays pending / done / failed, WATCH_DONE, and the functions note and notify.
#
# 1. funding.py (read-only) says which pending chains the deployer can afford right now.
# 2. Each affordable chain is deployed, one at a time, with deploy.sh MODE=live ONLY=<chain>
#    RESUME=1, so the manifest in run-live/ accumulates. HyperEVM switches big blocks on first
#    and off afterwards, whatever happened in between.
# 3. After each finished chain, publish.sh runs with EVERY finished chain. It needs no key.
# A chain whose deploy fails is not retried here: the manifest keeps what landed, and a rerun needs
# RESUME=1 with SKIP of the finished steps (README).
# WATCH_DEPLOY, WATCH_PUBLISH and WATCH_BIGBLOCKS replace the three commands, for the rehearsal only.
() {
  local rows line K
  local -a ready deploy_cmd publish_cmd big_cmd
  deploy_cmd=(${=WATCH_DEPLOY:-zsh $HERE/deploy.sh})
  publish_cmd=(${=WATCH_PUBLISH:-zsh $HERE/publish.sh})
  big_cmd=(${=WATCH_BIGBLOCKS:-node $HERE/hyperevm-big-blocks.mjs})
  # A chain deployed another way (run-live/manual-<chain>, e.g. signed in the owner's browser
  # wallet) is dropped here, so two deployers never race on one nonce.
  for K in $pending; do
    if [[ -f $LIVE/manual-$K ]]; then
      pending=(${pending:#$K})
      note "$K: left to the manual deploy (manual-$K); this holder will not touch it"
    fi
  done
  if (( ! ${#pending} )); then WATCH_DONE=1; return 0; fi

  rows=$(python3 $HERE/funding.py $pending 2>&1)
  if (( $? )); then note "funding check did not run: ${rows[1,300]}"; return 0; fi
  ready=()
  for line in ${(f)rows}; do
    [[ $line == ready\ * ]] && ready+=(${${=line}[2]})
  done
  if (( ! ${#ready} )); then
    if (( $(date +%s) - ${WATCH_LAST_STATUS:-0} >= 1800 )); then
      note "waiting for gas:"
      for line in ${(f)rows}; do print -r -- "    $line"; done
      WATCH_LAST_STATUS=$(date +%s)
    fi
    return 0
  fi

  for K in $ready; do
    note "$K: gas is there, deploying"
    notify "Gas arrived on $K: deploying."
    if [[ $K == hyperevm-mainnet ]]; then
      if ! PK="$KEY" $big_cmd >> $LIVE/deploy-$K.log 2>&1; then
        WATCH_BIG_TRIES=$(( ${WATCH_BIG_TRIES:-0} + 1 ))
        note "$K: big blocks could not be switched on (try $WATCH_BIG_TRIES of 5; deploy-$K.log)"
        if (( WATCH_BIG_TRIES >= 5 )); then
          failed+=($K); pending=(${pending:#$K})
          notify "HyperEVM: big blocks could not be switched on, so it was not deployed."
        fi
        continue
      fi
    fi
    if KEY="$KEY" MODE=live ONLY=$K RESUME=1 $deploy_cmd >> $LIVE/deploy-$K.log 2>&1; then
      done+=($K)
      : > $LIVE/done-$K # live-run.sh never deploys a chain with this marker again
      note "$K: DEPLOYED"
      notify "$K deployed. Publishing it."
    else
      failed+=($K)
      note "$K: deploy FAILED (deploy-$K.log). Not retried automatically."
      notify "$K deploy failed. See run-live/deploy-$K.log."
    fi
    if [[ $K == hyperevm-mainnet ]]; then
      PK="$KEY" $big_cmd --off >> $LIVE/deploy-$K.log 2>&1 || note "$K: WARNING: big blocks are still ON for the deployer"
    fi
    pending=(${pending:#$K})
    if [[ " ${done[*]} " == *" $K "* ]]; then
      if $publish_cmd $done >> $LIVE/publish.log 2>&1; then
        note "published: ${done[*]}"
        notify "Live on 0xvault.dev: ${done[*]}"
      else
        note "publish FAILED for ${done[*]} (publish.log): the contracts are deployed, the app is not updated"
        notify "Publish failed; the contracts are deployed. See run-live/publish.log."
      fi
    fi
  done
  if (( ! ${#pending} )); then WATCH_DONE=1; fi
}
