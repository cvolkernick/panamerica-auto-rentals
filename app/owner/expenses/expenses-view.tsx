import {
  Donut,
  EmptyFleet,
  ExpenseTable,
  money,
  OpenMonthBanner,
  Panel,
  rate,
  SERIES_COLORS,
  Tile,
} from "@/components/portal/owner-ui";
import { formatMonthLabel } from "@/lib/portal/ledger";
import type { OwnerExpensesJson } from "@/lib/portal/owner-analytics-json";

/**
 * Owner expenses (mockup 03). Fleet management shows as its own statement-based line with no tier
 * % (Chris 12/6 #3). Income is already net of platform fees, so there is no platform-fee expense
 * line (it would count the fee twice). Receipts open through /api/portal/files/:id, which checks
 * that the file belongs to one of the owner's own expenses.
 */
const BUCKET_COLORS: Record<string, string> = {
  fleet_management: SERIES_COLORS[0],
  insurance: SERIES_COLORS[2],
  maintenance: SERIES_COLORS[5],
  cleaning: SERIES_COLORS[3],
  fuel: SERIES_COLORS[4],
  tolls: SERIES_COLORS[6],
  other: SERIES_COLORS[7],
};

export function OwnerExpensesView({ data }: { data: OwnerExpensesJson }) {
  if (!data.hasCars) return <EmptyFleet />;
  const t = data.totals;
  const monthName = formatMonthLabel(data.month);
  return (
    <div data-owner-expenses className="mt-6">
      {data.open ? <OpenMonthBanner month={data.month} /> : null}
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Tile label="Total expenses" accent="royal" value={money(t.totalCents)} note={`${t.lineCount} line item${t.lineCount === 1 ? "" : "s"} in ${monthName}`} />
        <Tile label="Receipts on file" accent="gold" value={`${t.receiptsOnFile} of ${t.receiptsOf}`} note="Fleet management lines are statement-based" />
        <Tile label="Operating costs" accent="green" value={money(t.operatingCents)} note="Insurance, service, cleaning, fuel, tolls" />
        <Tile label="Fleet management" accent="royal" value={money(t.feeCents)} note="Statement line" />
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Panel id="by-category" title="Expenses by category" subtitle={`Share of ${monthName} costs on your vehicles`} accent="red">
          {data.categories.length === 0 ? (
            <p className="mt-4 text-sm text-white/60">No expenses this month.</p>
          ) : (
            <div className="mt-4 flex flex-col items-center gap-6 sm:flex-row">
              <Donut
                title={`Expenses by category: ${data.categories.map((c) => `${c.label} ${money(c.cents)}`).join(", ")}`}
                centerValue={rate(t.totalCents)}
                centerLabel="Total expenses"
                segments={data.categories.map((c) => ({ label: c.label, cents: c.cents, color: BUCKET_COLORS[c.key] ?? SERIES_COLORS[7] }))}
              />
              <table className="w-full text-sm">
                <caption className="sr-only">Expenses by category</caption>
                <tbody>
                  {data.categories.map((c) => (
                    <tr key={c.key} data-category-row={c.key}>
                      <th scope="row" className="py-1.5 text-left font-normal text-white/80">
                        <span aria-hidden className="mr-2 inline-block size-2.5 rounded-full" style={{ background: BUCKET_COLORS[c.key] }} />
                        {c.label}
                      </th>
                      <td className="py-1.5 text-right font-semibold text-white tabular-nums">{money(c.cents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel id="includes" title="What this includes" subtitle={`Costs applied to your ${monthName} statement`}>
          <dl className="mt-4">
            {data.includes.map((row) => (
              <div key={row.key} data-includes-row={row.key} className="flex items-baseline justify-between gap-3 border-b border-white/5 py-2.5">
                <dt className="text-sm text-white/70">{row.label}</dt>
                <dd className="text-sm font-semibold text-white tabular-nums">{money(row.cents)}</dd>
              </div>
            ))}
            <div className="flex items-baseline justify-between gap-3 pt-4">
              <dt className="text-sm text-white/80">Total expenses</dt>
              <dd className="font-heading text-2xl font-bold text-white tabular-nums">{money(t.totalCents)}</dd>
            </div>
          </dl>
        </Panel>
      </div>

      <Panel id="itemized" title="Itemized expenses" subtitle={`${monthName} · receipts attached where available`} accent="royal" className="mt-6">
        <ExpenseTable rows={data.items} showVehicle />
      </Panel>
    </div>
  );
}
