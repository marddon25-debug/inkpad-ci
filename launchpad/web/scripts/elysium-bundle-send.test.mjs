// ELYSIUM BUNDLE SEND PATH, every client-side failure class of the 2026-11-06 "Sold 0/34" incident reproduced on a
// local chain (anvil, chain id 99901) behind a SIMULATED Elysium: ElysPad's relay (its real accept rules from
// pushapp/elysium/lib/relay.mjs: -32005 retryable refusals, the nonce-gap check, the pay-ability check, a pending count
// that knows only what the relay holds) and the public node's direct path (~4x slower, its own nonce/balance checks,
// unknown to the relay's pending count). Signed txs are held for the inbox delay and then delivered to anvil in order;
// a delayed tx whose nonce is not the sender's next is DROPPED, as Elysium does. The code under test is the REAL
// lib/client/bundle/evmAdapter.ts (Elysium config), lib/client/bundle/elysiumEngine.ts, lib/elysium/market.ts
// elysiumSendRaw and lib/elysium/{bundleClaims,holderRewards}.ts; only wagmi is stubbed (no browser wallet here).
// Skipped when anvil isn't installed.
import assert from "node:assert/strict";
import { test, after, before } from "node:test";
import { register } from "node:module";
import { spawn, execFileSync } from "node:child_process";
import net from "node:net";
import { encodeFunctionData, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, getAddress, numberToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
// landed legs carry their cost in bigint wei (LegResult.cost): the assertion messages print them as strings
BigInt.prototype.toJSON ??= function () { return this.toString(); };

let hasAnvil = true;
try { execFileSync("anvil", ["--version"], { stdio: "ignore" }); } catch { hasAnvil = false; }
const skip = hasAnvil ? false : "anvil not installed";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
register("data:text/javascript," + encodeURIComponent(`
const W = "const s=async()=>{throw new Error('no browser wallet in this test')};export const sendTransaction=s,waitForTransactionReceipt=s,switchChain=s,readContract=s,signMessage=s,writeContract=s,getBalance=s,simulateContract=s;export const getAccount=()=>({});";
const STUB = { "wagmi/actions": W, "@/lib/wagmi": "export const wagmiConfig={};" };
export async function resolve(spec, ctx, next) {
  if (STUB[spec]) return { url: "data:text/javascript," + encodeURIComponent(STUB[spec]), shortCircuit: true };
  return next(spec, ctx);
}`));

const BIN = {
  BoxaTok: "0x608060405234801561000f575f5ffd5b5060043610610034575f3560e01c8063479ba7ae146100385780637f5a7c7b1461005e575b5f5ffd5b61004b6100463660046100e0565b61006f565b6040519081526020015b60405180910390f35b604051620b0ca08152602001610055565b60405163df18e04760e01b81526001600160a01b03821660048201525f90620b0ca09063df18e04790602401602060405180830381865afa1580156100b6573d5f5f3e3d5ffd5b505050506040513d601f19601f820116820180604052508101906100da919061010d565b92915050565b5f602082840312156100f0575f5ffd5b81356001600160a01b0381168114610106575f5ffd5b9392505050565b5f6020828403121561011d575f5ffd5b505191905056fea2646970667358221220646c027ff31f28508774f1233fa9c13cdf5a6764eda019fb07926cb9be2581e064736f6c63430008260033",
  Hook: "0x608060405260043610610049575f3560e01c806321c0b3421461004d578063d4570c1c1461006e578063d5d44d801461009f578063df18e047146100b2578063f1e42ccd1461004d575b5f5ffd5b348015610058575f5ffd5b5061006c6100673660046101d4565b6100dd565b005b348015610079575f5ffd5b5061008d6100883660046101d4565b610152565b60405190815260200160405180910390f35b61006c6100ad366004610205565b61018a565b3480156100bd575f5ffd5b5061008d6100cc366004610205565b5f6020819052908152604090205481565b335f9081526020819052604080822080549083905590519091906001600160a01b0384169083908381818185875af1925050503d805f811461013a576040519150601f19603f3d011682016040523d82523d5f602084013e61013f565b606091505b505090508061014c575f5ffd5b50505050565b5f6001600160a01b03821615610168575f610181565b6001600160a01b0383165f908152602081905260409020545b90505b92915050565b6001600160a01b0381165f90815260208190526040812080543492906101b190849061021e565b909155505050565b80356001600160a01b03811681146101cf575f5ffd5b919050565b5f5f604083850312156101e5575f5ffd5b6101ee836101b9565b91506101fc602084016101b9565b90509250929050565b5f60208284031215610215575f5ffd5b610181826101b9565b8082018082111561018457634e487b7160e01b5f52601160045260245ffdfea26469706673582212200a7d824ec09c704b8940bee408d66e6c94d4718dfbd682ec24932835aa329db364736f6c63430008260033",
  MC3: "0x608060405260043610610033575f3560e01c8063174dea71146100375780634d2301cc1461006057806382ad56cb14610095575b5f5ffd5b61004a6100453660046104f1565b6100a8565b6040516100579190610530565b60405180910390f35b34801561006b575f5ffd5b5061008761007a3660046105cb565b6001600160a01b03163190565b604051908152602001610057565b61004a6100a33660046104f1565b6102c3565b60608167ffffffffffffffff8111156100c3576100c36105f8565b60405190808252806020026020018201604052801561010857816020015b604080518082019091525f8152606060208201528152602001906001900390816100e15790505b5090505f5b828110156102bc575f5f8585848181106101295761012961060c565b905060200281019061013b9190610620565b6101499060208101906105cb565b6001600160a01b03168686858181106101645761016461060c565b90506020028101906101769190610620565b6040013587878681811061018c5761018c61060c565b905060200281019061019e9190610620565b6101ac90606081019061063e565b6040516101ba929190610681565b5f6040518083038185875af1925050503d805f81146101f4576040519150601f19603f3d011682016040523d82523d5f602084013e6101f9565b606091505b5091509150818061023a57508585848181106102175761021761060c565b90506020028101906102299190610620565b61023a906040810190602001610690565b61027e5760405162461bcd60e51b815260206004820152601060248201526f1350ccce8818d85b1b0819985a5b195960821b60448201526064015b60405180910390fd5b60405180604001604052808315158152602001828152508484815181106102a7576102a761060c565b6020908102919091010152505060010161010d565b5092915050565b60608167ffffffffffffffff8111156102de576102de6105f8565b60405190808252806020026020018201604052801561032357816020015b604080518082019091525f8152606060208201528152602001906001900390816102fc5790505b5090505f5b828110156102bc575f5f8585848181106103445761034461060c565b905060200281019061035691906106af565b6103649060208101906105cb565b6001600160a01b031686868581811061037f5761037f61060c565b905060200281019061039191906106af565b61039f90604081019061063e565b6040516103ad929190610681565b5f604051808303815f865af19150503d805f81146103e6576040519150601f19603f3d011682016040523d82523d5f602084013e6103eb565b606091505b5091509150818061042c57508585848181106104095761040961060c565b905060200281019061041b91906106af565b61042c906040810190602001610690565b61046b5760405162461bcd60e51b815260206004820152601060248201526f1350ccce8818d85b1b0819985a5b195960821b6044820152606401610275565b60405180604001604052808315158152602001828152508484815181106104945761049461060c565b60209081029190910101525050600101610328565b5f5f83601f8401126104b9575f5ffd5b50813567ffffffffffffffff8111156104d0575f5ffd5b6020830191508360208260051b85010111156104ea575f5ffd5b9250929050565b5f5f60208385031215610502575f5ffd5b823567ffffffffffffffff811115610518575f5ffd5b610524858286016104a9565b90969095509350505050565b5f602082016020835280845180835260408501915060408160051b8601019250602086015f5b828110156105bf57603f198786030184528151805115158652602081015190506040602087015280518060408801528060208301606089015e5f606082890101526060601f19601f83011688010196505050602082019150602084019350600181019050610556565b50929695505050505050565b5f602082840312156105db575f5ffd5b81356001600160a01b03811681146105f1575f5ffd5b9392505050565b634e487b7160e01b5f52604160045260245ffd5b634e487b7160e01b5f52603260045260245ffd5b5f8235607e19833603018112610634575f5ffd5b9190910192915050565b5f5f8335601e19843603018112610653575f5ffd5b83018035915067ffffffffffffffff82111561066d575f5ffd5b6020019150368190038213156104ea575f5ffd5b818382375f9101908152919050565b5f602082840312156106a0575f5ffd5b813580151581146105f1575f5ffd5b5f8235605e19833603018112610634575f5ffdfea26469706673582212206bdf82d03d5b4fa350e50e695d8a1b3e75698acd7b72665e4ff310cf785c4b3864736f6c63430008260033",
  Tok: "0x60806040526004361061007c575f3560e01c8063a9059cbb1161004c578063a9059cbb14610140578063d79875eb1461015f578063d96a094a1461017e578063dd62ed3e14610191575f5ffd5b8063095ea7b314610087578063313ce567146100bb57806370a08231146100d657806395d89b411461010f575f5ffd5b3661008357005b5f5ffd5b348015610092575f5ffd5b506100a66100a136600461041b565b6101c7565b60405190151581526020015b60405180910390f35b3480156100c6575f5ffd5b50604051601281526020016100b2565b3480156100e1575f5ffd5b506101016100f0366004610443565b5f6020819052908152604090205481565b6040519081526020016100b2565b34801561011a575f5ffd5b5060408051808201825260038152621514d560ea1b602082015290516100b29190610463565b34801561014b575f5ffd5b506100a661015a36600461041b565b6101f4565b34801561016a575f5ffd5b50610101610179366004610498565b61024e565b61010161018c3660046104b8565b610392565b34801561019c575f5ffd5b506101016101ab3660046104cf565b600160209081525f928352604080842090915290825290205481565b335f9081526001602081815260408084206001600160a01b03871685529091529091208290555b92915050565b335f90815260208190526040812080548391908390610214908490610514565b90915550506001600160a01b0383165f9081526020819052604081208054849290610240908490610527565b909155506001949350505050565b335f9081526001602090815260408083203084529091528120548311156102a85760405162461bcd60e51b8152602060048201526009602482015268616c6c6f77616e636560b81b60448201526064015b60405180910390fd5b335f90815260208190526040812080548592906102c6908490610514565b909155506102d890506103e88461053a565b9050818110156103105760405162461bcd60e51b815260206004820152600360248201526236b4b760e91b604482015260640161029f565b6040515f90339083908381818185875af1925050503d805f811461034f576040519150601f19603f3d011682016040523d82523d5f602084013e610354565b606091505b505090508061038b5760405162461bcd60e51b815260206004820152600360248201526270617960e81b604482015260640161029f565b5092915050565b5f61039f346103e8610559565b9050818110156103d75760405162461bcd60e51b815260206004820152600360248201526236b4b760e91b604482015260640161029f565b335f90815260208190526040812080548392906103f5908490610527565b909155509092915050565b80356001600160a01b0381168114610416575f5ffd5b919050565b5f5f6040838503121561042c575f5ffd5b61043583610400565b946020939093013593505050565b5f60208284031215610453575f5ffd5b61045c82610400565b9392505050565b602081525f82518060208401528060208501604085015e5f604082850101526040601f19601f83011684010191505092915050565b5f5f604083850312156104a9575f5ffd5b50508035926020909101359150565b5f602082840312156104c8575f5ffd5b5035919050565b5f5f604083850312156104e0575f5ffd5b6104e983610400565b91506104f760208401610400565b90509250929050565b634e487b7160e01b5f52601160045260245ffd5b818103818111156101ee576101ee610500565b808201808211156101ee576101ee610500565b5f8261055457634e487b7160e01b5f52601260045260245ffd5b500490565b80820281158282048414176101ee576101ee61050056fea2646970667358221220ad872bd2c1a0e817d48bdf0efa3cd7e0e074f6e0bfae4a22e3123419790d4c8764736f6c63430008260033",
};
const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const TOK = "0x0000000000000000000000000000000000007070";
const HOOK = "0x00000000000000000000000000000000000b0cA0";
const BOXA = "0x000000000000000000000000000000000000b0cA";
const FEE_WALLET = "0xa6274c9b22C127143B201294EDdc51C344444444";
const RELAY = "https://elyspad-api.fly.dev/rpc"; // the adapter's and the engine's RPC; answered by the simulation below
const NATIVE_E = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const E18 = 10n ** 18n;
const TOK_ABI = parseAbi(["function buy(uint256 minOut) payable returns (uint256)", "function sell(uint256 a, uint256 minOut) returns (uint256)", "function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)"]);
const HOOK_ABI = parseAbi(["function credit(address w) payable"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── the chain ──
let anvil, ANVIL;
async function freePort() { return new Promise((ok) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); }); }
async function raw(method, params = []) {
  const r = await origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; throw e; }
  return j.result;
}
const count = async (a) => Number(BigInt(await raw("eth_getTransactionCount", [a, "latest"])));
const balance = async (a) => BigInt(await raw("eth_getBalance", [a, "latest"]));
const call = async (to, data) => raw("eth_call", [{ to, data }, "latest"]);
const tokensOf = async (a) => BigInt(await call(TOK, encodeFunctionData({ abi: TOK_ABI, functionName: "balanceOf", args: [a] })));
const allowanceOf = async (a) => BigInt(await call(TOK, encodeFunctionData({ abi: TOK_ABI, functionName: "allowance", args: [a, TOK] })));
async function wallet(hype) {
  const secret = generatePrivateKey();
  const address = privateKeyToAccount(secret).address;
  if (hype) await raw("anvil_setBalance", [address, numberToHex(hype)]);
  return { address, secret };
}

// ── the simulated Elysium (relay + direct path) ──
const rpcErr = (code, message, data) => Object.assign(new Error(message), { rpc: { code, message, ...(data ? { data } : {}) } });
class Sim {
  reset() {
    this.relayMs = 250; this.directMs = 900; this.relayOk = true;
    this.busy = 0; this.directFail = 0; this.unreachable = false;
    this.held = new Map(); this.bySender = new Map(); this.log = [];
  }
  constructor() { this.reset(); this.q = Promise.resolve(); }
  async check(raw0, tx, from) {
    const fee = (tx.maxFeePerGas ?? tx.gasPrice ?? 0n) * (tx.gas ?? 0n);
    return (await balance(from)) >= (tx.value ?? 0n) + fee;
  }
  /** ElysPad's relay: relay.mjs submit(), the parts a client can hit. */
  async relay(r) {
    const tx = parseTransaction(r), from = (await recoverTransactionAddress({ serializedTransaction: r })).toLowerCase(), hash = keccak256(r);
    if (this.held.has(hash)) return hash;
    if (this.busy > 0) { this.busy--; throw rpcErr(-32005, "The Elysium relay is busy. Try again in a minute.", { retryable: true, retryAfterMs: 120 }); }
    if (!this.relayOk) throw rpcErr(-32005, "Elysium relay unavailable right now. Nothing was sent; try again shortly.", { retryable: true, retryAfterMs: 5000 });
    const onChain = await count(from);
    const nextOf = () => { const m = this.bySender.get(from); return m != null && m >= onChain ? m + 1 : onChain; };
    let next = nextOf();
    // relay.mjs (2026-11-08): a burst's nonce N+1 may get here a moment before N; it waits briefly for N (3 s there)
    for (const until = Date.now() + 3_000; tx.nonce > next && Date.now() < until; next = nextOf()) await sleep(25);
    const mine = this.bySender.get(from);
    if (tx.nonce > next) throw rpcErr(-32000, `nonce gap: your wallet numbered this transaction ${tx.nonce}, but Elysium's next for this address is ${next} - it was numbered after transactions that never landed. In MetaMask: Settings → Advanced → Clear activity tab data, then send again.`);
    if (!(await this.check(r, tx, from))) throw rpcErr(-32000, "Not enough HYPE on Elysium for this transaction and its gas.");
    this.bySender.set(from, Math.max(mine ?? -1, tx.nonce));
    return this.hold(r, hash, from, tx.nonce, this.relayMs, "relay");
  }
  /** The public node (boxa's rpc-live through unipad.club's /api/elysium/rpc?direct=1): geth-like pool checks. */
  async direct(r) {
    if (this.directFail > 0) { this.directFail--; throw Object.assign(rpcErr(-32603, "Elysium RPC request failed."), { status: 502 }); }
    const tx = parseTransaction(r), from = (await recoverTransactionAddress({ serializedTransaction: r })).toLowerCase(), hash = keccak256(r);
    if (this.held.has(hash)) throw rpcErr(-32000, "already known");
    if (tx.nonce < (await count(from))) throw rpcErr(-32000, "nonce too low");
    if ([...this.held.values()].some((h) => h.from === from && h.nonce === tx.nonce)) throw rpcErr(-32000, "replacement transaction underpriced");
    if (!(await this.check(r, tx, from))) throw rpcErr(-32000, "insufficient funds for gas * price + value");
    return this.hold(r, hash, from, tx.nonce, this.directMs, "direct");
  }
  hold(r, hash, from, nonce, ms, via) {
    const rec = { raw: r, hash, from, nonce, via, status: "held", at: Date.now() };
    this.held.set(hash, rec); this.log.push(rec);
    setTimeout(() => { this.q = this.q.then(() => this.deliver(rec)); }, ms);
    return hash;
  }
  async deliver(rec) {
    try {
      if ((await count(rec.from)) !== rec.nonce) { rec.status = "dropped"; return; } // Elysium drops it
      await raw("eth_sendRawTransaction", [rec.raw]);
      // anvil answers the send before its automined block is visible (on a fork especially): wait for the receipt, so
      // the next delivery's nonce check doesn't read a stale count and drop a tx Elysium would run (harness artifact)
      for (let i = 0; i < 1_200 && !(await raw("eth_getTransactionReceipt", [rec.hash])); i++) await sleep(25); // up to 30 s under load
      rec.status = "landed";
    } catch (e) { rec.status = "dropped"; rec.error = e.message; }
    finally { this.held.delete(rec.hash); }
  }
  /** The relay's /rpc reads: everything from the chain, except a pending count that adds what the RELAY holds. */
  async read(req) {
    if (req.method === "eth_getTransactionCount" && req.params[1] === "pending") {
      const onChain = await count(req.params[0]), mine = this.bySender.get(String(req.params[0]).toLowerCase());
      return "0x" + Math.max(onChain, mine != null ? mine + 1 : 0).toString(16);
    }
    return raw(req.method, req.params);
  }
  sent(from) { return this.log.filter((r) => r.from === from.toLowerCase()); }
  async idle() { while (this.held.size) await sleep(50); await this.q; }
}
const sim = new Sim();

// Every fetch the app code makes lands here: ElysPad's /rpc and /api/config, and unipad.club's relative
// /api/elysium/rpc?direct=1 and /api/elysium/market/config.
const origFetch = globalThis.fetch;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
async function answer(req, fn) {
  try { return { jsonrpc: "2.0", id: req.id ?? null, result: await fn(req) }; }
  catch (e) { return { jsonrpc: "2.0", id: req.id ?? null, error: e.rpc ?? { code: -32000, message: e.message } }; }
}
globalThis.fetch = async (url, init) => {
  const u = String(url instanceof Request ? url.url : url);
  if (u === RELAY) {
    const body = JSON.parse(init.body);
    if (sim.unreachable && !Array.isArray(body) && body.method === "eth_sendRawTransaction") throw new TypeError("fetch failed");
    const one = (q) => answer(q, (x) => (x.method === "eth_sendRawTransaction" ? sim.relay(x.params[0]) : sim.read(x)));
    return reply(Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body));
  }
  if (u.endsWith("/api/elysium/market/config") || u === "https://elyspad-api.fly.dev/api/config") return reply({ relay: sim.relayOk ? "relayer" : "wallet-posts" });
  if (u.includes("/api/elysium/rpc?direct=1")) {
    const body = JSON.parse(init.body);
    const a = await answer(body, (x) => sim.direct(x.params[0]));
    return reply(a, a.error?.code === -32603 ? 502 : 200);
  }
  return origFetch(url, init);
};

before(async () => {
  if (skip) return;
  const port = await freePort();
  ANVIL = `http://127.0.0.1:${port}`;
  anvil = spawn("anvil", ["--port", String(port), "--chain-id", "99901", "--silent", "--base-fee", "100000000"], { stdio: "ignore" });
  for (let i = 0; i < 300; i++) { try { await raw("eth_chainId"); break; } catch { await sleep(100); } } // up to 30 s on a loaded machine
  await raw("anvil_setCode", [MC3, BIN.MC3]);
  await raw("anvil_setCode", [TOK, BIN.Tok]);
  await raw("anvil_setCode", [HOOK, BIN.Hook]);
  await raw("anvil_setCode", [BOXA, BIN.BoxaTok]);
  await raw("anvil_setBalance", [TOK, numberToHex(1000n * E18)]); // the "pool" pays sells from this
});
// anvil dies with this process, also when the run is interrupted (after() then never runs)
process.on("exit", () => anvil?.kill());
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => { anvil?.kill(); process.exit(130); });
after(() => { anvil?.kill(); globalThis.fetch = origFetch; });

// ── the code under test (EB_* env: point one module at another copy, e.g. the pre-fix file, to compare) ──
const src = (rel, env) => (process.env[env] ? new URL(`file://${process.env[env]}`).href : new URL(`../${rel}`, import.meta.url).href);
const { makeEvmAdapter } = await import(src("lib/client/bundle/evmAdapter.ts", "EB_EVM"));
const { elysiumSpec } = await import("../lib/bundle/specs/elysium.ts");
const { elysiumSendRaw, elysiumSendBatch, resetRelayCheck } = await import(src("lib/elysium/market.ts", "EB_MARKET"));
const claims = await import(src("lib/elysium/bundleClaims.ts", "EB_CLAIMS"));
const rewards = await import(src("lib/elysium/holderRewards.ts", "EB_REWARDS"));
const { ELYSIUM_ENGINE } = await import(src("lib/client/bundle/elysiumEngine.ts", "EB_ENGINE"));

// a 1:1000 test pool; `stale` makes the next N quotes unfillable (the wave-mates-moved-the-curve case)
const R = { plain: false, stale: 0, slowMs: 0 };
async function route(tin, _tout, amountIn) {
  if (R.slowMs) await sleep(R.slowMs); // a real route reads the indexer and simulates first
  const buy = tin.toLowerCase() === NATIVE_E;
  const tx = (min) => ({ to: TOK, value: buy ? amountIn : 0n, data: buy ? encodeFunctionData({ abi: TOK_ABI, functionName: "buy", args: [min] }) : encodeFunctionData({ abi: TOK_ABI, functionName: "sell", args: [amountIn, min] }) });
  if (R.plain) return { ...tx(0n), gas: 150_000n };
  return { spender: TOK, async main() { return tx(R.stale-- > 0 ? 2n ** 200n : 0n); } };
}
/** the adapter's sendRaw: the relay or the direct path, errors shaped as market.ts postRaw shapes them */
const via = { path: "relay" };
async function sendRaw(r) {
  try { return await (via.path === "direct" ? sim.direct(r) : sim.relay(r)); }
  catch (e) { throw Object.assign(new Error(e.rpc?.message ?? e.message), { code: e.rpc?.code, details: e.rpc?.message, data: e.rpc?.data }); }
}
/** The burst's batch sender (production: market.ts elysiumSendBatch): every tx its own answer, through the same sim. */
// the relay takes them all at once (it orders each sender's nonces); the direct path one sender's txs at a time
const sendBatch = (raws) => (via.path === "direct" ? claims.inSenderOrder(raws, sendRaw) : Promise.all(raws.map((r) => sendRaw(r).then((hash) => ({ hash }), (error) => ({ error })))));
// Production Elysium sends in BURSTS (elysiumAdapter.ts sendBatch, 2026-11-08); EB_LEGACY=1 runs the old wave path.
// every adapter a test makes: settleAll() waits for what it still has in flight (fees, approvals sent after a trade
// returned) and then for the sim to deliver it. LOAD-PROOF (2026-11-11, v438 gate): the file used fixed sleeps (300 ms
// after a trade, 200 ms between tests) for that work to reach the sim; under other sessions' suites it had not yet, the
// sim looked idle and "the bundle fee landed" failed.
const made = [];
const adapter = (extra = {}) => { const a = makeEvmAdapter("elysium-mainnet", { spec: elysiumSpec, rpc: RELAY, chainId: 99901, weth: TOK, route, sendRaw, receiptTimeoutMs: 20_000, receiptPollMs: 250, ...(process.env.EB_LEGACY ? { maxParallel: 24 } : { sendBatch }), ...extra }); made.push(a); return a; };
async function settleAll() { await Promise.all(made.map((a) => a.settled?.())); await sim.idle(); }
const FEE = 300;
const buyLegs = (ws, amount) => ws.map((w) => ({ wallet: w, amount }));
const phases = (st) => st.map((s) => s.phase).join(",");
const BUY = encodeFunctionData({ abi: TOK_ABI, functionName: "buy", args: [0n] }).slice(0, 10);
async function fresh() { await settleAll(); made.length = 0; sim.reset(); via.path = "relay"; R.plain = false; R.stale = 0; R.slowMs = 0; } // the last test's background txs land first

test("relay busy (-32005, data.retryable): the same signed bytes go again, no wallet fails", { skip }, async () => {
  await fresh();
  const ad = adapter();
  const ws = await Promise.all(Array.from({ length: 6 }, () => wallet(E18 / 10n)));
  sim.busy = 12; // the next 12 sends are refused for capacity
  const st = await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs(ws, E18 / 100n) });
  assert.equal(phases(st), "done,done,done,done,done,done", JSON.stringify(st));
  await sim.idle();
  for (const w of ws) {
    assert.ok((await tokensOf(w.address)) > 0n);
    const mains = sim.sent(w.address).filter((r) => r.raw && parseTransaction(r.raw).data?.startsWith(BUY));
    assert.equal(mains.length, 1, "one swap per wallet, never re-signed");
  }
  assert.equal(sim.busy, 0);
});

test("direct path answering 502 'Elysium RPC request failed.' is resent, not a failed wallet", { skip }, async () => {
  await fresh(); via.path = "direct";
  const ad = adapter();
  const ws = await Promise.all(Array.from({ length: 3 }, () => wallet(E18 / 10n)));
  sim.directFail = 12; // more refusals than a wallet has quote retries
  const st = await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs(ws, E18 / 100n) });
  assert.equal(phases(st), "done,done,done", JSON.stringify(st));
});

test("stale nonce: a buy's background fee and standing sell approval never share a nonce (direct path)", { skip }, async () => {
  await fresh(); via.path = "direct"; // the relay's pending count can't see txs on the direct path
  const ad = adapter();
  const w = await wallet(E18 / 10n);
  const fee0 = await balance(FEE_WALLET);
  const st = await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs([w], E18 / 100n) });
  assert.equal(st[0].phase, "done", JSON.stringify(st));
  await settleAll();
  const dropped = sim.sent(w.address).filter((r) => r.status !== "landed");
  assert.deepEqual(dropped.map((r) => r.error ?? r.status), [], "every tx the wallet sent landed");
  assert.equal((await balance(FEE_WALLET)) - fee0, (E18 / 100n * BigInt(FEE)) / 10_000n, "the bundle fee landed");
  assert.ok((await allowanceOf(w.address)) > 10n ** 70n, "the standing sell approval landed");
});

test("sweep right after a sell waits for the sell's fee: no reused nonce, no overdrawn transfer", { skip }, async () => {
  await fresh();
  const ad = adapter();
  const owner = await wallet(0n);
  for (const path of ["relay", "direct"]) {
    via.path = path;
    const w = await wallet(E18 / 10n);
    assert.equal((await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs([w], E18 / 100n) }))[0].phase, "done");
    const held = await tokensOf(w.address);
    const s = await ad.trade({ token: TOK, side: "sell", feeBps: FEE, legs: [{ wallet: w, amount: held }] });
    assert.equal(s[0].phase, "done", `${path}: ${JSON.stringify(s)}`);
    const sw = await ad.sweep({ token: TOK, to: owner.address, wallets: [w] }); // pressed at once: the sell's fee is still in flight
    assert.equal(sw[0].phase, "done", `${path}: ${JSON.stringify(sw)}`);
    await settleAll();
    assert.deepEqual(sim.sent(w.address).filter((r) => r.status !== "landed").map((r) => r.error ?? r.status), [], `${path}: every tx landed`);
    assert.ok((await balance(w.address)) < 10n ** 15n, `${path}: the wallet was emptied`);
  }
  // and right after a BUY: its fee and its standing sell approval (gas the sweep's transfer must leave) are in flight
  // (fork, 50 wallets: 12 sweeps overdrew and were dropped before the approval was waited for)
  via.path = "direct"; R.slowMs = 300;
  const ws = await Promise.all(Array.from({ length: 8 }, () => wallet(E18 / 10n)));
  const b = await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs(ws, E18 / 100n) });
  assert.equal(phases(b), Array(8).fill("done").join(","));
  const sw = await ad.sweep({ token: TOK, to: owner.address, wallets: ws });
  assert.equal(phases(sw), Array(8).fill("done").join(","), JSON.stringify(sw.filter((x) => x.phase !== "done")));
  await settleAll();
  for (const w of ws) assert.deepEqual(sim.sent(w.address).filter((r) => r.status !== "landed").map((r) => r.error ?? r.status), [], "every tx landed");
});

test("super instant (owner 2026-11-09): hovering prepares the whole buy (routes, quotes, ONE gas estimate), the click only signs and sends; landed legs carry their exact cost", { skip: skip || !!process.env.EB_LEGACY }, async () => {
  await fresh();
  const reads = {};
  const read0 = sim.read.bind(sim);
  sim.read = (x) => { reads[x.method] = (reads[x.method] ?? 0) + 1; return read0(x); };
  try {
    const ad = adapter();
    const ws = await Promise.all(Array.from({ length: 12 }, () => wallet(E18 / 10n)));
    const amount = E18 / 100n;
    const legs = buyLegs(ws, amount);
    // the desk hovers with every target wallet; the click sends only those with an amount (a 0 leg must not spoil the match)
    // (awaited, not a fixed sleep: under the full suite's load the prepare overran 800 ms, the count read 0 and the
    // click estimated again - the v433 gate's flake. The click still follows the hover at once, inside its freshness.)
    await ad.prepare({ token: TOK, side: "buy", feeBps: FEE, legs: [...legs, { wallet: ws[0], amount: 0n }] });
    const est = reads.eth_estimateGas ?? 0;
    assert.ok(est >= 1 && est <= 3, `the prepare estimated gas ${est} time(s) (largest, middle, smallest), not once per wallet`);
    const t0 = Date.now();
    const b = await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs });
    assert.equal(phases(b), Array(12).fill("done").join(","), JSON.stringify(b.filter((x) => x.phase !== "done")));
    assert.equal(reads.eth_estimateGas ?? 0, est, "the click estimated nothing more");
    const swaps = sim.log.filter((r) => parseTransaction(r.raw).data?.startsWith(BUY));
    assert.equal(new Set(swaps.map((r) => parseTransaction(r.raw).gas)).size, 1, "every swap signed with the one gas limit");
    const firstAccept = Math.min(...swaps.map((r) => r.at)) - t0;
    console.log(`[burst] prepared buy of 12: first swap accepted ${firstAccept} ms after the click`);
    for (const l of b) {
      assert.equal(l.cost.quote, amount, "a buy's cost is what it spent");
      assert.equal(l.cost.fee, (amount * BigInt(FEE)) / 10_000n, "its bundle fee");
      assert.ok(l.cost.gas > 0n, "and the gas its swap burned");
    }
    await settleAll();
    // a sell's proceeds: its balance change plus the gas it burned, exactly what the 1:1000 pool paid
    const held = await Promise.all(ws.map((w) => tokensOf(w.address)));
    const s = await ad.trade({ token: TOK, side: "sell", feeBps: FEE, legs: ws.map((w, i) => ({ wallet: w, amount: held[i] })) });
    assert.equal(phases(s), Array(12).fill("done").join(","), JSON.stringify(s.filter((x) => x.phase !== "done")));
    s.forEach((l, i) => {
      assert.equal(l.cost.quote, held[i] / 1000n, "proceeds = what the pool paid");
      assert.equal(l.cost.fee, (held[i] / 1000n * BigInt(FEE)) / 10_000n);
    });
    await settleAll();
  } finally { sim.read = read0; }
});

test("instant (owner 2026-11-08): 30 wallets' buys and sells each go out as ONE burst - one batch call, all within a moment, no waves", { skip: skip || !!process.env.EB_LEGACY }, async () => {
  await fresh();
  const calls = [];
  const ad = adapter({ sendBatch: (raws) => { calls.push({ at: Date.now(), n: raws.length, hashes: new Set(raws.map((r) => keccak256(r))) }); return sendBatch(raws); } });
  const ws = await Promise.all(Array.from({ length: 30 }, () => wallet(E18 / 10n)));
  const t0 = Date.now();
  const b = await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs(ws, E18 / 100n) });
  assert.equal(phases(b), Array(30).fill("done").join(","), JSON.stringify(b.filter((x) => x.phase !== "done")));
  const swaps = sim.log.filter((r) => parseTransaction(r.raw).data?.startsWith(BUY));
  assert.equal(swaps.length, 30);
  const spread = Math.max(...swaps.map((r) => r.at)) - Math.min(...swaps.map((r) => r.at));
  // all 30 in the FIRST batch call (no waves); a clock bound on the sim's accept times failed under load
  assert.ok(swaps.every((r) => calls[0].hashes.has(r.hash)), "every swap went out in the first burst");
  assert.equal(calls[0].n, 60, "the first burst carried every wallet's swap and its standing sell approval");
  console.log(`[burst] 30 buys: first send ${calls[0].at - t0} ms, all 30 accepted within ${spread} ms, all landed ${Date.now() - t0} ms`);
  await settleAll();
  // sell all right away: the approvals went with the buys, so no approval round - ONE burst of swaps
  const held = await Promise.all(ws.map((w) => tokensOf(w.address)));
  calls.length = 0;
  const s = await ad.trade({ token: TOK, side: "sell", feeBps: FEE, legs: ws.map((w, i) => ({ wallet: w, amount: held[i] })) });
  assert.equal(phases(s), Array(30).fill("done").join(","), JSON.stringify(s.filter((x) => x.phase !== "done")));
  assert.equal(calls[0].n, 30, "the sells went out as one burst, with no approval round first");
  await settleAll();
  assert.deepEqual(sim.log.filter((r) => r.status !== "landed").map((r) => `${r.from} n${r.nonce} ${r.error ?? r.status}`), [], "nothing dropped");
});

test("a wallet without gas for the sell is refused before anything is sent (no stranded approval)", { skip }, async () => {
  await fresh();
  const ad = adapter();
  const w = await wallet(E18 / 10n);
  // tokens, no approval, and HYPE for an approval but not for the swap after it
  await raw("anvil_impersonateAccount", [w.address]);
  await raw("eth_sendTransaction", [{ from: w.address, to: TOK, value: numberToHex(E18 / 100n), data: BUY.padEnd(74, "0") }]);
  await raw("anvil_stopImpersonatingAccount", [w.address]);
  const blk = await raw("eth_getBlockByNumber", ["latest", false]);
  const maxFee = (BigInt(blk.baseFeePerGas) * 12n) / 10n + BigInt(await raw("eth_maxPriorityFeePerGas")); // viem's estimate
  await raw("anvil_setBalance", [w.address, numberToHex(85_000n * maxFee)]); // an 80k-gas approval fits, the swap after it doesn't
  const n0 = sim.sent(w.address).length;
  const st = await ad.trade({ token: TOK, side: "sell", feeBps: FEE, legs: [{ wallet: w, amount: await tokensOf(w.address) }] });
  assert.equal(st[0].phase, "failed");
  assert.match(st[0].note, /gas/i);
  assert.equal(sim.sent(w.address).length, n0, "nothing was signed and sent");
});

test("sell-all a hair over the balance (float / optimistic rounding) sells what the wallet holds", { skip }, async () => {
  await fresh();
  const ad = adapter();
  const w = await wallet(E18 / 10n);
  await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs([w], E18 / 100n) });
  const held = await tokensOf(w.address);
  const st = await ad.trade({ token: TOK, side: "sell", feeBps: FEE, legs: [{ wallet: w, amount: held + held / 1_000_000n + 1n }] });
  assert.equal(st[0].phase, "done", JSON.stringify(st));
  assert.equal(await tokensOf(w.address), 0n);
});

test("partial landing: a buy whose fee transfer reverts still reports the buy as done", { skip }, async () => {
  await fresh(); R.plain = true;
  const ad = adapter();
  const w = await wallet(E18 / 10n);
  // referrer = a contract that refuses HYPE: the fee's Multicall3 call reverts, the swap before it lands
  const st = await ad.trade({ token: TOK, side: "buy", feeBps: FEE, referrer: MC3, legs: buyLegs([w], E18 / 100n) });
  await settleAll();
  assert.ok((await tokensOf(w.address)) > 0n, "the swap landed");
  assert.equal(st[0].phase, "done", `the wallet bought, so it must not read as failed (a retry would buy twice): ${JSON.stringify(st)}`);
});

test("slow inclusion: a swap not included before the wait ends is never sent again", { skip }, async () => {
  await fresh();
  const ad = adapter({ receiptTimeoutMs: 1_000 });
  sim.relayMs = 2_600; // inclusion slower than the wait
  const w = await wallet(E18 / 10n);
  const st = await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs([w], E18 / 100n) });
  await settleAll();
  const mains = sim.sent(w.address).filter((r) => parseTransaction(r.raw).data?.startsWith(BUY));
  assert.equal(mains.length, 1, `one swap sent, got ${mains.length} (${mains.map((m) => m.status)})`);
  assert.equal(await tokensOf(w.address), (E18 / 100n - (E18 / 100n * BigInt(FEE)) / 10_000n) * 1000n, "bought exactly once");
  assert.equal(st[0].phase, "failed");
  assert.match(st[0].note ?? "", /may still land|refresh/i, "says it may still land instead of inviting a second buy");
});

test("stale quote: a swap that reverts on a moved curve is re-quoted (the retry that IS safe)", { skip }, async () => {
  await fresh(); R.stale = 1;
  const ad = adapter();
  const w = await wallet(E18 / 10n);
  const st = await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs([w], E18 / 100n) });
  assert.equal(st[0].phase, "done", JSON.stringify(st));
});

test("mixed paths: a send numbered after txs still on the direct path waits out the relay's nonce gap; nothing is dropped", { skip }, async () => {
  await fresh(); via.path = "direct";
  sim.directMs = 2_500; // the buy's fee + approval are still on the direct path when the sell goes out
  const ad = adapter();
  const w = await wallet(E18 / 10n);
  const fee0 = await balance(FEE_WALLET);
  assert.equal((await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs([w], E18 / 100n) }))[0].phase, "done");
  via.path = "relay"; // the relayer is paid again while the buy's fee + approval are still on the direct path
  const held = await tokensOf(w.address);
  const s = await ad.trade({ token: TOK, side: "sell", feeBps: FEE, legs: [{ wallet: w, amount: held / 2n }] });
  assert.equal(s[0].phase, "done", JSON.stringify(s));
  await settleAll();
  assert.deepEqual(sim.sent(w.address).filter((r) => r.status !== "landed").map((r) => `${r.via} n${r.nonce} ${r.error ?? r.status}`), [], "no tx dropped");
  const buyFee = (E18 / 100n * BigInt(FEE)) / 10_000n;
  assert.ok((await balance(FEE_WALLET)) - fee0 > buyFee, "both the buy's and the sell's fee arrived");
});

test("resume fund from the hub: a busy relay is retried, every empty wallet is paid", { skip }, async () => {
  await fresh();
  const hub = await wallet(E18);
  const ws = await Promise.all(Array.from({ length: 4 }, () => wallet(0n)));
  sim.busy = 2;
  const r = await ELYSIUM_ENGINE.resumeFromHub({ ...hub, amount: 0n }, ws.map((w) => ({ address: w.address, balance: 0n })));
  assert.equal(r.ok, 4, JSON.stringify(r.states));
  for (const w of ws) assert.equal(await balance(w.address), r.each);
});

test("creator fees + Boxa holder rewards: claimed through a busy relay, a wallet without gas fails alone in words", { skip }, async () => {
  await fresh();
  const ws = await Promise.all(Array.from({ length: 5 }, () => wallet(E18 / 100n)));
  const broke = await wallet(0n);
  for (const w of [...ws, broke]) {
    await raw("anvil_impersonateAccount", [FEE_WALLET]);
    await raw("anvil_setBalance", [FEE_WALLET, numberToHex(10n * E18)]);
    await raw("eth_sendTransaction", [{ from: FEE_WALLET, to: HOOK, value: numberToHex(E18 / 1000n), data: encodeFunctionData({ abi: HOOK_ABI, functionName: "credit", args: [w.address] }) }]);
  }
  const send = (r) => elysiumSendRaw(RELAY, r);
  const owed = await claims.readOwed(RELAY, HOOK, TOK, [...ws, broke]);
  assert.ok(owed.every((o) => o.hype === E18 / 1000n));
  sim.busy = 4;
  const half = owed.slice(0, 3).concat(owed.slice(5));
  const r1 = await claims.claimMany(RELAY, half, HOOK, TOK, 24, send);
  assert.deepEqual(r1.ok.length, 3, String(r1.failed.map((f) => f.error?.message)));
  assert.equal(r1.failed.length, 1);
  assert.equal(getAddress(r1.failed[0].address), getAddress(broke.address));
  assert.match(String(r1.failed[0].error?.message), /gas/i);
  // the rest as Boxa holder rewards (token.rewardsOf + hook.claimRewards)
  const hr = await rewards.holderRewardsOf(RELAY, "0x000000000000000000000000000000000000dEaD", BOXA);
  assert.equal(hr?.kind, "boxa");
  const rows = (await rewards.readHolderOwed(RELAY, hr, ws.slice(3))).filter((x) => x.amount > 0n);
  assert.equal(rows.length, 2);
  sim.busy = 2;
  const r2 = await rewards.claimHolderMany(RELAY, hr, rows, 24, send);
  assert.equal(r2.ok.length, 2, String(r2.failed.map((f) => f.error?.message)));
  for (const w of ws) assert.equal(BigInt(await call(HOOK, encodeFunctionData({ abi: parseAbi(["function owed(address) view returns (uint256)"]), functionName: "owed", args: [w.address] }))), 0n);
});

test("relayer dry mid-session, then back: buys on the direct path, a sweep pressed as it returns; nothing dropped", { skip, timeout: 120_000 }, async () => {
  await fresh(); sim.relayOk = false; sim.directMs = 1_500; R.slowMs = 200;
  const ad = adapter({ sendRaw: (r) => elysiumSendRaw(RELAY, r), ...(process.env.EB_LEGACY ? {} : { sendBatch: (rs) => elysiumSendBatch(RELAY, rs) }) }); // the real path switch (market.ts)
  const owner = await wallet(0n);
  const ws = await Promise.all(Array.from({ length: 12 }, () => wallet(E18 / 10n)));
  const t0 = Date.now();
  const b = await ad.trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs(ws, E18 / 100n) });
  // market.ts keeps the direct path 10 s after the relay refused: the sweep's sends straddle the switch back
  await sleep(Math.max(0, 8_800 - (Date.now() - t0)));
  assert.equal(phases(b), Array(12).fill("done").join(","), JSON.stringify(b.filter((x) => x.phase !== "done")));
  sim.relayOk = true;
  const sw = await ad.sweep({ token: TOK, to: owner.address, wallets: ws });
  await settleAll();
  const bad = sim.log.filter((r) => r.status !== "landed");
  for (const r of bad) console.log("not landed", r.via, r.from, r.nonce, r.status, r.error ?? "", JSON.stringify(sim.sent(r.from).map((x) => [x.via, x.nonce, x.status, x.at % 100000])));
  assert.equal(phases(sw), Array(12).fill("done").join(","), JSON.stringify(sw.filter((x) => x.phase !== "done")));
  assert.equal(bad.length, 0);
});

// LAST: these flip market.ts's module-level relay state to the direct path for 10 s
test("relayer can't pay (-32005 'relay unavailable'): elysiumSendRaw delivers on the direct path", { skip }, async () => {
  await fresh(); sim.relayOk = false;
  const w = await wallet(E18 / 100n);
  const acct = privateKeyToAccount(w.secret);
  const signed = await acct.signTransaction({ chainId: 99901, type: "eip1559", to: acct.address, value: 1n, gas: 21_000n, nonce: 0, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  assert.equal(await elysiumSendRaw(RELAY, signed), keccak256(signed));
  assert.equal(sim.sent(w.address)[0]?.via, "direct");
});

test("relay unreachable (fetch fails) while its config still says 'relayer': delivered on the direct path", { skip, timeout: 30_000 }, async () => {
  resetRelayCheck(); // market.ts keeps the relay check 10 s: start this case from the relay path (it slept 10.3 s)
  await fresh(); sim.unreachable = true;
  try {
    const w = await wallet(E18 / 100n);
    const acct = privateKeyToAccount(w.secret);
    const signed = await acct.signTransaction({ chainId: 99901, type: "eip1559", to: acct.address, value: 1n, gas: 21_000n, nonce: 0, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
    assert.equal(await elysiumSendRaw(RELAY, signed), keccak256(signed));
    assert.equal(sim.sent(w.address)[0]?.via, "direct");
  } finally { sim.unreachable = false; }
});

test("nothing shows as traded until it LANDED (owner 2026-11-08: chart and trade list showed buys/sells that never happened)", { skip }, async () => {
  // what reaches the chart and the tape: the page's optimistic-trade events
  const realWindow = globalThis.window;
  const ev = new EventTarget();
  globalThis.window = ev;
  const shown = [];
  ev.addEventListener("unipad:trades-optimistic", (e) => shown.push(...e.detail.trades.map((t) => ({ ...t, at: Date.now() }))));
  const priceOf = async () => ({ price: 0.001, decimals: 18 }); // the test pool: 1 HYPE = 1,000 tokens
  const states = [];
  const onLeg = (s) => states.push(...s.map((x) => ({ ...x })));
  try {
    // 1) a swap that reverts on every re-quote: failed, NEVER on the chart, never a balance change on the row
    await fresh(); R.stale = 10;
    const w1 = await wallet(E18 / 10n);
    const a = await adapter({ priceOf }).trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs([w1], E18 / 100n), onLeg });
    assert.equal(a[0].phase, "failed");
    assert.equal(shown.length, 0, "a reverted swap never reached the chart or the tape");
    assert.ok(states.every((x) => !x.delta), "no wallet row ever showed its balance change");
    // 2) a swap not seen landing within the wait: failed ("may still land"), never shown as traded
    await fresh(); states.length = 0;
    sim.relayMs = 2_600;
    const w2 = await wallet(E18 / 10n);
    const b = await adapter({ priceOf, receiptTimeoutMs: 1_000 }).trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs([w2], E18 / 100n), onLeg });
    assert.equal(b[0].phase, "failed");
    assert.equal(shown.length, 0, "an unlanded swap never reached the chart or the tape");
    assert.ok(states.every((x) => !x.delta));
    await settleAll();
    // 3) swaps that land: one row each, posted only after its receipt (its hash is the landed one), with its balance change
    await fresh(); states.length = 0;
    const ws = await Promise.all(Array.from({ length: 3 }, () => wallet(E18 / 10n)));
    const t0 = Date.now();
    const c = await adapter({ priceOf }).trade({ token: TOK, side: "buy", feeBps: FEE, legs: buyLegs(ws, E18 / 100n), onLeg });
    assert.equal(phases(c), "done,done,done", c.map((x) => `${x.phase} ${x.note ?? ""}`).join(" | "));
    assert.equal(shown.length, 3, "one row per landed swap");
    for (const s of shown) {
      const d = c.find((x) => x.hash?.toLowerCase() === s.txHash.toLowerCase());
      assert.ok(d, "the row is the landed swap's");
      const landedAt = sim.log.find((r) => r.hash.toLowerCase() === s.txHash.toLowerCase());
      assert.ok(landedAt && s.at >= landedAt.at, "posted after the tx was taken in, not before");
    }
    assert.ok(states.filter((x) => x.phase === "sent").every((x) => !x.delta), "a sent (not landed) row never carried a balance change");
    assert.ok(c.every((x) => x.delta && x.delta.tokens > 0n), "a landed buy carries its tokens");
    assert.ok(Date.now() - t0 >= 0);
  } finally { if (realWindow === undefined) delete globalThis.window; else globalThis.window = realWindow; }
});

test("floors priced for their place in the block: impactScale is the exact marginal share on a constant-product pool", async () => {
  const { impactScale } = await import("../lib/client/bundle/elysiumAdapter.ts");
  const token = "0x" + "77".repeat(20), HYPE0 = "0x0000000000000000000000000000000000000000";
  const B = 100n * E18, T = 1_000_000n * E18; // 100 HYPE x 1M tokens
  const t = { address: token, decimals: 18, pool: { v: "v2", t0: HYPE0, t1: token, r0: String(B), r1: String(T), fee: 0, hooks: HYPE0 } };
  const x = 2n * E18; // each wallet buys 2 HYPE
  assert.equal(impactScale(t, true, x, 0n), 1, "nothing ahead: its output alone");
  // the k-th wallet's share: (CP(ahead + x) - CP(ahead)) / CP(x) with CP(v) = T v / (B + v)
  const cp = (v) => Number(T) * v / (Number(B) + v);
  let prev = 1;
  for (const k of [1, 5, 10, 20]) {
    const ahead = BigInt(k) * x, s = impactScale(t, true, x, ahead);
    const exact = (cp(Number(ahead + x)) - cp(Number(ahead))) / cp(Number(x));
    assert.ok(Math.abs(s - exact) < 0.02, `k=${k}: ${s} vs exact ${exact}`); // the router fee shifts it a hair
    assert.ok(s < prev, "less the further back it is");
    prev = s;
  }
  // the old flooring: wallet 21 of a 2-HYPE-each bundle on this pool gets about HALF its output alone, so a floor at its
  // output alone (less 5% slippage) reverted it
  assert.ok(impactScale(t, true, x, 20n * x) < 0.75);
});

test("Collect lands together: every wallet's claim goes out in ONE burst; a wallet without gas fails alone, in words", { skip }, async () => {
  await fresh();
  const ws = await Promise.all(Array.from({ length: 6 }, () => wallet(E18 / 100n)));
  const broke = await wallet(0n);
  for (const w of [...ws, broke]) {
    await raw("anvil_impersonateAccount", [FEE_WALLET]);
    await raw("anvil_setBalance", [FEE_WALLET, numberToHex(10n * E18)]);
    await raw("eth_sendTransaction", [{ from: FEE_WALLET, to: HOOK, value: numberToHex(E18 / 1000n), data: encodeFunctionData({ abi: HOOK_ABI, functionName: "credit", args: [w.address] }) }]);
  }
  const send = (r) => elysiumSendRaw(RELAY, r);
  const calls = [];
  const sentIn = [];
  const batch = (raws) => { calls.push(raws.length); sentIn.push(new Set(raws.map((r) => keccak256(r)))); return sendBatch(raws); };
  const owed = await claims.readOwed(RELAY, HOOK, TOK, [...ws, broke]);
  const r = await claims.claimMany(RELAY, owed, HOOK, TOK, 24, send, batch);
  assert.equal(r.ok.length, 6, String(r.failed.map((f) => f.error?.message)));
  assert.equal(r.failed.length, 1);
  assert.equal(getAddress(r.failed[0].address), getAddress(broke.address));
  assert.match(String(r.failed[0].error?.message), /gas/i);
  assert.deepEqual(calls, [6], "the six claims went out as one batch");
  const claimsSent = sim.log.filter((x) => ws.some((w) => w.address.toLowerCase() === x.from));
  assert.ok(claimsSent.length === 6 && claimsSent.every((x) => sentIn[0].has(x.hash)), "accepted together: all six in the one burst");
});
