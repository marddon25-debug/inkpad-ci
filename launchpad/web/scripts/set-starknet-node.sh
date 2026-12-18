#!/bin/zsh
# Owner-run: replace the Starknet node URL (STARKNET_RPC_URL) in ~/unipad-selfhost/secrets.env.
# The URL is typed hidden, checked against Starknet mainnet, and never printed.
# A backup of secrets.env is kept as secrets.env.bak-<time>. The site picks it up on the next switch.
set -e
F="$HOME/unipad-selfhost/secrets.env"
[ -f "$F" ] || { echo "secrets.env not found"; exit 1; }
URL=$(pbpaste 2>/dev/null | tr -d '[:space:]')
case "$URL" in https://starknet-mainnet.*) echo "Using the Starknet URL from the clipboard.";;
  *) printf "Paste the new Starknet mainnet URL from Alchemy (hidden), then Enter: "; read -rs URL; echo;; esac
URL="${URL//[[:space:]]/}"
case "$URL" in https://*) ;; *) echo "Not an https URL. Nothing changed."; exit 1;; esac
check() {
  printf 'url = "%s"\n' "$URL" | curl -s -m 15 -K - -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":[]}"
}
C=$(check starknet_chainId || true)
B=$(check starknet_blockNumber || true)
case "$C" in *0x534e5f4d41494e*) ;; *) echo "That URL did not answer as Starknet mainnet. Nothing changed."; exit 1;; esac
case "$B" in *'"result":'[0-9]*) ;; *) echo "That URL refused a block read (limit or wrong key?). Nothing changed."; exit 1;; esac
cp -p "$F" "$F.bak-$(date -u +%Y%m%d%H%M%S)"
TMP=$(mktemp "$F.XXXXXX")
grep -v '^STARKNET_RPC_URL=' "$F" > "$TMP" || true
printf 'STARKNET_RPC_URL=%s\n' "$URL" >> "$TMP"
chmod --reference="$F" "$TMP" 2>/dev/null || chmod 600 "$TMP"
mv "$TMP" "$F"
printf "" | pbcopy; echo "Saved. Starknet mainnet answered (block ${B##*\"result\":}). Tell Claude: node saved."
