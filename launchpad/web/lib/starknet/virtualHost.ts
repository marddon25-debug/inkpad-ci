// Hosts that may offer the STARKPad account for EVM / Solana wallets (lib/starknet/virtualAccount.ts). Its own tiny
// module so the connect button can check it without loading the crypto. Others (a mirror, an iframe host, a
// phishing copy) never ask for the signature.
export function isVirtualHost(host: string): boolean {
  const h = String(host).toLowerCase().replace(/:\d+$/, "");
  // Not www.starkpad.fun: the signed text names starkpad.fun, so wallets warn there; next.config.js redirects www to the apex.
  return h === "starkpad.fun" || h === "localhost" || h === "127.0.0.1";
}
