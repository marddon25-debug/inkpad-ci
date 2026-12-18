/** Pure configuration policy. Only server modules supply process.env to this helper. */
export function serverRpcPolicy(
  chainKey: string,
  publicRpc: string,
  env: Record<string, string | undefined>,
): { primary: string; archive: string } {
  const suffix = chainKey.toUpperCase().replace(/-/g, "_");
  function endpoint(name: string, fallback: string): string {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    try {
      const url = new URL(raw);
      if (url.protocol === "https:" || url.protocol === "http:") return raw;
    } catch { /* Report only the variable name, never a credential-bearing URL. */ }
    throw new Error(`${name} must be an HTTP(S) RPC URL`);
  }
  const primary = endpoint(`SERVER_RPC_${suffix}`, publicRpc);
  return { primary, archive: endpoint(`ARCHIVE_RPC_${suffix}`, primary) };
}
