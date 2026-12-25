// The world inkpad-launchfix.test.mjs plays in: a made-up Ink (blocks, balances, the contracts the pages talk to), a wallet that
// answers as it is told, and a very small React that runs the app's real components. Nothing leaves this process: there is no
// network, no key and no signature. Its clock runs ten times faster than the wall's, for the app as well.
// INK_WEB names another copy of the web folder to load, to see a test fail on the code from before a fix.
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import * as V from "viem";
import { waitForTransactionReceipt as viemWait } from "viem/actions";

export const WEB = path.resolve(process.env.INK_WEB || path.join(import.meta.dirname, ".."));
process.env.NEXT_PUBLIC_INK_AIRDROP = "0x7d8089cb104325656f28d40aea8cf309866bf167";
process.env.NEXT_PUBLIC_CHAINS = "ink-mainnet"; // (as INK Launcher's own site is built)
/** The code that a page opened as "file.tsx?late" fetches to send with: 0 = it comes, 1 = it is on its way, 2 = it cannot be had. */
export const code = new Int32Array(new SharedArrayBuffer(4));
register(new URL("./inkpad-launchfix-hook.mjs", import.meta.url), { data: { code, web: WEB, world: import.meta.url, plain: { "server-only": "export {}", "next/link": 'export default "a"', "next/image": 'export default "img"', "next/dynamic": `export { late as default } from ${JSON.stringify(import.meta.url)};` }, stubs: [
  "react", "react/jsx-runtime", "next/navigation", "wagmi", "wagmi/actions", "viem/accounts", "@/lib/wagmi",
  "@/components/Toast", "@/components/ChainProvider", "@/components/wallet/WalletButton", "@/lib/client/starknetWallet", "@/lib/client/starknetBundleSeed",
  "@/lib/client/wallets/hub", "@/lib/client/referral", "@/lib/client/visibleInterval", "@/lib/starknet/v2", "@/lib/client/snMultisendPrefill", "@/lib/starknet/toolsFlag",
  "@/lib/inkpad/logoFile", "@/components/inkpad/InkToken", "@/components/inkpad/InkDeskData", "@/components/bundle/BundleMarket", "@/components/TokenChart",
] } });
/** A module of the app ("file.tsx?real": that one itself where the others get a stand-in). */
export const app = (file) => { const [f, how] = file.split("?"); return import(pathToFileURL(path.join(WEB, f)).href + (how ? `?${how}` : "")); };

// ── The clock ───────────────────────────────────────────────────────────────────────────────────────────────────────
// (It goes with this process' own turns: where the machine is busy it is slower, so that nothing here is late only because of that.)
const start = globalThis.setTimeout, going = new Set();
let SPEED = 10, time = Date.now(), seen = performance.now(), over = false;
Date.now = () => Math.floor(time);
(function turn() {
  if (over) return;
  const t = performance.now(); time += Math.min((t - seen) * SPEED, Math.max(40, SPEED * 1.3)); seen = t;
  let next = null;
  for (const x of going) if (x.due <= time && (!next || x.due < next.due)) next = x;
  if (!next) return void start(turn, 1);
  setImmediate(turn);
  if (next.every) next.due = time + next.every; else going.delete(next);
  next.f(...next.args);
})();
const timer = (again) => (f, ms, ...args) => {
  const n = Math.max(0, Number(ms) || 0), t = { f, args, due: time + n, every: again ? Math.max(1, n) : 0, ref: () => t, unref: () => t };
  if (!over) going.add(t);
  return t;
};
globalThis.setTimeout = timer(false); globalThis.setInterval = timer(true);
globalThis.clearTimeout = globalThis.clearInterval = (t) => { going.delete(t); };
/** How many times faster than the wall's it runs. (nearly all of a test is waiting) */
export const speed = (n) => { SPEED = n; };
/** The end of the world: nothing in it waits for anything any more, and the process can end. */
export const end = () => { over = true; going.clear(); };
export const pause = (ms = 0) => new Promise((r) => setTimeout(r, ms));
/** So much time goes by at once: whatever waits for its end finds it has come. */
export const skip = async (ms, then = 2_000) => { time += ms; await pause(then); };
/** Waits until something is so (at most `ms` of the world's time). */
export async function until(is, what, ms = 60_000) {
  for (const end = Date.now() + ms; ; await pause(20)) {
    const v = await is();
    if (v) return v;
    if (Date.now() > end) throw new Error(`not in ${ms / 1000} s: ${typeof what === "function" ? what() : what ?? is}`);
  }
}

// ── The chain ───────────────────────────────────────────────────────────────────────────────────────────────────────
export const WETH = "0x4200000000000000000000000000000000000006", AIR = process.env.NEXT_PUBLIC_INK_AIRDROP, MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
export const PAD = "0xD920a16306B13b6C745B0bb61bDd24f3956305F2", VENUE = "0xABA58478EccDEeD0d2399684fD45d9724173E8Ff", HOOK = "0xd167236F7853DAb7b3DddA66E6AC5ebE98252044";
export const VAULT = V.getAddress("0x5afe000000000000000000000000000000000001"); // (the rewards contract of a token that shares its tax)
export const TOKEN = "0x99C7A1C652Ee73379b0292318603de5636187743", ME = "0x00000000000000000000000000000000000000a1", NONE = V.zeroAddress;
export const GEL = "rpc-gel.inkonchain.com", E = 10n ** 18n;
const low = (a) => String(a).toLowerCase(), hx = (n) => V.toHex(BigInt(n)), key = (...a) => a.map(low).join(":"), MAX = (1n << 256n) - 1n;
const ERC20 = V.parseAbi(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function transferFrom(address,address,uint256) returns (bool)", "function deposit() payable", "function withdraw(uint256)",
  "function platformFeeBps() view returns (uint16)", "function baseTaxBps() view returns (uint16)", "function distributor() view returns (address)", "function treasury() view returns (address)",
  "event Transfer(address indexed from, address indexed to, uint256 value)"]);
/** Uniswap's router on Ink, which carries a trade on a pool in one transaction, and its two ways to a seller's tokens: the contract
 *  that takes them there with one allowance, and Permit2. */
export const ROUTER = "0x112908daC86e20e7241B0927479Ea3Bf935d1fa0", PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3", PROXY = "0x0000000085E102724e78eCd2F45DC9cA239Affad";
const ROUTER_ABI = V.parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const PROXY_ABI = V.parseAbi(["function execute(address router, address token, uint256 amount, bytes commands, bytes[] inputs, uint256 deadline)"]);
const PERMIT_ABI = V.parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)", "function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)"]);
const KEY_OF = V.parseAbi(["function keyOf(address) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))"]);
const VENUE_ABI = V.parseAbi(["function buy(address token, uint256 baseIn, uint256 minTokensOut, address to, uint256 deadline) returns (uint256)", "function sell(address token, uint256 tokensIn, uint256 minBaseOut, address to, uint256 deadline) returns (uint256)"]);
const MC3_ABI = V.parseAbi(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])", "function aggregate3Value((address target,bool allowFailure,uint256 value,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])", "function getEthBalance(address) view returns (uint256)", "function getBlockNumber() view returns (uint256)", "function getBasefee() view returns (uint256)"]);
const HOOK_ABI = V.parseAbi(["function feesOf(address token) view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)", "function escrowedOfAsset(address recipient, address asset) view returns (uint256)", "function redeemEscrow(address currency, address to) returns (uint256)", "event EscrowRedeemed(address currency, address indexed to, uint256 amount)"]);
export class Revert extends Error { constructor(message = "execution reverted", data = "0x") { super(message); this.data = data; } }
/** What Ink takes in one transaction. */
const CAP = 16_777_216n;
const BASE_FEE = 1_000_000n;
/** What the launch looks at before the wallet opens, as the live contracts have it. */
/** A smart account's transaction is carried by somebody else, and the entry point says how it went. */
const ENTRY = "0x0000000071727De22E5E9d8BAf0edAc6f37da032", CARRIED = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
const FACTORY = "0x640887A9ba3A9C53Ed27D0F7e8246A4F933f3424", LOCKER = "0xa47af08e34887953badA08D62BB06dE653753090", SUPPLY = "0x172A6db57dd4B1c42F3644C210A1E41520203588", FEE_ROUTER = "0x260c299FB916F7A68cBD82ff0F1b9aCE02828f7F", MANAGER = "0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32";
const WIRED = V.parseAbi(["function pad() view returns (address)", "function quote() view returns (address)", "function hook() view returns (address)", "function poolManager() view returns (address)", "function feeRouter() view returns (address)", "function launchpad() view returns (address)", "function MIN_LOCK() view returns (uint256)",
  "function PRINCIPAL_ROUTING_VERSION() view returns (uint256)", "function platformShareBps() view returns (uint16)", "function platformSupplyBps() view returns (uint16)", "function feeAmountTickSpacing(uint24) view returns (int24)", "function LOCK_DURATION() view returns (uint64)", "function LP_FEE() view returns (uint24)"]);
export const USDC = "0x2D270e6886d130D724215A266106e6832161EAEd";
const VIEW = "0x76Fd297e2D437cd7f76d50F01AfE6160f86e9990", VIEW_ABI = V.parseAbi(["function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)", "function getLiquidity(bytes32) view returns (uint128)"]);
const SITE_FEE = V.parseAbi(["function appFeeBps() view returns (uint16)", "function feeRecipient() view returns (address)"]);

/** A new chain; it answers every fetch of the app from now on. */
export async function makeInk({ blockMs = 1_000 } = {}) {
  time += 3_600_000; // (another hour: whatever the app remembers for a while is forgotten)
  const { launchpadAbi } = await app("lib/generated/launchpad.abi.ts"), { rewardsVaultAbi } = await app("lib/generated/rewardsVault.abi.ts"), { INK_AIRDROP_ABI } = await app("lib/inkpad/airdrop.ts");
  let S = { eth: new Map(), bal: new Map(), allow: new Map(), nonce: new Map(), own: new Map() }; // (`own`: whatever a test's contracts keep)
  const C = { log: [], asked: {}, requests: 0, sent: [], api: {}, tokens: new Map(), price: 1_000_000n /* tokens for one ETH */, before: null, fault: null, refuse: null, lose: null };
  C.born = Math.floor(time);
  const contracts = new Map(), began = Date.now(), head = () => 64_000_000 + Math.floor((Date.now() - began) / blockMs);
  C.put = (address, abi, fns) => contracts.set(low(address), { abi, fns });
  C.state = () => S;
  const get = (m, ...k) => m.get(key(...k)) ?? 0n;
  C.eth = (a) => { land(); return get(S.eth, a); }; C.tok = (a, t = TOKEN) => { land(); return get(S.bal, t, a); }; C.weth = (a) => C.tok(a, WETH); C.allow = (o, s, t = TOKEN) => get(S.allow, t, o, s);
  C.setEth = (a, n) => S.eth.set(low(a), n); C.setTok = (a, n, t = TOKEN) => S.bal.set(key(t, a), n); C.setAllow = (o, s, n, t = TOKEN) => S.allow.set(key(t, o, s), n);

  // what a step of a contract may do: read and change the state, use gas, leave an event, call another contract
  const move = (x, t, from, to, n) => {
    if (get(x.S.bal, t, from) < n) throw new Revert("execution reverted: ERC20InsufficientBalance");
    if (C.tokens.get(low(t))?.blocks?.includes(low(to))) throw new Revert("execution reverted: Blacklistable: account is blacklisted");
    x.use(get(x.S.bal, t, to) > 0n ? 9_000n : C.tokens.get(low(t))?.newHolder ?? 29_000n);
    x.S.bal.set(key(t, from), get(x.S.bal, t, from) - n); x.S.bal.set(key(t, to), get(x.S.bal, t, to) + n);
    x.event(t, V.encodeEventTopics({ abi: ERC20, eventName: "Transfer", args: { from, to } }), V.toHex(n, { size: 32 }));
  };
  C.move = move;
  /** A token; `newHolder`: the gas a transfer to a wallet that holds none takes, `fixed`: it cannot be moved. */
  C.token = (t, o = {}) => { C.tokens.set(low(t), o); C.put(t, ERC20, coin(t, o)); };
  const coin = (t, o) => ({
      symbol: () => o.symbol ?? "launcher", name: () => o.name ?? "Launcher", decimals: () => o.decimals ?? 18, platformFeeBps: () => o.fee ?? 100, baseTaxBps: () => o.tax ?? 300, distributor: () => o.vault ?? NONE, treasury: () => o.treasury ?? ME,
      balanceOf: ([a], x) => get(x.S.bal, t, a), allowance: ([a, s], x) => get(x.S.allow, t, a, s),
      approve: ([s, n], x) => { x.use(24_000n); x.S.allow.set(key(t, x.from, s), n); return true; },
      transfer: ([to, n], x) => {
        if (o.fixed) throw new Revert("execution reverted: WalletCap");
        if (low(x.from) === low(MANAGER) && get(x.S.bal, t, MANAGER) < n) x.S.bal.set(key(t, MANAGER), n); // (a test trade is lent its tokens by the pools, which hold more than anybody asks for)
        x.use(o.transfer ?? 30_000n); move(x, t, x.from, to, n); return true;
      },
      transferFrom: ([from, to, n], x) => {
        const may = get(x.S.allow, t, from, x.from);
        if (may < n) throw new Revert("execution reverted: ERC20InsufficientAllowance");
        if (may < MAX) x.S.allow.set(key(t, from, x.from), may - n);
        move(x, t, from, to, n); return true;
      },
      ...(low(t) === low(WETH) ? {
        deposit: (_, x) => { x.use(24_000n); x.S.bal.set(key(t, x.from), get(x.S.bal, t, x.from) + x.value); },
        withdraw: ([n], x) => { x.use(15_000n); if (get(x.S.bal, t, x.from) < n) throw new Revert(); x.S.bal.set(key(t, x.from), get(x.S.bal, t, x.from) - n); x.S.eth.set(low(x.from), get(x.S.eth, x.from) + n); },
      } : {}),
      ...(o.fns ?? {}),
  });
  C.setEth(WETH, 1_000n * E); C.token(WETH, { symbol: "WETH" }); C.token(TOKEN); C.token(USDC, { symbol: "USDC", decimals: 6 });
  // (a token that a launch made is there from its own block on: a node that has not got that block knows nothing at its address)
  const born = new Map(), bornIn = (state, a) => (state.own.has(`token:${low(a)}`) ? born.get(low(a)) : undefined);
  /** What the pool gives for `n`: always the same price, or, once a test has said what is in it, one that every trade moves (x*y=k). */
  C.setPool = (eth, tokens) => S.own.set("pool", [eth, tokens]);
  const gives = (x, buy, n) => {
    const p = x.S.own.get("pool");
    if (!p) return buy ? n * C.price : n / C.price;
    const [e, t] = p, out = buy ? (t * n) / (e + n) : (e * n) / (t + n);
    x.S.own.set("pool", buy ? [e + n, t - out] : [e - out, t + n]);
    return out;
  };
  C.put(VENUE, [...VENUE_ABI, ...WIRED, ...KEY_OF], {
    keyOf: ([t]) => ({ ...(BigInt(t) < BigInt(WETH) ? { currency0: t, currency1: WETH } : { currency0: WETH, currency1: t }), fee: 0, tickSpacing: 60, hooks: HOOK }),
    pad: () => PAD, quote: () => WETH, hook: () => HOOK, poolManager: () => MANAGER, feeRouter: () => FEE_ROUTER, LOCK_DURATION: () => 7_776_000n, LP_FEE: () => 0,
    buy: ([t, n, least, to], x) => { x.use(200_000n); x.pull(WETH, n); const out = gives(x, true, n); if (out < least) throw new Revert("execution reverted: Slippage"); x.S.bal.set(key(t, VENUE), out); move(x, t, VENUE, to, out); return out; },
    sell: ([t, n, least, to], x) => { x.use(200_000n); x.pull(t, n); const out = gives(x, false, n); if (out < least) throw new Revert("execution reverted: Slippage"); x.S.bal.set(key(WETH, VENUE), out); move(x, WETH, VENUE, to, out); return out; },
  });
  C.put(PERMIT2, PERMIT_ABI, {
    approve: ([t, spender, n, until], x) => { x.use(25_000n); x.S.own.set(key("permit", x.from, t, spender), [n, Number(until)]); },
    allowance: ([who, t, spender], x) => [...(x.S.own.get(key("permit", who, t, spender)) ?? [0n, 0]), 0],
  });
  C.put(PROXY, PROXY_ABI, {
    execute: ([router, t, n, codes, inputs, deadline], x) => { x.use(12_000n); x.call(t, ERC20, "transferFrom", [x.from, router, n]); x.call(router, ROUTER_ABI, "execute", [codes, inputs, deadline]); },
  });
  C.put(ROUTER, ROUTER_ABI, {
    execute: ([codes, inputs, deadline], x) => {
      const now = Math.floor((C.chainTime?.() ?? Date.now()) / 1000), short = () => new Revert("execution reverted", "0x8b063d73"), open = new Map();
      const read = (types, data) => V.decodeAbiParameters(types.map((type) => ({ type })), data), each = (list) => list.slice(2).match(/../g) ?? [];
      const whom = (a) => (BigInt(a) === 1n ? x.from : BigInt(a) === 2n ? ROUTER : a), isEth = (t) => low(t) === NONE, holds = (t) => (isEth(t) ? get(x.S.eth, ROUTER) : get(x.S.bal, t, ROUTER));
      const pay = (t, to, n) => { if (!isEth(t)) return move(x, t, ROUTER, to, n); if (holds(t) < n) throw new Revert(); x.S.eth.set(low(ROUTER), holds(t) - n); x.S.eth.set(low(to), get(x.S.eth, to) + n); };
      const owe = (t, n) => open.set(low(t), (open.get(low(t)) ?? 0n) + n), HELD = 1n << 255n;
      x.use(60_000n);
      if (deadline < BigInt(now)) throw new Revert("execution reverted", "0x5bf6f916");
      each(codes).forEach((code, i) => {
        const input = inputs[i];
        if (code === "05" || code === "06" || code === "04") {
          const [t, to, n] = read(["address", "address", "uint256"], input), all = holds(t);
          if (code === "04" && all < n) throw short();
          pay(t, whom(to), code === "05" ? n : code === "06" ? (all * n) / 10_000n : all);
        } else if (code === "0b") { const [to, said] = read(["address", "uint256"], input), n = said === HELD ? holds(NONE) : said; if (holds(NONE) < n) throw short(); x.S.eth.set(low(ROUTER), holds(NONE) - n); x.S.bal.set(key(WETH, whom(to)), get(x.S.bal, WETH, whom(to)) + n); }
        else if (code === "0c") { const [to, least] = read(["address", "uint256"], input), n = holds(WETH); if (n < least) throw short(); x.S.bal.set(key(WETH, ROUTER), 0n); x.S.eth.set(low(ROUTER), holds(NONE) + n); if (low(whom(to)) !== low(ROUTER)) pay(NONE, whom(to), n); }
        else if (code === "10") {
          const [acts, params] = V.decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], input);
          each(acts).forEach((act, k) => {
            if (act === "06") {
              const [s] = V.decodeAbiParameters(V.parseAbiParameters("((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 amountIn, uint128 amountOutMinimum, bytes hookData)"), params[k]);
              const from = s.zeroForOne ? s.poolKey.currency0 : s.poolKey.currency1, to = s.zeroForOne ? s.poolKey.currency1 : s.poolKey.currency0, n = s.amountIn || (open.get(low(from)) ?? 0n);
              x.use(100_000n);
              const out = gives(x, low(from) === low(WETH), n);
              if (out < s.amountOutMinimum) throw short();
              owe(from, -n); owe(to, out);
            } else if (act === "0b") {
              const [t, said, user] = read(["address", "uint256", "bool"], params[k]), n = said === HELD ? holds(t) : said || -(open.get(low(t)) ?? 0n);
              if (user) {
                const [may, until] = x.S.own.get(key("permit", x.from, t, ROUTER)) ?? [0n, 0], given = get(x.S.allow, t, x.from, PERMIT2);
                if (may < n || until < now) throw new Revert("execution reverted", "0xd81b2f2e");
                if (given < n) throw new Revert("execution reverted: ERC20InsufficientAllowance");
                move(x, t, x.from, MANAGER, n);
              } else move(x, t, ROUTER, MANAGER, n);
              owe(t, n);
            } else if (act === "0e") {
              const [t, to] = read(["address", "address", "uint256"], params[k]), n = open.get(low(t)) ?? 0n;
              x.S.bal.set(key(t, MANAGER), n); move(x, t, MANAGER, whom(to), n); owe(t, -n);
            } else throw new Revert();
          });
          if ([...open.values()].some((n) => n !== 0n)) throw new Revert("execution reverted", "0x5212cba1");
        } else throw new Revert();
      });
    },
  });
  const SENT = V.parseAbi(["event Sent(address indexed token, address indexed from, uint256 wallets, uint256 total)"]);
  C.put(AIR, INK_AIRDROP_ABI, {
    MAX_RECIPIENTS: () => 500n,
    send: ([t, to, amounts, total], x) => {
      if (!to.length || to.length > 500 || to.length !== amounts.length || amounts.reduce((s, n) => s + n, 0n) !== total) throw new Revert("execution reverted: TotalMismatch");
      to.forEach((a, i) => x.call(t, ERC20, "transferFrom", [x.from, a, amounts[i]]));
      x.event(AIR, V.encodeEventTopics({ abi: SENT, eventName: "Sent", args: { token: t, from: x.from } }), V.encodeAbiParameters(SENT[0].inputs.slice(2), [BigInt(to.length), total]));
    },
  });
  C.row = { mode: 0, category: 1, lpMode: 0, quote: WETH, baseTaxBps: 300, launchTaxBps: 0, launchTaxDuration: 0, unlockTime: 0n, graduated: false, gradV2: false, pool: HOOK, tickLower: 0, tickUpper: 0, virtualBase: 0n, virtualToken: 0n, realBase: 0n, vault: NONE };
  C.put(MANAGER, [], {}); C.put(FEE_ROUTER, SITE_FEE, { appFeeBps: () => 30, feeRecipient: () => "0xa6274c9b22c127143b201294eddc51c344444444" });
  // the pool's price and depth, as Uniswap's own reader tells them. A pool that a test said nothing about has one price for everybody
  const idOf = (t) => V.keccak256(V.encodeAbiParameters(["address", "address", "uint24", "int24", "address"].map((type) => ({ type })), [...(BigInt(t) < BigInt(WETH) ? [t, WETH] : [WETH, t]), 0, 60, HOOK]));
  const inIt = (x) => (x.S.own.get("pool") ?? [10n ** 9n * E, 10n ** 9n * E * C.price]).map(Number);
  C.put(VIEW, VIEW_ABI, {
    getSlot0: ([id], x) => { const [e, t] = inIt(x).map((n) => n || 1) /* (an empty pool has a price all the same) */, first = [...C.tokens.keys(), ...born.keys()].some((a) => BigInt(a) < BigInt(WETH) && idOf(a) === id); return [BigInt(Math.floor(Math.sqrt(first ? e / t : t / e) * 2 ** 96)), 0, 0, 0]; },
    getLiquidity: (_, x) => { const [e, t] = inIt(x); return BigInt(Math.floor(Math.sqrt(e) * Math.sqrt(t))); },
  });
  // the pool's hook: the tax of a buy waits here until somebody asks for it (contracts/src/v4/PadFeeHook.sol)
  const kept = (S, who, asset) => S.own.get(key("kept", who, asset)) ?? 0n;
  C.kept = (who, asset = TOKEN) => kept(S, who, asset);
  C.keep = (who, n, asset = TOKEN) => S.own.set(key("kept", who, asset), n);
  C.put(HOOK, HOOK_ABI, {
    escrowedOfAsset: ([who, asset], x) => kept(x.S, who, asset),
    feesOf: ([t], x) => { const to = V.decodeFunctionResult({ abi: ERC20, functionName: "treasury", data: x.call(t, ERC20, "treasury", []) }); return [0n, 0n, 0n, 0n, 0n, kept(x.S, to, t), 0n, kept(x.S, to, C.row.quote)]; },
    redeemEscrow: ([asset, to], x) => {
      const n = kept(x.S, to, asset);
      x.use(60_000n);
      if (n === 0n) throw new Revert("execution reverted", "0xaddefb1d");
      x.S.own.set(key("kept", to, asset), 0n); x.S.bal.set(key(asset, MANAGER), n); move(x, asset, MANAGER, to, n);
      return n;
    },
  });
  // a rewards contract (contracts/src/RewardsVault.sol): the token side of the tax reaches holders only once its creator has said so
  const vault = (at, token) => {
    const of = (x) => x.S.own.get(key("vault", at)), say = (x, eventName, args) => { const e = rewardsVaultAbi.find((a) => a.type === "event" && a.name === eventName), rest = e.inputs.filter((i) => !i.indexed); x.event(at, V.encodeEventTopics({ abi: [e], eventName, args }), V.encodeAbiParameters(rest, rest.map((i) => args[i.name]))); };
    const pay = (x, purse, owed, who, coin) => { const v = of(x), n = v[purse][low(who)] ?? 0n; x.use(30_000n); if (n > 0n) { v[purse][low(who)] = 0n; v[owed] -= n; move(x, coin, at, who, n); } return n; };
    const fact = (f) => (_, x) => of(x)[f], purse = (p) => ([who], x) => of(x)[p][low(who)] ?? 0n;
    return { abi: rewardsVaultAbi, fns: {
      ...Object.fromEntries(["quote", "creator", "marketing", "holdersBps", "marketingBps", "rewardToken", "rewardAsset", "taxTokenToHolders", "reservedQuote", "reservedReward"].map((f) => [f, fact(f)])), token: () => token,
      sharesOf: purse("shares"), withdrawableOf: purse("q"), rewardWithdrawableOf: purse("r"),
      claimFor: ([who], x) => pay(x, "q", "reservedQuote", who, of(x).quote), claimRewardFor: ([who], x) => pay(x, "r", "reservedReward", who, of(x).rewardAsset),
      claim: (_, x) => pay(x, "q", "reservedQuote", x.from, of(x).quote), claimReward: (_, x) => pay(x, "r", "reservedReward", x.from, of(x).rewardAsset),
      setRewardToken: ([rt, too], x) => {
        const v = of(x);
        x.use(56_000n);
        if (low(x.from) !== low(v.creator)) throw new Revert("execution reverted: vault: not creator");
        v.rewardToken = rt; v.taxTokenToHolders = too; if (v.reservedReward === 0n && rt !== NONE) v.rewardAsset = rt;
        say(x, "RewardTokenSet", { rewardToken: rt, rewardAsset: v.rewardAsset, taxTokenToHolders: too });
      },
      distribute: (_, x) => {
        const v = of(x), all = Object.values(v.shares).reduce((s, n) => s + n, 0n), part = (n, bps) => (n * BigInt(bps)) / 10_000n;
        const book = (purse, owed, n) => { v[owed] += n; for (const [who, s] of Object.entries(v.shares)) v[purse][who] = (v[purse][who] ?? 0n) + (n * s) / all; };
        x.use(150_000n);
        const tok = get(x.S.bal, token, at) - (low(v.rewardAsset) === low(token) ? v.reservedReward : 0n), quo = get(x.S.bal, v.quote, at) - v.reservedQuote;
        const tMkt = part(tok, v.marketingBps), tHold = v.rewardToken !== NONE && v.taxTokenToHolders && all > 0n ? part(tok, v.holdersBps) : 0n, qMkt = part(quo, v.marketingBps), qHold = all > 0n ? part(quo, v.holdersBps) : 0n;
        if (tHold > 0n) book("r", "reservedReward", tHold);
        if (qHold > 0n) book("q", "reservedQuote", qHold);
        for (const [coin, to, n] of [[token, v.marketing, tMkt], [token, v.creator, tok - tMkt - tHold], [v.quote, v.marketing, qMkt], [v.quote, v.creator, quo - qMkt - qHold]]) if (n > 0n) move(x, coin, at, to, n);
        say(x, "Distributed", { tokenToCreator: tok - tMkt - tHold, tokenToMkt: tMkt, quoteToCreator: quo - qMkt - qHold, quoteToMkt: qMkt, quoteToHolders: qHold });
      },
    } };
  };
  const terms = (o) => ({ quote: WETH, creator: ME, marketing: ME, holdersBps: 6_000, marketingBps: 0, rewardToken: NONE, rewardAsset: NONE, taxTokenToHolders: false, reservedQuote: 0n, reservedReward: 0n, shares: {}, q: {}, r: {}, ...o });
  /** TOKEN is one whose creator shares its tax; `shares`: who holds how much of it. */
  C.shareTax = (o = {}) => {
    S.own.set(key("vault", VAULT), terms({ ...o, shares: Object.fromEntries(Object.entries(o.shares ?? {}).map(([a, n]) => [low(a), n])) }));
    const v = vault(VAULT, TOKEN); C.put(VAULT, v.abi, v.fns);
    C.row.vault = VAULT; C.token(TOKEN, { treasury: VAULT });
  };
  C.vault = (a = VAULT) => S.own.get(key("vault", a));
  C.put(FACTORY, WIRED, { feeAmountTickSpacing: () => 60 }); C.put(SUPPLY, WIRED, { platformSupplyBps: () => 30 });
  C.put(LOCKER, WIRED, { launchpad: () => PAD, MIN_LOCK: () => 7_776_000n, PRINCIPAL_ROUTING_VERSION: () => 2n, platformShareBps: () => 0 });
  /** The launches that landed: { token, creator, symbol, baseIn, quote, out }. */
  C.launches = () => S.own.get("launches") ?? [];
  const launchAt = ([p, units, , baseIn, least, deadline], x) => {
    if (deadline < BigInt(Math.floor((C.chainTime?.() ?? Date.now()) / 1000))) throw new Revert("execution reverted: Expired");
    x.use(3_000_000n);
    const quote = p.quote === NONE ? WETH : p.quote, all = x.S.own.get("launches") ?? [], token = V.getAddress(`0x${`beef${C.born}`.padEnd(36, "0")}${String(all.length + 1).padStart(4, "0")}`); // (a name of its own in every made-up Ink: the app remembers what it has read about a token)
    if (baseIn > 0n) x.pull(quote, baseIn);
    // (what a buy of the opening pool gives, as the live contracts do it: proved with eth_simulateV1 on 2026-12-22, right to 0.2%)
    const inPool = 10n ** 27n * 9_970n / 10_000n, worth = units * C.pad.mcapUnitOf([quote]) * 9_970n / 10_000n;
    const out = (inPool * baseIn * BigInt(10_000 - 100 - p.taxBps)) / ((worth + baseIn) * 10_000n);
    if (baseIn > 0n && out < least) throw new Revert("execution reverted: Slippage");
    const at = p.holdersBps + p.marketingBps > 0 ? V.getAddress(`0x${`5afe${C.born}`.padEnd(36, "0")}${String(all.length + 2).padStart(4, "0")}`) : NONE;
    if (at !== NONE) { born.set(low(at), vault(at, token)); x.S.own.set(`token:${low(at)}`, 1); x.S.own.set(key("vault", at), terms({ quote, creator: x.from, marketing: p.marketing === NONE ? x.from : p.marketing, holdersBps: p.holdersBps, marketingBps: p.marketingBps })); }
    born.set(low(token), { abi: ERC20, fns: coin(token, { symbol: p.symbol, name: p.name, tax: p.taxBps, treasury: at === NONE ? x.from : at }) });
    if (at !== NONE) C.tokens.set(low(token), { newHolder: 58_000n }); // (it writes down every new holder)
    x.S.own.set(`token:${low(token)}`, 1); x.S.own.set("launches", [...all, { token, creator: x.from, symbol: p.symbol, baseIn, quote, out, params: p, vault: at }]);
    x.S.bal.set(key(token, PAD), 10n ** 27n);
    if (out > 0n) move(x, token, PAD, x.from, out);
    const e = launchpadAbi.find((a) => a.type === "event" && a.name === "Launched");
    x.event(PAD, V.encodeEventTopics({ abi: [e], eventName: "Launched", args: { token, creator: x.from } }), V.encodeAbiParameters(e.inputs.filter((i) => !i.indexed), [p.mode, HOOK, p.name, p.symbol, p.metadataURI, 10n ** 27n, BigInt(Math.floor(Date.now() / 1000))]));
    return [token, out];
  };
  // (a token on its curve is minted when it is bought, and traded at the pad itself)
  const onCurve = {
    buy: ([t, n, least], x) => { x.use(180_000n); x.pull(WETH, n); const out = gives(x, true, n); if (out < least) throw new Revert("execution reverted: Slippage"); x.S.bal.set(key(t, PAD), out); move(x, t, PAD, x.from, out); return out; },
    sell: ([t, n, least], x) => { x.use(180_000n); x.pull(t, n); const out = gives(x, false, n); if (out < least) throw new Revert("execution reverted: Slippage"); x.S.bal.set(key(WETH, PAD), out); move(x, WETH, PAD, x.from, out); return out; },
  };
  C.pad = { launchAt, ...onCurve, BASE_IS_18: () => true, factory: () => FACTORY, base: () => WETH, router: () => VENUE, locker: () => LOCKER, FEE_TIER: () => 3000, feeRecipient: () => FEE_ROUTER, tradeFeeBps: () => 100, tokenFeeBps: () => 100, quoteAllowed: () => true, mcapUnitOf: ([q]) => (low(q) === low(USDC) ? 1_000_000n : 5n * 10n ** 14n),
    creationFee: () => 0n, MIN_CURVE_VIRTUAL_BASE: () => 10n ** 17n, GRAD_BASE_TARGET: () => 8n * E, MEME_TAX_CAP: () => 200, MAX_CURVE_LAUNCH_TAX: () => 9_990, MAX_CURVE_LAUNCH_TAX_DURATION: () => 600, MIN_LOCK: () => 7_776_000n, platformSupply: () => SUPPLY,
    vaultOf: ([t], x) => (low(t) === low(TOKEN) ? C.row.vault : (x.S.own.get("launches") ?? []).find((l) => low(l.token) === low(t))?.vault ?? NONE),
    getLaunch: ([t], x) => { const l = (x.S.own.get("launches") ?? []).find((a) => low(a.token) === low(t)); return low(t) === low(TOKEN) ? C.row : l ? { ...C.row, quote: l.quote, baseTaxBps: l.params.taxBps, vault: l.vault } : { ...C.row, quote: WETH, baseTaxBps: 0, pool: NONE, category: 0, vault: NONE }; } };
  C.put(PAD, launchpadAbi, C.pad);
  C.put(MC3, MC3_ABI, {
    getEthBalance: ([a], x) => get(x.S.eth, a), getBlockNumber: () => BigInt(head()), getBasefee: () => BASE_FEE,
    aggregate3: ([calls], x) => calls.map((c) => x.may(c.allowFailure, () => x.raw(c.target, c.callData, 0n))),
    aggregate3Value: ([calls], x) => calls.map((c) => { x.use(35_000n); return x.may(c.allowFailure, () => x.raw(c.target, c.callData, c.value)); }),
  });

  /** One call with everything inside it, on `state`; what it changed stays only when it did not fail. */
  function run(state, tx) {
    const next = structuredClone(state), logs = [];
    let used = 21_000n;
    const limit = tx.gas === undefined ? CAP : BigInt(tx.gas);
    const use = (n) => { used += n; if (used > limit) throw Object.assign(new Revert(tx.gas === undefined ? "out of gas: gas required exceeds: 16777216" : "out of gas"), { short: true }); };
    const step = (from, to, data, value) => {
      if (value > 0n) {
        if (get(next.eth, from) < value) throw new Revert("insufficient funds for transfer");
        next.eth.set(low(from), get(next.eth, from) - value); next.eth.set(low(to), get(next.eth, to) + value);
      }
      const c = contracts.get(low(to)) ?? bornIn(next, to);
      if (c && value > 0n && (!data || data === "0x")) throw new Revert(); // (none of these takes ETH without a word)
      if (!c || !data || data === "0x") return "0x";
      let d; try { d = V.decodeFunctionData({ abi: c.abi, data }); } catch { throw new Revert(); }
      const fn = c.fns[d.functionName];
      if (!fn) throw new Revert();
      const x = {
        S: next, from, to, value, use, event: (address, topics, body = "0x") => logs.push({ address, topics, data: body }),
        raw: (t, callData, v) => step(to, t, callData, v), call: (t, abi, functionName, args) => step(to, t, V.encodeFunctionData({ abi, functionName, args }), 0n),
        pull: (t, n) => step(to, t, V.encodeFunctionData({ abi: ERC20, functionName: "transferFrom", args: [from, to, n] }), 0n),
        // a step that `may` fail: what it changed is undone, and the others stand
        may: (it, f) => {
          const was = structuredClone(next), n = logs.length;
          try { return { success: true, returnData: f() }; }
          catch (e) { if (!it || !(e instanceof Revert)) throw e; Object.assign(next, was); logs.length = n; return { success: false, returnData: e.data ?? "0x" }; }
        },
      };
      const out = fn(d.args ?? [], x);
      const abi = c.abi.find((f) => f.type === "function" && f.name === d.functionName);
      return abi.outputs.length ? V.encodeFunctionResult({ abi: c.abi, functionName: d.functionName, result: out }) : "0x";
    };
    try { const data = step(tx.from ?? NONE, tx.to, tx.data ?? tx.input, BigInt(tx.value ?? 0n)); return { ok: true, data, used, logs, next }; }
    catch (e) { if (!(e instanceof Revert)) throw e; return { ok: false, error: e, used: e.short ? limit : used, logs: [], next: state }; }
  }
  C.run = (tx) => run(S, tx);

  const waiting = [], receipts = new Map(), counted = []; // (`counted`: who sent something, and in which block)
  /** Everything whose block has come by now. */
  function land() {
    while (waiting.length && waiting[0].at <= Date.now()) {
      const { tx, hash } = waiting.shift(), { from, to } = tx.by ? { from: tx.by, to: ENTRY } : tx;
      C.before = S;
      const r = run(S, tx), n = hx(head());
      S = r.next === S ? structuredClone(S) : r.next;
      S.eth.set(low(tx.from), get(S.eth, tx.from) - r.used * BASE_FEE); S.nonce.set(low(tx.from), Number(S.nonce.get(low(tx.from)) ?? 0) + 1); counted.push([low(tx.from), head()]);
      receipts.set(hash, {
        transactionHash: hash, status: r.ok ? "0x1" : "0x0", blockNumber: n, blockHash: hash, transactionIndex: "0x0", from, to, logsBloom: `0x${"0".repeat(512)}`, cumulativeGasUsed: hx(r.used), gasUsed: hx(r.used), effectiveGasPrice: hx(BASE_FEE), type: "0x2", contractAddress: null,
        logs: [...r.logs, ...(tx.by ? [{ address: ENTRY, topics: [CARRIED, hash, V.pad(low(tx.from)), V.pad("0x9a")], data: V.encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [0n, r.ok, 0n, 0n]) }] : [])].map((l, i) => ({ ...l, blockNumber: n, blockHash: hash, transactionHash: hash, transactionIndex: "0x0", logIndex: hx(i), removed: false })),
      });
      let name = "eth"; const c = contracts.get(low(tx.to));
      if (c && tx.data && tx.data !== "0x") try { name = V.decodeFunctionData({ abi: c.abi, data: tx.data }).functionName; } catch { name = "?"; }
      C.log.push({ from: low(tx.from), to: low(tx.to), name, ok: r.ok, why: r.error?.message, value: BigInt(tx.value ?? 0n), used: r.used, hash, nonce: Number(tx.nonce), block: Number(n) });
    }
  }
  C.land = land;
  const own = (a) => waiting.filter((x) => low(x.tx.from) === low(a)).length;
  const queue = (tx, hash) => { waiting.push({ tx, hash, at: began + (Math.floor((Date.now() - began) / blockMs) + 1) * blockMs }); return hash; };
  /** A transaction from the connected wallet, which numbers it itself. */
  C.pay = (tx) => { land(); return queue({ ...tx, nonce: Number(S.nonce.get(low(tx.from)) ?? 0) + own(tx.from) }, V.keccak256(V.toHex(`${tx.from}${tx.to}${tx.data}${Math.random()}`))); };

  const block = () => ({ number: hx(head()), hash: `0x${"1".repeat(64)}`, parentHash: `0x${"1".repeat(64)}`, timestamp: hx(Math.floor((C.chainTime?.() ?? Date.now()) / 1000)), baseFeePerGas: hx(BASE_FEE), gasLimit: hx(30_000_000), gasUsed: "0x0", transactions: [], logsBloom: `0x${"0".repeat(512)}`, difficulty: "0x0", totalDifficulty: "0x0", size: "0x1", nonce: "0x0000000000000000", extraData: "0x", miner: WETH, mixHash: `0x${"1".repeat(64)}`, receiptsRoot: `0x${"1".repeat(64)}`, sha3Uncles: `0x${"1".repeat(64)}`, stateRoot: `0x${"1".repeat(64)}`, transactionsRoot: `0x${"1".repeat(64)}`, uncles: [] });
  C.block = block;
  /** One question to one node -> { result } or { error }. `then`: the state it answers from. */
  function answer(method, P, state) {
    const no = (message, code = -32000, data) => ({ error: { code, message, ...(data ? { data } : {}) } }), fail = (r) => (r.error.short ? no(r.error.message, -32003) : no(r.error.message, 3, r.error.data));
    switch (method) {
      case "eth_chainId": return { result: "0xdef1" };
      case "eth_blockNumber": return { result: hx(head()) };
      case "eth_maxPriorityFeePerGas": return { result: "0x186a0" };
      case "eth_gasPrice": return { result: hx(BASE_FEE) };
      case "eth_getBlockByNumber": return { result: block() };
      case "eth_getTransactionCount": { // ("0x…": as it was in that block)
        const since = /^0x/.test(P[1] ?? "") ? counted.filter(([a, n]) => a === low(P[0]) && n > Number(P[1])).length : 0;
        return { result: hx(Number(state.nonce.get(low(P[0])) ?? 0) + (P[1] === "pending" ? own(P[0]) : 0) - since) };
      }
      case "eth_getBalance": return { result: hx(get(state.eth, P[0])) };
      case "eth_getCode": return { result: contracts.has(low(P[0])) || bornIn(state, P[0]) ? "0x6001" : "0x" };
      case "eth_getLogs": {
        const [{ address, topics = [], fromBlock, toBlock }] = P, is = (t, want) => want == null || [want].flat().some((w) => low(w) === low(t));
        if (Number(toBlock) > head()) return no("block range extends beyond current head block");
        if (Number(toBlock) - Number(fromBlock) > (C.span ?? 9_999)) return no("block range greater than 10000 max");
        return { result: [...receipts.values()].flatMap((r) => r.logs).filter((l) => Number(l.blockNumber) >= Number(fromBlock) && Number(l.blockNumber) <= Number(toBlock) && is(l.address, address) && topics.every((t, i) => is(l.topics[i] ?? "", t))) };
      }
      case "eth_call": { const r = run(state, P[0]); return r.ok ? { result: r.data } : fail(r); }
      case "eth_estimateGas": { const r = run(state, P[0]); return r.ok ? { result: hx(r.used) } : fail(r); }
      case "eth_simulateV1": {
        let now = state;
        return { result: P[0].blockStateCalls.map((b, i) => {
          if (b.stateOverrides) { now = structuredClone(now); for (const [a, o] of Object.entries(b.stateOverrides)) if (o.balance) now.eth.set(low(a), BigInt(o.balance)); }
          return { number: hx(head() + 1 + i), timestamp: hx(Math.floor((C.chainTime?.() ?? Date.now()) / 1000) + 1 + i), calls: b.calls.map((c) => { const r = run(now, c); now = r.next; return r.ok ? { status: "0x1", gasUsed: hx(r.used), returnData: r.data, logs: r.logs } : { status: "0x0", gasUsed: hx(r.used), returnData: "0x", logs: [], error: { code: 3, message: r.error.message, ...(r.error.data !== "0x" ? { data: r.error.data } : {}) } }; }) };
        }) };
      }
      case "eth_getTransactionReceipt": return { result: receipts.get(P[0]) ?? null };
      case "eth_getBlockReceipts": { const n = /^0x/.test(P[0]) ? P[0] : hx(head()), all = [...receipts.values()].filter((r) => r.blockNumber === n); return { result: all.length ? all : [{ transactionHash: `0x${"9".repeat(64)}`, blockNumber: n, status: "0x1", logs: [] }] }; }
      case "eth_getTransactionByHash": {
        const w = waiting.find((x) => x.hash === P[0]), r = receipts.get(P[0]);
        return { result: w || r ? { hash: P[0], from: (w?.tx ?? r).from, to: (w?.tx ?? r).to, nonce: hx(w?.tx.nonce ?? 0), value: "0x0", input: "0x", gas: "0x5208", gasPrice: "0x1", type: "0x2", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x0", chainId: "0xdef1", blockHash: r ? r.blockHash : null, blockNumber: r ? r.blockNumber : null, transactionIndex: r ? "0x0" : null, v: "0x0", r: "0x0", s: "0x0", accessList: [] } : null };
      }
      case "eth_sendRawTransaction": {
        const hash = V.keccak256(P[0]), tx = JSON.parse(V.hexToString(P[0]), (_, v) => (typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)), at = Number(S.nonce.get(low(tx.from)) ?? 0);
        const why = C.refuse?.(tx); if (why) return no(why);
        C.sent.push(tx);
        if (waiting.some((x) => x.hash === hash)) return no("already known");
        if (Number(tx.nonce) < at) return no(`nonce too low: next nonce ${at}, tx nonce ${tx.nonce}`);
        if (Number(tx.nonce) !== at + own(tx.from)) return no("replacement transaction underpriced");
        queue(tx, hash);
        return C.lose?.(tx) ? { lost: true } : { result: hash };
      }
      default: return no(`the method ${method} does not exist`, -32601);
    }
  }
  const reply = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("/")) { const k = Object.keys(C.api).find((x) => url.includes(x)); return reply(k ? C.api[k] : {}, k ? 200 : 404); }
    const host = new URL(url).host, body = JSON.parse(String(init.body)), all = Array.isArray(body) ? body : [body], said = [];
    C.requests++;
    await pause(C.delay ?? 0);
    for (const q of all) {
      C.asked[q.method] = (C.asked[q.method] ?? 0) + 1; land();
      const f = await C.fault?.(q.method, host, q.params ?? []); land(); // "away": the line is gone; "busy": 429; "behind": it answers from the block before; or its answer (or a promise of one of these: it takes its time)
      if (f === "away") throw new TypeError("fetch failed");
      if (f === "busy") return new Response("too many requests", { status: 429 });
      const a = f && typeof f === "object" ? f : answer(q.method, q.params ?? [], f === "behind" && C.before ? C.before : S);
      if (a.lost) await new Promise((_, no) => init.signal?.addEventListener("abort", () => no(Object.assign(new Error("aborted"), { name: "AbortError" }))));
      said.push({ jsonrpc: "2.0", id: q.id, ...a });
    }
    return reply(Array.isArray(body) ? said : said[0]);
  };
  // the connected wallet: `asked` = what it was asked, `takes` = how long it thinks, `says` = what it does about it (nothing: it sends),
  // `by`: it is a smart account, and this one carries its transactions
  wallet.by = undefined; wallet.polls = false /* (true: what the pages read again and again is read again) */; wallet.me = ME; wallet.asked = []; wallet.says = null; wallet.takes = 0; wallet.sign = null; wallet.chainId = 57073; wallet.chain = C;
  const { inkNodes } = await app("lib/inkpad/nodes.ts");
  wallet.client = V.createPublicClient({ chain: INK, transport: inkNodes(INK.rpcUrls.default.http[0]), pollingInterval: 250, batch: { multicall: true } }); // (as wagmi makes it)
  store.clear(); toasts.length = 0;
  return C;
}

// ── The wallet, and wagmi's calls ───────────────────────────────────────────────────────────────────────────────────
const INK = { id: 57073, name: "Ink", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc-gel.inkonchain.com"] } }, contracts: { multicall3: { address: MC3 } } };
export const wagmiConfig = { chains: [INK] }, walletConnectReady = false;
export const wallet = { me: ME, asked: [], says: null, takes: 0, sign: null, chainId: 57073, client: null, chain: null };
const watchers = new Set();
export const setAccount = (a) => { wallet.me = a; for (const f of watchers) f({}); };
/** The wallet's window: refused by throwing `refused()`. */
export const refused = () => Object.assign(new Error("User rejected the request."), { name: "UserRejectedRequestError", code: 4001 });
async function ask(q) {
  wallet.asked.push(q);
  await pause(wallet.takes);
  if (q.from && low(q.from) !== low(wallet.me)) throw new Error(`Account "${q.from}" not found for connector "Wallet".`);
  const send = () => wallet.chain.pay({ from: wallet.me, to: q.to, data: q.data, value: q.value, gas: q.gas, by: wallet.by }), said = await wallet.says?.(q, send);
  return typeof said === "string" ? said : send();
}
export const getAccount = () => ({ address: wallet.me, chainId: wallet.chainId, isConnected: !!wallet.me, connector: { id: "wallet", name: "Wallet" } });
export const readContract = (_c, p) => wallet.client.readContract(p), simulateContract = (_c, p) => wallet.client.simulateContract(p);
export const readContracts = (_c, { contracts }) => Promise.all(contracts.map((p) => wallet.client.readContract(p).then((result) => ({ status: "success", result }), (error) => ({ status: "failure", error }))));
export const multicall = async (c, p) => { const said = await readContracts(c, p), no = said.find((r) => r.error); if (p.allowFailure !== false) return said; if (no) throw no.error; return said.map((r) => r.result); };
export const getBytecode = (_c, p) => wallet.client.getCode(p), getBalance = async (_c, p) => ({ value: await wallet.client.getBalance(p), decimals: 18, symbol: "ETH" });
export const getPublicClient = () => wallet.client, getClient = getPublicClient, estimateGas = (_c, p) => wallet.client.estimateGas(p), getGasPrice = () => wallet.client.getGasPrice(), call = (_c, p) => wallet.client.call(p), estimateFeesPerGas = () => wallet.client.estimateFeesPerGas(), getBlock = (_c, p) => wallet.client.getBlock(p), getBlockNumber = () => wallet.client.getBlockNumber(), getTransactionCount = (_c, p) => wallet.client.getTransactionCount(p);
export const getWalletClient = async () => ({ request: async ({ method }) => (method === "eth_chainId" ? hx(wallet.chainId) : [wallet.me]) });
export const writeContract = async (_c, p) => ask({ from: p.account, to: p.address, name: p.functionName, args: p.args, data: V.encodeFunctionData(p), value: p.value ?? 0n, gas: p.gas });
export const sendTransaction = async (_c, p) => ask({ from: typeof p.account === "string" ? p.account : p.account?.address, to: p.to, name: "", data: p.data ?? "0x", value: p.value ?? 0n, gas: p.gas });
export const signMessage = async (_c, p) => { wallet.asked.push({ name: "sign", message: p?.message }); return wallet.sign ? wallet.sign(wallet.asked.filter((q) => q.name === "sign").length) : `0x${low(wallet.me).slice(2).repeat(4).slice(0, 128)}1b`; };
export const switchChain = async (_c, { chainId }) => { wallet.chainId = chainId; };
export const waitForTransactionReceipt = async (_c, p) => { const r = await viemWait(wallet.client, { hash: p.hash, timeout: p.timeout ?? 0 }); if (r.status === "reverted") throw new Error("execution reverted"); return r; };
const Watch = () => { const [, again] = useState({}); useEffect(() => { watchers.add(again); return () => { watchers.delete(again); }; }, []); };
export const useAccount = () => { Watch(); return getAccount(); };
export const useConfig = () => wagmiConfig, useSwitchChain = () => ({ switchChainAsync: async (p) => switchChain(null, p) }), useBalance = () => ({}), useDisconnect = () => ({ disconnect() {} }), useConnect = () => ({ connectors: [] }), useReadContract = () => ({}), useWalletClient = () => ({}), usePublicClient = () => wallet.client, useChainId = () => wallet.chainId;
/** Accounts without a key or a signature: an account is a name, and "signing" writes the transaction down as plain text (with the
 *  chain it is for: the app remembers what has landed by its hash, and the same wallets start again at zero on the next one). */
export function privateKeyToAccount(name) {
  const address = V.getAddress(`0x${V.keccak256(V.toHex(String(name))).slice(26)}`);
  return { address, type: "local", source: "privateKey", signTransaction: async (tx) => V.toHex(JSON.stringify({ from: address, ...tx, ink: wallet.chain?.born }, (_, v) => (typeof v === "bigint" ? `${v}n` : v))) };
}
export const toAccount = (a) => a, privateKeyToAddress = (k) => privateKeyToAccount(k).address, generatePrivateKey = () => `0x${Array.from({ length: 4 }, () => Math.random().toString(16).slice(2).padEnd(16, "7").slice(0, 16)).join("")}`;

// ── The browser around the page ─────────────────────────────────────────────────────────────────────────────────────
export const store = new Map(), toasts = [], files = [];
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); }, key: (i) => [...store.keys()][i] ?? null, get length() { return store.size; } };
globalThis.window = Object.assign(new EventTarget(), { setTimeout: (...a) => setTimeout(...a), clearTimeout: (t) => clearTimeout(t), location: { search: "", href: "https://inklauncher.fun/", origin: "https://inklauncher.fun" }, scrollTo() {}, prompt: () => null, confirm: () => true, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible", createElement: () => ({ click() { files.push({ name: this.download, text: lastBlob }); } }) });
let lastBlob = "";
globalThis.Blob = class extends globalThis.Blob { constructor(parts, o) { super(parts, o); lastBlob = String(parts[0]); } };
URL.createObjectURL = () => "blob:made-up"; URL.revokeObjectURL = () => {};
const router = { push() {}, replace() {}, refresh() {} };
export const useRouter = () => router, useSearchParams = () => new URLSearchParams(), usePathname = () => "/ink", useParams = () => ({});
const toast = (t) => { toasts.push(t.text ?? t.title ?? String(t)); };
export const useToast = () => toast;
export const chainOnPage = { cfg: null };
export const useChain = () => chainOnPage, ChainScope = ({ children }) => children;
/** A picture small enough to launch with. */
export const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", inkLogoFromFile = async () => PNG, InkSpin = () => null, BundleMarket = () => null;
/** The token's data beside the desk, and the chart: what they are given. (themselves: "InkDeskData.tsx?real") */
export const shown = { data: null, chart: null }, InkDeskData = (p) => { shown.data = p; return null; }, TokenChart = (p) => { shown.chart = p; return null; };
export const ConnectNetworkButton = () => null, useStarknetWallet = () => ({ address: undefined, conn: null }), cachedStarknetBundleSeed = () => null, getStarknetBundleSeed = async () => { throw new Error("no"); }, getHub = () => ({ conns: {} }), fetchReferrerOf = async () => null, visiblePoll = (f, ms) => { if (!wallet.polls) return () => {}; const t = setInterval(f, ms); return () => clearInterval(t); }, visibleInterval = () => 0, V2 = { platformRecipient: "0x1" }, putMultisendPrefill = () => {}, STARKNET_TOOLS = false;

// ── React, as much of it as the pages use ───────────────────────────────────────────────────────────────────────────
let cur = null;
const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
const slot = (make) => { const h = cur, i = h.i++; return (h.slots[i] ??= make()); };
class Host {
  constructor(fn, props) { Object.assign(this, { fn, props, slots: [], i: 0, queue: [], kids: new Map(), drawn: null, dirty: false, dead: false }); this.render(); }
  render() {
    this.dirty = false; this.i = 0;
    const was = cur; cur = this;
    let tree; try { tree = this.fn(this.props); } finally { cur = was; }
    this.seen = new Set(); this.drawn = this.draw(tree, "");
    for (const [k, kid] of this.kids) if (!this.seen.has(k)) { kid.end(); this.kids.delete(k); }
    const q = this.queue; this.queue = [];
    for (const s of q) { s.clean?.(); s.clean = undefined; }
    for (const s of q) { const c = s.fn(); s.clean = typeof c === "function" ? c : undefined; }
  }
  draw(n, at) {
    if (Array.isArray(n)) return n.map((x, i) => this.draw(x, `${at}/${x?.key ?? i}`));
    if (!n || typeof n !== "object" || !("type" in n)) return n;
    if (typeof n.type !== "function") return { ...n, props: { ...n.props, children: this.draw(n.props?.children, `${at}>${String(n.type)}`) } };
    const k = `${at}>${n.type.name}`; this.seen.add(k);
    let kid = this.kids.get(k);
    if (kid) { kid.props = n.props ?? {}; kid.render(); } else this.kids.set(k, kid = new Host(n.type, n.props ?? {}));
    return { type: "#", props: { ...n.props, get children() { return kid.drawn; } } };
  }
  poke() { if (this.dirty || this.dead) return; this.dirty = true; queueMicrotask(() => { if (this.dirty && !this.dead) this.render(); }); }
  end() { this.dead = true; for (const s of this.slots) s?.clean?.(); for (const kid of this.kids.values()) kid.end(); }
}
export const useState = (init) => { const h = cur, s = slot(() => { const s = { v: typeof init === "function" ? init() : init }; s.set = (x) => { const n = typeof x === "function" ? x(s.v) : x; if (!Object.is(n, s.v)) { s.v = n; h.poke(); } }; return s; }); return [s.v, s.set]; };
export const useReducer = (r, init) => { const [v, set] = useState(init); return [v, (a) => set((x) => r(x, a))]; };
export const useRef = (v) => slot(() => ({ current: v }));
export const useMemo = (f, deps) => { const s = slot(() => ({})); if (!same(s.deps, deps)) { s.v = f(); s.deps = deps; } return s.v; };
export const useCallback = (f, deps) => useMemo(() => f, deps);
export const useEffect = (fn, deps) => { const h = cur, s = slot(() => ({})); if (!deps || !same(s.deps, deps)) { s.deps = deps; s.fn = fn; h.queue.push(s); } };
export const useLayoutEffect = useEffect, useId = () => useRef(`id${Math.random().toString(36).slice(2, 7)}`).current, useDeferredValue = (v) => v, useTransition = () => [false, (f) => f()], startTransition = (f) => f();
export const useSyncExternalStore = (sub, get) => { const [v, set] = useState(get); useEffect(() => sub(() => set(get())), [sub]); return v; };
export const createContext = (v) => ({ v, Provider: "Provider" }), useContext = (c) => c.v, use = (c) => c.v, cache = (f) => f, memo = (f) => f, forwardRef = (f) => f, lazy = () => () => null, Suspense = "Suspense", Fragment = "Fragment";
/** next/dynamic: the part of a page that is loaded when it is needed. */
export const late = (load) => function Late(props) { const [C, set] = useState(null); useEffect(() => { void load().then((m) => set(() => m.default ?? m)); }, []); return C ? { type: C, props } : null; };
export const isValidElement = (x) => !!x && typeof x === "object" && "type" in x, cloneElement = (e, p) => ({ ...e, props: { ...e.props, ...p } }), Children = { toArray: (c) => [c].flat(9) };
export const createElement = (type, props, ...kids) => ({ type, props: { ...props, ...(kids.length ? { children: kids.length === 1 ? kids[0] : kids } : {}) } });
export const jsx = (type, props, k) => ({ type, props, key: k }), jsxs = jsx;
export default { useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useId, useContext, createContext, createElement, Fragment, Suspense, memo, forwardRef, lazy, Children, isValidElement, cloneElement };

// ── A page: opened, read, pressed ───────────────────────────────────────────────────────────────────────────────────
const open = new Set();
/** The component as a page of its own. */
export async function draw(file, name, props = {}) { const m = await app(file); const h = new Host(m[name] ?? m.default, props); open.add(h); await pause(30); return h; }
/** The page is left (or reloaded): what it kept in memory is gone, what the browser keeps stays. */
export function leave(h) { open.delete(h); h.end(); }
/** One page at a time, as a browser's tabs have it: a lock is free again when what it was taken for is done. (undefined: a browser without them) */
export function locks(on = true) {
  const held = new Set();
  const request = async (name, { ifAvailable }, f) => {
    if (held.has(name)) { if (ifAvailable) return f(null); throw new Error("only asked for when it is free"); }
    held.add(name);
    try { return await f({ name }); } finally { held.delete(name); }
  };
  Object.defineProperty(globalThis.navigator, "locks", { configurable: true, value: on ? { request, held } : undefined });
}
export const leaveAll = () => { for (const h of [...open]) leave(h); };
/** Everything that was on its way has arrived: the app asks nothing any more (at most for twenty seconds). */
export async function calm() { const C = wallet.chain; for (let n = -1, i = 0; C && n !== C.requests && i < 10; i++) { n = C.requests; await pause(2_000); } }
export const all = (n, out = []) => { if (n instanceof Host) return all(n.drawn, out); if (Array.isArray(n)) n.forEach((x) => all(x, out)); else if (n && typeof n === "object" && "type" in n) { out.push(n); all(n.props?.children, out); } return out; };
export const text = (n) => (n instanceof Host ? text(n.drawn) : n == null || typeof n === "boolean" ? "" : Array.isArray(n) ? n.map(text).join("") : typeof n === "object" ? text(n.props?.children) : String(n));
/** The element with this data hook (and value) or aria-label. */
export const at = (h, hook, value) => all(h).find((e) => e.type !== "#" && (value === undefined ? e.props?.[hook] !== undefined || e.props?.["aria-label"] === hook : e.props?.[hook] === value));
export const say = (h, hook) => { const e = at(h, hook); return e ? text(e).replace(/\s+/g, " ").trim() : ""; };
export const button = (h, words) => all(h).find((e) => e.type === "button" && (typeof words === "string" ? e.props?.[words] !== undefined || text(e).trim() === words : words.test(text(e))));
export async function press(h, words, ms = 0) {
  const b = await until(() => { const b = button(h, words); return b && !b.props.disabled ? b : null; }, () => `the button ${words} (${all(h).filter((e) => e.type === "button").map((e) => text(e).trim() + (e.props.disabled ? " (shut)" : "")).join(" | ")})`, 20_000);
  void b.props.onClick?.({ preventDefault() {}, stopPropagation() {} }); // (what it starts is not waited for: a person sees the page meanwhile)
  await pause(ms);
}
export async function type(h, hook, value, one) { const e = at(h, hook, one); if (!e) throw new Error(`no field ${hook} ${one ?? ""}`); e.props.onChange({ target: { value } }); await pause(20); }
