import { activityLine } from "@/lib/portal/maintenance-display";
import type { MaintenanceEventJson } from "@/lib/portal/types";

export function MaintenanceActivity({ events }: { events: MaintenanceEventJson[] }) {
  return (
    <section aria-labelledby="maintenance-activity-title" data-maintenance-activity>
      <h3 id="maintenance-activity-title" className="font-heading text-xs tracking-[0.16em] text-gold uppercase">
        Activity
      </h3>
      {events.length === 0 ? (
        <p className="mt-3 text-sm text-white/70">No activity yet.</p>
      ) : (
        <ol className="mt-3 grid gap-3">
          {events.map((event) => (
            <li key={event.id} className="text-sm leading-relaxed text-white/80" data-activity-action={event.action}>
              {activityLine(event)}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
