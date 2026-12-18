// The whitepaper's building blocks: sections with deep-linkable anchors, plain paragraphs, and fee
// tables with tabular figures. Server-safe (no hooks), so the page renders as plain HTML.
import clsx from "clsx";
import type { FeeRow, FeeTable } from "@/lib/whitepaper";

/** A top-level section: `id` is its anchor (/whitepaper#id), clear of the sticky header. */
export function Section({ id, n, title, children }: { id: string; n: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="glass scroll-mt-24 p-5 sm:p-6">
      <h2 className="flex items-baseline gap-2.5 font-display text-xl font-extrabold tracking-tight text-white">
        <span className="num text-sm text-acc">{n}</span>
        <a href={`#${id}`} className="tap hover:text-acc">{title}</a>
      </h2>
      <div className="mt-3 space-y-3">{children}</div>
    </section>
  );
}

/** A sub-section with its own anchor. */
export function Sub({ id, title, children }: { id?: string; title: string; children: React.ReactNode }) {
  return (
    <div id={id} className="scroll-mt-24 pt-2">
      <h3 className="font-display text-[15px] font-semibold text-white">
        {id ? <a href={`#${id}`} className="tap hover:text-acc">{title}</a> : title}
      </h3>
      <div className="mt-1.5 space-y-2">{children}</div>
    </div>
  );
}

export const P = ({ children, className, id }: { children: React.ReactNode; className?: string; id?: string }) => (
  <p id={id} className={clsx("text-sm leading-relaxed text-fg/80", className)}>{children}</p>
);

export const B = ({ children }: { children: React.ReactNode }) => <b className="font-semibold text-white">{children}</b>;

export function List({ items }: { items: React.ReactNode[] }) {
  return (
    <ul className="list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-fg/80 marker:text-acc/70">
      {items.map((it, i) => <li key={i}>{it}</li>)}
    </ul>
  );
}

/** A warning box (risks, irreversible things). */
export function Callout({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-warn/35 bg-warn/[0.06] px-4 py-3 text-sm leading-relaxed text-warn">{children}</div>
  );
}

const STATUS_TEXT = { live: "Live", testnet: "Testnet", soon: "Coming soon" } as const;
export function StatusChip({ status }: { status: keyof typeof STATUS_TEXT }) {
  return (
    <span
      className={clsx(
        "inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-1.5 py-px text-[9.5px] font-bold uppercase leading-[1.35] tracking-wide",
        status === "live" ? "border-up/30 bg-up/10 text-up" : status === "soon" ? "border-acc2/35 bg-acc2/10 text-acc2" : "border-white/15 bg-white/[0.05] text-mut",
      )}
    >
      {STATUS_TEXT[status]}
    </span>
  );
}

/** The source a figure is read from, in small print: a constant in this app or a contract. */
function SourceNote({ row }: { row: FeeRow }) {
  const s = row.source;
  return (
    <span className="font-mono text-[10.5px] text-mut/80" title={s.file}>
      {s.name}
      <span className="hidden text-mut/60 md:inline"> · {s.file.split("/").slice(-2).join("/")}</span>
    </span>
  );
}

/** One fee table: what is charged, the rate, who pays and who receives, and where the number lives. */
export function FeeTableView({ table }: { table: FeeTable }) {
  return (
    <div id={table.id} className="scroll-mt-24">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 className="font-display text-[15px] font-semibold text-white">
          <a href={`#${table.id}`} className="tap hover:text-acc">{table.title}</a>
        </h3>
        {table.status && <StatusChip status={table.status} />}
      </div>
      {table.note && <P className="mb-2 text-[13px] text-mut">{table.note}</P>}
      <div className="overflow-x-auto rounded-xl border border-white/[0.07]">
        <table className="w-full min-w-[560px] border-collapse text-left text-[13px]">
          <thead>
            <tr className="border-b border-white/[0.07] bg-white/[0.025]">
              <th scope="col" className="label px-3 py-2 font-medium">Fee</th>
              <th scope="col" className="label px-3 py-2 text-right font-medium">Rate</th>
              <th scope="col" className="label px-3 py-2 font-medium">Paid by / goes to</th>
              <th scope="col" className="label px-3 py-2 font-medium">Set in</th>
            </tr>
          </thead>
          <tbody>
            {table.rows.map((r) => (
              <tr key={r.key} data-fee={r.key} className="border-b border-white/[0.05] align-top last:border-b-0">
                <th scope="row" className="px-3 py-2 font-medium text-fg/90">{r.item}</th>
                <td className="num whitespace-nowrap px-3 py-2 text-right text-white">{r.value}</td>
                <td className="px-3 py-2 text-fg/75">{r.who}</td>
                <td className="px-3 py-2"><SourceNote row={r} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** The table of contents: every section, and the fee tables under Fees. */
export function Toc({ items }: { items: { id: string; n: string; title: string; sub?: { id: string; title: string }[] }[] }) {
  return (
    <nav aria-label="Contents" className="glass p-4 text-sm">
      <div className="label mb-2">Contents</div>
      <ol className="space-y-1.5">
        {items.map((it) => (
          <li key={it.id}>
            <a href={`#${it.id}`} className="tap flex items-baseline gap-2 text-fg/85 hover:text-acc">
              <span className="num w-5 shrink-0 text-xs text-acc">{it.n}</span>
              {it.title}
            </a>
            {it.sub && it.sub.length > 0 && (
              <ol className="mt-1 space-y-1 pl-7">
                {it.sub.map((s) => (
                  <li key={s.id}><a href={`#${s.id}`} className="tap text-[13px] text-mut hover:text-acc">{s.title}</a></li>
                ))}
              </ol>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}
