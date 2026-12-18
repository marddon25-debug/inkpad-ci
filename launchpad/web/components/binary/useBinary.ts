"use client";
// Chain state and wallet actions of the Up / Down markets.
//
// Everything shown comes from contract reads. Nothing is added to the positions list when a
// transaction is SENT: an action resolves only after its receipt, then the chain is read again,
// so a position (or a claim) appears only once it is on chain.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPublicClient, encodeFunctionData, erc20Abi, http, keccak256, toHex, type Abi, type PublicClient } from "viem";
import { useAccount } from "wagmi";
import abiJson from "@/lib/binary/abi.json";
import { withBase } from "@/lib/basePath";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { ensureChain, waitReceipt } from "@/lib/client/evmSend";
import { useWallets } from "@/lib/client/wallets/useWallets";
import { BINARY_TERMS_TEXT, binaryDeployment, marketByFeed, type BinaryDeployment, type BinaryMarketInfo } from "@/lib/binary/config";
import type { GeoDecision } from "@/lib/binary/geo";
import { STATUS, type PositionLike, type RoundLike } from "@/lib/binary/math";

const ABI = abiJson as Abi;
const GATE_ABI = [{ type: "function", name: "isAllowed", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] }] as const;
const ZERO_HASH = `0x${"0".repeat(64)}`;
const ZERO_ADDR = `0x${"0".repeat(40)}`;
/** Rounds read back from the newest. Older ones stay claimable on chain; the list just stops there. */
const SCAN = 60;
const POLL_MS = 5000;

export interface ChainRound extends RoundLike {
  id: number;
  marketId: number;
  feedId: string;
  strikePrice: bigint;
  settlePrice: bigint;
  priceExpo: number;
  settlePublishTime: bigint;
}

export interface ChainMarket {
  id: number;
  info: BinaryMarketInfo | null;
  feedId: string;
  alwaysOpen: boolean;
  active: boolean;
  minBet: bigint;
  maxWalletStake: bigint;
  maxPool: bigint;
}

export interface BinaryState {
  loaded: boolean;
  error: string | null;
  /** chain time minus this device's clock, seconds: countdowns run on chain time */
  clockOffset: number;
  feeBps: number | null;
  maxFeeBps: number | null;
  paused: boolean;
  betsPaused: boolean;
  termsHash: string | null;
  markets: ChainMarket[];
  rounds: ChainRound[];
}

export interface UserState {
  balance: bigint | null;
  allowance: bigint | null;
  termsAccepted: boolean | null;
  gateAllowed: boolean | null;
  positions: Map<number, PositionLike>;
}

const EMPTY: BinaryState = { loaded: false, error: null, clockOffset: 0, feeBps: null, maxFeeBps: null, paused: false, betsPaused: false, termsHash: null, markets: [], rounds: [] };
const NO_USER: UserState = { balance: null, allowance: null, termsAccepted: null, gateAllowed: null, positions: new Map() };

const isFinal = (r: RoundLike) => r.status !== STATUS.Open && r.status !== STATUS.None;
const errText = (e: unknown) => {
  const x = e as { shortMessage?: string; message?: string; cause?: { data?: { errorName?: string } } };
  const name = x.cause?.data?.errorName;
  const known: Record<string, string> = {
    BetsClosed: "Bets are closed for this round.",
    BelowMinBet: "That is below the minimum stake.",
    AboveWalletLimit: "That goes over the per-wallet limit for this round.",
    AbovePoolLimit: "This round's pool is full.",
    NotAllowed: "This wallet is not allowed to place bets.",
    TermsNotAccepted: "Accept the terms first.",
    Paused: "New bets are paused.",
    RoundNotOpen: "This round is no longer open.",
    TransferFailed: "The token transfer failed. Check your balance and approval.",
  };
  if (name && known[name]) return known[name];
  const m = x.shortMessage || x.message || "Failed.";
  return /reject|denied|cancel/i.test(m) ? "You cancelled it in your wallet." : m.slice(0, 200);
};

export function useBinary() {
  const dep: BinaryDeployment | null = useMemo(() => binaryDeployment(), []);
  const wallets = useWallets();
  const { connector } = useAccount();
  const user = (wallets.evm as `0x${string}` | null) ?? null;

  const client: PublicClient | null = useMemo(() => (dep ? createPublicClient({ transport: http(dep.rpcUrls[0], { batch: true, timeout: 10_000 }) }) : null), [dep]);
  const [state, setState] = useState<BinaryState>(EMPTY);
  const [me, setMe] = useState<UserState>(NO_USER);
  const [geo, setGeo] = useState<GeoDecision | null>(null);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string; hash?: string } | null>(null);

  const cache = useRef<{ rounds: Map<number, ChainRound>; markets: ChainMarket[]; marketsAt: number; statics: { termsHash: string; gate: string; maxFeeBps: number } | null; pos: Map<number, PositionLike>; posUser: string | null }>({
    rounds: new Map(), markets: [], marketsAt: 0, statics: null, pos: new Map(), posUser: null,
  });
  const termsLocalHash = useMemo(() => keccak256(toHex(BINARY_TERMS_TEXT)), []);

  const load = useCallback(async () => {
    if (!dep || !client) return;
    const c = cache.current;
    const read = <T,>(functionName: string, args: unknown[] = []) => client.readContract({ address: dep.address, abi: ABI, functionName, args }) as Promise<T>;
    try {
      if (!c.statics) {
        const [termsHash, gate, maxFeeBps] = await Promise.all([read<string>("termsHash"), read<string>("accessGate"), read<number>("MAX_FEE_BPS")]);
        c.statics = { termsHash, gate, maxFeeBps: Number(maxFeeBps) };
      }
      if (Date.now() - c.marketsAt > 60_000) {
        const n = Number(await read<bigint>("marketCount"));
        const raw = await Promise.all(Array.from({ length: n }, (_, i) => read<{ feedId: string; alwaysOpen: boolean; active: boolean; minBet: bigint; maxWalletStake: bigint; maxPool: bigint }>("getMarket", [BigInt(i)])));
        c.markets = raw.map((m, id) => ({ id, info: marketByFeed(m.feedId), feedId: m.feedId, alwaysOpen: m.alwaysOpen, active: m.active, minBet: m.minBet, maxWalletStake: m.maxWalletStake, maxPool: m.maxPool }));
        c.marketsAt = Date.now();
      }
      const [block, count, paused, betsPaused, feeBps] = await Promise.all([client.getBlock({ blockTag: "latest" }), read<bigint>("roundCount"), read<boolean>("paused"), read<boolean>("betsPaused"), read<number>("feeBps")]);
      const n = Number(count);
      const ids = Array.from({ length: Math.min(n, SCAN) }, (_, i) => n - 1 - i);
      const need = ids.filter((id) => !c.rounds.has(id) || !isFinal(c.rounds.get(id)!));
      const fresh = await Promise.all(need.map((id) => read<Omit<ChainRound, "id">>("getRound", [BigInt(id)])));
      need.forEach((id, i) => {
        const r = fresh[i];
        c.rounds.set(id, { ...r, id, status: Number(r.status), feeBps: Number(r.feeBps), marketId: Number(r.marketId), priceExpo: Number(r.priceExpo) });
      });
      const rounds = ids.map((id) => c.rounds.get(id)!).filter(Boolean);
      setState({ loaded: true, error: null, clockOffset: Number(block.timestamp) - Math.floor(Date.now() / 1000), feeBps: Number(feeBps), maxFeeBps: c.statics.maxFeeBps, paused, betsPaused, termsHash: c.statics.termsHash, markets: c.markets, rounds });

      if (!user) {
        c.pos = new Map();
        c.posUser = null;
        setMe(NO_USER);
        return;
      }
      if (c.posUser !== user) {
        c.pos = new Map();
        c.posUser = user;
      }
      // a position can change only while its round is open (a new bet) or by a claim
      const posNeed = ids.filter((id) => {
        const p = c.pos.get(id);
        return !p || !isFinal(c.rounds.get(id)!) || ((p.up > 0n || p.down > 0n) && !p.claimed);
      });
      const gate = c.statics.gate;
      const [balance, allowance, accepted, allowed, ...pos] = await Promise.all([
        client.readContract({ address: dep.stake.address, abi: erc20Abi, functionName: "balanceOf", args: [user] }),
        client.readContract({ address: dep.stake.address, abi: erc20Abi, functionName: "allowance", args: [user, dep.address] }),
        read<string>("acceptedTerms", [user]),
        gate.toLowerCase() === ZERO_ADDR ? Promise.resolve(true) : client.readContract({ address: gate as `0x${string}`, abi: GATE_ABI, functionName: "isAllowed", args: [user] }),
        ...posNeed.map((id) => read<PositionLike>("positionOf", [BigInt(id), user])),
      ]);
      posNeed.forEach((id, i) => c.pos.set(id, pos[i] as PositionLike));
      if (c.posUser !== user) return; // the wallet changed while reading
      const th = c.statics.termsHash;
      setMe({ balance, allowance, termsAccepted: th === ZERO_HASH ? true : accepted.toLowerCase() === th.toLowerCase(), gateAllowed: allowed, positions: new Map(c.pos) });
    } catch (e) {
      setState((s) => ({ ...s, error: (e as Error).message?.slice(0, 160) || "Could not read the chain." }));
    }
  }, [dep, client, user]);

  useEffect(() => {
    void load();
    return visiblePoll(load, POLL_MS);
  }, [load]);

  useEffect(() => {
    let live = true;
    fetch(withBase("/api/binary/geo"), { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: GeoDecision) => live && setGeo(d))
      // could not ask: fail closed, like the gate itself
      .catch(() => live && setGeo({ allowed: false, reason: "unknown-country", country: null }));
    return () => { live = false; };
  }, []);

  /** Simulates as the user (so a refusal is explained before the wallet opens), sends, waits for the receipt, re-reads. */
  const act = useCallback(async (label: string, done: string, to: `0x${string}`, abi: Abi, functionName: string, args: unknown[]): Promise<boolean> => {
    if (!dep || !client || !user) return false;
    setBusy(label);
    setNotice(null);
    try {
      await client.simulateContract({ address: to, abi, functionName, args, account: user });
      const p = await ensureChain(connector, { chainId: dep.chainId, name: dep.label, native: "USDC", rpcUrls: dep.rpcUrls });
      const hash = String(await p.request({ method: "eth_sendTransaction", params: [{ from: user, to, data: encodeFunctionData({ abi, functionName, args }) }] }));
      setBusy(`${label}: waiting for confirmation`);
      await waitReceipt(p, hash);
      await load();
      setNotice({ kind: "ok", text: done, hash });
      return true;
    } catch (e) {
      setNotice({ kind: "err", text: errText(e) });
      return false;
    } finally {
      setBusy("");
    }
  }, [dep, client, user, connector, load]);

  const actions = useMemo(() => ({
    connect: () => wallets.connect("evm"),
    acceptTerms: () => act("Accepting terms", "Terms accepted.", dep!.address, ABI, "acceptTerms", [termsLocalHash]),
    approve: (amount: bigint) => act("Approving", "Approval confirmed.", dep!.stake.address, erc20Abi as Abi, "approve", [dep!.address, amount]),
    bet: (roundId: number, up: boolean, amount: bigint) => act("Placing your position", "Position confirmed on chain.", dep!.address, ABI, "bet", [BigInt(roundId), up, amount]),
    claim: (roundIds: number[]) => act("Claiming", "Claim confirmed on chain.", dep!.address, ABI, "claim", [roundIds.map((i) => BigInt(i)), user]),
    /** Refund path when no keeper settled a round in time: anyone may call it. */
    cancel: (roundId: number) => act("Requesting the refund", "Round refunded.", dep!.address, ABI, "cancel", [BigInt(roundId)]),
    dismiss: () => setNotice(null),
  }), [act, dep, termsLocalHash, user, wallets]);

  return { dep, user, state, me, geo, busy, notice, actions, termsLocalHash };
}
