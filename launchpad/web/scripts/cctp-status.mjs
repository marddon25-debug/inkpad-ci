// Operator readiness for the Arc ⇄ USDC bridge: says, in order, exactly what is still needed
// for a transfer to complete end to end WITHOUT the recipient pressing anything.
//
//   npm run cctp:status
//
// Read-only. It signs nothing, sends nothing, and never prints a private key - only the
// relayer's public address, which is on-chain the moment it pays for its first mint.
import { createPublicClient, fallback, http, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ARC_CHAIN_ID, ARC_DOMAIN, ARC_PUBLIC_RPC, CCTP_V2, RPC_ALTERNATES, bridgeFeeConfig, bpsPercent } from "../lib/cctp.ts";
import { CCTP_SOURCE_CHAINS } from "../lib/generated/cctpChains.ts";

const env = process.env;
const ok = (s) => `  \x1b[32m✓\x1b[0m ${s}`;
const no = (s) => `  \x1b[31m✗\x1b[0m ${s}`;
const meh = (s) => `  \x1b[33m•\x1b[0m ${s}`;
const line = (s) => console.log(s);
/** ~1 mint at 50 gwei × 230k gas; the server refuses below 0.05. */
const MIN_RELAYER = 50_000_000_000_000_000n;

line("\nArc ⇄ USDC bridge — operator readiness\n");

// ── 1. RPC ────────────────────────────────────────────────────────────────────────────
const serverRpc = (env.ARC_READ_RPC_URL ?? env.SERVER_RPC_ARC_MAINNET ?? "").trim();
const publicRpc = (env.NEXT_PUBLIC_RPC_ARC_MAINNET ?? "").trim();
line("Arc RPC");
line(serverRpc ? ok(`server reads: ${serverRpc.replace(/\/[A-Za-z0-9_-]{16,}$/, "/<key>")}`) : meh(`server reads: unset → falls back to the public ${ARC_PUBLIC_RPC}`));
if (publicRpc && /lb\.drpc\.live|\/[A-Za-z0-9_-]{24,}/.test(publicRpc)) line(no(`NEXT_PUBLIC_RPC_ARC_MAINNET looks like a KEYED url - it is inlined into the public bundle and copied into every user's wallet. Use ${ARC_PUBLIC_RPC}.`));
else line(ok(`wallet/browser: ${publicRpc || ARC_PUBLIC_RPC}`));

const arc = createPublicClient({
  chain: { id: ARC_CHAIN_ID, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [ARC_PUBLIC_RPC] } } },
  transport: fallback([serverRpc || ARC_PUBLIC_RPC, ...RPC_ALTERNATES[ARC_CHAIN_ID]].map((u) => http(u, { timeout: 8_000 })), { rank: false }),
});
try {
  const [head, code] = await Promise.all([arc.getBlockNumber(), arc.getBytecode({ address: CCTP_V2.messageTransmitter })]);
  line(ok(`Arc is live: block ${head}, CCTP transmitter present (${((code?.length ?? 2) - 2) / 2} bytes)`));
} catch (e) { line(no(`Arc unreachable: ${String(e?.shortMessage ?? e?.message ?? e).slice(0, 90)}`)); }

// ── 2. lanes ──────────────────────────────────────────────────────────────────────────
line(`\nLanes\n${ok(`${CCTP_SOURCE_CHAINS.length} chains ⇄ Arc (domain ${ARC_DOMAIN}), re-verified on-chain in the browser before every burn`)}`);
line(meh("refresh the generated list with `npm run cctp:discover`, check drift with `npm run cctp:check`"));

// ── 3. the fee ────────────────────────────────────────────────────────────────────────
const fee = bridgeFeeConfig({ bps: env.NEXT_PUBLIC_BRIDGE_FEE_BPS, recipient: env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT });
line("\nBridge fee");
if (!fee.recipient) line(meh("no fee (NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT unset, or the rate is out of range) - transfers are free of any platform charge"));
else {
  line(ok(`${bpsPercent(fee.bps)} to ${fee.recipient}, taken on the SOURCE chain in USDC`));
  line(meh("shown in the quote as its own line, with \"You receive\" net of it - it is a public on-chain transfer either way"));
  try { const bal = await arc.getBalance({ address: fee.recipient }); line(meh(`that address holds ${Number(formatEther(bal)).toFixed(4)} USDC on Arc`)); } catch { /* not important */ }
}

// ── 4. hands-off minting ──────────────────────────────────────────────────────────────
line("\nHands-off minting (into Arc)");
const key = (env.ARC_RELAYER_PRIVATE_KEY ?? "").trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
  line(no("ARC_RELAYER_PRIVATE_KEY unset → every recipient must press \"Finalize from my wallet\" and hold Arc USDC for gas."));
  line(meh("set it to a wallet that holds a little Arc USDC and nothing else; it can only pay gas - the mint recipient is sealed in Circle's attested message."));
} else {
  const acct = privateKeyToAccount(key);
  const capRaw = (env.CCTP_RELAYER_HOURLY_CAP ?? "").trim();
  const capOk = capRaw === "" || (Number.isFinite(Number(capRaw)) && Number(capRaw) > 0);
  try {
    const bal = await arc.getBalance({ address: acct.address });
    const funded = bal >= MIN_RELAYER;
    line(funded ? ok(`relayer ${acct.address} holds ${Number(formatEther(bal)).toFixed(4)} USDC on Arc → Arc-bound transfers mint themselves`)
                : no(`relayer ${acct.address} holds ${Number(formatEther(bal)).toFixed(4)} USDC on Arc - below the 0.05 floor, so it refuses and users finalize themselves. Send it USDC on Arc.`));
  } catch { line(meh(`relayer ${acct.address} - balance unreadable right now`)); }
  line(capOk ? ok(`hourly cap ${capRaw || "200"} mints`) : no(`CCTP_RELAYER_HOURLY_CAP="${capRaw}" is not a number → the relayer is DISABLED (it never silently falls back to 200)`));
}
line(meh("out of Arc: the mint happens on the destination chain, where the recipient already holds gas - no relayer is used or needed."));

// ── 5. survives a closed tab ──────────────────────────────────────────────────────────
line("\nFinishing transfers while nobody is watching");
const vercel = !!env.VERCEL;
const kv = !!(env.KV_REST_API_URL ?? "").trim() && !!(env.KV_REST_API_TOKEN ?? "").trim();
const cron = !!(env.CRON_SECRET ?? "").trim();
if (!vercel) line(ok("long-lived node: the in-process sweeper runs every 5 s, queue persists in .data/"));
else if (kv && cron) line(ok("Vercel: KV store + authenticated cron configured"));
else {
  line(no(`Vercel: ${!kv ? "KV_REST_API_URL/KV_REST_API_TOKEN missing" : ""}${!kv && !cron ? " and " : ""}${!cron ? "CRON_SECRET missing" : ""} → the queue is NOT durable.`));
  line(meh("the app knows: `register` answers queued:false and the UI stops claiming the server will finish transfers for you."));
}
line("");
