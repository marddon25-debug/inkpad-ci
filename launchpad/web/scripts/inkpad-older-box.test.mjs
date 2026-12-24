// The older trade box (components/TradePanel.tsx) on INK: a token gets it that is paired with a coin ETH does not lead to. What loses a
// tenth or more goes out on a second press only, a buy that loses half does not go out, a sale always can, and nothing is sent without
// a price. The real component in the small React of inkpad-launchfix-world.mjs; its trade code answers as a test says, and nothing is
// signed or sent.
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { register } from "node:module";
import * as X from "./inkpad-launchfix-world.mjs";

const js = (s) => `data:text/javascript,${encodeURIComponent(s)}`, none = (...names) => js(`const f = () => null; export { ${names.map((n) => `f as ${n}`).join(", ")} };`);
const INSTEAD = {
  "@/lib/client/tradeConsts": js("export const DEFAULT_SLIPPAGE_BPS = 200, HIGH_IMPACT_BPS = 500, clampSlippageBps = (v) => v ?? 200, loadArcSwap = async () => ({ explainWriteError: (e) => String(e?.message ?? e) }), loadDirectSell = async () => ({}), loadExec = async () => globalThis.__exec, warmTradeCode = () => {}, warmTradeCodeWhenIdle = () => {};"),
  "@/lib/client/referral": none("reportTrade"), "./ChainProvider": js("export const useChain = () => globalThis.__chain;"),
  "./ConnectWallet": none("ConnectWallet"), "@/components/AntiSnipePanel": none("AntiSnipeBuyNotice"), "@/lib/client/padAntiSnipe": none("useSnipeNow"),
  "./relay/RelayBuy": js("const f = () => null; export { f as PaySourcePicker, f as RelayBuyBox, f as SellHelp }; export const useDefaultSource = () => \"direct\", useRelayServes = () => false;"),
  "@/components/orders/OrderModeBar": none("OrderModeBar"), "@/components/orders/LazyTickets": none("LimitOrderTicket", "ConditionTicket", "TwapTicket"), "@/components/orders/useTokenPriceUsd": none("useTokenPriceUsd"),
  "@/lib/client/conditions": js("export const closeExecuted = async () => {}, refreshConditions = () => {}, useConditions = () => ({ data: null }), useExecuteFromUrl = () => {}, isExecutable = () => false, EXECUTE_EVENT = \"none\";"),
  "@/lib/client/aiTicket": none("useAiTicket"), "@/components/trade/FastTradeBar": none("FastTradeBar"), "@/lib/client/appFeeLive": js("export const useAppFeeBps = () => ({ bps: 30, label: \"0.3%\" });"),
  "@/lib/client/useLiveTick": js("export const useLiveTick = () => 0, bumpLiveTick = () => {};"), "@/components/inkpad/InkGetEth": none("InkGetEth"), "@/components/inkpad/InkPayWith": none("InkPayWith"),
};
register(js(`const INSTEAD = ${JSON.stringify(INSTEAD)};
export async function resolve(spec, ctx, next) { return INSTEAD[spec] && /TradePanel[.]tsx/.test(ctx.parentURL ?? "") ? { url: INSTEAD[spec], shortCircuit: true } : next(spec, ctx); }`));
const { inkChain } = await X.app("components/inkpad/inkChain.ts");
globalThis.__chain = { chain: "ink-mainnet", cfg: inkChain(), setChain() {} };
after(() => X.end());
afterEach(() => X.leaveAll());

const E = 10n ** 18n, BUTTON = (e) => e.type === "button" && "data-ink-trade-go" in (e.props ?? {});
/** The box with a price that says how much is lost; `lost`: a number of hundredths of a percent, or null while there is no price. */
async function box(lost, { side = "buy" } = {}) {
  const C = await X.makeInk(), sent = []; let now = lost; C.setEth(X.ME, 5n * E); C.setTok(X.ME, 5n * E, X.WETH); C.setTok(X.ME, 1_000n * E);
  globalThis.__exec = {
    quoteTrade: async () => { if (now === null) throw new Error("There is no price just now."); return { expectedOut: E, receiveOut: E, outDecimals: 18, spotOut: 2n * E, impactBps: now, source: "sim", appFee: 0n, appFeeBps: 30, appFeeDecimals: 18, onchainFeeBps: 0, onchainLevyBps: 0 }; },
    tradeClient: async (...a) => { sent.push(a.slice(2, 4)); return { txHash: `0x${"1".repeat(64)}`, tokens: 1 }; }, invalidateQuoteCache() {},
  };
  const h = await X.draw("components/TradePanel.tsx", "TradePanel", { token: X.TOKEN, symbol: "X", quoteSymbol: "KBTC", priceBase: 0.00001, taxBps: 0, onDone: () => {}, quick: false, quoteUsd: 90_000 });
  if (side === "sell") { globalThis.window.dispatchEvent(new CustomEvent("trade:side", { detail: "sell" })); await X.pause(200); }
  const field = () => X.all(h).find((e) => e.props?.id === "trade-amount"), button = () => X.all(h).find(BUTTON);
  const amount = async (v) => { field().props.onChange({ target: { value: v } }); await X.pause(1_500); }, press = async (then = 1_500) => { button().props.onClick(); await X.pause(then); };
  await amount("0.5");
  return { h, sent, amount, press, words: () => X.text(button()), price: async (v) => { now = v; await X.pause(9_000); }, told: () => X.toasts.map((t) => t?.text ?? String(t)).join(" | ") };
}

test("an ordinary trade goes out on one press", async () => {
  const b = await box(180); assert.equal(b.words(), "Buy $X"); await b.press(); assert.deepEqual(b.sent, [["buy", "0.5"]]);
});

test("a buy that loses a fifth: the first press says it on the button, a double press is one press, another amount is asked about again", async () => {
  const b = await box(2_000); await b.press(200); assert.deepEqual(b.sent, []); assert.equal(b.words(), "Buy anyway, lose about 20%");
  await b.press(200); assert.deepEqual(b.sent, [], "too fast to be a second one"); await b.amount("0.6"); assert.equal(b.words(), "Buy $X"); await b.press(); assert.deepEqual(b.sent, []);
  await b.press(); assert.deepEqual(b.sent, [["buy", "0.6"]]);
});

test("a buy that loses half does not go out however often it is pressed; a sale that loses as much does, on the second press", async () => {
  const b = await box(5_400); for (let i = 0; i < 3; i++) await b.press(); assert.deepEqual(b.sent, []); assert.match(b.told(), /This buy would lose half of the money or more, so nothing was sent/);
  X.leaveAll(); const s = await box(5_400, { side: "sell" }); await s.press(); assert.deepEqual(s.sent, []); assert.equal(s.words(), "Sell anyway, lose about 54%"); await s.press(); assert.deepEqual(s.sent, [["sell", "0.5"]]);
});

test("without a price nothing is sent", async () => {
  const b = await box(null); await b.press(); assert.deepEqual(b.sent, []); assert.match(b.told(), /The price is still being read/);
});
