/** A local mock signer is allowed only when every default RPC is loopback.
 * A single remote fallback would forward its unsigned writes outside the sandbox.
 * This does not register a mock wallet in the app; it is a defense-in-depth policy
 * for isolated development configurations and stale connector sessions. */
export function isLocalDevChain(chain: {
  id: number;
  rpcUrls: { default: { http: readonly string[] } };
}): boolean {
  if (!Number.isSafeInteger(chain.id) || chain.id <= 0) return false;
  const urls = chain.rpcUrls.default.http;
  if (!urls.length) return false;
  return urls.every((rpc) => {
    try {
      const url = new URL(rpc);
      return (url.protocol === "http:" || url.protocol === "https:")
        && !url.username && !url.password
        && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    } catch {
      return false;
    }
  });
}
