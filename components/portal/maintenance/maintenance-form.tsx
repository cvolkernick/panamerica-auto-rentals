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
  categoryLabel,
  dueDateForPriority,
  type MaintenanceCategory,
  type MaintenancePriority,
} from "@/lib/portal/maintenance-display";
import { MAINTENANCE_IMPACTS } from "@/lib/portal/maintenance";

const primaryButton =
  "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";

export type MaintenanceFormValues = {
  title: string;
  category: MaintenanceCategory | "";
  priority: MaintenancePriority;
  rentalImpact: (typeof MAINTENANCE_IMPACTS)[number];
  dueDate: string;
  description: string;
};

export function blankMaintenanceForm(today: string): MaintenanceFormValues {
  return {
    title: "",
    category: "",
    priority: "p2",
    rentalImpact: "none",
    dueDate: dueDateForPriority("p2", today),
    description: "",
  };
}

export function MaintenanceForm({
  values,
  errors,
  message,
  today,
  submitting,
  onChange,
  onSubmit,
}: {
  values: MaintenanceFormValues;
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
