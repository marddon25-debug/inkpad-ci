// STARKPad's public fee table (docs page "Fees" section), rendered from the fee schedule (lib/starknet/feeSchedule.ts)
// so the text is the schedule the site runs. No client state: a server component.
import { publicFeeRows, STARKPAD_FEES, type StarkpadFeeSchedule } from "@/lib/starknet/feeSchedule";

export function FeeTable({ schedule = STARKPAD_FEES }: { schedule?: StarkpadFeeSchedule }) {
  const rows = publicFeeRows(schedule);
  return (
    <div className="overflow-x-auto" data-fee-table={schedule.version}>
      <table className="w-full min-w-[28rem] border-collapse text-left text-[13px]">
        <thead>
          <tr className="border-b border-white/[0.08] text-mut">
            <th scope="col" className="py-2 pr-3 font-semibold">What</th>
            <th scope="col" className="py-2 pr-3 font-semibold">Fee</th>
            <th scope="col" className="py-2 font-semibold">Details</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="border-b border-white/[0.06] align-top last:border-b-0" data-fee-row={r.key}>
              <th scope="row" className="py-2 pr-3 font-semibold text-fg">{r.item}</th>
              <td className="num whitespace-nowrap py-2 pr-3 text-fg">{r.fee}</td>
              <td className="py-2 text-mut">{r.note}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
