# Portal email notifications

Pluggable outbound email layer in `lib/portal/notifications/`.

- `transport.ts`: `EmailTransport` interface, `ResendTransport` (Resend HTTP API), and
  `UnconfiguredTransport` (logged no-op). `setEmailTransportOverride` injects a mock in tests.
- `registry.ts`: typed event -> template registry. Add an event by adding its payload to
  `NotificationEvents` and calling `registerNotificationTemplate(event, template)`.
- `recipients.ts`: resolves login emails from D1 (`owners.email`; managers via `managers.account_id`;
  admins = `is_admin = 1` or listed in `ADMIN_EMAILS`).
- `dispatch.ts`: sends one message per de-duplicated recipient. Never throws.
- `maintenance.ts`: the three maintenance approval triggers.

## Triggers

| Event | When | Recipients |
| --- | --- | --- |
| `maintenance.owner_approval_requested` | Item newly enters `pending_owner` (created or updated above threshold, or re-requested after a decline with a changed estimate) | Car owner |
| `maintenance.owner_declined` | Owner declines with a reason | Assigned manager (if any) + admins |
| `maintenance.paid_ready_for_service` | Admin marks Paid & Ready for Service | Assigned manager (if any) |

Items that surface as pending only because an admin lowered the threshold (no approval row written) do not send email.

## Configuration (Cloudflare Pages env)

- `RESEND_API_KEY` (encrypted secret)
- `EMAIL_FROM` (verified sender, e.g. `Panamerica Auto <noreply@example.com>`)
- `EMAIL_REPLY_TO` (optional)

If either of the first two is unset, sends are skipped and logged; portal requests are unaffected.
No D1 migration is required.
