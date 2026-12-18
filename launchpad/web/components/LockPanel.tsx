"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { readContract, writeContract, waitForTransactionReceipt, switchChain, getAccount } from "wagmi/actions";
import { formatUnits, getAddress, maxUint256, parseUnits, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import {
  DAY, PUBLIC_LOCKER_ABI, erc20Abi, fmtAmount, isAddr, readLaunchLock, readPublicLock,
  type ChainRead, type LockView,
} from "@/lib/client/lockRead";
import { tokenPad } from "@/lib/client/tokenPad";
import { lockerAbi } from "@/lib/generated/locker.abi";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { Skeleton } from "@/components/ui";
import { Lock, Flame, Copy, Check, Info, ExternalLink, ArrowLeft, Refresh } from "@/components/icons";
import { shortAddr, fmtWei } from "@/lib/format";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { type LaunchpadChain } from "@/lib/chains";
import { ChainLogo } from "@/components/ChainLogo";
import { LearnMore } from "@/components/LearnMore";
import { DurationSelect } from "@/components/DurationSelect";
import { resolveDuration, type DurationValue } from "@/lib/duration";

/**
 * The public face of the LP lockers: look one up, prove one, make one.
 *
 * The page exists because a lock is only evidence if a stranger can check it. Everything
 * rendered here is read from the chain at view time (the one exception, a token's symbol,
 * is cosmetic and never load-bearing), and the FIRST thing a proof shows is who can move
 * the liquidity.
 *
 * Two link shapes, three lockers, one view model:
 *   - `?token=0x…`  a launch's own LP. The launchpad's v3 `TimelockLocker` holds a V3LP
 *                   launch's position and a curve that graduated onto a v3 pool; the
 *                   `V2LpLocker` the `CurveGraduator` deployed holds a curve that graduated
 *                   onto a v2 PAIR. Different contracts with different powers, and the card
 *                   says which one answered.
 *   - `?id=N`       a lock in the standalone public locker (lock any LP token), which ships
 *                   separately. See PUBLIC_LOCKER_ABI for the interface this page speaks.
 *
 * The reads themselves live in `lib/client/lockRead.ts`, which is React-free so that
 * `contracts/script/prove-lock-page.mjs` can run them against a graduated launch on a local
 * BSC fork and print what a stranger is told. That is not tidiness: this page was blind to
 * every graduated v2 curve for as long as nothing outside a browser could ask it.
 */

/** wagmi's reader, in the shape `lib/client/lockRead.ts` takes. The cast is at this one
 *  boundary on purpose - wagmi's generics want a literal ABI and the module is deliberately
 *  generic over which contract it is talking to. */
const read: ChainRead = (a) => readContract(wagmiConfig, a as any);

/** The standalone `PlatformLocker` THIS PLATFORM deployed on this chain, and the only address
 *  anything on this page will ever WRITE to. "" when the product is not live here, which
 *  renders a stated "not live" rather than a form that cannot submit. The cast reads a field
 *  the deploy script adds to the chain config; it is deliberately not required, so wiring it
 *  up later needs no change here. */
function configuredLocker(cfg: LaunchpadChain): string {
  const extra = (cfg.contracts as unknown as Record<string, string | undefined>).lpLocker ?? "";
  return isAddr(extra) ? getAddress(extra.trim()) : "";
}

/** Where a `?id=` LOOKUP resolves. A link may name the contract, and the resulting card is
 *  stamped unverified by `readPublicLock` when it is not the address above.
 *
 *  READ-ONLY, AND THAT SEPARATION IS THE POINT. It used to be one function feeding both
 *  halves of this page, so `/lock?locker=0x…` also pointed the LOCK FORM at whatever a link
 *  said - an `approve(spender, maxUint256)` followed by a deposit into a stranger's contract,
 *  under copy that read "This locker pays the beneficiary and nobody else" because the
 *  stranger's contract had said so. Quoting an unknown contract is a claim that needs a
 *  disclaimer; sending it somebody's LP is a loss that no disclaimer undoes, so the write path
 *  does not take the parameter at all. */
function lookupLocker(cfg: LaunchpadChain, override: string): string {
  return isAddr(override) ? getAddress(override.trim()) : configuredLocker(cfg);
}

const dateOf = (unix: number) =>
  new Date(unix * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

function countdown(unix: number): string {
  const left = unix - Math.floor(Date.now() / 1000);
  if (left <= 0) return "unlocked";
  const d = Math.floor(left / DAY);
  if (d >= 1) return `${d}d left`;
  const h = Math.floor(left / 3600);
  return h >= 1 ? `${h}h left` : `${Math.max(1, Math.floor(left / 60))}m left`;
}

// ── pieces ──────────────────────────────────────────────────────────────────────────

/**
 * EXTEND YOUR OWN LOCK. `TimelockLocker.extendLock` used to be `onlyOwner`, so the one party
 * with a reason to signal a longer commitment - the creator - had to ask us to do it. It now
 * accepts the beneficiary too, and this is that door.
 *
 * Shown ONLY to the beneficiary, and only on a launch lock that is still running. The
 * operation is monotonic on chain (`newUnlockTime > unlockTime` is enforced), so the worst a
 * fat finger can do here is lock for longer than intended - which is why the confirm copy
 * says plainly that it cannot be undone.
 */
function ExtendLock({ v }: { v: LockView }) {
  const { cfg } = useChain();
  // `v.ref` is the query this lock is reachable at - "token=0x…" for a launch lock. Reading
  // the address from it keeps this component to one prop instead of threading the token
  // through ProofCard, which does not otherwise need it.
  const token = (v.ref.startsWith("token=") ? v.ref.slice("token=".length) : "").trim();
  const { address } = useAccount();
  const toast = useToast();
  const [busy, setBusy] = useState(0);
  const isBeneficiary =
    !!address && isAddr(v.beneficiary) && address.toLowerCase() === v.beneficiary.toLowerCase();
  if (v.kind !== "launch" || !isBeneficiary || v.unlockTime <= 0 || !isAddr(v.locker) || !isAddr(token)) return null;

  const extend = async (days: number) => {
    // Always measured from the CURRENT unlock, never from now: extending a lock that still
    // has 80 days left by "+30 days" must mean 110, not 30, or the button would shorten it
    // and the contract would (correctly) revert with a message nobody could act on.
    const next = BigInt(v.unlockTime + days * 86400);
    setBusy(days);
    try {
      if (getAccount(wagmiConfig).chainId !== cfg.chainId) await switchChain(wagmiConfig, { chainId: cfg.chainId });
      const hash = await writeContract(wagmiConfig, {
        chainId: cfg.chainId,
        address: getAddress(v.locker) as Address,
        abi: lockerAbi,
        functionName: "extendLock",
        args: [getAddress(token) as Address, next],
      });
      await waitForTransactionReceipt(wagmiConfig, { hash, chainId: cfg.chainId });
      toast({ kind: "ok", text: `Lock extended by ${days} days. This cannot be undone.` });
      // The card reads its unlock date from chain at view time, so a reload is what shows the
      // new date - cheaper than plumbing a refetch through a component that has no other need
      // for one, and this runs at most once per extension.
      setTimeout(() => window.location.reload(), 900);
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Extend failed." });
    } finally {
      setBusy(0);
    }
  };

  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <span className="text-[11px] text-mut">Extend your lock</span>
      {[30, 90, 365].map((d) => (
        <button
          key={d}
          disabled={busy !== 0}
          onClick={() => extend(d)}
          className="chip border-acc/30 bg-acc/10 text-acc transition hover:border-acc/60 disabled:opacity-50"
          title={`Push the unlock date ${d} days later than it is now. Permanent.`}
        >
          {busy === d ? "…" : `+${d}d`}
        </button>
      ))}
    </span>
  );
}

function Field({ label, className = "", children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={`min-w-0 ${className}`}>
      <div className="label">{label}</div>
      {/* break-words, because one of these values is a raw v3 liquidity figure of twenty-odd
          digits and an overflowing cell lands on top of the unlock date on a phone. */}
      <div className="mt-1 break-words text-sm font-semibold">{children}</div>
    </div>
  );
}

function AddrLink({ cfg, addr }: { cfg: LaunchpadChain; addr: string }) {
  if (!addr) return <span className="text-mut">unknown</span>;
  const url = cfg.explorer ? `${cfg.explorer.replace(/\/$/, "")}/address/${addr}` : "";
  const label = <span className="num">{shortAddr(addr)}</span>;
  return url ? (
    <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 transition hover:text-acc">
      {label} <ExternalLink size={11} />
    </a>
  ) : (
    label
  );
}

/** The headline claim. Top of the card, never a footnote: a reader who takes one thing
 *  from this page should take who can move the money.
 *
 *  THREE states, not two, because the two lockers behind this page do not have the same
 *  powers. `TimelockLocker` can send a position anywhere it likes once the timer runs out;
 *  `V2LpLocker` can only ever pay the beneficiary, and can still push the timer out for
 *  ever. Folding the second into "custodial" would accuse the platform of a power it does
 *  not have, and folding it into "non-custodial" would hand a green tick to a date the
 *  beneficiary does not control. Both are wrong in a way somebody would act on. */
function CustodyBanner({ v }: { v: LockView }) {
  const guarded = v.custodial || v.extendable; // anything a third party still has a lever on
  // FOUR states now. Unverified is not a worse grade of lock, it is the absence of one: the
  // contract that answered is not ours, so the question the other three answer was never
  // asked. It takes the top slot and the danger tone because a reader who takes one thing
  // from this page must not take a custody verdict off a contract a link chose.
  const tone = v.unverified
    ? "border-danger/50 bg-danger/[0.07] text-danger"
    : v.kind !== "burned" && guarded
      ? "border-warn/50 bg-warn/[0.07] text-warn"
      : "border-up/40 bg-up/[0.07] text-up";
  const Icon = v.unverified ? Info : v.kind === "burned" ? Flame : Lock;
  const head = v.unverified
    ? "Unverified locker: not a contract this platform deployed"
    : v.kind === "burned"
      ? "Burned, not locked"
      : v.custodial
        ? "Custodial lock"
        : v.extendable
          ? "Locked to the beneficiary, on our timer"
          : "Non-custodial lock";
  return (
    <div className={`glass p-4 ${tone}`}>
      <div className="flex items-center gap-2 font-display text-sm font-extrabold">
        <Icon size={15} /> {head}
      </div>
      <p className="mt-1.5 text-xs leading-relaxed">{v.custodyNote} <LearnMore to="locking" /></p>
      {v.custodian && (
        <p className="mt-1.5 text-xs leading-relaxed">
          {v.unverified ? (
            <>
              Asked who owns it, that contract answers <span className="num font-bold">{v.custodian}</span>. Its own claim about itself, not ours.
            </>
          ) : (
            <>
              That party is <span className="num font-bold">{v.custodian}</span>, the locker&apos;s owner.
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** EXPORTED FOR THE PROOF, and for nothing else - `LockPanel` below is the only caller in the
 *  app. `contracts/script/prove-lock-page.mjs` renders this component with the view models it
 *  just read off a fork and asserts on the markup, because a `LockView` carrying
 *  `unverified: true` is not the same claim as a reader being told so: every branch between
 *  the two is a place the stamp can be dropped, and the round-4 defect was exactly a correct
 *  value rendered by the wrong branch. */
export function ProofCard({ v, cfg, chainKey }: { v: LockView; cfg: LaunchpadChain; chainKey: string }) {
  const [copied, setCopied] = useState(false);
  const share = useMemo(() => {
    if (typeof window === "undefined") return "";
    return `${window.location.origin}${withBase(`/lock?${v.ref}&chain=${chainKey}`)}`;
  }, [v.ref, chainKey]);

  const expired = v.unlockTime > 0 && v.unlockTime <= Math.floor(Date.now() / 1000);

  return (
    <div className="space-y-3">
      <CustodyBanner v={v} />

      {/* An alarm about the PROOF, not about the lock's terms: the locker itself says its
          balance no longer covers what it recorded here. Above the numbers, because every
          number under it is then a promise rather than a holding. */}
      {v.warning && (
        <div className="glass border-danger/50 bg-danger/[0.07] p-4 text-xs leading-relaxed text-danger">
          {v.warning}
        </div>
      )}

      <div className="glass p-5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-display text-xl font-extrabold">{v.pair || "LP position"}</h2>
          <span className="chip chip-mut">{v.held}</span>
          <span className="chip chip-mut"><ChainLogo bare chainKey={cfg.key} color={cfg.color} label={cfg.label} size={12} /> {cfg.label}</span>
          {/* Next to the pair name, so it travels with the one line somebody screenshots. */}
          {v.unverified && <span className="chip chip-bad">unverified locker</span>}
          {v.withdrawn && <span className="chip chip-bad">withdrawn</span>}
          {!v.withdrawn && expired && <span className="chip chip-warn">unlock date passed</span>}
        </div>

        <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Field label="Amount locked" className={v.amount.length > 12 ? "col-span-2 sm:col-span-1" : ""}>
            {v.amount ? (
              <span className="num">
                {/* break-all on the digits alone: applied to the whole line it also splits
                    "liquidity units" mid-word. */}
                <span className="break-all">{v.amount}</span> <span className="text-mut">{v.amountUnit}</span>
              </span>
            ) : (
              <span className="text-mut">{v.kind === "burned" ? "whole position" : "unread"}</span>
            )}
          </Field>
          <Field label="Unlock date">
            {v.unlockTime > 0 ? (
              <>
                <span className="num">{dateOf(v.unlockTime)}</span>
                <span className="ml-1.5 text-[11px] font-normal text-mut">{countdown(v.unlockTime)}</span>
              </>
            ) : (
              <span className="text-up">never</span>
            )}
          </Field>
          {/* A burned position is in no locker, so the row would point at the dead address
              twice and read like custody where there is none. */}
          {v.kind !== "burned" && (
            <Field label="Locker contract">
              <AddrLink cfg={cfg} addr={v.locker} />
            </Field>
          )}
          <Field label="Checked">
            <span className="num text-mut">{new Date().toLocaleTimeString()}</span>
          </Field>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-3">
          <ExtendLock v={v} />
          <button
            onClick={() => {
              navigator.clipboard?.writeText(share).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
            className="btn-ghost btn-sm"
          >
            {/* Not "proof" when there is none to copy. The link still carries the unverified
                locker, so the card the recipient opens is stamped exactly like this one. */}
            {copied ? <Check size={12} /> : <Copy size={12} />}{" "}
            {copied ? "Copied" : v.unverified ? "Copy link" : "Copy proof link"}
          </button>
          <Link href="/lock" className="btn-ghost btn-sm">
            <ArrowLeft size={12} /> All locks
          </Link>
        </div>
      </div>

      <p className="hint flex items-start gap-1.5">
        <Info size={11} className="mt-px shrink-0" />
        {v.unverified ? (
          <>
            Read from the chain is not the same as true: this contract is not one we deployed, so every value is
            its own account.
          </>
        ) : (
          <>Every value above is read from the chain on load, not our database.</>
        )}
      </p>
    </div>
  );
}

// ── proof route ─────────────────────────────────────────────────────────────────────

function Proof({ token, id, locker }: { token: string; id: string; locker: string }) {
  const { chain, cfg } = useChain();
  const [view, setView] = useState<LockView | null>(null);
  const [err, setErr] = useState("");
  const [nonce, setNonce] = useState(0);

  // What the launch itself says about its own disposition. `lpMode` decides whether "no lock
  // registered" is an alarm or a burn; `gradV2` decides WHICH locker is asked; and `mode` with
  // `graduated` decides whether there is an LP position to be talking about at all - a curve
  // still on its curve has none, and a V3LP launch that looks identical in every other field
  // has had one since its launch transaction. All metadata: every number on the card still
  // comes from the locker.
  const meta = usePoll<{ token: { lpMode: string; symbol: string; pool: string; mode: string; gradV2: boolean; graduated: boolean } | null }>(
    withBase(`/api/token/${token}?chain=${chain}`),
    { every: 120_000, enabled: !!token },
  );
  const lpMode = meta.data?.token?.lpMode ?? "";
  const pool = meta.data?.token?.pool ?? "";
  const symbol = meta.data?.token?.symbol ?? "";
  const mode = meta.data?.token?.mode ?? "";
  const gradV2 = meta.data?.token?.gradV2 === true;
  const graduated = meta.data?.token?.graduated === true;
  // Hold the launch read until that answer lands (or fails). Running it early would report
  // "no lock registered" for a BURNED launch for one frame, which is the most alarming
  // possible way to render the safest possible disposition.
  const waiting = !!token && meta.loading;

  useEffect(() => {
    if (waiting) return;
    let live = true;
    setView(null);
    setErr("");
    // A launch from a pad a redeploy replaced keeps its LP in THAT pad's lockers: its v3
    // locker, and for a curve that graduated onto v2, its graduator's own V2LpLocker. The
    // reader already falls back to replaced pads' v3 lockers; pointing it at the owning pad
    // first also finds the v2 case. An unreadable owner falls back to the chain's config.
    const run = token
      ? tokenPad(cfg, token)
          .catch(() => null)
          .then((owned) =>
            readLaunchLock(
              read,
              owned && !owned.wiring.current
                ? { ...cfg, contracts: { ...cfg.contracts, locker: owned.wiring.locker, curveGraduator: owned.wiring.curveGraduator, curveV2Locker: owned.wiring.curveV2Locker } }
                : cfg,
              { token, lpMode, poolHint: pool, symbol, mode, gradV2, graduated },
            ),
          )
      : readPublicLock(read, cfg, locker, id);
    run
      .then((v) => live && setView(v))
      .catch((e: any) => live && setErr(e?.shortMessage || e?.message || "This lock could not be read."));
    return () => {
      live = false;
    };
  }, [cfg, token, id, locker, lpMode, pool, symbol, mode, gradV2, graduated, waiting, nonce]);

  if (err) {
    return (
      <div className="glass border-danger/40 p-5">
        <div className="font-display text-sm font-bold text-danger">Nothing to prove here</div>
        <p className="mt-1.5 text-sm leading-relaxed text-mut">{err}</p>
        <div className="mt-3 flex gap-2">
          <button onClick={() => setNonce((n) => n + 1)} className="btn-ghost btn-sm">
            <Refresh size={12} /> Retry
          </button>
          <Link href="/lock" className="btn-ghost btn-sm">
            <ArrowLeft size={12} /> All locks
          </Link>
        </div>
      </div>
    );
  }
  if (!view || waiting) return <Skeleton className="h-64 rounded-2xl" />;
  return <ProofCard v={view} cfg={cfg} chainKey={chain} />;
}

// ── your locks ──────────────────────────────────────────────────────────────────────

interface MyLaunchLock {
  address: string;
  symbol: string;
  unlockTime: number;
  /** Which locker holds it, which is also which sentence is true about it. */
  gradV2: boolean;
}

function YourLocks({ locker }: { locker: string }) {
  const { chain, cfg } = useChain();
  const { address, isConnected } = useAccount();
  const [ids, setIds] = useState<{ id: string; unlockTime: number; amount: string; custodial: boolean }[]>([]);

  // Launch locks come from the feed the rest of the app already polls, so this costs no
  // extra RPC: a launch's lpMode and unlock time are in the summary. The locker is still
  // the authority, which is what the proof link opens.
  const feed = usePoll<{ tokens: { address: string; symbol: string; creator: string; lpMode: string; lockUnlockTime: number; gradV2?: boolean; lpToPlatform?: boolean }[] }>(
    withBase(`/api/tokens?chain=${chain}`),
    { every: 60_000, enabled: isConnected },
  );
  const mine: MyLaunchLock[] = useMemo(() => {
    const me = (address ?? "").toLowerCase();
    if (!me) return [];
    return (feed.data?.tokens ?? [])
      .filter((t) => t.creator?.toLowerCase() === me && t.lpMode === "lock" && t.lockUnlockTime > 0 && !t.lpToPlatform)
      .map((t) => ({ address: t.address, symbol: t.symbol, unlockTime: t.lockUnlockTime, gradV2: t.gradV2 === true }));
  }, [feed.data, address]);

  useEffect(() => {
    if (!isAddr(locker) || !address) {
      setIds([]);
      return;
    }
    let live = true;
    // PAGED AT THE CONTRACT, not sliced here. `locksOfOwner` takes (who, start, n) because the
    // list is unbounded, so asking for the last 25 is a windowed read rather than a full array
    // this page then throws most of away - and a wallet with hundreds of locks must not fire
    // hundreds of follow-up reads at a public RPC on page load either.
    const PAGE = 25;
    readContract(wagmiConfig, { chainId: cfg.chainId, address: locker as Address, abi: PUBLIC_LOCKER_ABI, functionName: "lockCountOfOwner", args: [address] })
      .then(async (countRaw) => {
        const count = Number(countRaw as bigint);
        if (!count) return [] as typeof ids;
        const start = count > PAGE ? count - PAGE : 0;
        const page = (await readContract(wagmiConfig, {
          chainId: cfg.chainId, address: locker as Address, abi: PUBLIC_LOCKER_ABI, functionName: "locksOfOwner",
          args: [address, BigInt(start), BigInt(PAGE)],
        })) as readonly bigint[];
        // Newest first, because that is the one being checked.
        const list = [...(page ?? [])].reverse();
        return await Promise.all(
          list.map(async (id) => {
            const i = (await readContract(wagmiConfig, {
              chainId: cfg.chainId, address: locker as Address, abi: PUBLIC_LOCKER_ABI, functionName: "lockInfo", args: [id],
            })) as { custodial: boolean; kind: number; asset: string; amount: bigint; tokenId: bigint; unlockTime: bigint };
            const erc721 = Number(i.kind) === 1;
            const d = erc721
              ? 0
              : await readContract(wagmiConfig, { chainId: cfg.chainId, address: i.asset as Address, abi: erc20Abi, functionName: "decimals" })
                  .then((x) => Number(x))
                  .catch(() => 18);
            return {
              id: id.toString(),
              unlockTime: Number(i.unlockTime),
              amount: erc721 ? `position #${i.tokenId.toString()}` : `${fmtAmount(i.amount, d)} LP`,
              custodial: !!i.custodial,
            };
          }),
        );
      })
      .then((rows) => live && setIds(rows))
      .catch(() => live && setIds([]));
    return () => {
      live = false;
    };
  }, [locker, address, cfg.chainId]);

  if (!isConnected) {
    return (
      <div className="glass p-4">
        <div className="label">Your locks</div>
        <p className="mt-1.5 text-sm text-mut">Connect a wallet to see your locks.</p>
        <div className="mt-3"><ConnectWallet /></div>
      </div>
    );
  }

  const empty = ids.length === 0 && mine.length === 0;
  return (
    <div className="glass p-4">
      <div className="flex items-center justify-between">
        <span className="label">Your locks</span>
        {!empty && <span className="text-xs tabular-nums text-mut">{ids.length + mine.length}</span>}
      </div>
      {empty ? (
        <p className="mt-1.5 text-sm text-mut">Nothing locked by this wallet on {cfg.label}.</p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {mine.map((m) => (
            <li key={m.address}>
              <Link href={`/lock?token=${m.address}`} className="flex items-center gap-2 rounded-xl border border-white/[0.06] p-2.5 text-sm transition hover:border-white/15">
                <Lock size={13} className="shrink-0 text-warn" />
                <span className="font-semibold">${m.symbol}</span>
                {/* Both lockers are non-custodial and can only ever pay the creator. */}
                <span className="text-[11px] text-mut">launch LP, locked</span>
                <span className="ml-auto num text-[11px] text-mut">{dateOf(m.unlockTime)} · {countdown(m.unlockTime)}</span>
              </Link>
            </li>
          ))}
          {ids.map((r) => (
            <li key={r.id}>
              <Link href={`/lock?id=${r.id}`} className="flex items-center gap-2 rounded-xl border border-white/[0.06] p-2.5 text-sm transition hover:border-white/15">
                <Lock size={13} className={`shrink-0 ${r.custodial ? "text-warn" : "text-acc"}`} />
                <span className="font-semibold">Lock #{r.id}</span>
                <span className="num text-[11px] text-mut">{r.amount}</span>
                {/* The depositor's own irreversible choice, so it belongs in the list rather
                    than one click further in: these rows are how somebody finds the one lock
                    they handed the platform a key to. */}
                <span className={`text-[11px] ${r.custodial ? "text-warn" : "text-mut"}`}>
                  {r.custodial ? "custodial" : "yours alone"}
                </span>
                <span className="ml-auto num text-[11px] text-mut">{dateOf(r.unlockTime)} · {countdown(r.unlockTime)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── lock an LP token ────────────────────────────────────────────────────────────────

function LockForm({ locker }: { locker: string }) {
  const { cfg } = useChain();
  const toast = useToast();
  const { address, isConnected } = useAccount();
  const [lp, setLp] = useState("");
  const [amount, setAmount] = useState("");
  // 3 months by default: ours, stated as ours. The contract accepts any future date.
  const [when, setWhen] = useState<DurationValue>({ kind: "preset", days: 90 });
  const [busy, setBusy] = useState("");
  /** THE DEPOSITOR'S CHOICE, and the contract records it once and for ever - not settable
   *  afterwards by them, by the platform, or by anybody. Defaulted to false because that is
   *  the answer that gives a guarantee rather than a promise, and because a default that
   *  quietly hands the platform a key is the kind of default nobody reads. */
  const [custodial, setCustodial] = useState(false);
  const [fee, setFee] = useState(0n);
  const [paused, setPaused] = useState(false);
  const [bal, setBal] = useState<{ raw: bigint; text: string; decimals: number } | null>(null);
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // Both from the deployment, never from a constant here. THERE IS NO `MIN_LOCK` TO READ:
  // `PlatformLocker` sets no floor on the duration on purpose ("a floor would be false comfort
  // next to a custodial flag"), and this form used to print "min 90d" and refuse dates inside
  // it - a rule the contract has never enforced, quoted as though it had.
  useEffect(() => {
    if (!isAddr(locker)) return;
    readContract(wagmiConfig, { chainId: cfg.chainId, address: locker as Address, abi: PUBLIC_LOCKER_ABI, functionName: "lockFee" })
      .then((f) => live.current && setFee(f as bigint))
      .catch(() => {});
    readContract(wagmiConfig, { chainId: cfg.chainId, address: locker as Address, abi: PUBLIC_LOCKER_ABI, functionName: "locksPaused" })
      .then((p) => live.current && setPaused(Boolean(p)))
      .catch(() => {});
  }, [locker, cfg.chainId]);

  useEffect(() => {
    // Cleared FIRST, on every change of the address. `bal` carries the previous token's
    // decimals and balance, and both are used at submit; leaving them up while the new
    // token's reads are in flight means a paste-then-click scales the amount by the OLD
    // token's decimals (18 against a 6-dp LP is 10^12) and checks it against the OLD
    // balance. `cancelled` covers the same hazard from the other side - two in-flight
    // reads whose answers arrive out of order.
    setBal(null);
    if (!isAddr(lp) || !address) return;
    let cancelled = false;
    Promise.all([
      readContract(wagmiConfig, { chainId: cfg.chainId, address: lp as Address, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
      readContract(wagmiConfig, { chainId: cfg.chainId, address: lp as Address, abi: erc20Abi, functionName: "decimals" }),
    ])
      .then(([b, d]) => !cancelled && live.current && setBal({ raw: b as bigint, decimals: Number(d), text: fmtAmount(b as bigint, Number(d)) }))
      .catch(() => !cancelled && live.current && setBal(null));
    return () => {
      cancelled = true;
    };
  }, [lp, address, cfg.chainId]);

  // Still a UTC-midnight day in unix seconds, as the old date field sent: presets land on the
  // first UTC midnight at or after now + the period, a custom date is that day's UTC midnight.
  const unlockAt = resolveDuration(when, { baseSec: Math.floor(Date.now() / 1000), presetAt: "utc-midnight" }).unlockAt;
  // The contract's ONLY rule about the date (`unlockTime <= block.timestamp` reverts), so it
  // is the only one this form states.
  const tooSoon = !unlockAt || unlockAt <= Math.floor(Date.now() / 1000); // the picker says why

  const submit = useCallback(async () => {
    if (!isAddr(lp) || !amount || !unlockAt) return;
    setBusy("lock");
    try {
      const acct = getAccount(wagmiConfig);
      if (!acct.address) throw new Error("Connect a wallet first.");
      if (acct.chainId !== cfg.chainId) await switchChain(wagmiConfig, { chainId: cfg.chainId });
      // Read decimals here rather than trusting the balance probe: if that probe failed, an
      // assumed 18 on a 6-decimal LP would scale the amount by 10^12 and lock the wallet's
      // entire position instead of the sliver the creator typed.
      const probed = (await readContract(wagmiConfig, {
        chainId: cfg.chainId, address: lp as Address, abi: erc20Abi, functionName: "decimals",
      })) as number;
      // The PROBE, not `bal.decimals`, which is what the sentence above says and what the
      // code did not do: preferring the cached copy handed the scale of whatever token the
      // panel last finished reading to whatever token is in the box now.
      const decimals = Number(probed);
      const raw = parseUnits(amount, decimals);
      if (raw <= 0n) throw new Error("Enter an amount above zero.");
      if (bal && raw > bal.raw) throw new Error(`You hold ${bal.text} of that LP token.`);

      const allowance = (await readContract(wagmiConfig, {
        chainId: cfg.chainId, address: lp as Address, abi: erc20Abi, functionName: "allowance", args: [acct.address, locker as Address],
      })) as bigint;
      if (allowance < raw) {
        const h = await writeContract(wagmiConfig, {
          chainId: cfg.chainId, address: lp as Address, abi: erc20Abi, functionName: "approve", args: [locker as Address, maxUint256],
        });
        await waitForTransactionReceipt(wagmiConfig, { hash: h, chainId: cfg.chainId });
      }
      // Re-read the fee at submit rather than sending the one first paint saw: it is an
      // owner-settable native charge, `msg.value < lockFee` reverts, and a stale zero would
      // fail in the wallet popup after the approval has already been signed.
      const owed = (await readContract(wagmiConfig, {
        chainId: cfg.chainId, address: locker as Address, abi: PUBLIC_LOCKER_ABI, functionName: "lockFee",
      })) as bigint;
      // The beneficiary is msg.sender and is not an argument: this locker pays its depositor
      // and nobody nominates anybody. `custodial` is the argument that matters, and it is the
      // one thing about this lock that can never be changed again.
      const hash = await writeContract(wagmiConfig, {
        chainId: cfg.chainId, address: locker as Address, abi: PUBLIC_LOCKER_ABI, functionName: "lockERC20",
        args: [lp as Address, raw, BigInt(unlockAt), custodial], value: owed,
      });
      await waitForTransactionReceipt(wagmiConfig, { hash, chainId: cfg.chainId });
      toast({ kind: "ok", text: "Locked. It is listed under Your locks." });
      setAmount("");
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage || e?.message || "Lock failed." });
    } finally {
      setBusy("");
    }
  }, [lp, amount, unlockAt, bal, cfg.chainId, locker, custodial, toast]);

  if (!isAddr(locker)) {
    return (
      <div className="glass p-4">
        <div className="label">Lock an LP token</div>
        <p className="mt-1.5 text-sm text-mut">Not deployed on {cfg.label} yet.{cfg.kind !== "move" && " Launch locks still work."}</p>
      </div>
    );
  }

  return (
    <div className="glass p-4">
      <div className="flex items-center justify-between">
        <span className="label">Lock an LP token</span>
        {fee > 0n && <span className="num text-[11px] text-mut">fee {fmtWei(fee, 18, cfg.nativeSymbol)}</span>}
      </div>

      {paused && (
        <p className="mt-1.5 text-[11px] leading-snug text-warn">
          New locks are paused on this locker. Withdrawing a matured lock is never paused.
        </p>
      )}

      {/* THE CHOICE, ASKED BEFORE THE FORM AND NOT AFTER IT. It used to be a sentence
          describing a flag the whole contract carried; it is per lock, it is the depositor's,
          and it is immutable in both directions once signed - so it is a control here, not a
          disclosure. Whoever is about to hand over LP is the person who most needs to decide
          whether they can get it back on their own. */}
      <div className="mt-2 grid grid-cols-2 gap-1.5">
        <button
          type="button"
          onClick={() => setCustodial(false)}
          className={`rounded-xl border p-2 text-left transition ${custodial ? "border-white/[0.06] text-mut hover:border-white/15" : "border-up/50 bg-up/[0.07] text-up"}`}
        >
          <div className="text-[11px] font-bold">Yours alone</div>
          <div className="mt-0.5 text-[10px] leading-snug">Nobody but you can withdraw it, this platform included.</div>
        </button>
        <button
          type="button"
          onClick={() => setCustodial(true)}
          className={`rounded-xl border p-2 text-left transition ${custodial ? "border-warn/50 bg-warn/[0.07] text-warn" : "border-white/[0.06] text-mut hover:border-white/15"}`}
        >
          <div className="text-[11px] font-bold">Custodial</div>
          <div className="mt-0.5 text-[10px] leading-snug">This platform can retrieve it, after announcing the destination.</div>
        </button>
      </div>
      <p className="mt-1.5 text-[11px] leading-snug text-mut">
        Recorded on the lock, never changeable again by you or us.
      </p>

      <div className="mt-3 space-y-2">
        <input
          className="input font-mono"
          placeholder="LP token address (0x…)"
          value={lp}
          onChange={(e) => setLp(e.target.value.trim())}
          aria-label="LP token address"
        />
        <div className="flex items-center gap-2">
          <input
            className="input font-mono"
            inputMode="decimal"
            placeholder="0.0"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, "").replace(/(\..*)\./g, "$1"))}
            aria-label="Amount of LP to lock"
          />
          {bal && (
            <button type="button" onClick={() => setAmount(formatUnits(bal.raw, bal.decimals))} className="btn-ghost btn-sm shrink-0">
              max {bal.text}
            </button>
          )}
        </div>
        <DurationSelect label="Lock for" value={when} onChange={setWhen} custom="date" presetAt="utc-midnight" />
      </div>

      {isConnected ? (
        <button onClick={submit} disabled={!!busy || !isAddr(lp) || !amount || tooSoon || paused} className="btn-primary mt-3 w-full">
          {busy ? "Confirm in your wallet…" : paused ? "New locks are paused" : "Approve and lock"}
        </button>
      ) : (
        <div className="mt-3"><ConnectWallet /></div>
      )}
      <p className="hint mt-2">
        This locker pays only you, the beneficiary. Only you can push the date out.
      </p>
    </div>
  );
}

// ── lookup ──────────────────────────────────────────────────────────────────────────

function Lookup() {
  const [q, setQ] = useState("");
  const target = isAddr(q) ? `/lock?token=${q.trim()}` : /^\d+$/.test(q.trim()) ? `/lock?id=${q.trim()}` : "";
  return (
    <div className="glass p-4">
      <div className="label">Check a lock</div>
      <div className="mt-2 flex items-center gap-2">
        <input
          className="input font-mono"
          placeholder="Token address, or a lock number"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Token address or lock number"
        />
        {target ? (
          <Link href={target} className="btn-primary shrink-0 px-4">Open</Link>
        ) : (
          <button disabled className="btn-primary shrink-0 px-4 opacity-40">Open</button>
        )}
      </div>
    </div>
  );
}

// ── page body ───────────────────────────────────────────────────────────────────────

export function LockPanel({ token, id, lockerOverride }: { token: string; id: string; lockerOverride: string }) {
  const { cfg } = useChain();
  // Two addresses, on purpose. The lookup may be a link's choice and produces a card that says
  // so; the form and the list only ever touch this platform's own deployment.
  const configured = configuredLocker(cfg);
  const lookup = lookupLocker(cfg, lockerOverride);
  const proof = !!token || !!id;

  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="font-display text-2xl font-extrabold tracking-tight">{proof ? "Lock proof" : "Liquidity locks"}</h1>
      <p className="mt-1 text-sm leading-relaxed text-mut">
        {proof
          ? "Read from the chain on load. Share the link as evidence."
          : "Lock LP, or check anyone's lock."}
      </p>

      <div className="mt-4 space-y-3">
        {proof ? (
          <Proof token={token} id={id} locker={lookup} />
        ) : (
          <>
            <Lookup />
            <LockForm locker={configured} />
            <YourLocks locker={configured} />
            {/* SHIPS WITH THE NON-CUSTODIAL TimelockLocker. This used to describe two lockers
                with different powers, because the v3 one could send the position to itself. Once
                both only ever pay the beneficiary, the difference stops existing and one clause
                covers both. If that contract change is reverted, the long version comes back. */}
            <p className="hint flex items-start gap-1.5">
              <Info size={11} className="mt-px shrink-0" />
              <span>
                Unlock pays the creator. We can only push the date out.{" "}
                <Link href="/terms" className="text-acc hover:underline">Terms</Link>
              </span>
            </p>
          </>
        )}
      </div>
    </div>
  );
}
