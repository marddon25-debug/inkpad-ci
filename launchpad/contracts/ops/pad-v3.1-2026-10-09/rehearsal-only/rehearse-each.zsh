#!/bin/zsh
# zsh rehearsal-only/rehearse-each.zsh <chain> ...: rehearse chains one by one (deploy.sh MODE=rehearse ONLY=<chain>),
# logs + each run dir kept in rehearsal-only/runs-<date>/ (the shared scratchpad gets cleaned under us).
export PATH=/Users/shinshi/.nvm/versions/node/v22.18.0/bin:/Users/shinshi/.foundry/bin:$PATH
O=${RUNS:-${0:A:h}/runs-$(date -u +%Y-%m-%d)}
SPX=${SPX:-/private/tmp/claude-501/-Users-shinshi-Desktop-Desktop-pushapp/6c23fd83-e2fa-4fea-93c4-521cfcc76fc3/scratchpad/pv31rcv-q7}
HERE=${0:A:h:h}
mkdir -p $SPX $O/logs
for K in $@; do
  echo "===== $K $(date -u +%H:%M:%S)"
  SP=$SPX MODE=rehearse ONLY=$K zsh $HERE/deploy.sh > $O/logs/rehearse-$K.log 2>&1
  rc=$?
  rm -rf $O/run-$K; cp -R $SPX/run-rehearse $O/run-$K 2>/dev/null
  echo "RESULT $K rc=$rc pass=$(grep -c 'SMOKE PASS' $O/logs/rehearse-$K.log) $(date -u +%H:%M:%S)"
done
