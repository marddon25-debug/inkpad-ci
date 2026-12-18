// The automatic Starknet market setup's chain drivers (lib/multichain/starknetSetup.ts `SetupDrivers`): the platform's
// setup account on the home chain (Arc: receives the creator's USDC, buys the token inventory, moves it to Starknet
// over the token's own route) and on Starknet (owner + treasury of every market it deploys; sends the STRK
// inventory). Plain config in, so the same code runs in the server route (env keys, live RPCs) and in the fork
// end-to-end test (anvil + starknet-devnet). Holds keys only in memory; never logs them.
import { Account, RpcProvider, hash, CallData, num } from "starknet";
import { createPublicClient, createWalletClient, defineChain, encodeAbiParameters, encodePacked, http, maxUint256, pad, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { keeperMarketOk, limitsWords, pathAFeeBps, setupLimits, type SetupDrivers, type SetupOrder } from "../../multichain/starknetSetup";
import type { StarknetWarpNet } from "../../multichain/starknet";

export interface SetupDriverConfig {
  home: {
    chainId: number;
    rpc: string;
    key: Hex; // the setup account (receives payments)
    usdc: Address; // Arc's USDC ERC-20 interface (6 dp)
    permit2: Address;
    router: Address; // Universal Router
    routerV2: boolean; // the v4-periphery revision whose ExactInputSingleParams carries hopPriceX36
    poolKey: (token: Address) => Promise<PoolKey>; // the token's home v4 pool
  };
  starknet: {
    net: StarknetWarpNet;
    rpc: string;
    account: string; // the platform's Starknet account (owner + treasury + platform fee recipient)
    key: string;
    extClass: string; // UniOracleExtension, declared on this net
    pusher: string;
    guardian: string; // also the keeper role (the keeper never uses it)
  };
  /** the keeper's /health (per market: state, halted, lastPush {hash, arcBlock, confirmed}); required to go live */
  keeperHealthUrl?: string;
  /** `register`'s sink (the KV registry in the server; a list in tests) */
  register: (e: { order: SetupOrder; ext: string; status: "awaiting-push" | "live" | "paused"; fromBlock: number; maxAgeS: number }) => Promise<void>;
  now?: () => number;
}
export interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function allowance(address, address) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
const P2 = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)", "function allowance(address, address, address) view returns (uint160, uint48, uint48)"]);
const UR = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const WARP = parseAbi([
  "function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)",
  "function quoteGasPayment(uint32 destination) view returns (uint256)",
  "function wrappedToken() view returns (address)",
  "function routers(uint32 domain) view returns (bytes32)",
  "function owner() view returns (address)",
]);
const KEY_T = { type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] } as const;

/** UDC salt for a token's market: one market per (net, home, token, copy) whoever runs the job. */
export const extSalt = (o: Pick<SetupOrder, "net" | "home" | "token" | "copy">) =>
  hash.computePoseidonHashOnElements([BigInt(o.net === "mainnet" ? 1 : 2), BigInt(o.home), BigInt(o.token), BigInt(o.copy)]).toString();

/** The extension's constructor calldata for an order (deterministic: everything comes from the order). */
export function extCtor(o: SetupOrder, c: SetupDriverConfig["starknet"]): string[] {
  const l = setupLimits({ inventoryUsd: o.inventoryUsd, tokenUsd: o.tokenUsd, strkUsd: o.quote.strkUsd });
  const words = [
    c.net.ekubo.core, o.copy, c.net.strk, c.account, c.pusher, c.guardian, c.guardian, c.account,
    ...limitsWords(l), BigInt(o.fee.buyBps), BigInt(o.fee.sellBps), BigInt(o.fee.creatorShareBps), c.account, o.creatorStarknet,
  ];
  return words.map((w) => num.toHex(BigInt(w)));
}

export function setupDrivers(cfg: SetupDriverConfig): SetupDrivers {
  const now = cfg.now ?? Date.now;
  // ── home chain ──
  const chain = defineChain({ id: cfg.home.chainId, name: String(cfg.home.chainId), nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [cfg.home.rpc] } } });
  const pub = createPublicClient({ chain, transport: http(cfg.home.rpc, { retryCount: 3, timeout: 30_000 }) });
  const me = privateKeyToAccount(cfg.home.key);
  const wal = createWalletClient({ chain, account: me, transport: http(cfg.home.rpc, { retryCount: 1, timeout: 60_000 }) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- viem's per-ABI generics; each call site passes a literal ABI
  const sendHome = async (r: any) => {
    const h = await wal.writeContract(r);
    const rc = await pub.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
    if (rc.status !== "success") throw new Error(`home tx reverted: ${String((r as { functionName?: string }).functionName)}`);
    return { h, rc };
  };
  // the step's own tx: broadcast only (the job saves the hash, then waits on it through txState)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
  const broadcastHome = (r: any) => wal.writeContract(r) as Promise<Hex>;
  // ── Starknet ──
  const sn = cfg.starknet;
  const provider = new RpcProvider({ nodeUrl: sn.rpc });
  const acct = new Account({ provider, address: sn.account, signer: sn.key });
  const call = (to: string, fn: string, calldata: (string | bigint)[] = []) =>
    provider.callContract({ contractAddress: to, entrypoint: fn, calldata: calldata.map((x) => num.toHex(BigInt(x))) });
  const u256 = (r: string[], i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
  // broadcast only (see txState); `pause` waits itself (the fail-safe has no job step to wait through)
  // a job step signs with the nonce it saved first (see SetupStep.nonce)
  const exec = async (calls: { contractAddress: string; entrypoint: string; calldata: string[] }[], nonce?: bigint) =>
    (await acct.execute(calls, nonce == null ? undefined : { nonce })).transaction_hash;
  const execWait = async (calls: { contractAddress: string; entrypoint: string; calldata: string[] }[]) => {
    const h = await exec(calls);
    const rc = await Promise.race([
      provider.waitForTransaction(h, { retryInterval: 1_000 }),
      new Promise<never>((_, no) => setTimeout(() => no(new Error("the pause hasn't confirmed in 2 minutes")), 120_000)),
    ]);
    if ((rc as { execution_status?: string }).execution_status === "REVERTED") throw new Error("Starknet reverted the pause");
    return h;
  };
  const deployed = async (a: string) => provider.getClassHashAt(a).then(() => true, () => false);
  // the token's home router, read from the copy itself (what it enrolled for the home domain)
  const homeRouter = async (o: SetupOrder) => ("0x" + u256(await call(o.copy, "routers", [BigInt(o.homeDomain)])).toString(16).padStart(64, "0").slice(24)) as Address;
  const extOf = (o: SetupOrder) => hash.calculateContractAddressFromHash(extSalt(o), sn.extClass, extCtor(o, sn), 0);

  return {
    now,

    async nonce(c) {
      if (c === "home") return BigInt(await pub.getTransactionCount({ address: me.address, blockTag: "pending" }));
      return BigInt(await provider.getNonceForAddress(sn.account, "pre_confirmed"));
    },

    async txState(c, tx) {
      if (c === "home") {
        const rc = await pub.getTransactionReceipt({ hash: tx as Hex }).catch(() => null);
        return !rc ? "pending" : rc.status === "success" ? "ok" : "reverted";
      }
      const rc = (await provider.getTransactionReceipt(tx).catch(() => null)) as { execution_status?: string; finality_status?: string } | null;
      if (!rc || !rc.execution_status) return "pending";
      return rc.execution_status === "SUCCEEDED" ? "ok" : "reverted";
    },

    async verifyPayment(o) {
      const rc = await pub.getTransactionReceipt({ hash: o.payTx as Hex }).catch(() => null);
      if (!rc) return "The payment isn't on chain yet.";
      if (rc.status !== "success") return "The payment transaction failed.";
      const paid = parseEventLogs({ abi: ERC20, logs: rc.logs, eventName: "Transfer" })
        .filter((l) => l.address.toLowerCase() === cfg.home.usdc.toLowerCase() && l.args.to.toLowerCase() === me.address.toLowerCase() && l.args.from.toLowerCase() === o.creator.toLowerCase())
        .reduce((a, l) => a + l.args.value, 0n);
      if (paid === 0n) return "That transaction isn't a USDC payment from the token's creator to the setup account.";
      // the creator paid the quote shown before signing; the job's own quote is re-read a moment later (STRK moves):
      // at least the quote less its margin (the margin only covers the STRK-priced part, never the inventory)
      if (paid < BigInt(o.quote.minUsdc6 ?? o.quote.usdc6)) return `Paid ${Number(paid) / 1e6} USDC, the setup costs ${Number(o.quote.usdc6) / 1e6}.`;
      return null;
    },

    async copyReady(o) {
      if (!(await deployed(o.copy))) return false;
      const r = await call(o.copy, "routers", [BigInt(o.homeDomain)]).catch(() => null);
      if (!r || u256(r) === 0n) return false;
      // its home router must be THIS token's ownerless collateral router, routing back to this copy (the setup sends
      // the paid-for inventory through it)
      const router = ("0x" + u256(r).toString(16).padStart(64, "0").slice(24)) as Address;
      const [wrapped, back, owner] = await Promise.all([
        pub.readContract({ address: router, abi: WARP, functionName: "wrappedToken" }).catch(() => null),
        pub.readContract({ address: router, abi: WARP, functionName: "routers", args: [sn.net.domain] }).catch(() => null),
        pub.readContract({ address: router, abi: WARP, functionName: "owner" }).catch(() => null),
      ]);
      if (wrapped?.toLowerCase() !== o.token.toLowerCase() || !back || BigInt(back) !== BigInt(o.copy) || owner !== "0x0000000000000000000000000000000000000000")
        throw new Error("The copy isn't routed to this token's own (ownerless) home router.");
      return true;
    },

    extAddress: (o) => extOf(o),
    extDeployed: (e) => deployed(e),
    async extPaused(e) {
      return BigInt((await call(e, "paused"))[0]) === 1n;
    },
    async deployExtPaused(o, nonce) {
      const ext = extOf(o);
      return exec([
        { contractAddress: sn.net.udc, entrypoint: "deploy_contract", calldata: CallData.compile([sn.extClass, extSalt(o), "0", extCtor(o, sn)]) },
        { contractAddress: ext, entrypoint: "set_paused", calldata: ["0x1"] },
      ], nonce);
    },
    pause: (e) => execWait([{ contractAddress: e, entrypoint: "set_paused", calldata: ["0x1"] }]),
    unpause: (e, nonce) => exec([{ contractAddress: e, entrypoint: "set_paused", calldata: ["0x0"] }], nonce),

    homeTokenBalance: (o) => pub.readContract({ address: o.token as Address, abi: ERC20, functionName: "balanceOf", args: [me.address] }),

    async prepareBuy(o) {
      const usdc = cfg.home.usdc;
      const amountIn = BigInt(Math.floor(o.quote.tokenBuyUsd * 1e6));
      // Permit2: the ERC-20 approval once, the router's allowance once
      if ((await pub.readContract({ address: usdc, abi: ERC20, functionName: "allowance", args: [me.address, cfg.home.permit2] })) < amountIn)
        await sendHome({ address: usdc, abi: ERC20, functionName: "approve", args: [cfg.home.permit2, maxUint256], chain, account: me });
      const [p2amt] = await pub.readContract({ address: cfg.home.permit2, abi: P2, functionName: "allowance", args: [me.address, usdc, cfg.home.router] });
      if (p2amt < amountIn) await sendHome({ address: cfg.home.permit2, abi: P2, functionName: "approve", args: [usdc, cfg.home.router, 2n ** 160n - 1n, 2 ** 48 - 1], chain, account: me });
    },

    async buyTokens(o, nonce) {
      const key = await cfg.home.poolKey(o.token as Address);
      const usdc = cfg.home.usdc;
      const amountIn = BigInt(Math.floor(o.quote.tokenBuyUsd * 1e6));
      const zeroForOne = key.currency0.toLowerCase() === usdc.toLowerCase();
      const single = cfg.home.routerV2
        ? [{ type: "tuple", components: [{ name: "poolKey", ...KEY_T }, { name: "zeroForOne", type: "bool" }, { name: "amount", type: "uint128" }, { name: "limit", type: "uint128" }, { name: "hopPriceX36", type: "uint256" }, { name: "hookData", type: "bytes" }] }]
        : [{ type: "tuple", components: [{ name: "poolKey", ...KEY_T }, { name: "zeroForOne", type: "bool" }, { name: "amount", type: "uint128" }, { name: "limit", type: "uint128" }, { name: "hookData", type: "bytes" }] }];
      const p = { poolKey: key, zeroForOne, amount: amountIn, limit: 0n, hookData: "0x" as Hex, ...(cfg.home.routerV2 ? { hopPriceX36: 0n } : {}) };
      const [cin, cout] = zeroForOne ? [key.currency0, key.currency1] : [key.currency1, key.currency0];
      const input = encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [
        encodePacked(["uint8", "uint8", "uint8"], [0x06, 0x0c, 0x0f]),
        [encodeAbiParameters(single as never, [p] as never), encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cin, amountIn]), encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cout, 0n])],
      ]);
      // the inventory is a few dollars: the price impact bound is the pool's own (limit 0); the job checks what it
      // bought against the order's price (refused below 95%)
      return broadcastHome({ address: cfg.home.router, abi: UR, functionName: "execute", args: ["0x10", [input], BigInt(Math.floor(now() / 1000) + 600)], chain, account: me, gas: 2_000_000n, nonce: Number(nonce) });
    },

    async extTokenBalance(o, e) {
      return u256(await call(o.copy, "balance_of", [BigInt(e)]));
    },

    async prepareMove(o, _e, tokens) {
      const router = await homeRouter(o);
      if ((await pub.readContract({ address: o.token as Address, abi: ERC20, functionName: "allowance", args: [me.address, router] })) < tokens)
        await sendHome({ address: o.token as Address, abi: ERC20, functionName: "approve", args: [router, maxUint256], chain, account: me });
    },

    async moveToStarknet(o, e, tokens, nonce) {
      const router = await homeRouter(o);
      const fee = await pub.readContract({ address: router, abi: WARP, functionName: "quoteGasPayment", args: [sn.net.domain] });
      return broadcastHome({ address: router, abi: WARP, functionName: "transferRemote", args: [sn.net.domain, pad(num.toHex(BigInt(e)) as Hex, { size: 32 }), tokens], value: fee, chain, account: me, nonce: Number(nonce) });
    },

    async extStrkBalance(e) {
      return u256(await call(sn.net.strk, "balance_of", [BigInt(e)]));
    },
    strkTarget: (o) => BigInt(Math.floor((o.inventoryUsd / o.quote.strkUsd) * 1e6)) * 10n ** 12n,
    sendStrk: (e, amount, nonce) => exec([{ contractAddress: sn.net.strk, entrypoint: "transfer", calldata: CallData.compile([e, { low: amount & (2n ** 128n - 1n), high: amount >> 128n }]) }], nonce),

    async pathAOpen(e) {
      const k = await call(e, "pool_key").catch(() => null);
      return !!k && BigInt(k[4] ?? 0) === BigInt(e);
    },
    openPathA: (o, e, nonce) => exec([{ contractAddress: e, entrypoint: "open", calldata: CallData.compile([pathAFeeBps(o.arcSideBps, o.fee), 100, 0, 0]) }], nonce),

    async register(o, e, status) {
      const block = await provider.getBlockNumber().catch(() => 0);
      await cfg.register({ order: o, ext: e, status, fromBlock: Math.max(0, block - 50_000), maxAgeS: 600 });
    },

    async pushFresh(e) {
      const [home, blk] = await Promise.all([call(e, "home"), provider.getBlockLatestAccepted()]);
      const pushedAt = Number(BigInt(home[5]));
      const epoch = BigInt(home[6]);
      const ts = Number((await provider.getBlockWithTxHashes(blk.block_number)).timestamp);
      return epoch > 0n && pushedAt > 0 && ts - pushedAt <= 540;
    },

    async keeperReady(e) {
      if (!cfg.keeperHealthUrl) return false; // no keeper to vouch for the push: never unpause
      const h = await fetch(cfg.keeperHealthUrl, { cache: "no-store", signal: AbortSignal.timeout(5_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      return keeperMarketOk(h, e);
    },
  };
}
