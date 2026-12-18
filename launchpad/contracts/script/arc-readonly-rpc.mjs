// Arc-specific keyless transport. No signing methods, endpoint fallback or mock success.
const READ_METHODS = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_getCode", "eth_getTransactionCount", "eth_call"]);
const TRANSIENT_HTTP = new Set([429, 502, 503, 504]);
const transientRpc = (error) => {
  const message = String(error?.message ?? "");
  if (error?.code === 3 || /execution reverted|revert opcode/i.test(message)) return false;
  return error?.code === -32005 || /rate.?limit|temporar|upstream|timed? ?out|service unavailable|try again/i.test(message);
};

export function createArcReadOnlyRpc(url, {
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts = 4,
  timeoutMs = 45_000,
  onRetry = () => {},
} = {}) {
  let endpoint;
  try { endpoint = new URL(url); } catch { throw new Error("Arc RPC URL is invalid"); }
  if (!["https:", "http:"].includes(endpoint.protocol)) throw new Error("Arc RPC must use HTTP(S)");
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 5) throw new Error("Arc RPC attempts must be 1–5");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new Error("Arc RPC timeout must be 1–60000ms");
  let id = 0;
  return async function rpc(method, params, { beforeAttempt } = {}) {
    if (!READ_METHODS.has(method)) throw new Error(`Refusing non-read RPC method: ${method}`);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      // Probe failures must not be mistaken for execution success or retried execution.
      if (beforeAttempt) await beforeAttempt();
      const requestId = ++id;
      let response;
      let reason;
      let retryAfterMs = 0;
      try {
        response = await fetchImpl(url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        reason = "transport failure or timeout";
      }
      if (response) {
        if (!response.ok) {
          reason = `HTTP ${response.status}`;
          await response.body?.cancel().catch(() => {});
          if (!TRANSIENT_HTTP.has(response.status)) throw new Error(`${method}: ${reason} (not retried)`);
          const seconds = Number(response.headers.get("retry-after"));
          if (Number.isFinite(seconds)) retryAfterMs = Math.max(0, seconds * 1000);
        } else {
          let body;
          try { body = await response.json(); } catch { reason = "invalid JSON response"; }
          if (body && typeof body === "object") {
            if (body.jsonrpc !== "2.0" || body.id !== requestId || Array.isArray(body)) {
              throw new Error(`${method}: mismatched JSON-RPC response`);
            }
            if (body.error) {
              reason = `JSON-RPC ${Number.isInteger(body.error.code) ? body.error.code : "error"}`;
              if (!transientRpc(body.error)) {
                // Revert data is useful evidence, unlike raw provider text which may echo
                // credentials. Never retry a deterministic execution failure.
                const data = /^0x[0-9a-f]*$/i.test(body.error.data ?? "") ? String(body.error.data).slice(0, 258) : "";
                throw new Error(`${method}: ${reason} (not transient)${data ? `; revert data ${data}` : ""}`);
              }
            } else if (Object.hasOwn(body, "result")) {
              return body.result;
            } else {
              throw new Error(`${method}: JSON-RPC result missing`);
            }
          } else if (!reason) throw new Error(`${method}: invalid JSON-RPC response`);
        }
      }
      if (attempt === attempts) throw new Error(`${method}: ${reason}; exhausted ${attempts} bounded attempts`);
      const delayMs = Math.min(10_000, Math.max(attempt * 1500, retryAfterMs));
      onRetry({ method, attempt, attempts, reason, delayMs });
      await sleep(delayMs);
    }
    throw new Error(`${method}: no RPC result`);
  };
}

export function assertFreshArcHead(head, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!head || !/^0x[0-9a-f]+$/i.test(head.number ?? "") || !/^0x[0-9a-f]+$/i.test(head.timestamp ?? "")) throw new Error("Arc RPC returned an invalid head");
  const age = nowSeconds - Number(BigInt(head.timestamp));
  if (age < -30 || age > 180) throw new Error(`Arc execution head is not fresh: ${age}s old`);
  return { number: BigInt(head.number), timestamp: BigInt(head.timestamp), ageSeconds: age };
}

export async function probeFreshArcHead(rpc) {
  if (BigInt(await rpc("eth_chainId", [])) !== 5042n) throw new Error("RPC is not Arc mainnet 5042");
  return assertFreshArcHead(await rpc("eth_getBlockByNumber", ["latest", false]));
}

export function assertFreshArcExecution(report, observedHead, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (BigInt(report.chainId) !== 5042n) throw new Error("Lifecycle executed on the wrong chain");
  const number = BigInt(report.blockNumber);
  const timestamp = BigInt(report.blockTimestamp);
  if (number < observedHead.number || timestamp < observedHead.timestamp) throw new Error("Lifecycle execution regressed behind the fresh observed head");
  assertFreshArcHead({ number: `0x${number.toString(16)}`, timestamp: `0x${timestamp.toString(16)}` }, nowSeconds);
}
