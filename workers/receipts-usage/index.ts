/**
 * Scheduled Worker: daily receipt storage usage check (FE-46). NOT deployed by this repo's CI or by
 * Pages; an operator deploys it once (see docs/receipts-storage-migration.md, "Usage check").
 *
 * It has no public URL (workers_dev = false in wrangler.toml), no D1 access, and only one binding:
 * the private receipts bucket. Alerts go out through GROK_ALERT_WEBHOOK, which is unset until wired.
 */
import { runUsageCheck, type NotifyEnv, type UsageBucket } from "../../lib/portal/receipts-usage";

export interface Env extends NotifyEnv {
  RECEIPTS: UsageBucket;
}

type ScheduledContext = { waitUntil(promise: Promise<unknown>): void };

const worker = {
  async scheduled(_event: unknown, env: Env, ctx: ScheduledContext): Promise<void> {
    ctx.waitUntil(
      runUsageCheck(env.RECEIPTS, env).then((result) => {
        console.log(
          JSON.stringify({
            receiptsUsage: result.record.level,
            usedBytes: result.record.usedBytes,
            objectCount: result.record.objectCount,
            partial: result.record.partial,
            notify: result.notify,
          })
        );
      })
    );
  },
  async fetch(): Promise<Response> {
    return new Response("not found", { status: 404 });
  },
};

export default worker;
