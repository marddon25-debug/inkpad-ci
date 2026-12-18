/** THE ONE RULE FOR SENDING ON ARC: never through dRPC.
 *
 *  Measured 2026-09-16: dRPC's Arc endpoint accepts eth_sendRawTransaction, returns a hash, and
 *  never broadcasts it - then reports phantom pending nonces for the sender. A mint or a trade
 *  sent there reads as "submitted" for ever while nothing happens on chain. Reads through it are
 *  fine; sends are not, and a configured value does not get to override a measured fault. */
export function isDrpcHost(url: string): boolean {
  try {
    return /(^|\.)drpc\.(org|live)$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** A broadcast URL that is safe to send through, or undefined. */
export function safeArcBroadcastUrl(raw: string | undefined | null): string | undefined {
  const v = (raw ?? "").trim();
  if (!v || isDrpcHost(v)) return undefined;
  return v;
}
