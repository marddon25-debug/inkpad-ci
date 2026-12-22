#!/usr/bin/env bash
# The fingerprint of everything the Mac rehearsal (the job "wallet-mac") reads: the contracts with their deploy kit, the
# CI's patches to that kit and the shared files the kit names. A page change leaves it as it was. When it equals one the
# rehearsal has passed with (ci/mac-rehearsed.txt), a Mac would only repeat that run: the job is left out, because GitHub
# often has no Mac free and then marks the whole run failed for nothing.
#   bash ci/mac-inputs.sh [commit]
# Before the owner signs a deploy, or after a change to the job itself, run "ink-mac" by hand all the same.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
C=${1:-HEAD}
{
  git ls-tree -r "$C" -- launchpad/contracts launchpad/web/package-lock.json launchpad/web/lib/wagmi.ts \
    launchpad/web/lib/client/v2Math.ts launchpad/web/lib/client/lockRead.ts launchpad/web/lib/client/exec.ts \
    launchpad/web/lib/server/actions.ts launchpad/web/lib/generated/mirrors-mainnet.json \
    ci/rehearse-ink.sh ci/patch-supply-cut.sh ci/patch-prebuilt.sh ci/patch-airdrop.sh ci/patch-fee-router.sh ci/inkpad.env ci/rewire-v4.patch
  git ls-tree -r "$C" -- launchpad/web/scripts | grep -v '/inkpad-'
} | git hash-object --stdin
