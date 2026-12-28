"use client";

import type { FormEvent } from "react";

import { PortalField, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  MAINTENANCE_CATEGORIES,
  MAINTENANCE_PRIORITIES,
  PRIORITY_DEFINITIONS,
  assigneeOptions,
  categoryLabel,
  dueDateForPriority,
  type AssigneeOption,
  type MaintenanceCategory,
  type MaintenanceEditValues,
  type MaintenancePriority,
} from "@/lib/portal/maintenance-display";
import { MAINTENANCE_IMPACTS } from "@/lib/portal/maintenance";
import type { MaintenanceItemJson } from "@/lib/portal/types";

const primaryButton =
  "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";

export type MaintenanceFormValues = {
  title: string;
  category: MaintenanceCategory | "";
  priority: MaintenancePriority;
  rentalImpact: (typeof MAINTENANCE_IMPACTS)[number];
  dueDate: string;
  description: string;
  /** "" is Unassigned. Defaults to the car's current active manager when the form opens. */
  assignedManagerId: string;
  /** Optional dash mileage as typed. */
  odometer: string;
};

export function blankMaintenanceForm(today: string): MaintenanceFormValues {
  return {
    assignedManagerId: "",
    title: "",
    category: "",
    priority: "p2",
    rentalImpact: "none",
    dueDate: dueDateForPriority("p2", today),
    description: "",
    odometer: "",
  };
}

export function MaintenanceForm({
  values,
  errors,
  message,
  today,
  submitting,
  assigneeOptions: assignees = [{ id: "", label: "Unassigned" }],
  onChange,
  onSubmit,
}: {
  values: MaintenanceFormValues;
  assigneeOptions?: AssigneeOption[];
  errors: Record<string, string>;
  message: string;
  today: string;
  submitting: boolean;
  onChange: (values: MaintenanceFormValues) => void;
  onSubmit: (event: FormEvent) => void;
}) {
  function setPriority(priority: MaintenancePriority) {
    onChange({ ...values, priority, dueDate: dueDateForPriority(priority, today) || values.dueDate });
  }
  return (
    <form className="grid gap-4" data-maintenance-form onSubmit={onSubmit}>
      <PortalField id="maintenance-title" label="Title" error={errors.title}>
        <Input id="maintenance-title" className={portalInputClass} value={values.title} onChange={(event) => onChange({ ...values, title: event.target.value })} />
      </PortalField>
      <PortalField id="maintenance-category" label="Category" error={errors.category}>
        <select
          id="maintenance-category"
          className={`${portalInputClass} w-full`}
          value={values.category}
          onChange={(event) => onChange({ ...values, category: event.target.value as MaintenanceCategory })}
        >
          <option value="">Choose</option>
          {MAINTENANCE_CATEGORIES.map((category) => (
            <option key={category} value={category}>
              {categoryLabel(category)}
            </option>
          ))}
        </select>
      </PortalField>
      <PortalField id="maintenance-priority" label="Priority" error={errors.priority}>
        <select
          id="maintenance-priority"
          className={`${portalInputClass} w-full`}
          value={values.priority}
          onChange={(event) => setPriority(event.target.value as MaintenancePriority)}
        >
          {MAINTENANCE_PRIORITIES.map((priority) => (
            <option key={priority} value={priority}>
              {priority} — {PRIORITY_DEFINITIONS[priority]}
            </option>
          ))}
        </select>
      </PortalField>
      <p className="text-sm text-white/60">{PRIORITY_DEFINITIONS[values.priority]}</p>
      <PortalField id="maintenance-impact" label="Rental impact" error={errors.rentalImpact}>
        <select
          id="maintenance-impact"
          className={`${portalInputClass} w-full`}
          value={values.rentalImpact}
          onChange={(event) => onChange({ ...values, rentalImpact: event.target.value as MaintenanceFormValues["rentalImpact"] })}
        >
          {MAINTENANCE_IMPACTS.map((impact) => (
            <option key={impact} value={impact}>
              {impact.replaceAll("_", " ")}
            </option>
          ))}
        </select>
      </PortalField>
      <PortalField id="maintenance-due" label="Due date" error={errors.dueDate}>
        <Input id="maintenance-due" className={portalInputClass} type="date" value={values.dueDate} onChange={(event) => onChange({ ...values, dueDate: event.target.value })} />
      </PortalField>
      <PortalField id="maintenance-assignee" label="Assignee" error={errors.assignedManagerId}>
        <select
          id="maintenance-assignee"
          className={portalInputClass + " w-full"}
          data-maintenance-create-assignee
          value={values.assignedManagerId}
          onChange={(event) => onChange({ ...values, assignedManagerId: event.target.value })}
        >
          {assignees.map((manager) => (
            <option key={manager.id || "none"} value={manager.id}>
              {manager.label}
            </option>
          ))}
        </select>
      </PortalField>
      <PortalField id="maintenance-odometer" label="Dash mileage (mi)" error={errors.odometerMi}>
        <Input
          id="maintenance-odometer"
          className={portalInputClass}
          inputMode="numeric"
          placeholder="Optional, e.g. 64200"
          data-maintenance-odometer
          value={values.odometer}
          onChange={(event) => onChange({ ...values, odometer: event.target.value })}
        />
      </PortalField>
      <PortalField id="maintenance-description" label="Description" error={errors.description}>
        <Textarea id="maintenance-description" className={portalInputClass} value={values.description} onChange={(event) => onChange({ ...values, description: event.target.value })} />
      </PortalField>
      {message ? (
        <p className="text-sm text-white/80" data-maintenance-form-message>
          {message}
        </p>
      ) : null}
      <Button className={primaryButton} type="submit" disabled={submitting}>
        {submitting ? "Saving" : "Add item"}
      </Button>
    </form>
  );
}

const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

export function MaintenanceEditForm({
  item,
  values,
  errors,
  message,
  stale,
  submitting,
  onChange,
  onSubmit,
  onReload,
  onCancel,
}: {
  item: Pick<
    MaintenanceItemJson,
    "id" | "assignedManagerId" | "assigneeName" | "assigneeDrift" | "currentManagerId" | "currentManagerName"
  >;
  values: MaintenanceEditValues;
  errors: Record<string, string>;
  message: string;
  stale: boolean;
  submitting: boolean;
  onChange: (values: MaintenanceEditValues) => void;
  onSubmit: (event: FormEvent) => void;
  onReload: () => void;
  onCancel: () => void;
}) {
  const id = (name: string) => `maintenance-edit-${name}-${item.id}`;
  const managers: AssigneeOption[] = assigneeOptions(item);
  function setPriority(priority: MaintenancePriority) {
    const rentalImpact = priority === "p0" ? "do_not_rent" : values.rentalImpact;
    onChange({ ...values, priority, rentalImpact });
  }
  return (
    <form className="grid gap-4" data-maintenance-edit onSubmit={onSubmit}>
      <PortalField id={id("title")} label="Title" error={errors.title}>
        <Input id={id("title")} className={portalInputClass} value={values.title} onChange={(event) => onChange({ ...values, title: event.target.value })} />
      </PortalField>
      <PortalField id={id("category")} label="Category" error={errors.category}>
        <select
          id={id("category")}
          className={`${portalInputClass} w-full`}
          value={values.category}
          onChange={(event) => onChange({ ...values, category: event.target.value as MaintenanceCategory })}
        >
          {MAINTENANCE_CATEGORIES.map((category) => (
            <option key={category} value={category}>
              {categoryLabel(category)}
            </option>
          ))}
        </select>
      </PortalField>
      <PortalField id={id("priority")} label="Priority" error={errors.priority}>
        <select
          id={id("priority")}
          className={`${portalInputClass} w-full`}
          value={values.priority}
          onChange={(event) => setPriority(event.target.value as MaintenancePriority)}
        >
          {MAINTENANCE_PRIORITIES.map((priority) => (
            <option key={priority} value={priority}>
              {priority} — {PRIORITY_DEFINITIONS[priority]}
            </option>
          ))}
        </select>
      </PortalField>
      <PortalField id={id("impact")} label="Rental impact" error={errors.rentalImpact}>
        <select
          id={id("impact")}
          className={`${portalInputClass} w-full`}
          value={values.rentalImpact}
          onChange={(event) => onChange({ ...values, rentalImpact: event.target.value as MaintenanceEditValues["rentalImpact"] })}
        >
          {MAINTENANCE_IMPACTS.map((impact) => (
            <option key={impact} value={impact}>
              {impact.replaceAll("_", " ")}
            </option>
          ))}
        </select>
      </PortalField>
      <PortalField id={id("due")} label="Due date" error={errors.dueDate}>
        <Input id={id("due")} className={portalInputClass} type="date" value={values.dueDate} onChange={(event) => onChange({ ...values, dueDate: event.target.value })} />
      </PortalField>
      <PortalField id={id("vendor")} label="Vendor" error={errors.vendor}>
        <Input id={id("vendor")} className={portalInputClass} value={values.vendor} onChange={(event) => onChange({ ...values, vendor: event.target.value })} />
      </PortalField>
      <PortalField id={id("assignee")} label="Assignee" error={errors.assignedManagerId}>
        <select
          id={id("assignee")}
          className={`${portalInputClass} w-full`}
          value={values.assignedManagerId}
          onChange={(event) => onChange({ ...values, assignedManagerId: event.target.value })}
        >
          {managers.map((manager) => (
            <option key={manager.id || "none"} value={manager.id}>
              {manager.label}
            </option>
          ))}
        </select>
      </PortalField>
      <PortalField id={id("odometer")} label="Dash mileage (mi)" error={errors.odometerMi}>
        <Input
          id={id("odometer")}
          className={portalInputClass}
          inputMode="numeric"
          placeholder="Optional, e.g. 64200"
          data-maintenance-edit-odometer
          value={values.odometer ?? ""}
          onChange={(event) => onChange({ ...values, odometer: event.target.value })}
        />
      </PortalField>
      <PortalField id={id("estimate")} label="Estimate" error={errors.estimateCents}>
        <Input
          id={id("estimate")}
          className={portalInputClass}
          inputMode="decimal"
          placeholder="0.00"
          value={values.estimate}
          onChange={(event) => onChange({ ...values, estimate: event.target.value })}
        />
      </PortalField>
      {message ? (
        <p className="text-sm text-white/80" data-maintenance-edit-message>
          {message}
        </p>
      ) : null}
      {stale ? (
        <Button className={`${secondaryButton} w-fit`} type="button" data-maintenance-reload onClick={onReload}>
          Reload
        </Button>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button className={primaryButton} type="submit" disabled={submitting}>
          {submitting ? "Saving" : "Save changes"}
        </Button>
        <Button className={secondaryButton} type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
