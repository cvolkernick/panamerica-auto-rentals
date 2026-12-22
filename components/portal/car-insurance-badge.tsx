import {
  INSURANCE_STATUS_LABELS,
  INSURANCE_TYPE_LABELS,
  insuranceBadgeLabel,
  insuranceStatusOf,
  insuranceTone,
  insuranceTypeOf,
  type InsuranceStatus,
  type InsuranceType,
  type InsuranceTone,
} from "@/lib/portal/car-insurance";

const TONE_CLASS: Record<InsuranceTone, string> = {
  emerald: "bg-emerald-500/15 text-emerald-300 ring-emerald-400/40",
  amber: "bg-amber-500/15 text-amber-300 ring-amber-400/40",
  rose: "bg-rose-500/15 text-rose-300 ring-rose-400/40",
  muted: "bg-white/5 text-white/55 ring-white/15",
};

const DOT_CLASS: Record<InsuranceTone, string> = {
  emerald: "bg-emerald-400",
  amber: "bg-amber-400",
  rose: "bg-rose-400",
  muted: "bg-white/35",
};

export type CarInsuranceBadgeProps = {
  insuranceStatus?: InsuranceStatus | string | null;
  insuranceType?: InsuranceType | string | null;
  className?: string;
};

/**
 * Compact car insurance pill (FE-181): coverage status + coverage type, e.g. "Active · Liability & Collision",
 * "Pending · Liability Only", "Uninsured". Emerald = Active, amber = Pending, rose = Uninsured, muted =
 * "Insurance not set". Shown on owner, manager and admin car cards and detail headers.
 */
export function CarInsuranceBadge({ insuranceStatus, insuranceType, className = "" }: CarInsuranceBadgeProps) {
  const status = insuranceStatusOf(insuranceStatus);
  const type = insuranceTypeOf(insuranceType);
  const tone = insuranceTone(status);
  const label = insuranceBadgeLabel(status, type);
  const detail = [
    "Insurance: " + (status ? INSURANCE_STATUS_LABELS[status] : "not set"),
    type ? INSURANCE_TYPE_LABELS[type] : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <span
      data-car-insurance
      data-insurance-status={status ?? "not_set"}
      data-insurance-type={type ?? "not_set"}
      data-insurance-tone={tone}
      title={detail}
      aria-label={detail}
      className={"inline-flex max-w-full items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold leading-5 ring-1 " + TONE_CLASS[tone] + " " + className}
    >
      <span aria-hidden="true" className={"h-1.5 w-1.5 shrink-0 rounded-full " + DOT_CLASS[tone]} />
      <span className="truncate">{label}</span>
    </span>
  );
}

/** Admin form selects: Insurance status and Insurance type. Values are "" for Not set. */
export function CarInsuranceFields({
  idPrefix,
  status,
  type,
  errors = {},
  selectClassName,
  onChange,
}: {
  idPrefix: string;
  status: string;
  type: string;
  errors?: Record<string, string>;
  selectClassName: string;
  onChange: (next: { insuranceStatus: string; insuranceType: string }) => void;
}) {
  return (
    <div className="grid gap-5 sm:grid-cols-2" data-car-insurance-fields>
      <div className="grid gap-2">
        <label htmlFor={idPrefix + "-insurance-status"} className="font-heading tracking-[0.12em] text-white/80 uppercase">
          Insurance status
        </label>
        <select
          id={idPrefix + "-insurance-status"}
          value={status}
          onChange={(event) => onChange({ insuranceStatus: event.target.value, insuranceType: type })}
          className={selectClassName}
          aria-invalid={errors.insuranceStatus ? true : undefined}
        >
          <option value="">Not set</option>
          <option value="active">Active</option>
          <option value="pending">Pending</option>
          <option value="inactive">Uninsured</option>
        </select>
        {errors.insuranceStatus ? <p className="text-sm text-rose-300">{errors.insuranceStatus}</p> : null}
      </div>
      <div className="grid gap-2">
        <label htmlFor={idPrefix + "-insurance-type"} className="font-heading tracking-[0.12em] text-white/80 uppercase">
          Insurance type
        </label>
        <select
          id={idPrefix + "-insurance-type"}
          value={type}
          onChange={(event) => onChange({ insuranceStatus: status, insuranceType: event.target.value })}
          className={selectClassName}
          aria-invalid={errors.insuranceType ? true : undefined}
        >
          <option value="">Not set</option>
          <option value="liability_only">Liability Only</option>
          <option value="full_coverage">Liability &amp; Collision</option>
        </select>
        {errors.insuranceType ? <p className="text-sm text-rose-300">{errors.insuranceType}</p> : null}
      </div>
    </div>
  );
}
