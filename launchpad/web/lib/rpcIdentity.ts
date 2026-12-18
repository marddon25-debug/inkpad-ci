/** A client's configured chain is metadata, not proof of its endpoint's network.
 * Keep identity failures separate from RPC/archive errors and never include the URL. */
export async function assertRpcChainIdentity(
  client: { getChainId: () => Promise<number> },
  expectedChainId: number,
): Promise<void> {
  let actual: number;
  try {
    actual = await client.getChainId();
  } catch {
    throw Object.assign(new Error("RPC network identity could not be verified"), { status: 503, code: "RPC_CHAIN_ID_UNAVAILABLE" });
  }
  if (!Number.isSafeInteger(actual) || actual !== expectedChainId) {
    throw Object.assign(new Error(`RPC network mismatch: expected chain ${expectedChainId}, received ${Number.isSafeInteger(actual) ? actual : "an invalid chain ID"}`), { status: 503, code: "RPC_CHAIN_ID_MISMATCH" });
  }
}

/** The sensitive operation cannot run until this actual endpoint has identified itself. */
export async function withVerifiedRpcChain<T>(
  client: { getChainId: () => Promise<number> },
  expectedChainId: number,
  operation: () => Promise<T>,
): Promise<T> {
  await assertRpcChainIdentity(client, expectedChainId);
  return operation();
}
