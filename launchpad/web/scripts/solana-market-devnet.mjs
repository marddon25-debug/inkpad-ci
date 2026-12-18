// LIVE devnet run of the Solana copy's market (contracts/solana/uni_oracle_market, oracle-market spec v1, program
// MARKET_PROGRAM.testnet) on the REAL copy minted by the live Hyperlane round trip (mint FamU1LRE…,
// scripts/multichain-solana-devnet.mjs). Opens the market, funds the treasury inventory with copies + SOL, pushes a home
// price as the pusher, then buys and sells (exact in and exact out) as a user and checks every fill against
// lib/multichain/solanaMarket.ts's pricing (the same numbers the web shows) and the program's own read-only quote.
// PUSHES=keeper leaves the pushing to the keeper session's driver (real home reserves) and only trades + checks.
// Keys: contracts/solana/.devnet/hyperlane/deployer.json (upgrade authority + user, holds the copies) and
// contracts/solana/.devnet/oracle_market/{owner,pusher,guardian,keeper,treasury}.json.
// State: contracts/crosschain/solana-market-devnet.json (v2's: -v2.json, v1's: -v1.json)
//   node --experimental-strip-types scripts/solana-market-devnet.mjs
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const K = await import("../lib/multichain/solanaMarket.ts");
const S = await import("../lib/multichain/solana.ts");
const { solRpc, compileTx, sendAndConfirm } = await import("../lib/sol/padSol.ts");
const { resilientRpc } = await import("../lib/client/multichainSolana.ts");
const kit = await import("@solana/kit");

const root = new URL("../../", import.meta.url);
const dir = (p) => new URL(`contracts/solana/.devnet/${p}`, root);
const load = async (p) => {
  const pair = await kit.createKeyPairFromBytes(Uint8Array.from(JSON.parse(readFileSync(dir(p), "utf8"))));
  return { pair, address: await kit.getAddressFromPublicKey(pair.publicKey) };
};
const stateFile = new URL("contracts/crosschain/solana-market-devnet.json", root); // v3 (spec v1)
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, `${JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const rpc = resilientRpc(solRpc(process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com"));
const user = await load("hyperlane/deployer.json"); // also the program's upgrade authority
const [owner, pusher, guardian, keeper, treasury] = await Promise.all(["owner", "pusher", "guardian", "keeper", "treasury"].map((n) => load(`oracle_market/${n}.json`)));
const keeperPushes = process.env.PUSHES === "keeper";
const program = K.MARKET_PROGRAM.testnet;
const mint = kit.address(JSON.parse(readFileSync(new URL("contracts/crosschain/hub-testnet-solana.json", root), "utf8")).mint);
const k = await K.marketKeys(program, mint);
const programData = (await kit.getProgramDerivedAddress({ programAddress: S.LOADER_V3, seeds: [S.keyBytes(program)] }))[0];

async function send(payer, ixs, extra = []) {
  const life = await rpc.getLatestBlockhash();
  const tx = await kit.partiallySignTransaction([payer.pair, ...extra.map((x) => x.pair)], compileTx(payer.address, ixs, life));
  return (await sendAndConfirm(rpc, tx, life, program)).signature;
}
const read = async () => K.decodeMarket((await rpc.getAccount(k.market)).data);
const tokens = async (owner_) => { const a = await rpc.getAccount(await K.ataOf(owner_, mint)); return a ? new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true) : 0n; };
const slot = async () => BigInt(await rpc.call("getSlot", [{ commitment: "confirmed" }]));
// wrapped SOL: the market settles in wSOL token accounts (what makes it routable by aggregators)
async function wrap(who, lamports) {
  const ata = await K.wsolAtaOf(who.address);
  const ix = [
    { programAddress: S.ATA_PROGRAM, accounts: [
      { address: who.address, role: kit.AccountRole.WRITABLE_SIGNER }, { address: ata, role: kit.AccountRole.WRITABLE }, { address: who.address, role: kit.AccountRole.READONLY },
      { address: K.WSOL, role: kit.AccountRole.READONLY }, { address: S.SYSTEM, role: kit.AccountRole.READONLY }, { address: K.SPL_TOKEN, role: kit.AccountRole.READONLY }], data: Uint8Array.of(1) },
    S.systemIx.transfer(who.address, ata, lamports),
    { programAddress: K.SPL_TOKEN, accounts: [{ address: ata, role: kit.AccountRole.WRITABLE }], data: Uint8Array.of(17) },
  ];
  return send(who, ix);
}
const wsol = async (owner_) => { const a = await rpc.getAccount(await K.wsolAtaOf(owner_)); return a ? new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true) : 0n; };

// 1. roles get a little SOL; the treasury enough for its SOL inventory
for (const [who, lamports] of [[pusher, 50_000_000n], [keeper, 20_000_000n], [treasury, 600_000_000n], [owner, 10_000_000n], [guardian, 10_000_000n]]) {
  if ((await rpc.getBalance(who.address)) < lamports / 2n) await send(user, [S.systemIx.transfer(user.address, who.address, lamports)]);
}
// 2. the market (only the upgrade authority may open it)
if (!(await rpc.getAccount(k.market))) {
  const C = 10n ** 9n;
  const limits = { maxFillTokens: 2n * C, maxFillQuote: 5_000_000n, minFillQuote: 100_000n, windowTokensOut: 4n * C, windowQuoteOut: 200_000_000n, windowSlots: 150n, maxAgeSlots: 75n, maxImpactBps: 300, minFeeBps: 30 };
  st.initTx = await send(user, [K.marketIx.init(k, user.address, programData, owner.address, { pusher: pusher.address, keeper: keeper.address, guardian: guardian.address, treasury: treasury.address }, limits)]);
  log("market opened", k.market, st.initTx);
}
Object.assign(st, { program, market: k.market, vault: k.vault, mint, roles: { owner: owner.address, pusher: pusher.address, guardian: guardian.address, keeper: keeper.address, treasury: treasury.address } });
save();
// 3. treasury inventory: every copy the treasury holds (v2's retired inventory came back to it) + 0.5 SOL
if ((await tokens(k.market)) === 0n) {
  const amt = await tokens(treasury.address);
  if (amt === 0n) throw new Error("the treasury holds no copies to deposit");
  if ((await wsol(treasury.address)) < 500_000_000n) await wrap(treasury, 500_000_000n - (await wsol(treasury.address)));
  if ((await wsol(user.address)) < 5_000_000n) await wrap(user, 5_000_000n);
  st.depositTx = await send(treasury, [await K.marketIx.deposit(k, treasury.address, amt, 500_000_000n)]);
  log(`treasury deposited ${amt} copy units + 0.5 SOL`, st.depositTx);
  save();
}

// 4. a push (stand-in home price: 1,000 copies vs 1 SOL, 1.8% fee), then fills checked against the web's pricing and
// the program's own quote. With PUSHES=keeper the keeper's driver pushes the real home reserves and acknowledges fills.
// The public RPC is load-balanced: a read right after a write can come from a node that has not seen it yet, so
// every read that follows a write waits for that write to show.
const readAtLeast = async (seq, fills = 0n) => {
  for (let i = 0; i < 60; i++) {
    const m = await read();
    if (m.seq >= seq && m.fills >= fills) return m;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("the RPC never showed the last write");
};
let lastSeq = 0n;
/** A fresh price: our own push, or (PUSHES=keeper) the keeper's next push with every fill acknowledged. */
const fresh = async () => {
  const m0 = await readAtLeast(lastSeq);
  if (keeperPushes) {
    for (let i = 0; i < 120; i++) {
      const m = await read();
      if (m.seq > m0.seq && m.mirrored === m.fills) { lastSeq = m.seq; return m; }
      await new Promise((r) => setTimeout(r, 1_000));
    }
    throw new Error("no keeper push acknowledging every fill within 2 minutes");
  }
  lastSeq = m0.seq + 1n;
  await send(pusher, [K.marketIx.push(k, pusher.address, { tokenReserve: 1_000n * 10n ** 9n, quoteReserve: 1_000_000_000n, mirrored: m0.fills, feeBps: 180 })]);
  return readAtLeast(lastSeq);
};
const programQuote = async (isBuy, amount) => {
  const r = await rpc.simulate(compileTx(user.address, [K.marketIx.quoteExactIn(k, isBuy, amount)], await rpc.getLatestBlockhash()));
  if (r.err || !r.returnData) throw new Error(`the program's quote refused: ${JSON.stringify(r.err)} ${r.logs.slice(-3).join(" | ")}`);
  return new DataView(r.returnData.buffer, r.returnData.byteOffset).getBigUint64(0, true);
};
st.fills = st.fills ?? [];
/** kind: buyExactIn / buyExactOut / sellExactIn / sellExactOut; amount = the exact side. */
async function trade(kind, amount) {
  const m = await fresh();
  const s = await slot();
  const isBuy = kind.startsWith("buy");
  const inv = isBuy ? await tokens(k.market) : await wsol(k.market);
  const q = K.quoteFill(m, kind, amount, s, inv);
  if (q.error) throw new Error(`web quote refused: ${q.error}`);
  const pq = kind.endsWith("ExactIn") ? await programQuote(isBuy, amount) : null;
  if (pq != null && pq !== q.amountOut) throw new Error(`the program quotes ${pq}, the web ${q.amountOut}`);
  const t0 = Date.now();
  const copies0 = await tokens(user.address), sol0 = await wsol(user.address);
  const sig = await send(user, [await K.marketIx[kind](k, user.address, amount, kind.endsWith("ExactIn") ? q.amountOut : q.amountIn)]);
  const ms = Date.now() - t0;
  const after = await readAtLeast(lastSeq, m.fills + 1n);
  const dCopies = (await tokens(user.address)) - copies0, dSol = (await wsol(user.address)) - sol0;
  const f = after.ring.at(-1);
  log(`${kind} ${amount}: web quoted in ${q.amountIn} out ${q.amountOut}; copies ${dCopies}, wSOL ${dSol} (${ms} ms), fill #${f.id}`);
  const ok = isBuy ? dCopies === q.amountOut && -dSol === q.amountIn && f.tokens === q.amountOut : -dCopies === q.amountIn && dSol === q.amountOut && f.tokens === q.amountIn;
  if (!ok) throw new Error("the program and the web disagree");
  st.fills.push({ kind, amount, amountIn: q.amountIn, amountOut: q.amountOut, programQuote: pq, id: f.id, sig, ms });
  save();
}
const plan = [
  ["buyExactIn", 500_000n], // 0.0005 SOL
  ["buyExactIn", 500_000n], // the same again (priced after the first if the push has not acknowledged it)
  ["sellExactIn", 10n ** 9n], // 1 copy
  ["buyExactOut", 2n * 10n ** 8n], // exactly 0.2 copies
  ["sellExactOut", 200_000n], // exactly 0.0002 SOL
];
for (const [kind, amount] of plan.slice(st.fills.length)) await trade(kind, amount);

// 5. refusals on the live cluster: a stale price, and the guardian's pause
const m = await read();
const wait = Number(m.limits.maxAgeSlots) + 4;
log(`waiting ${wait} slots for the price to go stale…`);
const s0 = await slot();
while ((await slot()) < s0 + BigInt(wait)) await new Promise((r) => setTimeout(r, 1_000));
const life = await rpc.getLatestBlockhash();
const stale = await rpc.simulate(compileTx(user.address, [await K.marketIx.buy(k, user.address, 1_000_000n, 0n)], life));
st.staleRefusal = JSON.stringify(stale.err);
await send(guardian, [K.marketIx.setPaused(k, guardian.address, true)]);
if (!keeperPushes) await fresh();
const paused = await rpc.simulate(compileTx(user.address, [await K.marketIx.buy(k, user.address, 1_000_000n, 0n)], await rpc.getLatestBlockhash()));
st.pausedRefusal = JSON.stringify(paused.err);
await send(owner, [K.marketIx.setPaused(k, owner.address, false)]);
const end = await read();
st.final = { fills: String(end.fills), mirrored: String(end.mirrored), vaultTokens: String(await tokens(k.market)), quoteVaultLamports: String(await wsol(k.market)) };
save();
log("stale:", st.staleRefusal, "paused:", st.pausedRefusal, "final", st.final);

// 6. the web's own trade path (lib/client/multichainSolana.ts tradeOnMarket): native SOL wrapped, bought, wSOL account
// closed, in ONE transaction; then a sell paid out as native SOL the same way
const M = await import("../lib/client/multichainSolana.ts");
{
  const signer = { address: user.address, sign: (txs) => Promise.all(txs.map((tx) => kit.partiallySignTransaction([user.pair], tx))) };
  st.webTrades = st.webTrades ?? [];
  for (const [side, amount] of [["buy", 300_000n], ["sell", 3n * 10n ** 8n]].slice(st.webTrades.length)) {
    await fresh();
    const v = await M.readMarket(rpc, program, mint);
    const q = side === "buy" ? K.quoteBuy(v.state, amount, v.slot, v.vaultTokens) : K.quoteSell(v.state, amount, v.slot, v.vaultLamports);
    if (q.error) throw new Error(`web quote refused: ${q.error}`);
    const minOut = (q.out * 99n) / 100n; // 1% slippage, as the card uses
    const solBefore = await rpc.getBalance(user.address), copiesBefore = await tokens(user.address);
    const t0 = Date.now();
    const sig = await M.tradeOnMarket({ rpc, keys: v.keys, signer, side, amount, minOut });
    const ms = Date.now() - t0;
    const solDelta = (await rpc.getBalance(user.address)) - solBefore, copiesDelta = (await tokens(user.address)) - copiesBefore;
    log(`web ${side} ${amount}: quoted ${q.out}; copies ${copiesDelta}, SOL ${solDelta} (incl. fee + wSOL account rent round trip), ${ms} ms`);
    if (side === "buy" && copiesDelta !== q.out) throw new Error("buy paid out other than quoted");
    if (side === "sell" && solDelta !== q.out - 5_000n) throw new Error("sell paid out other than quoted (the wSOL account is opened and closed in the same transaction, so only the fee differs)");
    if (await rpc.getAccount(await K.wsolAtaOf(user.address))) throw new Error("the wSOL account was left open");
    st.webTrades.push({ side, amount, quoted: q.out, sig, ms });
    save();
  }
}
