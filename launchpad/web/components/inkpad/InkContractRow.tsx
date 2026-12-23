/** One of the pad's contracts on the docs page: its name, its address on the explorer, and what it does. No address: "-". */
export function InkContractRow({ name, address, what, explorer }: { name: string; address: string | null; what: string; explorer: string }) {
  return (
    <div className="py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="text-[14px] font-semibold text-fg">{name}</span>
        {address ? <a href={`${explorer}/address/${address}`} target="_blank" rel="noopener noreferrer" className="tap num break-all text-[12.5px] text-acc hover:underline">{address}</a> : <span className="text-[12.5px] text-mut">-</span>}
      </div>
      <p className="mt-0.5 text-[12.5px] text-mut">{what}</p>
    </div>
  );
}
