/**
 * Which owner accounts the payout token may read and pay out for.
 *
 * Checked-in config on purpose, not an env var: the token holder (and anyone who can set Pages env vars by
 * mistake) cannot widen it, a change is a reviewed PR plus a deploy, and the list is only owner row ids, which
 * are not secret and carry no name or email. An empty list fails closed (every owner answers 404).
 *
 * 6 is the owners.id of Chris's own owner account (read from prod with a SELECT, 2026-12-09).
 */
export const TEAM_PAYOUT_OWNER_IDS: readonly number[] = [6];

export function teamPayoutOwnerAllowed(ownerId: number): boolean {
  return TEAM_PAYOUT_OWNER_IDS.includes(ownerId);
}
