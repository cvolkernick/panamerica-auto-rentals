import {
  activityContextFromDetail,
  formatActivityEvent,
  type ActivityContext,
} from "@/lib/portal/maintenance-activity";
import type { MaintenanceEventJson, MaintenanceItemJson } from "@/lib/portal/types";

export function MaintenanceActivity({
  events,
  item,
}: {
  events: MaintenanceEventJson[];
  item?: Pick<MaintenanceItemJson, "assignedManagerId" | "assigneeName" | "currentManagerId" | "currentManagerName">;
}) {
  const ctx: ActivityContext | undefined = item ? activityContextFromDetail({ item, events }) : undefined;
  return (
    <details className="group rounded-lg bg-white/5 ring-1 ring-white/10" data-maintenance-activity>
      <summary
        id="maintenance-activity-title"
        className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 font-heading text-xs tracking-[0.16em] text-gold uppercase [&::-webkit-details-marker]:hidden"
      >
        <span>Activity ({events.length})</span>
        <span aria-hidden="true" className="text-white/50 transition-transform group-open:rotate-180">
          ▾
        </span>
      </summary>
      <div className="border-t border-white/10 px-4 py-3">
        {events.length === 0 ? (
          <p className="text-sm text-white/70">No activity yet.</p>
        ) : (
          <ol className="grid gap-3">
            {events.map((event) => {
              const formatted = formatActivityEvent(event, ctx);
              return (
                <li key={event.id} className="text-sm leading-relaxed text-white/80" data-activity-action={event.action}>
                  <p>
                    <span className="font-semibold text-white">{formatted.actor}</span>
                    <span className="text-white/60"> · </span>
                    <span>{formatted.verb}</span>
                  </p>
                  {formatted.details.length > 0 ? (
                    <p className="text-white/75" data-activity-details>
                      {formatted.details.join(" · ")}
                    </p>
                  ) : null}
                  {formatted.note ? <p className="whitespace-pre-wrap text-white/85">{formatted.note}</p> : null}
                  <p className="text-xs text-white/45">{formatted.when}</p>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </details>
  );
}

export function MaintenanceNotes({ events, itemId }: { events: MaintenanceEventJson[]; itemId: number }) {
  const notes = events.filter((event) => event.action === "note" && event.noteText);
  if (notes.length === 0) return null;
  const ctx = activityContextFromDetail({
    item: { assignedManagerId: null, assigneeName: null, currentManagerId: null, currentManagerName: null },
    events,
  });
  return (
    <section aria-labelledby={`maintenance-notes-${itemId}`} data-maintenance-notes>
      <h3 id={`maintenance-notes-${itemId}`} className="font-heading text-xs tracking-[0.16em] text-white/70 uppercase">
        Notes
      </h3>
      <ol className="mt-3 grid gap-3">
        {notes.map((event) => {
          const formatted = formatActivityEvent(event, ctx);
          return (
            <li key={event.id} className="rounded-lg bg-white/5 px-3 py-2 text-sm text-white/85 ring-1 ring-white/10">
              <p className="whitespace-pre-wrap">{formatted.note}</p>
              <p className="mt-1 text-xs text-white/45">
                {formatted.actor} · {formatted.when}
              </p>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
