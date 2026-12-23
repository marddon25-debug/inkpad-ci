# Unpacks the site the "site" job built and starts it on 127.0.0.1:3112, then reads the first answers once, so that the
# pictures show pages with their figures.
set -e
mkdir -p "$RUNNER_TEMP/site"
tar -xzf "$RUNNER_TEMP/pack/site.tgz" -C "$RUNNER_TEMP/site"
cd "$RUNNER_TEMP/site"
(NODE_ENV=production PORT=3112 HOSTNAME=127.0.0.1 nohup node server.js > "$RUNNER_TEMP/next.log" 2>&1 &)
for i in $(seq 1 60); do curl -sf -o /dev/null http://127.0.0.1:3112/launchpad/ink && break; sleep 2; done
T=0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4
for p in ink "api/tokens?chain=ink-mainnet&listed=1" api/ink-board "api/token/$T?chain=ink-mainnet" "api/token/$T/trades?chain=ink-mainnet"; do
  curl -s -m 60 -o /dev/null -w "$p %{http_code} %{time_total}s\n" "http://127.0.0.1:3112/launchpad/$p" || true
done
