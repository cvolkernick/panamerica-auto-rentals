"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CopyMaintenanceLink } from "@/components/portal/maintenance/copy-maintenance-link";
import {
  OWNER_APPROVAL_LABELS,
  categoryLabel,
  nextStatuses,
  ownerApprovalBadgeClass,
  showDoNotRent,
  statusPrompt,
  STATUS_LABELS,
  type MaintenanceStatus,
} from "@/lib/portal/maintenance-display";
import {
  ODOMETER_INPUT_ERROR,
  isOilChangeItem,
  nextOilChangeDueMi,
  parseOdometerInput,
} from "@/lib/portal/maintenance";
import type { MaintenanceItemJson } from "@/lib/portal/types";

export function formatMiles(mi: number): string {
  return mi.toLocaleString("en-US") + " mi";
}

export function MaintenanceRow({
  item,
  actor,
  selected,
  onSelect,
  onStatus,
}: {
  item: MaintenanceItemJson;
  actor: "admin" | "manager";
  selected: boolean;
  onSelect: () => void;
  onStatus: (status: MaintenanceStatus, odometerMi?: number) => void;
}) {
  const options = nextStatuses(item.status, actor);
  const [askingOdometer, setAskingOdometer] = useState(false);
  const [odometer, setOdometer] = useState("");
  const [odometerError, setOdometerError] = useState("");
  const nextDue = item.status === "completed" ? nextOilChangeDueMi(item) : null;

  function chooseStatus(status: MaintenanceStatus) {
    if (status === "completed" && isOilChangeItem(item)) {
      setOdometer(item.odometerMi === null || item.odometerMi === undefined ? "" : String(item.odometerMi));
      setOdometerError("");
      setAskingOdometer(true);
      return;
    }
    onStatus(status);
  }

  function confirmOilChange() {
    const value = parseOdometerInput(odometer);
    if (value === null || value === undefined) {
      setOdometerError(value === null ? "Enter the dash mileage to complete this oil change." : ODOMETER_INPUT_ERROR);
      return;
    }
    setAskingOdometer(false);
    onStatus("completed", value);
  }

  return (
    <article className="rounded-lg bg-white/5 p-4 ring-1 ring-white/10" data-maintenance-row={item.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <button type="button" className="text-left" onClick={onSelect}>
          <h3 className="text-lg font-bold text-white">{item.title}</h3>
        </button>
        <CopyMaintenanceLink itemId={item.id} compact />
      </div>
      <p className="mt-2 flex flex-wrap gap-2 text-xs text-white/80">
        <span className="rounded-full bg-white/10 px-2 py-1 uppercase">{item.priority}</span>
        <span className="rounded-full bg-white/10 px-2 py-1">{categoryLabel(item.category)}</span>
        <span className="rounded-full bg-white/10 px-2 py-1">{STATUS_LABELS[item.status]}</span>
        {item.overdue ? <span className="rounded-full bg-gold/20 px-2 py-1 text-gold">Overdue</span> : null}
        {showDoNotRent(item) ? (
          <span className="rounded-full bg-red/30 px-2 py-1 text-white" data-do-not-rent>
            Do not rent
          </span>
        ) : null}
        <span className="rounded-full bg-white/10 px-2 py-1" data-assignee>
          {item.assigneeName ? item.assigneeName : "Unassigned"}
          {item.assigneeDrift ? " · assignee no longer manages this car" : ""}
        </span>
        {item.ownerApprovalStatus ? (
          <span
            className={"rounded-full px-2 py-1 " + ownerApprovalBadgeClass(item.ownerApprovalStatus)}
            data-owner-approval-badge={item.ownerApprovalStatus}
          >
            {OWNER_APPROVAL_LABELS[item.ownerApprovalStatus]}
          </span>
        ) : null}
        {nextDue !== null ? (
          <span className="rounded-full bg-gold/20 px-2 py-1 font-semibold text-gold" data-next-oil-change-due>
            Next oil change due: {formatMiles(nextDue)}
          </span>
        ) : null}
      </p>
      {item.ownerApprovalStatus === "owner_declined" && item.ownerDeclineReason ? (
        <p className="mt-2 rounded-md bg-red/15 px-3 py-2 text-sm text-white/90 ring-1 ring-red/30" data-owner-decline-reason>
          <span className="font-semibold text-white">Owner decline reason:</span> {item.ownerDeclineReason}
        </p>
      ) : null}
      {item.dueDate ? <p className="mt-2 text-sm text-white/60">Due {item.dueDate}</p> : null}
      {item.odometerMi !== null && item.odometerMi !== undefined ? (
        <p className="mt-2 text-sm text-white/70" data-maintenance-odometer-readout>
          Odometer: {formatMiles(item.odometerMi)}
        </p>
      ) : null}
      {options.length > 0 ? (
        <label className="mt-3 block text-sm text-white/70">
          Move to
          <select
            className="mt-1 block h-11 w-full rounded-lg border border-white/15 bg-white/5 px-3 text-white"
            data-status-control
            value=""
            onChange={(event) => {
              const status = event.target.value as MaintenanceStatus;
              if (status) chooseStatus(status);
            }}
          >
            <option value="">Choose the next status</option>
            {options.map((status) => (
              <option key={status} value={status}>
                {STATUS_LABELS[status]}
              </option>
            ))}
          </select>
          {options.map((status) => {
            const prompt = statusPrompt(status);
            return prompt ? (
              <span key={status} className="mt-1 block text-xs text-white/50">
                {STATUS_LABELS[status]}: {prompt}
              </span>
            ) : null;
          })}
        </label>
      ) : null}
      {askingOdometer ? (
        <div className="mt-3 grid gap-2 rounded-lg bg-navy p-3 ring-1 ring-gold/40" data-oil-change-odometer-prompt={item.id}>
          <label className="text-sm text-white/80" htmlFor={"oil-odometer-" + item.id}>
            Dash mileage (mi) at this oil change (required)
          </label>
          <Input
            id={"oil-odometer-" + item.id}
            className="h-11 w-full max-w-xs"
            inputMode="numeric"
            placeholder="e.g. 64200"
            value={odometer}
            onChange={(event) => {
              setOdometer(event.target.value);
              if (odometerError) setOdometerError("");
            }}
          />
          {odometerError ? (
            <p role="alert" className="text-xs text-red-300" data-oil-change-odometer-error>
              {odometerError}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="button" className="h-10 bg-red px-4 font-heading text-xs tracking-[0.14em] text-white uppercase hover:bg-red/90" data-oil-change-complete onClick={confirmOilChange}>
              Mark completed
            </Button>
            <Button
              type="button"
              variant="outline"
              className="h-10 border-white/25 bg-transparent px-4 font-heading text-xs tracking-[0.14em] text-white uppercase hover:bg-white/10"
              onClick={() => setAskingOdometer(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {selected ? <p className="sr-only">Selected</p> : null}
    </article>
  );
}
