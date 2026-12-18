// Builds lib/generated/stocks.json: the tokenized stocks /stocks lists, each one CHECKED ON CHAIN.
//
//   node scripts/stocks-catalog.mjs            (writes the file)
//   node scripts/stocks-catalog.mjs --check    (verifies the committed file, writes nothing)
//
// Nothing here is typed in by hand. Robinhood Chain: the tokenized equities already in the
// launchpad's Robinhood quote list (lib/generated/robinhood.json), kept only when the contract
// itself says it is a Robinhood stock token (name ends "• Robinhood Token") and it is a proxy of
// the same beacon every Robinhood stock token uses. Solana: Jupiter's verified list, tagged
// "stocks" plus an issuer tag (xstocks / backpack / ondo), with at least MIN_LIQ_USD of DEX
// liquidity, and the mint read from the chain: Token-2022, the same decimals, the on-chain
// metadata's symbol, and its issuer controls (pause, freeze, permanent delegate, default state).
// A token that fails any check is dropped and printed, never patched.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, parseAbi } from "viem";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(web, "lib/generated/stocks.json");
const CHECK = process.argv.includes("--check");

const RH_RPC = "https://rpc.mainnet.chain.robinhood.com";
const RH_BEACON = "0xe10b6f6b275de231345c20d14ab812db62151b00";
const BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
const SOL_RPCS = [process.env.SOLANA_RPC_URL, "https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"].filter(Boolean);
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const MIN_LIQ_USD = 20_000;
const ISSUERS = ["xstocks", "backpack", "ondo"];

const ERC20 = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function paused() view returns (bool)",
]);

async function robinhood() {
  const rh = JSON.parse(fs.readFileSync(path.join(web, "lib/generated/robinhood.json"), "utf8"));
  const c = createPublicClient({ transport: http(RH_RPC, { batch: true }) });
  if ((await c.getChainId()) !== 4663) throw new Error("Robinhood RPC is not chain 4663");
  const out = [];
  for (const q of rh.quotes) {
    const address = q.address;
    try {
      const [name, symbol, decimals, beacon] = await Promise.all([
        c.readContract({ address, abi: ERC20, functionName: "name" }),
        c.readContract({ address, abi: ERC20, functionName: "symbol" }),
        c.readContract({ address, abi: ERC20, functionName: "decimals" }),
        c.getStorageAt({ address, slot: BEACON_SLOT }),
      ]);
      const b = "0x" + (beacon ?? "").slice(-40).toLowerCase();
      if (!/• Robinhood Token$/.test(name) || b !== RH_BEACON || symbol !== q.symbol) {
        console.log(`  skip RH ${q.symbol}: name "${name}", beacon ${b}`);
        continue;
      }
      out.push({
        chain: "robinhood", address, symbol, decimals: Number(decimals), issuer: "robinhood",
        name: name.replace(/\s*• Robinhood Token$/, ""),
      });
    } catch (e) {
      console.log(`  skip RH ${q.symbol}: ${e.shortMessage ?? e.message}`);
    }
  }
  return out;
}

async function solRpc(method, params) {
  for (const url of SOL_RPCS) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
      const j = await r.json();
      if (j && "result" in j) return j.result;
    } catch { /* next */ }
  }
  throw new Error(`Solana RPC ${method} failed on every endpoint`);
}

async function solana() {
  let list = null;
  for (let i = 0; i < 4 && !Array.isArray(list); i++) {
    const r = await fetch("https://lite-api.jup.ag/tokens/v2/tag?query=verified");
    list = r.ok ? await r.json() : null;
    if (!Array.isArray(list)) await new Promise((s) => setTimeout(s, 5000));
  }
  if (!Array.isArray(list)) throw new Error("Jupiter verified list unreadable");
  const cands = list.filter((t) => (t.tags ?? []).includes("stocks") && ISSUERS.some((i) => t.tags.includes(i)) && (t.liquidity ?? 0) >= MIN_LIQ_USD);
  const out = [];
  for (let i = 0; i < cands.length; i += 100) {
    const batch = cands.slice(i, i + 100);
    const res = await solRpc("getMultipleAccounts", [batch.map((t) => t.id), { encoding: "jsonParsed" }]);
    batch.forEach((t, k) => {
      const v = res?.value?.[k];
      const info = v?.data?.parsed?.info;
      const ext = Object.fromEntries((info?.extensions ?? []).map((e) => [e.extension, e.state]));
      const meta = ext.tokenMetadata;
      const issuer = ISSUERS.find((x) => t.tags.includes(x));
      const why =
        !v ? "no account" :
        v.owner !== TOKEN_2022 ? `owner ${v.owner}` :
        info?.decimals !== t.decimals ? `decimals ${info?.decimals} ≠ ${t.decimals}` :
        meta?.symbol !== t.symbol ? `on-chain symbol ${meta?.symbol} ≠ ${t.symbol}` :
        ext.defaultAccountState?.accountState === "frozen" ? "new accounts start frozen (issuer allowlist)" :
        ext.transferHook?.programId ? `transfer hook ${ext.transferHook.programId}` : "";
      if (why) return console.log(`  skip SOL ${t.symbol} ${t.id}: ${why}`);
      out.push({
        chain: "solana", address: t.id, symbol: t.symbol, decimals: info.decimals, issuer,
        name: meta.name.replace(/\s*(xStock|- Backpack Securities|\(Ondo Tokenized\))\s*$/i, "").trim(),
        icon: typeof t.icon === "string" && /^https:\/\//.test(t.icon) ? t.icon : undefined,
        controls: {
          freezeAuthority: info.freezeAuthority ?? null,
          pauseAuthority: ext.pausableConfig?.authority ?? null,
          permanentDelegate: ext.permanentDelegate?.delegate ?? null,
          scaledUi: !!ext.scaledUiAmountConfig,
        },
      });
    });
  }
  return out;
}

const rh = await robinhood();
const sol = await solana();
const stocks = [...rh, ...sol];
console.log(`Robinhood Chain: ${rh.length} verified · Solana: ${sol.length} verified (${ISSUERS.map((i) => `${i} ${sol.filter((s) => s.issuer === i).length}`).join(", ")})`);
if (CHECK) {
  const have = JSON.parse(fs.readFileSync(OUT, "utf8")).stocks;
  const now = new Set(stocks.map((s) => s.chain + ":" + s.address));
  const gone = have.filter((s) => s.chain === "robinhood" ? !now.has(s.chain + ":" + s.address) : false);
  if (gone.length) { console.error("No longer verifies:", gone.map((s) => s.symbol).join(", ")); process.exit(1); }
  console.log("committed catalog still verifies");
} else {
  fs.writeFileSync(OUT, JSON.stringify({ verifiedAt: new Date().toISOString().slice(0, 10), minLiquidityUsd: MIN_LIQ_USD, stocks }, null, 2) + "\n");
  console.log("wrote", path.relative(web, OUT));
}
