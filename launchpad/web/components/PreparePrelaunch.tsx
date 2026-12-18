"use client";
import { useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { useChain } from "@/components/ChainProvider";
import { Avatar } from "@/components/ui";
import { Rocket, Globe, XLogo, Telegram, Discord } from "@/components/icons";
import { SECTORS } from "@/lib/sectors";
import { logoFromFile } from "@/lib/client/img";
import { submitPrelaunch, type PrelaunchView } from "@/lib/client/prelaunch";
import { createPresaleClient, setWhitelistClient, whitelistChunkFor } from "@/lib/client/presale";
import { parseAddressList } from "@/lib/addressList";
import { getChain } from "@/lib/chains";

const SOCIALS = [
  { key: "website", Icon: Globe, ph: "https://yourproject.xyz" },
  { key: "twitter", Icon: XLogo, ph: "https://x.com/…" },
  { key: "telegram", Icon: Telegram, ph: "https://t.me/…" },
  { key: "discord", Icon: Discord, ph: "https://discord.gg/…" },
] as const;

// Default the launch date to ~3 days out, for the <input type="datetime-local"> value.
function defaultWhen(): string {
  const d = new Date(Date.now() + 3 * 86400_000);
  d.setSeconds(0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function PreparePrelaunch({ onDone }: { onDone: (p: PrelaunchView) => void }) {
  const { chain } = useChain();
  const { address, isConnected } = useAccount();
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [logo, setLogo] = useState("");
  const [description, setDescription] = useState("");
  const [pitch, setPitch] = useState("");
  const [sector, setSector] = useState("meme");
  const [socials, setSocials] = useState<Record<string, string>>({ website: "", twitter: "", telegram: "", discord: "" });
  const [when, setWhen] = useState(defaultWhen());
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState(""); // progress hint during the 2-step presale flow
  const [err, setErr] = useState("");

  // ---- optional on-chain presale terms (early buyers deposit before launch) ----
  const [presale, setPresale] = useState(false);
  const [createdPresaleId, setCreatedPresaleId] = useState(""); // reuse on retry (avoid orphan presales)
  const [reservedPct, setReservedPct] = useState(10); // % of supply reserved for early buyers (≤25)
  const [perWallet, setPerWallet] = useState(""); // per-wallet base cap ("" = none)
  const [rampMin, setRampMin] = useState(0); // unlock ramp minutes (0 = instant)
  const [launchTaxPct, setLaunchTaxPct] = useState(20); // anti-snipe launch tax START % (0 = off)
  const [baseTaxPct, setBaseTaxPct] = useState(0); // steady tax the launch tax decays TO (%)
  const [launchTaxMin, setLaunchTaxMin] = useState(10); // launch-tax decay window minutes
  const [maxBuyPct, setMaxBuyPct] = useState(1); // public per-tx buy cap % of supply (0 = off)
  const [maxBuyMin, setMaxBuyMin] = useState(5); // max-buy window minutes
  const [gated, setGated] = useState(false); // allowlist: only uploaded wallets may contribute
  const [wlText, setWlText] = useState(""); // pasted / uploaded wallet list
  // Resume by ADDRESS: the list stays editable between attempts, so a numeric offset
  // would skip wallets it had already reported as uploaded.
  const [uploaded, setUploaded] = useState<Set<string>>(new Set());
  const [lpMode, setLpMode] = useState<"lock" | "burn">("lock");
  const nativeSym = (() => { try { return getChain(chain).nativeSymbol; } catch { return "ETH"; } })();
  const taxCapPct = sector === "meme" ? 2 : 6; // contract cap: MEME 2% / UTILITY 6%
  const effBaseTaxPct = Math.min(baseTaxPct, taxCapPct); // what actually reaches the chain
  // The exact on-chain schedule: the launch tax steps DOWN 5% per equal time-slice from
  // `launchTaxPct` to `baseTaxPct` over `launchTaxMin`. Mirrors Launchpad._effectiveTax.
  const taxSchedule = (() => {
    const start = Math.round(launchTaxPct * 100), base = Math.round(Math.min(baseTaxPct, taxCapPct) * 100);
    if (start <= base) return [] as { pct: number; from: number; to: number }[];
    const steps = Math.ceil((start - base) / 500);
    const slice = (launchTaxMin * 60) / steps;
    return Array.from({ length: steps }, (_, i) => ({
      pct: Math.max(base, start - i * 500) / 100,
      from: Math.round(i * slice),
      to: Math.round((i + 1) * slice),
    }));
  })();
  const fmtSecs = (s: number) => (s >= 60 ? `${Math.round(s / 60)}m` : `${s}s`);
  // Live parse of the pasted/uploaded list so the dev sees the exact wallet count
  // (and any junk lines) BEFORE signing anything.
  const wl = useMemo(() => parseAddressList(wlText), [wlText]);
  const wlChunk = (() => { try { return whitelistChunkFor(getChain(chain).chainId); } catch { return whitelistChunkFor(0); } })();
  const wlBatches = Math.ceil(wl.valid.length / wlChunk);

  async function onWalletFile(file?: File) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) return setErr("Wallet list too large - keep it under 2MB.");
    setErr("");
    const text = await file.text();
    // append rather than replace, so several exports can be combined (dupes are dropped)
    setWlText((prev) => (prev.trim() ? `${prev.trim()}\n${text}` : text));
  }

  async function onLogo(file?: File) {
    if (!file) return;
    if (!file.type.startsWith("image/")) return setErr("Pick an image (PNG, JPG, WebP, GIF).");
    if (file.size > 8 * 1024 * 1024) return setErr("Image too large - under 8MB please.");
    setErr("");
    try {
      const out = await logoFromFile(file);
      setLogo(out);
      // logoFromFile never rejects; a too-heavy result is dropped later (on-chain metadata /
      // server) - so warn rather than silently lose the logo the user just previewed.
      if (out.length > 4000) setErr("Heavy logo - previews here, but may fall back to a generated icon on the live token.");
    } catch {
      setErr("Could not read that image.");
    }
  }

  // Minimal on-chain metadata (same shape the launch/token page reads: description/sector/logo).
  function buildMetadata(): string {
    const meta: Record<string, string> = { description: description.slice(0, 300), sector };
    if (logo && logo.length <= 4000) meta.logo = logo; // keep the launch tx under the gas cap
    return `data:application/json;utf8,${JSON.stringify(meta)}`;
  }

  async function submit() {
    setErr("");
    if (!isConnected || !address) return setErr("Connect the creator wallet - it signs the listing.");
    if (!name.trim() || !symbol.trim()) return setErr("Name and symbol are required.");
    const launchAt = Math.floor(new Date(when).getTime() / 1000);
    if (!launchAt || launchAt * 1000 < Date.now()) return setErr("Pick a launch time in the future.");
    if (presale && (reservedPct < 1 || reservedPct > 25)) return setErr("Reserved allocation must be between 1% and 25%.");
    if (presale && maxBuyPct > 0 && (maxBuyPct < 0.1 || maxBuyPct > 100)) return setErr("Open buy cap: 0.1%-100%, or 0 to disable.");
    if (presale && gated && wl.valid.length === 0) return setErr("Add at least one wallet, or turn the allowlist off - anyone can contribute.");
    setBusy(true);
    try {
      // Reuse an already-created presale on retry so a failed step-2 (signature/POST) doesn't
      // mint a SECOND orphaned on-chain presale.
      let presaleId: string | undefined = createdPresaleId || undefined;
      if (presale && !createdPresaleId) {
        // 1) create the on-chain presale (a wallet tx). Deadline == the launch time.
        setStep("Confirm the presale in your wallet…");
        const { id } = await createPresaleClient(
          chain,
          {
            name: name.trim(), symbol: symbol.trim().toUpperCase(), metadataURI: buildMetadata(),
            taxBps: Math.round(Math.min(baseTaxPct, taxCapPct) * 100), lpMode: lpMode === "burn" ? 1 : 0,
            // launch tax only when the START exceeds the BASE; window required in that case
            // compare against the CLAMPED base - the same number the preview draws and
            // the same one submitted as taxBps, so what you see is what launches
            launchTaxBps: launchTaxPct > effBaseTaxPct ? Math.round(launchTaxPct * 100) : 0,
            launchTaxDuration: launchTaxPct > effBaseTaxPct ? launchTaxMin * 60 : 0,
            lockDuration: 90 * 86400, category: sector === "meme" ? 0 : 1,
          },
          {
            reservedBps: Math.round(reservedPct * 100),
            perWalletCap: perWallet.trim() || "0",
            deadline: launchAt,
            unlockRamp: rampMin * 60,
            maxBuyWindow: maxBuyPct > 0 ? maxBuyMin * 60 : 0,
            maxBuyBps: maxBuyPct > 0 ? Math.round(maxBuyPct * 100) : 0,
            whitelistOnly: gated,
          },
        );
        presaleId = id.toString();
        setCreatedPresaleId(presaleId); // remember so a retry doesn't create a second presale
      }
      // 1b) upload the allowlist in wallet-sized batches. `wlDone` is remembered, so a
      // retry after a rejected batch resumes instead of re-sending (and re-paying for)
      // wallets already on-chain.
      if (presale && gated && presaleId) {
        const pending = wl.valid.filter((w) => !uploaded.has(w.toLowerCase()));
        if (pending.length) {
          await setWhitelistClient(chain, presaleId, pending, true, (done, total, batch, batches) => {
            setUploaded((prev) => {
              const next = new Set(prev);
              pending.slice(0, done).forEach((w) => next.add(w.toLowerCase()));
              return next;
            });
            setStep(`Uploading wallets - batch ${batch}/${batches} (${done}/${total})…`);
          });
        }
      }
      // 2) publish the marketing listing (a signature), linking the presale id if any.
      setStep(presale ? "Sign the listing…" : "");
      const p = await submitPrelaunch({ chain, creator: address, name, symbol, logo, description, pitch, sector, socials, launchAt, presaleId });
      onDone(p);
    } catch (e: any) {
      setErr(e?.shortMessage || e?.message || "Failed to publish.");
    } finally {
      setBusy(false);
      setStep("");
    }
  }

  return (
    <div className="glass space-y-4 p-5">
      <div className="flex items-center gap-2">
        <Rocket size={16} className="text-acc" />
        <h2 className="font-display font-bold">Prepare a launch</h2>
      </div>
      <p className="text-xs text-mut">
        A countdown page to market <b>before</b> the token goes live - just a signature, no funds, no gas.
      </p>

      <div className="flex items-center gap-4">
        <Avatar address={address || "0x0"} symbol={symbol || "?"} size={56} logo={logo} />
        <label className="btn-ghost cursor-pointer text-xs">
          {logo ? "Change logo" : "Upload logo"}
          <input aria-label="Upload token logo" type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => onLogo(e.target.files?.[0])} />
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label">Name</span>
          <input className="input mt-1" value={name} maxLength={96} onChange={(e) => setName(e.target.value)} placeholder="Gas Fee Gremlin" />
        </label>
        <label className="block">
          <span className="label">Symbol</span>
          <input className="input mt-1" value={symbol} maxLength={32} onChange={(e) => setSymbol(e.target.value.toUpperCase())} placeholder="GWEI" />
        </label>
      </div>

      <label className="block">
        <span className="label">Launch date & time</span>
        <input type="datetime-local" className="input mt-1" value={when} onChange={(e) => setWhen(e.target.value)} />
      </label>

      <label className="block">
        <span className="label">Sector</span>
        <select
          className="input mt-1"
          value={sector}
          onChange={(e) => {
            const next = e.target.value;
            setSector(next);
            // The cap is sector-dependent (meme 2% / utility 6%). Without this clamp the
            // slider keeps showing a value above the new cap while the launch actually
            // submits the clamped one - and the launch-tax gate below compares against
            // the UNCLAMPED value, so the anti-snipe tax can silently end up disabled.
            const cap = next === "meme" ? 2 : 6;
            setBaseTaxPct((v) => Math.min(v, cap));
          }}
        >
          {SECTORS.map((s) => (
            <option key={s.id} value={s.id}>{s.label}</option>
          ))}
        </select>
      </label>

      <label className="block">
        <span className="label">Tagline</span>
        <input className="input mt-1" value={description} maxLength={200} onChange={(e) => setDescription(e.target.value)} placeholder="One line that sells it." />
      </label>

      <label className="block">
        <span className="label">Pitch (optional)</span>
        <textarea className="input mt-1 min-h-[90px]" value={pitch} maxLength={2000} onChange={(e) => setPitch(e.target.value)} placeholder="What it is, why now, the plan." />
      </label>

      <div className="grid gap-2 sm:grid-cols-2">
        {SOCIALS.map((s) => (
          <label key={s.key} className="flex items-center gap-2">
            <s.Icon size={14} className="shrink-0 text-mut" />
            <input className="input" value={socials[s.key]} onChange={(e) => setSocials({ ...socials, [s.key]: e.target.value })} placeholder={s.ph} />
          </label>
        ))}
      </div>

      {/* ---- optional on-chain presale ---- */}
      <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3">
        <label className="flex cursor-pointer items-start gap-3">
          <input type="checkbox" checked={presale} onChange={(e) => setPresale(e.target.checked)} className="mt-1 h-4 w-4 accent-[color:var(--acc)]" />
          <div>
            <div className="text-sm font-semibold">Open an on-chain presale</div>
            <div className="text-[11px] text-mut">Early buyers deposit {nativeSym} <b>before</b> launch and split a reserved slice of supply at one shared average price.</div>
          </div>
        </label>

        {presale && (
          <div className="mt-3 space-y-3 border-t border-white/[0.06] pt-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="label">Reserved for early buyers · {reservedPct}%</span>
                <input type="range" min={1} max={25} value={reservedPct} onChange={(e) => setReservedPct(+e.target.value)} className="mt-2 w-full accent-[color:var(--acc)]" />
                <span className="text-[11px] text-mut">of total supply (max 25%)</span>
              </label>
              <label className="block">
                <span className="label">Per-wallet cap ({nativeSym})</span>
                <input className="input mt-1 font-mono" inputMode="decimal" value={perWallet} onChange={(e) => setPerWallet(e.target.value.replace(/[^0-9.]/g, "").replace(/^0+(?=\d)/, "").replace(/(\..*)\./g, "$1"))} placeholder="0 = no cap" />
              </label>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="label">Unlock ramp · {rampMin === 0 ? "instant" : `${rampMin} min`}</span>
                <input type="range" min={0} max={60} step={5} value={rampMin} onChange={(e) => setRampMin(+e.target.value)} className="mt-2 w-full accent-[color:var(--acc)]" />
                <span className="text-[11px] text-mut">buyers’ tokens vest over this</span>
              </label>
              <div>
                <span className="label">LP</span>
                <div className="mt-1 grid grid-cols-2 gap-2">
                  {(["lock", "burn"] as const).map((m) => (
                    <button key={m} type="button" onClick={() => setLpMode(m)} aria-pressed={lpMode === m}
                      className={`rounded-lg border p-2 text-xs capitalize transition ${lpMode === m ? "border-acc/60 bg-acc/5 text-fg" : "border-white/[0.08] text-mut hover:border-white/20"}`}>{m}</button>
                  ))}
                </div>
              </div>
            </div>

            {/* ---- deep launch-tax designer ---- */}
            <div className="rounded-lg border border-warn/20 bg-warn/[0.03] p-3">
              <div className="mb-2 text-xs font-semibold text-warn">Anti-snipe launch tax</div>
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="block">
                  <span className="label">Start · {launchTaxPct === 0 ? "off" : `${launchTaxPct}%`}</span>
                  <input type="range" min={0} max={30} step={1} value={launchTaxPct} onChange={(e) => setLaunchTaxPct(+e.target.value)} className="mt-2 w-full accent-warn" />
                </label>
                <label className="block">
                  <span className="label">Settles to · {effBaseTaxPct}%</span>
                  <input type="range" min={0} max={taxCapPct} step={0.5} value={baseTaxPct} onChange={(e) => setBaseTaxPct(+e.target.value)} className="mt-2 w-full accent-warn" />
                  <span className="text-[10px] text-mut">steady tax (cap {taxCapPct}%)</span>
                </label>
                <label className="block">
                  <span className="label">Over · {launchTaxMin < 60 ? `${launchTaxMin} min` : `${(launchTaxMin / 60).toFixed(launchTaxMin % 60 ? 1 : 0)} h`}</span>
                  <input type="range" min={1} max={360} step={1} value={launchTaxMin} onChange={(e) => setLaunchTaxMin(+e.target.value)} className="mt-2 w-full accent-warn" />
                </label>
              </div>
              {/* live schedule preview - the exact stepped decay */}
              {taxSchedule.length > 0 ? (
                <div className="mt-2 flex flex-wrap items-center gap-1 text-[11px]">
                  {taxSchedule.map((s, i) => (
                    <span key={i} className="rounded bg-warn/10 px-1.5 py-0.5 font-mono text-warn" title={`${fmtSecs(s.from)}-${fmtSecs(s.to)}`}>{s.pct}%</span>
                  ))}
                  <span className="text-mut">→</span>
                  <span className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-mut">{Math.min(baseTaxPct, taxCapPct)}% base</span>
                  <span className="ml-1 text-mut">· 5% steps, ~{fmtSecs(Math.round((launchTaxMin * 60) / taxSchedule.length))} each</span>
                </div>
              ) : (
                <div className="mt-2 text-[11px] text-mut">No launch tax - raise start above base to enable.</div>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="label">Open buy cap · {maxBuyPct === 0 ? "off" : `${maxBuyPct}% of supply`}</span>
                <input type="range" min={0} max={5} step={0.5} value={maxBuyPct} onChange={(e) => setMaxBuyPct(+e.target.value)} className="mt-2 w-full accent-[color:var(--acc)]" />
              </label>
              <label className="block">
                <span className="label">Cap window · {maxBuyMin} min</span>
                <input type="range" min={1} max={60} step={1} value={maxBuyMin} onChange={(e) => setMaxBuyMin(+e.target.value)} disabled={maxBuyPct === 0} className="mt-2 w-full accent-[color:var(--acc)] disabled:opacity-40" />
                <span className="text-[11px] text-mut">how long the per-buy cap holds after launch</span>
              </label>
            </div>
            {/* ---- allowlist: bulk-upload the wallets that may buy pre-launch ---- */}
            <div className="rounded-lg border border-acc/20 bg-acc/[0.03] p-3">
              <label className="flex cursor-pointer items-start gap-3">
                <input type="checkbox" checked={gated} onChange={(e) => setGated(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[color:var(--acc)]" />
                <div>
                  <div className="text-xs font-semibold text-acc">Allowlist only</div>
                  <div className="text-[11px] text-mut">Only wallets you upload can contribute.</div>
                </div>
              </label>

              {gated && (
                <div className="mt-3 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="btn-ghost cursor-pointer text-xs focus-within:ring-2 focus-within:ring-acc/60">
                      Upload CSV / TXT
                      <input type="file" accept=".csv,.txt,text/csv,text/plain" className="sr-only"
                        onChange={(e) => { onWalletFile(e.target.files?.[0]); e.currentTarget.value = ""; }} />
                    </label>
                    {wlText.trim() && (
                      <button type="button" className="btn-ghost text-xs text-danger" onClick={() => { setWlText(""); setUploaded(new Set()); }}>Clear</button>
                    )}
                    <span className="ml-auto font-mono text-xs">
                      <b className={wl.valid.length ? "text-acc" : "text-mut"}>{wl.valid.length}</b> <span className="text-mut">wallets</span>
                    </span>
                  </div>
                  <textarea
                    className="input min-h-[96px] font-mono text-[11px]"
                    value={wlText}
                    onChange={(e) => setWlText(e.target.value)}
                    placeholder={"0xAbC…  (one per line, or a CSV column)\n0xDeF…"}
                  />
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-mut">
                    {wl.duplicates > 0 && <span>{wl.duplicates} duplicate{wl.duplicates > 1 ? "s" : ""} dropped</span>}
                    {wl.invalidCount > 0 && (
                      <span className="text-danger" title={wl.invalid.join("\n")}>{wl.invalidCount} invalid line{wl.invalidCount > 1 ? "s" : ""} skipped</span>
                    )}
                    {wl.valid.length > 0 && (
                      <span className="ml-auto">
                        {wlBatches > 1 ? `${wlBatches} wallet transactions (${wlChunk} per batch)` : "1 wallet transaction"}
                      </span>
                    )}
                  </div>
                  {uploaded.size > 0 && uploaded.size < wl.valid.length && (
                    <p className="text-[11px] text-warn">{uploaded.size} already uploaded - a retry sends only the rest.</p>
                  )}
                  <p className="text-[11px] text-mut">Add wallets later on the presale page. Removing one blocks new deposits only - never a bought allocation.</p>
                </div>
              )}
            </div>

            <p className="text-[11px] text-mut">Presale = a wallet transaction (gas) + a signature. Anyone can finalize at the deadline.</p>
          </div>
        )}
      </div>

      {err && <p className="text-sm text-danger">{err}</p>}
      <button className="btn-primary w-full" onClick={submit} disabled={busy}>
        {busy ? (step || "Publishing…") : presale ? "Open presale + publish" : "Publish prelaunch"}
      </button>
    </div>
  );
}
