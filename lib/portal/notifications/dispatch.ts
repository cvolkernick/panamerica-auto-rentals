/**
 * Fault-tolerant notification dispatch. Nothing here throws: a missing transport, a provider
 * error, a template error, or a D1 read failure is logged (without email addresses or bodies)
 * and reported in the returned summary, so the underlying portal request always succeeds.
 */
import type { PortalD1 } from "../d1";
import type { PortalEnv } from "../env";
import { dedupeRecipients, type NotificationRecipient } from "./recipients";
import { renderNotification, type NotificationEvents, type NotificationEventType } from "./registry";
import { resolveEmailTransport, type EmailTransport } from "./transport";

export type DispatchSummary = {
  event: string;
  transport: string;
  attempted: number;
  sent: number;
  skipped: number;
  failed: number;
};

export type DispatchOptions = {
  transport?: EmailTransport;
};

function log(level: "info" | "warn", fields: Record<string, unknown>): void {
  try {
    const line = JSON.stringify({ scope: "portal_notifications", ...fields });
    if (level === "warn") console.warn(line);
    else console.info(line);
  } catch {
    // Logging must never break dispatch.
  }
}

export async function dispatchNotification<K extends NotificationEventType>(
  env: PortalEnv | null | undefined,
  event: K,
  payload: NotificationEvents[K],
  recipients: Array<NotificationRecipient | null | undefined>,
  options?: DispatchOptions
): Promise<DispatchSummary>;
/** Loosely typed form for event types registered outside the built-in NotificationEvents map. */
export async function dispatchNotification(
  env: PortalEnv | null | undefined,
  event: string,
  payload: unknown,
  recipients: Array<NotificationRecipient | null | undefined>,
  options?: DispatchOptions
): Promise<DispatchSummary>;
export async function dispatchNotification<K extends NotificationEventType>(
  env: PortalEnv | null | undefined,
  event: K,
  payload: NotificationEvents[K],
  recipients: Array<NotificationRecipient | null | undefined>,
  options: DispatchOptions = {}
): Promise<DispatchSummary> {
  const summary: DispatchSummary = { event, transport: "none", attempted: 0, sent: 0, skipped: 0, failed: 0 };
  try {
    const targets = dedupeRecipients(recipients);
    summary.attempted = targets.length;
    if (targets.length === 0) {
      log("info", { event, outcome: "no_recipients" });
      return summary;
    }
    const rendered = renderNotification(event, payload);
    if (!rendered) {
      summary.failed = targets.length;
      log("warn", { event, outcome: "no_template" });
      return summary;
    }
    const transport = options.transport ?? resolveEmailTransport(env);
    summary.transport = transport.name;
    if (!transport.configured) {
      summary.skipped = targets.length;
      log("info", { event, transport: transport.name, outcome: "skipped_unconfigured", recipients: targets.length });
      return summary;
    }
    for (const target of targets) {
      try {
        const result = await transport.send({ to: target.email, ...rendered });
        if (result.ok) summary.sent += 1;
        else if (result.skipped) summary.skipped += 1;
        else {
          summary.failed += 1;
          log("warn", { event, transport: transport.name, outcome: "send_failed", error: result.error });
        }
      } catch (error) {
        summary.failed += 1;
        log("warn", {
          event,
          transport: transport.name,
          outcome: "send_threw",
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    return summary;
  } catch (error) {
    summary.failed = Math.max(summary.failed, 1);
    log("warn", { event, outcome: "dispatch_error", error: error instanceof Error ? error.name : "unknown" });
    return summary;
  }
}

/** Run a notification task; swallow and log any error so the caller's HTTP response is unaffected. */
export async function safelyNotify(event: string, task: () => Promise<unknown>): Promise<void> {
  try {
    await task();
  } catch (error) {
    log("warn", { event, outcome: "notification_error", error: error instanceof Error ? error.name : "unknown" });
  }
}

export type { PortalD1 };
