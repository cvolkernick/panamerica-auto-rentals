/**
 * Statement month locks (FE-76). See migrations/0028_statement_month_locks.sql.
 * Before the migration every read returns no locks, so statements are unchanged.
 */
import type { PortalD1 } from "./d1";
import type { MonthLock } from "./payout-statements";

export type LockKind = "manager" | "car";

export type LockRow = {
  id: number;
  subject_kind: LockKind;
  subject_id: number;
  month: string;
  locked_cents: number;
  note: string | null;
  created_at: string;
  created_by: number;
};

export function isMissingLocksTable(error: unknown): boolean {
  return /no such table:\s*(main\.)?statement_month_locks/i.test(error instanceof Error ? error.message : String(error));
}

export async function listLockRows(db: PortalD1, kind: LockKind, subjectId: number): Promise<LockRow[]> {
  try {
    return (
      await db
        .prepare(
          `SELECT id, subject_kind, subject_id, month, locked_cents, note, created_at, created_by
             FROM statement_month_locks WHERE subject_kind = ? AND subject_id = ? ORDER BY month`
        )
        .bind(kind, subjectId)
        .all<LockRow>()
    ).results;
  } catch (error) {
    if (isMissingLocksTable(error)) return [];
    throw error;
  }
}

export async function listLocks(db: PortalD1, kind: LockKind, subjectId: number): Promise<MonthLock[]> {
  return (await listLockRows(db, kind, subjectId)).map((row) => ({ month: row.month, lockedCents: Number(row.locked_cents) }));
}

export async function insertLock(
  db: PortalD1,
  lock: { kind: LockKind; subjectId: number; month: string; lockedCents: number; note: string | null },
  actorId: number
): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO statement_month_locks (subject_kind, subject_id, month, locked_cents, note, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(lock.kind, lock.subjectId, lock.month, lock.lockedCents, lock.note, actorId)
    .run();
  return Number(result.meta.last_row_id);
}
