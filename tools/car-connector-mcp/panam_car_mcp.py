"""Panamerica car connector: stdio MCP server over the portal team API.

Team agents read and write car records through /api/portal/team/* with one scoped
service token (PANAM_TEAM_TOKEN or PANAM_TEAM_TOKEN_FILE) and their own name
(PANAM_AGENT_NAME), which the portal stores on every write in its write log.

Scope: list/read cars, edit car details, list/add/edit expenses, list income and
add/edit manual income, read statements and the write log, and remove an entry
the connector itself created (for corrections). No car create or delete, no owner
moves, no payouts, no period close, no guest data. Receipt photos are read by the
caller before calling; this server only takes structured fields. A receipt FILE (PDF, JPG, PNG or HEIC, up to
10 MB, from a local path) can be attached to a car expense or a business expense for reference: the portal stores
it privately and never reads it; download it again with the receipt tools (never a public URL). Trip imports (full team
token only): stage a Wheelbase (2 CSVs) or Turo (1 CSV) preview from local files, resolve
rows, commit or discard; the portal strips guest data from every import response.

Env:
  PANAM_TEAM_TOKEN       bearer token (else read from PANAM_TEAM_TOKEN_FILE)
  PANAM_TEAM_TOKEN_FILE  default ~/.config/panam-car-connector/token (mode 600). The owner balance and payout
                         tools need a payout token (its own file, e.g. ~/.config/panam-car-connector/payout-token)
  PANAM_PAYOUT_TOKEN_FILE  optional, e.g. ~/.config/panam-car-connector/ops-payout-token (mode 600). When set,
                         panam_get_owner_balance and panam_record_owner_payout read their bearer token from this
                         file ONLY (no fallback to the team token, so a bad file is an error, not a wrong-token
                         call) and every other tool keeps using PANAM_TEAM_TOKEN / PANAM_TEAM_TOKEN_FILE. When unset,
                         one token serves every tool, exactly as before.
  PANAM_AGENT_NAME       required; the calling agent's name, e.g. "Forge"
  PANAM_API_BASE         default https://www.panamericafleet.com
  PANAM_TIMEOUT          seconds, default 20
"""
from __future__ import annotations

import base64
import datetime as _dt
import json
import os
import re
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

DEFAULT_BASE = "https://www.panamericafleet.com"
DEFAULT_TOKEN_FILE = "~/.config/panam-car-connector/token"
EXPENSE_CATEGORIES = (
    "maintenance", "cleaning", "tolls", "insurance", "fuel",
    "registration", "parking", "supplies", "other",
)
MAX_ENTRY_CENTS = 5_000_000  # keep equal to lib/portal/team-store.ts and connector-capabilities.ts
RECEIPT_MAX_BYTES = 10 * 1024 * 1024  # keep equal to MAX_RECEIPT_BYTES in lib/portal/receipts.ts
CAR_PHOTO_MAX_BYTES = 5 * 1024 * 1024  # keep equal to MAX_CAR_PHOTO_BYTES in lib/portal/car-photos.ts
BUSINESS_NAME_MAX = 120  # keep equal to lib/portal/business-financials.ts
BUSINESS_CATEGORY_MAX = 60
BUSINESS_NOTE_MAX = 500
MAINTENANCE_CATEGORIES = (
    "tires", "brakes", "battery", "oil_fluids", "ac_climate", "engine_drivetrain", "ev_hv",
    "electrical", "body_glass", "safety_recall", "inspection_registration", "cleaning_detail", "other",
)
MAINTENANCE_PRIORITIES = ("p0", "p1", "p2", "p3")
MAINTENANCE_IMPACTS = ("none", "rent_with_caution", "do_not_rent")
MAINTENANCE_STATUSES = (
    "reported", "assigned", "quoted", "in_progress", "completed", "blocked", "canceled",
)
MAINTENANCE_LINK_TYPES = ("expense", "expense_request_entry")
MAINTENANCE_DOCUMENT_KINDS = ("quote", "invoice", "receipt", "other")
MAINTENANCE_VENDOR_MAX = 120  # keep equal to VENDOR_MAX in lib/portal/maintenance.ts
MAINTENANCE_BLOCKED_REASON_MAX = 200  # keep equal to BLOCKED_REASON_MAX in lib/portal/maintenance.ts
# Fields panam_update_maintenance can clear (send null). Title, category, priority, rental impact and status
# always have a value, so they cannot be cleared.
MAINTENANCE_CLEARABLE = {
    "description": "description", "assigned_manager_id": "assignedManagerId", "blocked_reason": "blockedReason",
    "due_date": "dueDate", "scheduled_date": "scheduledDate", "vendor": "vendor", "estimate_cents": "estimateCents",
    "actual_cents": "actualCents", "odometer_mi": "odometerMi", "completed_date": "completedDate",
    "resolution_note": "resolutionNote",
}
_MONTH = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")


class CarConnectorError(RuntimeError):
    """Error safe to surface to the MCP client (never contains the token)."""


def _base_url() -> str:
    return os.environ.get("PANAM_API_BASE", DEFAULT_BASE).rstrip("/")


def _payout_token_file() -> str:
    return os.environ.get("PANAM_PAYOUT_TOKEN_FILE", "").strip()


def _token(payout: bool = False) -> str:
    """Bearer token for a call. payout=True is the owner balance and payout tools: when PANAM_PAYOUT_TOKEN_FILE
    is set they use that file only (never the team token); otherwise they use the team token like every tool."""
    payout_file = _payout_token_file() if payout else ""
    if payout_file:
        try:
            tok = Path(os.path.expanduser(payout_file)).read_text().strip()
        except OSError:
            tok = ""
        if not tok:
            raise CarConnectorError("No payout token: PANAM_PAYOUT_TOKEN_FILE is set but the file is missing or empty")
        return tok
    tok = os.environ.get("PANAM_TEAM_TOKEN", "").strip()
    if tok:
        return tok
    path = Path(os.path.expanduser(os.environ.get("PANAM_TEAM_TOKEN_FILE", DEFAULT_TOKEN_FILE)))
    try:
        tok = path.read_text().strip()
    except OSError:
        tok = ""
    if not tok:
        raise CarConnectorError(
            "No team token: set PANAM_TEAM_TOKEN or PANAM_TEAM_TOKEN_FILE"
        )
    return tok


def _agent() -> str:
    name = os.environ.get("PANAM_AGENT_NAME", "").strip()
    if not name or len(name) > 80:
        raise CarConnectorError("Set PANAM_AGENT_NAME to the calling agent's name (1-80 characters)")
    return name


def _check_month(month: str | None) -> dict[str, str] | None:
    if month in (None, ""):
        return None
    if not _MONTH.match(month):
        raise CarConnectorError(f"month must be YYYY-MM, got {month!r}")
    return {"month": month}


def _check_date(name: str, value: str | None) -> None:
    if value is None:
        return
    try:
        _dt.date.fromisoformat(value)
    except (TypeError, ValueError):
        raise CarConnectorError(f"{name} must be YYYY-MM-DD, got {value!r}") from None


def _check_cents(name: str, value: Any, *, positive: bool = True) -> None:
    if value is None:
        return
    if isinstance(value, bool) or not isinstance(value, int):
        raise CarConnectorError(f"{name} must be a whole number of cents")
    if value < (1 if positive else 0):
        raise CarConnectorError(f"{name} must be {'positive' if positive else 'zero or more'}")
    if value > MAX_ENTRY_CENTS:
        raise CarConnectorError(f"{name} is over the per-entry cap of {MAX_ENTRY_CENTS} cents")


def _error_code(resp: httpx.Response) -> str | None:
    try:
        body = resp.json()
    except ValueError:
        return None
    return body.get("error") if isinstance(body, dict) else None


def _error_reason(resp: httpx.Response) -> str | None:
    try:
        body = resp.json()
    except ValueError:
        return None
    return body.get("reason") if isinstance(body, dict) else None


_IMPORT_CONFLICTS = {
    "unresolved_rows": "the import still has unmatched or ambiguous rows. Match each one to a car "
                       "(panam_resolve_import_row action=match) or skip it, then commit again.",
    "bad_row": "a matched row is missing its payout, date, status or trip id. Skip that row, or fix the CSV and "
               "upload it again.",
    "import_closed": "this import is already committed or discarded. Upload the CSVs again for a new preview.",
    "not_invalid": "only an invalid (or skipped) row can be discarded. Skip it first, or match it to a car.",
}


def request(method: str, path: str, *, params: dict | None = None, body: dict | None = None,
            transport: httpx.BaseTransport | None = None, payout: bool = False,
            files: dict | None = None, data: dict | None = None, raw: bool = False,
            extra_headers: dict | None = None) -> Any:
    """Call the team API and return the decoded JSON. payout=True picks the payout token (see _token).
    files/data send multipart/form-data instead of JSON (receipt uploads). raw=True returns the httpx.Response
    (receipt downloads) after the same error checks."""
    url = f"{_base_url()}/api/portal/team{path}"
    token = _token(payout)
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "X-Agent-Name": quote(_agent(), safe=" ._-()"),
    }
    if extra_headers:
        headers.update(extra_headers)
    kwargs: dict[str, Any] = {"timeout": float(os.environ.get("PANAM_TIMEOUT", "20"))}
    if transport is not None:
        kwargs["transport"] = transport
    try:
        with httpx.Client(**kwargs) as client:
            if files is not None:
                resp = client.request(method, url, params=params or None, files=files, data=data, headers=headers)
            else:
                resp = client.request(method, url, params=params or None, json=body, headers=headers)
    except httpx.TimeoutException:
        raise CarConnectorError(f"Portal API timed out: {url}") from None
    except (httpx.TransportError, OSError) as exc:
        raise CarConnectorError(
            f"Portal API unreachable at {url} ({type(exc).__name__}); check PANAM_API_BASE"
        ) from None
    if resp.status_code == 401:
        raise CarConnectorError("Portal returned 401 Unauthorized: team token missing, wrong or rotated")
    if resp.status_code == 403 and _error_reason(resp) == "maintenance_token_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: maintenance needs the full team token, or the read token for GET. "
            "Nothing was read or saved."
        )
    if resp.status_code == 403 and _error_code(resp) == "read_only_token":
        raise CarConnectorError(
            f"Portal refused {method} {path}: this team token is read-only, so writes are not allowed. "
            "Nothing was saved."
        )
    if resp.status_code == 403 and _error_reason(resp) == "approval_required":
        raise CarConnectorError(
            f"Portal refused {method} {path}: an admin has not approved this write. Nothing was saved. "
            "Expenses go through propose -> admin approval in the portal -> commit."
        )
    if resp.status_code == 403 and _error_reason(resp) == "payout_token_only":
        raise CarConnectorError(
            f"Portal refused {method} {path}: the owner balance and payout routes need a payout token "
            "(set PANAM_PAYOUT_TOKEN_FILE), not this one. Nothing was saved."
        )
    if resp.status_code == 403 and _error_reason(resp) == "payout_token_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: a payout token can only read an owner's fleet statement and "
            "record that owner's payout. Nothing was saved."
        )
    if resp.status_code == 409 and _error_reason(resp) == "duplicate_reference":
        raise CarConnectorError(
            f"Portal refused {method} {path}: a payout with this reference already exists. Nothing was saved. "
            f"Read the statement to see it. {resp.text[:200]}"
        )
    if resp.status_code == 422 and _error_code(resp) == "amount_exceeds_due":
        raise CarConnectorError(
            f"Portal refused {method} {path}: the payout is more than the owner is currently owed for that month. "
            f"Nothing was saved. Read the owner balance again and use amountDueCents. {resp.text[:200]}"
        )
    if resp.status_code == 422 and _error_code(resp) == "invalid_amount":
        raise CarConnectorError(
            f"Portal refused {method} {path}: a payout must be a positive whole number of cents. Nothing was saved."
        )
    if resp.status_code == 403 and _error_reason(resp) == "renter_charges_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: renter charges need the full team token, or the expense token for "
            "create, log attempt and read. Nothing was read or saved."
        )
    if resp.status_code == 403 and _error_reason(resp) == "renter_charge_status_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: waiving or reopening a renter charge needs the full team token or an "
            "admin. This token (the expense token) can create charges, log card attempts and read; attempts already "
            "set open, paid and failed. Nothing was saved."
        )
    if resp.status_code == 422 and _error_reason(resp) == "amount_exceeds_balance":
        raise CarConnectorError(
            f"Portal refused {method} {path}: a successful attempt cannot be more than the balance still due. "
            f"Nothing was saved. {resp.text[:200]}"
        )
    if resp.status_code == 409 and _error_reason(resp) in ("charge_paid", "charge_waived"):
        raise CarConnectorError(
            f"Portal refused {method} {path}: the charge is already {_error_reason(resp).split('_')[1]}, so no attempt "
            "can be logged. Nothing was saved."
        )
    if resp.status_code == 403 and _error_reason(resp) == "expense_token_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: the expense token can only read, propose expense batches, "
            "and commit approved ones. Nothing was saved."
        )
    if resp.status_code == 403 and _error_reason(resp) == "review_items_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: review items need the full team token, or the read token for GET. "
            "Nothing was read or saved."
        )
    if resp.status_code == 403 and _error_reason(resp) == "trip_import_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: trip imports need the full team token (PANAM_TEAM_TOKEN_FILE). "
            "Nothing was read or saved."
        )
    if resp.status_code == 409 and _error_code(resp) == "migration_pending":
        raise CarConnectorError(
            f"Portal refused {method} {path}: the portal database migration for this route is not applied yet. "
            "Nothing was saved. Ask engineering to apply it."
        )
    if resp.status_code == 409 and _error_reason(resp) in _IMPORT_CONFLICTS:
        raise CarConnectorError(
            f"Portal refused {method} {path}: {_IMPORT_CONFLICTS[_error_reason(resp)]} Nothing was saved."
        )
    if resp.status_code == 503 and _error_code(resp) == "receipts_unavailable":
        reason = _error_reason(resp)
        why = ("the portal database migration for receipts is not applied yet" if reason == "migration_pending"
               else "receipt storage is not switched on on this deploy")
        raise CarConnectorError(f"Portal refused {method} {path}: {why}. Nothing was saved. Ask engineering.")
    if resp.status_code == 409 and _error_reason(resp) == "receipt_exists":
        raise CarConnectorError(
            f"Portal refused {method} {path}: this expense already has a receipt, and only the full team token can "
            "replace it. Nothing was changed."
        )
    if resp.status_code == 403 and _error_reason(resp) == "receipt_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: replacing or removing a receipt needs the full team token. "
            "Nothing was changed."
        )
    if resp.status_code == 403 and path.startswith("/business-expenses") and _error_reason(resp) == "business_financials_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: business expenses need the full team token (reads and receipt "
            "downloads: full or read token). Nothing was read or saved."
        )
    if resp.status_code == 409 and path.startswith("/business-expenses") and _error_reason(resp) == "period_closed":
        raise CarConnectorError(
            f"Portal refused {method} {path}: this business expense is in a closed statement or payout period "
            "and cannot be changed. Nothing was saved."
        )
    if resp.status_code == 409 and path.startswith("/business-expenses") and _error_reason(resp) == "stale":
        raise CarConnectorError(
            f"Portal refused {method} {path}: this business expense changed since it was read. "
            "Nothing was saved. Read it again and retry with the new updatedAt."
        )
    if resp.status_code == 413 and path.endswith("/photo") and "/expenses/" not in path and not path.startswith("/business-expenses"):
        raise CarConnectorError(f"Portal refused {method} {path}: the photo is over 5 MB. Nothing was saved.")
    if resp.status_code == 413:
        raise CarConnectorError(f"Portal refused {method} {path}: the file is over 10 MB. Nothing was saved.")
    if resp.status_code == 503 and _error_code(resp) == "car_photos_unavailable":
        why = ("the portal database migration for car photos is not applied yet" if _error_reason(resp) == "migration_pending"
               else "photo storage is not switched on on this deploy")
        raise CarConnectorError(f"Portal refused {method} {path}: {why}. Nothing was saved. Ask engineering.")
    if resp.status_code == 403 and _error_reason(resp) == "car_photo_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: changing a car photo needs the full team token. Nothing was changed."
        )
    if resp.status_code == 404 and _error_reason(resp) == "no_photo":
        raise CarConnectorError(f"Portal {method} {path}: that car has no uploaded photo.")
    if resp.status_code == 503 and _error_code(resp) == "car_blocks_unavailable":
        raise CarConnectorError(
            f"Portal refused {method} {path}: the portal database migration for car blocks is not applied yet. "
            "Nothing was saved. Ask engineering."
        )
    if resp.status_code == 403 and _error_reason(resp) == "car_block_scope":
        raise CarConnectorError(
            f"Portal refused {method} {path}: changing car blocks needs the full team token. Nothing was changed."
        )
    if resp.status_code == 404 and _error_reason(resp) == "block_not_found":
        raise CarConnectorError(f"Portal {method} {path}: that car has no block with that block_id.")
    if resp.status_code == 404 and _error_reason(resp) == "no_receipt":
        raise CarConnectorError(f"Portal {method} {path}: no receipt is attached to that expense.")
    if resp.status_code == 404 and path in ("/cars", "/whoami"):
        raise CarConnectorError("Portal returned 404: the team connector is not enabled on this deploy")
    if resp.status_code >= 400 and re.fullmatch(r"/cars/[1-9]\d*/telemetry", path):
        if resp.status_code == 404 and _error_code(resp) == "integration_not_enabled":
            raise CarConnectorError("This car has no enabled vehicle integration.")
        raise CarConnectorError(f"Portal vehicle connection check returned HTTP {resp.status_code}.")
    if resp.status_code >= 400:
        detail = resp.text[:400].replace(token, "***")
        raise CarConnectorError(f"Portal {method} {path} returned HTTP {resp.status_code}: {detail}")
    if raw:
        return resp
    try:
        return resp.json()
    except ValueError:
        raise CarConnectorError(f"Portal {method} {path} returned a non-JSON body") from None


def _id(name: str, value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise CarConnectorError(f"{name} must be a positive integer id")
    return value


def _clean(body: dict) -> dict:
    return {k: v for k, v in body.items() if v is not None}


# ---- operations (plain functions so tests can call them with a mock transport) ----

def list_cars(transport=None):
    return request("GET", "/cars", transport=transport)


def get_car(car_id: int, transport=None):
    return request("GET", f"/cars/{_id('car_id', car_id)}", transport=transport)


INSURANCE_STATUSES = ("active", "pending", "inactive")
INSURANCE_TYPES = ("liability_only", "full_coverage")


def _monitoring_time(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})", value):
        return None
    try:
        _dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return value


def filter_car_telemetry(data: Any, now: _dt.datetime | None = None) -> dict:
    """Allowlist connection-monitoring fields before any response reaches the MCP client."""
    if not isinstance(data, dict) or not {"lastSignalAt", "grantExpiresAt", "codes"} <= set(data):
        raise CarConnectorError("Portal returned an invalid vehicle connection response")
    if not isinstance(data["codes"], list):
        raise CarConnectorError("Portal returned an invalid vehicle connection response")
    current = now or _dt.datetime.now(_dt.timezone.utc)
    codes = []
    for item in data["codes"]:
        if not isinstance(item, dict):
            continue
        code = item.get("code")
        reported = _monitoring_time(item.get("reportedAt"))
        if not isinstance(code, str) or not re.fullmatch(r"[PCBUpcbu][0-9A-Fa-f]{4}", code) or not reported:
            continue
        age = current - _dt.datetime.fromisoformat(reported.replace("Z", "+00:00"))
        if age <= _dt.timedelta(days=7):
            codes.append({"code": code, "reportedAt": reported})
    return {
        "lastSignalAt": _monitoring_time(data["lastSignalAt"]),
        "grantExpiresAt": _monitoring_time(data["grantExpiresAt"]),
        "codes": codes,
    }


def get_car_telemetry(car_id: int, transport=None) -> dict:
    return filter_car_telemetry(
        request("GET", f"/cars/{_id('car_id', car_id)}/telemetry", transport=transport)
    )


def _insurance(name: str, value: Any, allowed: tuple) -> str | None:
    """Insurance value: one of `allowed`, or "" / "not_set" / "none" to clear (sent as null). None = not passed."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise CarConnectorError(f"{name} must be text: one of {', '.join(allowed)}, or '' to clear")
    text = value.strip().lower().replace(" ", "_").replace("-", "_")
    if text in ("", "not_set", "none", "null", "clear"):
        return ""
    aliases = {"uninsured": "inactive", "liability": "liability_only", "full": "full_coverage",
               "liability_and_collision": "full_coverage", "liability_collision": "full_coverage"}
    text = aliases.get(text, text)
    if text not in allowed:
        raise CarConnectorError(f"{name} must be one of {', '.join(allowed)}, or '' to clear")
    return text


def update_car(car_id: int, fields: dict, transport=None):
    allowed = {"year", "make", "model", "color", "licensePlate", "vin", "insuranceStatus", "insuranceType"}
    extra = set(fields) - allowed
    if extra:
        raise CarConnectorError(f"cannot set {sorted(extra)}; allowed: {sorted(allowed)}")
    fields = dict(fields)
    insurance = {}
    for key, name, values in (("insuranceStatus", "insurance_status", INSURANCE_STATUSES),
                             ("insuranceType", "insurance_type", INSURANCE_TYPES)):
        if key in fields and fields[key] is not None:
            checked = _insurance(name, fields[key], values)
            insurance[key] = None if checked == "" else checked
        fields.pop(key, None)
    body = _clean(fields)
    body.update(insurance)
    if not body:
        raise CarConnectorError("nothing to update")
    return request("PATCH", f"/cars/{_id('car_id', car_id)}", body=body, transport=transport)


def list_expenses(car_id: int, month: str | None = None, transport=None):
    return request("GET", f"/cars/{_id('car_id', car_id)}/expenses", params=_check_month(month), transport=transport)


def _expense_body(entry_date, category, amount_cents, note, *, partial: bool) -> dict:
    if not partial or entry_date is not None:
        _check_date("entry_date", entry_date)
        if entry_date is None:
            raise CarConnectorError("entry_date is required")
    if category is not None or not partial:
        if category not in EXPENSE_CATEGORIES:
            raise CarConnectorError(f"category must be one of {', '.join(EXPENSE_CATEGORIES)}")
    if amount_cents is not None or not partial:
        if amount_cents is None:
            raise CarConnectorError("amount_cents is required")
        _check_cents("amount_cents", amount_cents)
    if note is not None and len(note) > 200:
        raise CarConnectorError("note must be 200 characters or fewer")
    return _clean({"entryDate": entry_date, "category": category, "amountCents": amount_cents, "note": note})


_HEIC_BRANDS = {b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"mif1", b"msf1", b"heif"}


def _sniff_receipt(head: bytes) -> str | None:
    """Same first-bytes check as sniffReceiptType in lib/portal/receipts.ts (the portal checks again)."""
    if head.startswith(b"%PDF-"):
        return "application/pdf"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(head) >= 12 and head[4:8] == b"ftyp" and head[8:12].lower() in _HEIC_BRANDS:
        return "image/heic"
    return None


def _read_receipt(path: str) -> tuple[str, bytes, str]:
    """A local receipt file as (name, bytes, type). Checked before anything is sent."""
    if not isinstance(path, str) or not path.strip():
        raise CarConnectorError("receipt_path must be a local file path")
    p = Path(os.path.expanduser(path))
    if not p.is_file():
        raise CarConnectorError(f"receipt file not found: {p.name}")
    size = p.stat().st_size
    if size == 0:
        raise CarConnectorError(f"{p.name} is empty")
    if size > RECEIPT_MAX_BYTES:
        raise CarConnectorError(f"{p.name} is over 10 MB; the portal takes receipts up to 10 MB")
    raw = p.read_bytes()
    kind = _sniff_receipt(raw[:16])
    if kind is None:
        raise CarConnectorError(f"{p.name} is not a PDF, JPG, PNG or HEIC file")
    return p.name, raw, kind


def _receipt_files(path: str) -> dict:
    name, raw, kind = _read_receipt(path)
    return {"file": (name, raw, kind)}


def add_expense(car_id: int, entry_date: str, category: str, amount_cents: int,
                note: str | None = None, receipt_path: str | None = None, transport=None):
    body = _expense_body(entry_date, category, amount_cents, note, partial=False)
    url = f"/cars/{_id('car_id', car_id)}/expenses"
    if receipt_path:
        # One multipart request: if the portal refuses the file, the expense is not saved either.
        return request("POST", url, files=_receipt_files(receipt_path), data={"data": json.dumps(body)},
                       transport=transport)
    return request("POST", url, body=body, transport=transport)


def attach_expense_receipt(car_id: int, expense_id: int, receipt_path: str, transport=None):
    """Attach (or, full token only, replace) the receipt on an existing car expense."""
    files = _receipt_files(receipt_path)
    return request("PUT", f"/cars/{_id('car_id', car_id)}/expenses/{_id('expense_id', expense_id)}/receipt",
                   files=files, data={}, transport=transport)


def remove_expense_receipt(car_id: int, expense_id: int, transport=None):
    return request("DELETE", f"/cars/{_id('car_id', car_id)}/expenses/{_id('expense_id', expense_id)}/receipt",
                   transport=transport)


def _save_download(resp: httpx.Response, save_to: str) -> dict:
    if not isinstance(save_to, str) or not save_to.strip():
        raise CarConnectorError("save_to must be a local file path")
    target = Path(os.path.expanduser(save_to))
    if target.exists():
        raise CarConnectorError(f"{target} already exists; pick a new file name")
    if not target.parent.is_dir():
        raise CarConnectorError(f"folder not found: {target.parent}")
    target.write_bytes(resp.content)
    return {"path": str(target), "contentType": resp.headers.get("content-type", ""), "sizeBytes": len(resp.content)}


def download_expense_receipt(car_id: int, expense_id: int, save_to: str, transport=None):
    resp = request("GET", f"/cars/{_id('car_id', car_id)}/expenses/{_id('expense_id', expense_id)}/receipt",
                   raw=True, transport=transport)
    return _save_download(resp, save_to)


def _sniff_car_photo(head: bytes) -> str | None:
    """Same first-bytes check as sniffCarPhotoType in lib/portal/car-photos.ts (the portal checks again)."""
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(head) >= 12 and head[0:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return None


def _car_photo_files(path: str) -> dict:
    """A local car photo as the multipart "file" part. Checked before anything is sent."""
    if not isinstance(path, str) or not path.strip():
        raise CarConnectorError("photo_path must be a local file path")
    p = Path(os.path.expanduser(path))
    if not p.is_file():
        raise CarConnectorError(f"photo file not found: {p.name}")
    size = p.stat().st_size
    if size == 0:
        raise CarConnectorError(f"{p.name} is empty")
    if size > CAR_PHOTO_MAX_BYTES:
        raise CarConnectorError(f"{p.name} is over 5 MB; the portal takes car photos up to 5 MB")
    raw = p.read_bytes()
    kind = _sniff_car_photo(raw[:16])
    if kind is None:
        raise CarConnectorError(f"{p.name} is not a JPEG, PNG or WebP photo")
    return {"file": (p.name, raw, kind)}


def upload_car_photo(car_id: int, photo_path: str, transport=None):
    """Upload or replace a car's photo (full team token)."""
    files = _car_photo_files(photo_path)
    return request("PUT", f"/cars/{_id('car_id', car_id)}/photo", files=files, data={}, transport=transport)


def remove_car_photo(car_id: int, transport=None):
    """Remove a car's uploaded photo (full team token); the car shows its static fleet photo again."""
    return request("DELETE", f"/cars/{_id('car_id', car_id)}/photo", transport=transport)


def download_car_photo(car_id: int, save_to: str, transport=None):
    resp = request("GET", f"/cars/{_id('car_id', car_id)}/photo", raw=True, transport=transport)
    return _save_download(resp, save_to)


def _business_body(name, category, amount_cents, entry_date, note) -> dict:
    for label, value, cap in (("name", name, BUSINESS_NAME_MAX), ("category", category, BUSINESS_CATEGORY_MAX)):
        if not isinstance(value, str) or not value.strip():
            raise CarConnectorError(f"{label} is required")
        if len(value.strip()) > cap:
            raise CarConnectorError(f"{label} must be {cap} characters or fewer")
    if amount_cents is None:
        raise CarConnectorError("amount_cents is required")
    _check_cents("amount_cents", amount_cents)
    if entry_date is None:
        raise CarConnectorError("entry_date is required")
    _check_date("entry_date", entry_date)
    if note is not None and len(note) > BUSINESS_NOTE_MAX:
        raise CarConnectorError(f"note must be {BUSINESS_NOTE_MAX} characters or fewer")
    return _clean({"name": name.strip(), "category": category.strip(), "amountCents": amount_cents,
                   "entryDate": entry_date, "note": note})


def add_business_expense(name: str, category: str, amount_cents: int, entry_date: str, note: str | None = None,
                         receipt_path: str | None = None, transport=None):
    body = _business_body(name, category, amount_cents, entry_date, note)
    if receipt_path:
        return request("POST", "/business-expenses", files=_receipt_files(receipt_path),
                       data={"data": json.dumps(body)}, transport=transport)
    return request("POST", "/business-expenses", body=body, transport=transport)


def get_business_expense(business_expense_id: int, transport=None):
    """Read one business operating expense (full or read team token)."""
    return request("GET", f"/business-expenses/{_id('business_expense_id', business_expense_id)}",
                   transport=transport)


def _business_patch(name, category, amount_cents, entry_date, note) -> dict:
    body: dict = {}
    if name is not None:
        if not isinstance(name, str) or not name.strip():
            raise CarConnectorError("name is required")
        if len(name.strip()) > BUSINESS_NAME_MAX:
            raise CarConnectorError(f"name must be {BUSINESS_NAME_MAX} characters or fewer")
        body["name"] = name.strip()
    if category is not None:
        if not isinstance(category, str) or not category.strip():
            raise CarConnectorError("category is required")
        if len(category.strip()) > BUSINESS_CATEGORY_MAX:
            raise CarConnectorError(f"category must be {BUSINESS_CATEGORY_MAX} characters or fewer")
        body["category"] = category.strip()
    if amount_cents is not None:
        _check_cents("amount_cents", amount_cents)
        body["amountCents"] = amount_cents
    if entry_date is not None:
        _check_date("entry_date", entry_date)
        body["entryDate"] = entry_date
    if note is not None:
        if len(note) > BUSINESS_NOTE_MAX:
            raise CarConnectorError(f"note must be {BUSINESS_NOTE_MAX} characters or fewer")
        body["note"] = note
    if not body:
        raise CarConnectorError("nothing to update")
    return body


def update_business_expense(business_expense_id: int, name: str | None = None, category: str | None = None,
                            amount_cents: int | None = None, entry_date: str | None = None,
                            note: str | None = None, expected_updated_at: str | None = None, transport=None):
    """Correct a business operating expense. Only the fields you pass change (full team token).
    expected_updated_at is the updatedAt from the last read. If omitted, this tool reads the row first."""
    body = _business_patch(name, category, amount_cents, entry_date, note)
    stamp = expected_updated_at
    if stamp is None:
        current = get_business_expense(business_expense_id, transport=transport)
        stamp = (current.get("entry") or {}).get("updatedAt") if isinstance(current, dict) else None
        if not isinstance(stamp, str) or not stamp:
            raise CarConnectorError("could not read updatedAt for this business expense")
    elif not isinstance(stamp, str) or not stamp.strip():
        raise CarConnectorError("expected_updated_at must be the updatedAt from the last read")
    else:
        stamp = stamp.strip()
    body["expectedUpdatedAt"] = stamp
    return request("PATCH", f"/business-expenses/{_id('business_expense_id', business_expense_id)}",
                   body=body, extra_headers={"If-Match": f'"{stamp}"'}, transport=transport)


def attach_business_expense_receipt(business_expense_id: int, receipt_path: str, transport=None):
    files = _receipt_files(receipt_path)
    return request("PUT", f"/business-expenses/{_id('business_expense_id', business_expense_id)}/receipt",
                   files=files, data={}, transport=transport)


def remove_business_expense_receipt(business_expense_id: int, transport=None):
    return request("DELETE", f"/business-expenses/{_id('business_expense_id', business_expense_id)}/receipt",
                   transport=transport)


def download_business_expense_receipt(business_expense_id: int, save_to: str, transport=None):
    resp = request("GET", f"/business-expenses/{_id('business_expense_id', business_expense_id)}/receipt",
                   raw=True, transport=transport)
    return _save_download(resp, save_to)


def update_expense(car_id: int, expense_id: int, entry_date=None, category=None,
                   amount_cents=None, note=None, transport=None):
    body = _expense_body(entry_date, category, amount_cents, note, partial=True)
    if not body:
        raise CarConnectorError("nothing to update")
    return request("PATCH", f"/cars/{_id('car_id', car_id)}/expenses/{_id('expense_id', expense_id)}",
                   body=body, transport=transport)


def delete_expense(car_id: int, expense_id: int, transport=None):
    return request("DELETE", f"/cars/{_id('car_id', car_id)}/expenses/{_id('expense_id', expense_id)}",
                   transport=transport)


def list_maintenance(status: str | None = None, priority: str | None = None, car_id: int | None = None,
                     manager_id: int | None = None, assigned_manager_id: int | None = None,
                     rental_impact: str | None = None, overdue: bool = False, needs_record: bool = False,
                     transport=None):
    """Fleet maintenance list. status is open, all, or one status."""
    params: dict[str, str] = {}
    if status not in (None, ""):
        if status not in ("open", "all") and status not in MAINTENANCE_STATUSES:
            raise CarConnectorError(f"status must be open, all, or one of {', '.join(MAINTENANCE_STATUSES)}")
        params["status"] = status
    if priority is not None:
        if priority not in MAINTENANCE_PRIORITIES:
            raise CarConnectorError(f"priority must be one of {', '.join(MAINTENANCE_PRIORITIES)}")
        params["priority"] = priority
    if car_id is not None:
        params["carId"] = str(_id("car_id", car_id))
    if manager_id is not None:
        params["managerId"] = str(_id("manager_id", manager_id))
    if assigned_manager_id is not None:
        params["assignedManagerId"] = str(_id("assigned_manager_id", assigned_manager_id))
    if rental_impact is not None:
        if rental_impact not in MAINTENANCE_IMPACTS:
            raise CarConnectorError(f"rental_impact must be one of {', '.join(MAINTENANCE_IMPACTS)}")
        params["rentalImpact"] = rental_impact
    if overdue:
        params["overdue"] = "1"
    if needs_record:
        params["needsRecord"] = "1"
    return request("GET", "/maintenance", params=params or None, transport=transport)


def get_maintenance(item_id: int, transport=None):
    return request("GET", f"/maintenance/{_id('item_id', item_id)}", transport=transport)


def list_maintenance_files(item_id: int, transport=None):
    """Linked quote/invoice/photo files on one maintenance item (full or read team token)."""
    return request("GET", f"/maintenance/{_id('item_id', item_id)}/files", transport=transport)


def download_maintenance_file(item_id: int, file_id: int, save_to: str, transport=None):
    """Save one file linked to a maintenance item. 404 if that file is not linked to the item."""
    resp = request(
        "GET",
        f"/maintenance/{_id('item_id', item_id)}/files/{_id('file_id', file_id)}",
        raw=True,
        transport=transport,
    )
    return _save_download(resp, save_to)


MAINTENANCE_FILE_KINDS = ("quote", "invoice", "statement", "photo", "other")


def _maintenance_file_part(
    file_path: str | None,
    content: str | None,
    filename: str | None,
    content_type: str | None,
) -> tuple[str, bytes, str]:
    """A maintenance file as (name, bytes, type) from a local path or base64 content."""
    has_path = isinstance(file_path, str) and bool(file_path.strip())
    has_content = isinstance(content, str) and bool(content.strip())
    if has_path == has_content:
        raise CarConnectorError("send file_path or content (base64), not both and not neither")
    if has_path:
        return _read_receipt(file_path)  # same PDF/JPG/PNG/HEIC sniff and 10 MB cap
    if not isinstance(filename, str) or not filename.strip():
        raise CarConnectorError("filename is required when sending base64 content")
    try:
        raw = base64.b64decode(content.strip(), validate=True)
    except (ValueError, TypeError):
        raise CarConnectorError("content must be base64") from None
    if len(raw) == 0:
        raise CarConnectorError(f"{filename.strip()} is empty")
    if len(raw) > RECEIPT_MAX_BYTES:
        raise CarConnectorError(f"{filename.strip()} is over 10 MB; the portal takes files up to 10 MB")
    sniffed = _sniff_receipt(raw[:16])
    if sniffed is None:
        raise CarConnectorError(f"{filename.strip()} is not a PDF, JPG, PNG or HEIC file")
    declared = content_type.strip() if isinstance(content_type, str) and content_type.strip() else sniffed
    return filename.strip(), raw, declared


def upload_maintenance_file(
    item_id: int,
    kind: str,
    file_path: str | None = None,
    content: str | None = None,
    filename: str | None = None,
    content_type: str | None = None,
    transport=None,
):
    """Upload a quote, invoice, statement, photo or other file onto a maintenance item (full token)."""
    if not isinstance(kind, str) or kind.strip() not in MAINTENANCE_FILE_KINDS:
        raise CarConnectorError("kind must be quote, invoice, statement, photo or other")
    name, raw, mime = _maintenance_file_part(file_path, content, filename, content_type)
    return request(
        "POST",
        f"/maintenance/{_id('item_id', item_id)}/files",
        files={"file": (name, raw, mime)},
        data={"kind": kind.strip()},
        transport=transport,
    )


def get_maintenance_approval(item_id: int, transport=None):
    """Current approval revision, amount, owner/admin steps, and revision history. Read-only."""
    return request("GET", f"/maintenance/{_id('item_id', item_id)}/approval", transport=transport)


def list_expense_approvals(status: str | None = None, transport=None):
    """Pending expense-approvals queue (manager requests and agent batch lines). Read-only."""
    params = None
    if status not in (None, ""):
        if status != "pending":
            raise CarConnectorError("status must be pending")
        params = {"status": status}
    return request("GET", "/expense-approvals", params=params, transport=transport)


def add_maintenance(car_id: int, title: str, category: str, priority: str | None = None,
                    rental_impact: str | None = None, status: str | None = None,
                    estimate_cents: int | None = None, note: str | None = None,
                    assigned_manager_id: int | None = None, due_date: str | None = None,
                    vendor: str | None = None, transport=None, odometer_mi: int | None = None):
    if not isinstance(title, str) or not title.strip():
        raise CarConnectorError("title is required")
    if category not in MAINTENANCE_CATEGORIES:
        raise CarConnectorError(f"category must be one of {', '.join(MAINTENANCE_CATEGORIES)}")
    body: dict[str, Any] = {"title": title.strip(), "category": category}
    if priority is not None:
        if priority not in MAINTENANCE_PRIORITIES:
            raise CarConnectorError(f"priority must be one of {', '.join(MAINTENANCE_PRIORITIES)}")
        body["priority"] = priority
    if rental_impact is not None:
        if rental_impact not in MAINTENANCE_IMPACTS:
            raise CarConnectorError(f"rental_impact must be one of {', '.join(MAINTENANCE_IMPACTS)}")
        body["rentalImpact"] = rental_impact
    if status is not None:
        if status not in MAINTENANCE_STATUSES:
            raise CarConnectorError(f"status must be one of {', '.join(MAINTENANCE_STATUSES)}")
        body["status"] = status
    if estimate_cents is not None:
        _check_cents("estimate_cents", estimate_cents, positive=False)
        body["estimateCents"] = estimate_cents
    if note is not None:
        body["description"] = note
    assigned = _maintenance_fields({"assignedManagerId": assigned_manager_id, "dueDate": due_date, "vendor": vendor,
                                    "odometerMi": odometer_mi})
    body.update(assigned)
    return request("POST", f"/cars/{_id('car_id', car_id)}/maintenance", body=body, transport=transport)


def _maintenance_fields(fields: dict) -> dict:
    """Drop omitted (None) fields and check the shape of the rest, the same way for add and update."""
    body = _clean(fields)
    for key in ("assignedManagerId",):
        if key in body:
            _id("assigned_manager_id", body[key])
    for key, name in (("dueDate", "due_date"), ("scheduledDate", "scheduled_date"),
                      ("completedDate", "completed_date")):
        if key in body:
            if not isinstance(body[key], str):
                raise CarConnectorError(f"{name} must be YYYY-MM-DD, got {body[key]!r}")
            _check_date(name, body[key])
    for key, name in (("estimateCents", "estimate_cents"), ("actualCents", "actual_cents")):
        if key in body:
            _check_cents(name, body[key], positive=False)
    for key, name, cap in (("vendor", "vendor", MAINTENANCE_VENDOR_MAX),
                           ("blockedReason", "blocked_reason", MAINTENANCE_BLOCKED_REASON_MAX)):
        if key in body:
            value = body[key]
            if not isinstance(value, str) or not value.strip() or len(value.strip()) > cap:
                raise CarConnectorError(
                    f"{name} must be 1 to {cap} characters; to remove it, pass clear=[\"{name}\"]"
                )
    return body


def _clear_fields(clear: list[str] | None) -> dict:
    """Turn clear=["vendor", ...] into {"vendor": None, ...}. Accepts snake_case or the API's camelCase."""
    if clear is None:
        return {}
    if isinstance(clear, str) or not isinstance(clear, (list, tuple)):
        raise CarConnectorError("clear must be a list of field names, e.g. [\"due_date\", \"vendor\"]")
    camel_to_snake = {v: k for k, v in MAINTENANCE_CLEARABLE.items()}
    out: dict[str, None] = {}
    for name in clear:
        key = MAINTENANCE_CLEARABLE.get(name) or (name if name in camel_to_snake else None)
        if key is None:
            raise CarConnectorError(
                f"cannot clear {name!r}; clearable: {', '.join(sorted(MAINTENANCE_CLEARABLE))}"
            )
        out[key] = None
    return out


def update_maintenance(item_id: int, expected_version: int, fields: dict, transport=None,
                       clear: list[str] | None = None):
    """PATCH an item. A field that is None (or absent) is left unchanged. Name a field in clear to remove its
    value (sent as null), e.g. clear=["assigned_manager_id"] unassigns the manager."""
    _id("expected_version", expected_version)
    allowed = {
        "title", "description", "category", "priority", "rentalImpact", "status", "assignedManagerId",
        "blockedReason", "dueDate", "scheduledDate", "vendor", "estimateCents", "actualCents",
        "odometerMi", "completedDate", "resolutionNote",
    }
    extra = set(fields) - allowed
    if extra:
        raise CarConnectorError(f"cannot set {sorted(extra)}")
    body = _maintenance_fields(fields)
    cleared = _clear_fields(clear)
    both = sorted(set(body) & set(cleared))
    if both:
        raise CarConnectorError(f"cannot both set and clear {both}")
    body.update(cleared)
    if not body:
        raise CarConnectorError("nothing to update")
    body["expectedVersion"] = expected_version
    return request("PATCH", f"/maintenance/{_id('item_id', item_id)}", body=body, transport=transport)


def add_maintenance_note(item_id: int, text: str, transport=None):
    if not isinstance(text, str) or not text.strip():
        raise CarConnectorError("text is required")
    return request("POST", f"/maintenance/{_id('item_id', item_id)}/notes", body={"text": text}, transport=transport)


def link_maintenance(item_id: int, link_type: str, target_id: int | None = None,
                     request_id: int | None = None, position: int | None = None,
                     document_kind: str | None = None, transport=None):
    if link_type not in MAINTENANCE_LINK_TYPES:
        raise CarConnectorError(
            "link_type must be expense or expense_request_entry. The connector cannot link a reimbursement."
        )
    body: dict[str, Any] = {"linkType": link_type}
    if link_type == "expense_request_entry" and request_id is not None:
        body["requestId"] = _id("request_id", request_id)
        body["position"] = _id("position", position)
    elif target_id is None:
        raise CarConnectorError("target_id is required")
    else:
        body["targetId"] = _id("target_id", target_id)
    if document_kind is not None:
        if document_kind not in MAINTENANCE_DOCUMENT_KINDS:
            raise CarConnectorError(f"document_kind must be one of {', '.join(MAINTENANCE_DOCUMENT_KINDS)}")
        body["documentKind"] = document_kind
    return request("POST", f"/maintenance/{_id('item_id', item_id)}/links", body=body, transport=transport)


def unlink_maintenance(item_id: int, link_id: int, transport=None):
    return request(
        "DELETE",
        f"/maintenance/{_id('item_id', item_id)}/links/{_id('link_id', link_id)}",
        transport=transport,
    )


_BATCH_ENTRY_KEYS = {"car_id": "carId", "entry_date": "entryDate", "category": "category",
                     "amount_cents": "amountCents", "note": "note"}
MAX_BATCH_ENTRIES = 20  # keep equal to lib/portal/team-expense-batches.ts
_HASH = re.compile(r"^[0-9a-f]{64}$")


def propose_expense_batch(entries: list[dict], transport=None):
    """Propose expenses. Nothing is written until an admin approves the batch in the portal and it is committed."""
    if not isinstance(entries, list) or not 1 <= len(entries) <= MAX_BATCH_ENTRIES:
        raise CarConnectorError(f"send 1 to {MAX_BATCH_ENTRIES} entries")
    body_entries = []
    for index, entry in enumerate(entries, start=1):
        if not isinstance(entry, dict):
            raise CarConnectorError(f"entry {index} must be an object")
        extra = set(entry) - set(_BATCH_ENTRY_KEYS)
        if extra:
            raise CarConnectorError(f"entry {index}: cannot set {sorted(extra)}; allowed: {sorted(_BATCH_ENTRY_KEYS)}")
        item = _expense_body(entry.get("entry_date"), entry.get("category"), entry.get("amount_cents"),
                             entry.get("note"), partial=False)
        item["carId"] = _id(f"entry {index} car_id", entry.get("car_id"))
        body_entries.append(item)
    return request("POST", "/expense-batches", body={"entries": body_entries}, transport=transport)


def _status_lines(batch: dict) -> list[str]:
    """One line per entry with its own decision: `1. <summary line> -> approved`. Pure formatting of the server's answer."""
    lines = []
    entries = batch.get("entries")
    if not isinstance(entries, list):
        return lines
    for position, entry in enumerate(entries, start=1):
        if not isinstance(entry, dict):
            continue
        base = entry.get("line") or f"{entry.get('position', position)}. {entry.get('car')} | {entry.get('entryDate')}"
        lines.append(f"{base} -> {entry.get('decision', 'pending')}")
    return lines


def get_expense_batch(batch_id: int, transport=None):
    """Read a batch. Each entry has its own decision (pending, approved or declined); `statusLines` shows them."""
    result = request("GET", f"/expense-batches/{_id('batch_id', batch_id)}", transport=transport)
    batch = result.get("batch") if isinstance(result, dict) else None
    if isinstance(batch, dict) and "statusLines" not in batch:
        batch["statusLines"] = _status_lines(batch)
    return result


def commit_expense_batch(batch_id: int, summary_hash: str, transport=None):
    """Write an admin-approved batch: only the lines the admin approved, never a declined one.

    The server refuses unless every line has a decision and an admin approved exactly this summary_hash.
    """
    if not isinstance(summary_hash, str) or not _HASH.match(summary_hash):
        raise CarConnectorError("summary_hash must be the 64-character hash the proposal returned")
    return request("POST", f"/expense-batches/{_id('batch_id', batch_id)}/commit",
                   body={"summaryHash": summary_hash}, transport=transport)


def list_income(car_id: int, month: str | None = None, transport=None):
    return request("GET", f"/cars/{_id('car_id', car_id)}/income", params=_check_month(month), transport=transport)


def _income_body(start_date, end_date, payout_cents, gross_cents, platform_fees_cents, tax_cents, *, partial):
    for name, value in (("start_date", start_date), ("end_date", end_date)):
        if value is None and not partial:
            raise CarConnectorError(f"{name} is required")
        _check_date(name, value)
    if payout_cents is None and not partial:
        raise CarConnectorError("payout_cents is required")
    _check_cents("payout_cents", payout_cents)
    _check_cents("gross_cents", gross_cents)
    _check_cents("platform_fees_cents", platform_fees_cents, positive=False)
    _check_cents("tax_cents", tax_cents, positive=False)
    return _clean({
        "startDate": start_date, "endDate": end_date, "payoutCents": payout_cents,
        "grossCents": gross_cents, "platformFeesCents": platform_fees_cents, "taxCents": tax_cents,
    })


def add_income(car_id: int, start_date: str, end_date: str, payout_cents: int, gross_cents=None,
               platform_fees_cents=None, tax_cents=None, transport=None):
    body = _income_body(start_date, end_date, payout_cents, gross_cents, platform_fees_cents, tax_cents,
                        partial=False)
    return request("POST", f"/cars/{_id('car_id', car_id)}/income", body=body, transport=transport)


def update_income(car_id: int, income_id: int, start_date=None, end_date=None, payout_cents=None,
                  gross_cents=None, platform_fees_cents=None, tax_cents=None, transport=None):
    body = _income_body(start_date, end_date, payout_cents, gross_cents, platform_fees_cents, tax_cents,
                        partial=True)
    if not body:
        raise CarConnectorError("nothing to update")
    return request("PATCH", f"/cars/{_id('car_id', car_id)}/income/{_id('income_id', income_id)}",
                   body=body, transport=transport)


def delete_income(car_id: int, income_id: int, transport=None):
    return request("DELETE", f"/cars/{_id('car_id', car_id)}/income/{_id('income_id', income_id)}",
                   transport=transport)


def get_statement(car_id: int, month: str | None = None, transport=None):
    return request("GET", f"/cars/{_id('car_id', car_id)}/statement", params=_check_month(month),
                   transport=transport)


def get_car_manager(car_id: int, transport=None):
    return request("GET", f"/cars/{_id('car_id', car_id)}/manager", transport=transport)


def list_car_managers(transport=None):
    return request("GET", "/managers/assignments", transport=transport)


# ---- Car-manager assignment (FE-189) ---------------------------------------------------------------

def list_managers(transport=None):
    """List managers with id, name, active flag, and their open car assignments (full, read or expense token)."""
    return request("GET", "/managers", transport=transport)


def get_manager(manager_id: int, transport=None):
    """One manager: id, name, active, balance owed, phone and SMS consent (read-only; full or read token)."""
    return request("GET", f"/managers/{_id('manager_id', manager_id)}", transport=transport)


def get_manager_ledger(manager_id: int, from_date: str | None = None, to_date: str | None = None,
                       limit: int | None = None, transport=None):
    """Read-only manager ledger entries with running balance owed. Optional from/to dates and limit. Full or read token."""
    params: dict[str, str] = {}
    if from_date not in (None, ""):
        _check_date("from_date", from_date)
        params["from"] = from_date
    if to_date not in (None, ""):
        _check_date("to_date", to_date)
        params["to"] = to_date
    if limit is not None:
        if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
            raise CarConnectorError("limit must be a positive integer")
        params["limit"] = str(limit)
    return request("GET", f"/managers/{_id('manager_id', manager_id)}/ledger",
                   params=params or None, transport=transport)


def get_manager_amount_due(manager_id: int, transport=None):
    """Read-only amount due for one manager: amount due, partials paid, last payout. Same figures as the portal. Full or read token."""
    return request("GET", f"/managers/{_id('manager_id', manager_id)}/payout-due", transport=transport)


def list_manager_assignments(manager_id: int, transport=None):
    """One manager's car assignment history, newest first (full, read or expense token)."""
    return request("GET", f"/managers/{_id('manager_id', manager_id)}/assignments", transport=transport)


def list_manager_splits(manager_id: int, transport=None):
    """One manager's dated split history (full or read token)."""
    return request("GET", f"/managers/{_id('manager_id', manager_id)}/splits", transport=transport)


def list_car_manager_history(car_id: int, transport=None):
    """One car's manager history, newest first, plus the open assignment (full, read or expense token)."""
    return request("GET", f"/cars/{_id('car_id', car_id)}/managers", transport=transport)


def _manager_start(start_date):
    if start_date in (None, ""):
        return None
    _check_date("start_date", start_date)
    return start_date


def assign_car_manager(car_id: int, manager_id: int, start_date: str | None = None, transport=None):
    """Assign a manager to a car, or move the car to another manager (full team token).

    start_date defaults to today (America/New_York). Assigning the manager who already holds the car
    changes nothing (changed=false). Moving a car closes the current manager's window on start_date,
    which must be after that window started. Nothing is deleted."""
    body: dict[str, Any] = {"managerId": _id("manager_id", manager_id)}
    start = _manager_start(start_date)
    if start:
        body["startDate"] = start
    return request("POST", f"/cars/{_id('car_id', car_id)}/manager", body=body, transport=transport)


def create_manager(name: str, email: str | None = None, phone: str | None = None, transport=None):
    """Create a manager with a name and optional contact. Full team token. No login, invite, email, or split."""
    if not isinstance(name, str) or not " ".join(name.split()):
        raise CarConnectorError("name must be text, 1 to 80 characters")
    body: dict[str, Any] = {"name": " ".join(name.split())}
    if email is not None and str(email).strip():
        if not isinstance(email, str) or not _EMAIL.match(email.strip()) or len(email.strip()) > 254:
            raise CarConnectorError("email must be a valid email address")
        body["email"] = email.strip().lower()
    if phone is not None and str(phone).strip():
        if not isinstance(phone, str):
            raise CarConnectorError("phone must be text")
        body["phone"] = phone.strip()
    return request("POST", "/managers", body=body, transport=transport)


def assign_manager_car(manager_id: int, car_id: int, start_date: str, end_date: str | None = None, transport=None):
    """Assign a car to a manager. Full team token. Same overlap rules as admin.

    start_date must be today (America/New_York) or later. Backdating is admin-only."""
    _check_date("start_date", start_date)
    body: dict[str, Any] = {"car_id": _id("car_id", car_id), "start_date": start_date}
    if end_date not in (None, ""):
        _check_date("end_date", end_date)
        body["end_date"] = end_date
    return request("POST", f"/managers/{_id('manager_id', manager_id)}/assignments", body=body, transport=transport)


def end_manager_assignment(manager_id: int, assignment_id: int, end_date: str, transport=None):
    """End an open manager assignment on end_date (exclusive). Full team token.

    end_date must be today (America/New_York) or later. Backdating is admin-only."""
    _check_date("end_date", end_date)
    return request(
        "PATCH",
        f"/managers/{_id('manager_id', manager_id)}/assignments/{_id('assignment_id', assignment_id)}",
        body={"end_date": end_date},
        transport=transport,
    )


def unassign_car_manager(car_id: int, start_date: str | None = None, transport=None):
    """Unassign the car's open manager by closing that window on start_date (default today). Full team token.

    History is kept. A car with no open manager changes nothing (changed=false).
    start_date must be today (America/New_York) or later; backdating is admin-only."""
    params = None
    start = _manager_start(start_date)
    if start:
        params = {"startDate": start}
    return request("DELETE", f"/cars/{_id('car_id', car_id)}/manager", params=params, transport=transport)


def get_business_financials(period: str | None = None, month: str | None = None, transport=None):
    """Business financials rollups. period is all or ytd; month (YYYY-MM) wins over period. Full or read token only."""
    params: dict[str, str] = {}
    if period not in (None, ""):
        if not isinstance(period, str) or period.strip().lower() not in ("all", "ytd"):
            raise CarConnectorError(f"period must be all or ytd, got {period!r}")
        params["period"] = period.strip().lower()
    params.update(_check_month(month) or {})
    return request("GET", "/business-financials", params=params or None, transport=transport)


def get_write_log(car_id: int | None = None, limit: int = 50, transport=None):
    params: dict[str, str] = {"limit": str(max(1, min(int(limit), 200)))}
    if car_id is not None:
        params["carId"] = str(_id("car_id", car_id))
    return request("GET", "/write-log", params=params, transport=transport)


_REFERENCE = re.compile(r"^[\x21-\x7E]{1,256}$")  # keep equal to lib/portal/team-owner-payouts.ts


def get_owner_balance(owner_id: int, month: str | None = None, transport=None):
    """One owner's fleet statement: amountDueCents, balanceCents, payouts and as_of. Payout token or ops payout token only."""
    return request("GET", f"/owners/{_id('owner_id', owner_id)}/fleet-statement",
                   params=_check_month(month), transport=transport, payout=True)


def record_owner_payout(owner_id: int, period_month: str, paid_date: str, amount_cents: int, reference: str,
                        note: str | None = None, transport=None):
    """Record one owner payout with the X Money transaction id as its unique reference. Payout token or ops payout token only."""
    if not isinstance(period_month, str) or not _MONTH.match(period_month):
        raise CarConnectorError(f"period_month must be YYYY-MM, got {period_month!r}")
    _check_date("paid_date", paid_date)
    if paid_date is None:
        raise CarConnectorError("paid_date is required")
    if isinstance(amount_cents, bool) or not isinstance(amount_cents, int) or amount_cents < 1:
        raise CarConnectorError("amount_cents must be a positive whole number of cents")
    if not isinstance(reference, str) or not _REFERENCE.match(reference.strip()):
        raise CarConnectorError("reference must be the X Money transaction id: 1-256 printable characters, no spaces")
    if note is not None and len(note) > 80:
        raise CarConnectorError("note must be 80 characters or fewer")
    body = _clean({"periodMonth": period_month, "paidDate": paid_date, "amountCents": amount_cents,
                   "reference": reference.strip(), "note": note})
    return request("POST", f"/owners/{_id('owner_id', owner_id)}/payouts", body=body, transport=transport, payout=True)


# ---- trip imports (full team token only; never the payout token file) ----
MAX_IMPORT_BYTES = 5 * 1024 * 1024  # keep equal to MAX_CSV_BYTES in lib/portal/money-routes.ts
IMPORT_PLATFORMS = ("wheelbase", "turo")
IMPORT_ROW_ACTIONS = ("match", "skip", "discard")


def _read_csv(path: str) -> tuple[str, str]:
    p = Path(os.path.expanduser(path))
    if p.suffix.lower() != ".csv":
        raise CarConnectorError(f"{p.name} is not a .csv file")
    try:
        raw = p.read_bytes()
    except OSError:
        raise CarConnectorError(f"Cannot read {p.name}") from None
    if len(raw) > MAX_IMPORT_BYTES:
        raise CarConnectorError(f"{p.name} is over the 5 MB import limit")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise CarConnectorError(f"{p.name} must be UTF-8 CSV") from None
    if not text.strip():
        raise CarConnectorError(f"{p.name} is empty")
    return p.name, text


def _wheelbase_kind(text: str) -> str | None:
    header = text.splitlines()[0] if text else ""
    if "Deposit Date" in header and "Reservation" in header:
        return "transactions"
    if "Booking ID" in header:
        return "reservations"
    return None


def preview_trip_import(csv_paths: list[str], platform: str | None = None, transport=None):
    """Stage a preview. One path = a Turo earnings CSV; two paths = the Wheelbase reservations and transactions
    CSVs in any order (told apart by their header rows). Nothing is written to trips until commit."""
    if isinstance(csv_paths, str):
        csv_paths = [csv_paths]
    if not isinstance(csv_paths, list) or len(csv_paths) not in (1, 2) or not all(isinstance(p, str) for p in csv_paths):
        raise CarConnectorError("csv_paths must be 1 Turo CSV path or 2 Wheelbase CSV paths")
    if platform is not None:
        platform = platform.strip().lower()
        if platform not in IMPORT_PLATFORMS:
            raise CarConnectorError(f"platform must be one of {', '.join(IMPORT_PLATFORMS)}")
    files = [_read_csv(p) for p in csv_paths]
    if sum(len(text.encode("utf-8")) for _, text in files) > MAX_IMPORT_BYTES:
        raise CarConnectorError("The CSVs together are over the 5 MB import limit")
    if len(files) == 1:
        if platform == "wheelbase":
            raise CarConnectorError("Wheelbase needs both CSVs: reservations and transactions")
        name, text = files[0]
        body = _clean({"platform": platform, "filename": name, "csv": text})
    else:
        if platform == "turo":
            raise CarConnectorError("Turo takes one earnings CSV")
        kinds = {_wheelbase_kind(text): (name, text) for name, text in files}
        if set(kinds) != {"reservations", "transactions"}:
            raise CarConnectorError(
                "Two CSVs must be the Wheelbase reservations export and the transactions export"
            )
        body = {
            "platform": "wheelbase",
            "reservationsFilename": kinds["reservations"][0],
            "reservations": kinds["reservations"][1],
            "transactionsFilename": kinds["transactions"][0],
            "transactions": kinds["transactions"][1],
        }
    return request("POST", "/imports", body=body, transport=transport)


def get_trip_import(import_id: int, transport=None):
    return request("GET", f"/imports/{_id('import_id', import_id)}", transport=transport)


def resolve_import_row(import_id: int, row_id: int, action: str, car_id: int | None = None, transport=None):
    action = _choice("action", action, IMPORT_ROW_ACTIONS)
    path = f"/imports/{_id('import_id', import_id)}/rows/{_id('row_id', row_id)}/{action}"
    if action == "match":
        if car_id is None:
            raise CarConnectorError("action=match needs car_id")
        return request("POST", path, body={"carId": _id("car_id", car_id)}, transport=transport)
    if car_id is not None:
        raise CarConnectorError(f"car_id is only for action=match, not {action}")
    return request("POST", path, transport=transport)


def commit_trip_import(import_id: int, transport=None):
    return request("POST", f"/imports/{_id('import_id', import_id)}/commit", transport=transport)


def discard_trip_import(import_id: int, transport=None):
    return request("POST", f"/imports/{_id('import_id', import_id)}/discard", transport=transport)


def list_review_items(status: str | None = None, import_id: int | None = None, car_id: int | None = None, transport=None):
    """Open, dismissed, resolved, or all import review items. Full or read token."""
    params: dict[str, Any] = {"status": "open" if status in (None, "") else status}
    if params["status"] not in ("open", "dismissed", "resolved", "all"):
        raise CarConnectorError("status must be open, dismissed, resolved, or all")
    if import_id is not None:
        params["importId"] = _id("import_id", import_id)
    if car_id is not None:
        params["carId"] = _id("car_id", car_id)
    return request("GET", "/review-items", params=params, transport=transport)


def get_review_item(review_item_id: int, transport=None):
    return request("GET", f"/review-items/{_id('review_item_id', review_item_id)}", transport=transport)


def dismiss_review_item(review_item_id: int, note: str, transport=None):
    if not isinstance(note, str):
        raise CarConnectorError("note must be text")
    clean = note.strip()
    if len(clean) < 10 or len(clean) > 500:
        raise CarConnectorError("note must be 10 to 500 characters")
    return request(
        "POST",
        f"/review-items/{_id('review_item_id', review_item_id)}/dismiss",
        body={"note": clean},
        transport=transport,
    )


RENTER_CHARGE_PLATFORMS = ("wheelbase", "turo", "direct")  # keep equal to lib/portal/renter-charges.ts
RENTER_CHARGE_TYPES = ("toll", "fuel", "fee", "damage", "other")
CARD_BRANDS = ("visa", "mastercard", "amex", "discover", "other")
ATTEMPT_RESULTS = ("success", "declined", "error")
_PAN_LIKE = re.compile(r"(?:\d[ -]?){12,18}\d")  # 13-19 digits: looks like a full card number


def _refuse_pan(value: Any, where: str = "input") -> None:
    """Client-side twin of the portal check: never send anything that looks like a full card number."""
    if isinstance(value, str):
        if _PAN_LIKE.search(value):
            raise CarConnectorError(
                f"{where} looks like a full card number. Send the card brand and last 4 digits only. Nothing was sent."
            )
    elif isinstance(value, bool):
        return
    elif isinstance(value, int):
        _refuse_pan(str(abs(value)), where)
    elif isinstance(value, dict):
        for k, v in value.items():
            _refuse_pan(str(k), where)
            _refuse_pan(v, where)
    elif isinstance(value, (list, tuple)):
        for v in value:
            _refuse_pan(v, where)


# The one exemption from the card-number guard (portal twin: SUNPASS_TXN_ID_KEY in lib/portal/renter-charges.ts):
# a SunPass transaction id goes in the evidence under the top-level key "sunpass_txn_id" only. Format: a string of
# 1 to 24 ASCII digits, or a non-empty list of such strings. The same key nested deeper, other evidence keys and
# every other field keep the 13-19 digit guard.
SUNPASS_TXN_ID_KEY = "sunpass_txn_id"
SUNPASS_TXN_ID_MAX_DIGITS = 24
_SUNPASS_TXN_ID = re.compile(r"[0-9]{1,24}")


def _is_sunpass_txn_id(value: Any) -> bool:
    if isinstance(value, str):
        return _SUNPASS_TXN_ID.fullmatch(value) is not None
    if isinstance(value, list):
        return len(value) > 0 and all(isinstance(v, str) and _SUNPASS_TXN_ID.fullmatch(v) for v in value)
    return False


def _check_evidence_sunpass(evidence: Any) -> None:
    if isinstance(evidence, dict) and SUNPASS_TXN_ID_KEY in evidence and not _is_sunpass_txn_id(evidence[SUNPASS_TXN_ID_KEY]):
        raise CarConnectorError(
            f"evidence.{SUNPASS_TXN_ID_KEY} must be the SunPass transaction id as text with digits only "
            f"(1 to {SUNPASS_TXN_ID_MAX_DIGITS} digits), or a list of them. Nothing was sent."
        )


def _refuse_pan_body(body: dict, where: str = "input") -> None:
    """_refuse_pan over a charge body, skipping only the value of the top-level evidence.sunpass_txn_id."""
    for k, v in body.items():
        _refuse_pan(str(k), where)
        if k == "evidence" and isinstance(v, dict):
            for ek, ev in v.items():
                _refuse_pan(str(ek), where)
                if ek == SUNPASS_TXN_ID_KEY:
                    continue
                _refuse_pan(ev, where)
        else:
            _refuse_pan(v, where)


def _choice(name: str, value: Any, allowed: tuple[str, ...]) -> str:
    if not isinstance(value, str) or value.strip().lower() not in allowed:
        raise CarConnectorError(f"{name} must be one of {', '.join(allowed)}")
    return value.strip().lower()


def list_renter_charges(renter: str | None = None, car_id: int | None = None, booking: str | None = None,
                        platform: str | None = None, status: str | None = None, transport=None):
    """All renter charges, newest first, with totals. Filters are optional. Full or expense team token."""
    params: dict[str, str] = {}
    if renter:
        params["renter"] = renter
    if car_id is not None:
        params["carId"] = str(_id("car_id", car_id))
    if booking:
        params["booking"] = booking
    if platform:
        params["platform"] = _choice("platform", platform, RENTER_CHARGE_PLATFORMS)
    if status:
        params["status"] = _choice("status", status, ("open", "paid", "waived", "failed"))
    return request("GET", "/renter-charges", params=params, transport=transport)


def get_renter_charge(charge_id: int, transport=None):
    return request("GET", f"/renter-charges/{_id('charge_id', charge_id)}", transport=transport)


def create_renter_charge(renter: str, platform: str, car_id: int, charge_type: str, description: str,
                         amount_cents: int, tax_cents: int = 0, booking_id: str | None = None,
                         evidence: dict | None = None, transport=None):
    """Log one renter charge (status starts open). Full or expense team token."""
    _check_cents("amount_cents", amount_cents)
    _check_cents("tax_cents", tax_cents, positive=False)
    if evidence is not None and not isinstance(evidence, dict):
        raise CarConnectorError("evidence must be an object")
    body = _clean({
        "renter": renter, "platform": _choice("platform", platform, RENTER_CHARGE_PLATFORMS),
        "bookingId": booking_id, "carId": _id("car_id", car_id),
        "type": _choice("charge_type", charge_type, RENTER_CHARGE_TYPES), "description": description,
        "amountCents": amount_cents, "taxCents": tax_cents, "evidence": evidence,
    })
    _check_evidence_sunpass(evidence)
    _refuse_pan_body({k: v for k, v in body.items() if k not in ("amountCents", "taxCents", "carId")})
    return request("POST", "/renter-charges", body=body, transport=transport)


def update_renter_charge_status(charge_id: int, status: str, note: str | None = None, transport=None):
    """Waive a charge, or reopen a waived one. Paid and failed come from attempts only."""
    if status not in ("waived", "open"):
        raise CarConnectorError("status must be waived, or open to reopen a waived charge (paid/failed come from attempts)")
    body = _clean({"status": status, "note": note})
    _refuse_pan(body)
    return request("PATCH", f"/renter-charges/{_id('charge_id', charge_id)}", body=body, transport=transport)


def log_renter_charge_attempt(charge_id: int, card_brand: str, card_last4: str, amount_cents: int, result: str,
                              error: str | None = None, attempted_at: str | None = None, transport=None):
    """Log one card attempt: brand and last 4 digits ONLY. The charge's status follows the attempts."""
    if not isinstance(card_last4, str) or not re.fullmatch(r"\d{4}", card_last4):
        raise CarConnectorError("card_last4 must be exactly the last 4 digits, as text")
    _check_cents("amount_cents", amount_cents)
    body = _clean({
        "cardBrand": _choice("card_brand", card_brand, CARD_BRANDS), "cardLast4": card_last4,
        "amountCents": amount_cents, "result": _choice("result", result, ATTEMPT_RESULTS),
        "error": error, "attemptedAt": attempted_at,
    })
    _refuse_pan({k: v for k, v in body.items() if k != "amountCents"})
    return request("POST", f"/renter-charges/{_id('charge_id', charge_id)}/attempts", body=body, transport=transport)


# ---- Car blocks: service days and calendar blocking (FE-156) ------------------------------------

CAR_BLOCK_KINDS = ("service", "blocked")
_BLOCK_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _block_date(name: str, value: Any) -> str:
    if not isinstance(value, str) or not _BLOCK_DATE.match(value):
        raise CarConnectorError(f"{name} must be a date as YYYY-MM-DD")
    try:
        _dt.date.fromisoformat(value)
    except ValueError:
        raise CarConnectorError(f"{name} must be a real date as YYYY-MM-DD") from None
    return value


def list_car_blocks(car_id: int, from_date: str | None = None, to_date: str | None = None, transport=None):
    """List a car's service / blocked date ranges (full, read or expense token)."""
    params: dict[str, str] = {}
    if from_date not in (None, ""):
        params["from"] = _block_date("from_date", from_date)
    if to_date not in (None, ""):
        params["to"] = _block_date("to_date", to_date)
    return request("GET", f"/cars/{_id('car_id', car_id)}/blocks", params=params or None, transport=transport)


def create_car_block(car_id: int, start_date: str, end_date: str | None = None, kind: str = "service",
                     reason: str | None = None, note: str | None = None, maintenance_item_id: int | None = None,
                     transport=None):
    """Add a service or blocked date range to a car (full team token). end_date defaults to start_date."""
    start = _block_date("start_date", start_date)
    end = start if end_date in (None, "") else _block_date("end_date", end_date)
    if end < start:
        raise CarConnectorError("end_date cannot be before start_date")
    if kind not in CAR_BLOCK_KINDS:
        raise CarConnectorError("kind must be service or blocked")
    body: dict[str, Any] = {"startDate": start, "endDate": end, "kind": kind}
    if reason not in (None, ""):
        body["reason"] = reason
    if note not in (None, ""):
        body["note"] = note
    if maintenance_item_id is not None:
        body["maintenanceItemId"] = _id("maintenance_item_id", maintenance_item_id)
    return request("POST", f"/cars/{_id('car_id', car_id)}/blocks", body=body, transport=transport)


def delete_car_block(car_id: int, block_id: int, transport=None):
    """Remove one service or blocked date range from a car (full team token)."""
    return request("DELETE", f"/cars/{_id('car_id', car_id)}/blocks/{_id('block_id', block_id)}", transport=transport)


# ---- Owner profiles (full team token) --------------------------------------------------------------

OWNER_NAME_MAX = 120


def list_owners(transport=None):
    """List owner profiles: id, name, email (read-only), createdAt, phone and SMS consent (full team token)."""
    return request("GET", "/owners", transport=transport)


def get_owner(owner_id: int, transport=None):
    """One owner's profile by id, including phone and SMS consent (read-only, full team token)."""
    return request("GET", f"/owners/{_id('owner_id', owner_id)}", transport=transport)


def update_owner(owner_id: int, name: str | None = None, transport=None):
    """Rename an owner (full team token). Only name can change; email, roles and payout data cannot."""
    oid = _id("owner_id", owner_id)
    if name is None:
        raise CarConnectorError("nothing to update: pass name")
    if not isinstance(name, str):
        raise CarConnectorError("name must be text")
    clean = " ".join(name.split())
    if not clean or len(clean) > OWNER_NAME_MAX:
        raise CarConnectorError(f"name must be 1 to {OWNER_NAME_MAX} characters")
    return request("PATCH", f"/owners/{oid}", body={"name": clean}, transport=transport)


_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
# Sentinel: promo_first_month not passed, so the key is left out and the portal stores no promo (null).
_UNSET = object()


def _valid_promo_date(value: str) -> bool:
    if not _BLOCK_DATE.match(value):
        return False
    try:
        _dt.date.fromisoformat(value)
    except ValueError:
        return False
    return True


def create_owner(name: str, email: str, promo_first_month=_UNSET, transport=None, promo_start_date=_UNSET):
    """Create an owner (full team token), same rules as the Admin UI's Add Owner."""
    if not isinstance(name, str) or not " ".join(name.split()):
        raise CarConnectorError("name must be text, 1 to 120 characters")
    clean_name = " ".join(name.split())
    if len(clean_name) > OWNER_NAME_MAX:
        raise CarConnectorError(f"name must be 1 to {OWNER_NAME_MAX} characters")
    if not isinstance(email, str) or not _EMAIL.match(email.strip()) or len(email.strip()) > 254:
        raise CarConnectorError("email must be a valid email address")
    body: dict = {"name": clean_name, "email": email.strip().lower()}
    if promo_first_month is not _UNSET:
        if promo_first_month is None or (isinstance(promo_first_month, str) and not promo_first_month.strip()):
            body["promoFirstMonth"] = None
        elif isinstance(promo_first_month, str) and _MONTH.match(promo_first_month.strip()):
            body["promoFirstMonth"] = promo_first_month.strip()
        else:
            raise CarConnectorError("promo_first_month must be YYYY-MM, or empty for no promo")
    if promo_start_date is not _UNSET:
        if promo_start_date is None or (isinstance(promo_start_date, str) and not promo_start_date.strip()):
            body["promoStartDate"] = None
        elif isinstance(promo_start_date, str) and _valid_promo_date(promo_start_date.strip()):
            body["promoStartDate"] = promo_start_date.strip()
        else:
            raise CarConnectorError("promo_start_date must be YYYY-MM-DD, or empty for no promo")
    return request("POST", "/owners", body=body, transport=transport)


def create_car(owner_id: int, year, make: str, model: str, color: str, license_plate: str, vin: str,
               transport=None, insurance_status: str | None = None, insurance_type: str | None = None):
    """Create a car for an existing owner (full team token), same rules as the Admin UI's Add Car."""
    oid = _id("owner_id", owner_id)
    if isinstance(year, bool) or not isinstance(year, (int, str)):
        raise CarConnectorError("year must be a 4-digit year")
    if isinstance(year, str):
        if not re.match(r"^\d{4}$", year.strip()):
            raise CarConnectorError("year must be a 4-digit year")
        year = int(year.strip())
    body: dict = {"ownerId": oid, "year": year}
    for key, value, limit in (("make", make, 40), ("model", model, 40), ("color", color, 40)):
        if not isinstance(value, str) or not " ".join(value.split()) or len(" ".join(value.split())) > limit:
            raise CarConnectorError(f"{key} must be text, 1 to {limit} characters")
        body[key] = " ".join(value.split())
    if not isinstance(license_plate, str) or not license_plate.strip():
        raise CarConnectorError("license_plate is required")
    body["licensePlate"] = license_plate.strip().upper()
    if not isinstance(vin, str):
        raise CarConnectorError("vin must be text")
    clean_vin = re.sub(r"[\s-]", "", vin).upper()
    if not re.match(r"^[A-HJ-NPR-Z0-9]{17}$", clean_vin):
        raise CarConnectorError("vin must be 17 characters and cannot contain I, O, or Q")
    body["vin"] = clean_vin
    status = _insurance("insurance_status", insurance_status, INSURANCE_STATUSES)
    kind = _insurance("insurance_type", insurance_type, INSURANCE_TYPES)
    if status:
        body["insuranceStatus"] = status
    if kind:
        body["insuranceType"] = kind
    return request("POST", "/cars", body=body, transport=transport)


TOOL_NAMES = (
    "panam_list_cars", "panam_get_car", "panam_get_car_telemetry", "panam_update_car",
    "panam_list_expenses", "panam_add_expense", "panam_update_expense", "panam_delete_expense",
    "panam_attach_expense_receipt", "panam_remove_expense_receipt", "panam_download_expense_receipt",
    "panam_add_business_expense", "panam_get_business_expense", "panam_update_business_expense",
    "panam_attach_business_expense_receipt",
    "panam_remove_business_expense_receipt", "panam_download_business_expense_receipt",
    "panam_upload_car_photo", "panam_remove_car_photo", "panam_download_car_photo",
    "panam_list_car_blocks", "panam_create_car_block", "panam_delete_car_block",
    "panam_list_owners", "panam_get_owner", "panam_update_owner",
    "panam_create_owner", "panam_create_car",
    "panam_list_income", "panam_add_income", "panam_update_income", "panam_delete_income",
    "panam_get_statement", "panam_get_write_log",
    "panam_get_car_manager", "panam_list_car_managers",
    "panam_list_managers", "panam_get_manager", "panam_get_manager_ledger", "panam_get_manager_amount_due",
    "panam_list_manager_assignments", "panam_list_car_manager_history",
    "panam_assign_car_manager", "panam_unassign_car_manager",
    "panam_create_manager", "panam_assign_manager_car", "panam_end_manager_assignment",
    "panam_list_manager_splits",
    "panam_get_business_financials",
    "panam_propose_expense_batch", "panam_get_expense_batch", "panam_commit_expense_batch",
    "panam_get_owner_balance", "panam_record_owner_payout",
    "panam_list_renter_charges", "panam_get_renter_charge", "panam_create_renter_charge",
    "panam_update_renter_charge_status", "panam_log_renter_charge_attempt",
    "panam_preview_trip_import", "panam_get_trip_import", "panam_resolve_import_row",
    "panam_commit_trip_import", "panam_discard_trip_import",
    "panam_list_review_items", "panam_get_review_item", "panam_dismiss_review_item",
    "panam_list_maintenance", "panam_get_maintenance", "panam_add_maintenance",
    "panam_update_maintenance", "panam_add_maintenance_note", "panam_link_maintenance",
    "panam_unlink_maintenance",
    "panam_list_maintenance_files", "panam_download_maintenance_file",
    "panam_upload_maintenance_file",
    "panam_get_maintenance_approval", "panam_list_expense_approvals",
)


def build_server():
    from mcp.server.fastmcp import FastMCP

    mcp = FastMCP("panam-cars")

    @mcp.tool()
    def panam_list_cars() -> dict:
        """All fleet cars: id, year, make, model, color, licensePlate, vin, ownerId (no owner name or email), plus
        insuranceStatus (active, pending, inactive = uninsured, or null when not set) and insuranceType
        (liability_only, full_coverage = liability & collision, or null when not set)."""
        return list_cars()

    @mcp.tool()
    def panam_get_car(car_id: int) -> dict:
        """One car by id, including insuranceStatus (active / pending / inactive) and insuranceType
        (liability_only / full_coverage); null means not set."""
        return get_car(car_id)

    @mcp.tool()
    def panam_get_car_telemetry(car_id: int) -> dict:
        """Read-only vehicle connection check for a car with an enabled integration (full team token):
        last signal time, grant expiry if known, and diagnostic codes reported in the last 7 days with dates.
        Never returns location, raw telemetry, or credentials."""
        return get_car_telemetry(car_id)

    @mcp.tool()
    def panam_update_car(car_id: int, year: int | None = None, make: str | None = None,
                         model: str | None = None, color: str | None = None,
                         license_plate: str | None = None, vin: str | None = None,
                         insurance_status: str | None = None, insurance_type: str | None = None) -> dict:
        """Edit car details. Only the fields you pass change. Cannot move a car to another owner or delete it.

        insurance_status: "active", "pending" or "inactive" (uninsured). insurance_type: "liability_only" or
        "full_coverage" (liability & collision). Pass "" to clear either one back to not set. Full team token."""
        fields: dict = {"year": year, "make": make, "model": model, "color": color,
                        "licensePlate": license_plate, "vin": vin}
        if insurance_status is not None:
            fields["insuranceStatus"] = insurance_status
        if insurance_type is not None:
            fields["insuranceType"] = insurance_type
        return update_car(car_id, fields)

    @mcp.tool()
    def panam_list_expenses(car_id: int, month: str | None = None) -> dict:
        """Expenses for one car. month is YYYY-MM (America/New_York); omit for all."""
        return list_expenses(car_id, month)

    @mcp.tool()
    def panam_add_expense(car_id: int, entry_date: str, category: str, amount_cents: int,
                          note: str | None = None, receipt_path: str | None = None) -> dict:
        """Add one expense to one car. Read the receipt yourself first and pass structured fields.

        entry_date YYYY-MM-DD (the receipt date). amount_cents is a positive integer
        (e.g. $45.99 -> 4599). category: maintenance, cleaning, tolls, insurance, fuel,
        registration, parking, supplies, other. note (<=200 chars): vendor and what it was;
        no emails, phone numbers, or guest names. If the car, date, amount or category is
        unclear, ask before calling. Expenses come out of the car's proceeds; any shortfall
        carries forward. The management fee is computed by the statement, never entered here.
        receipt_path (optional): a local PDF, JPG, PNG or HEIC file (<=10 MB) to attach as the receipt. It is saved
        in one request with the expense, so a refused file saves nothing. Full team token only.
        """
        return add_expense(car_id, entry_date, category, amount_cents, note, receipt_path)

    @mcp.tool()
    def panam_attach_expense_receipt(car_id: int, expense_id: int, receipt_path: str) -> dict:
        """Attach a receipt file (local PDF, JPG, PNG or HEIC, <=10 MB) to an existing car expense, e.g. to backfill
        one logged without it. Full token: attaches or replaces. Expense token: attaches only when the expense has no
        receipt yet. The file is stored privately for reference; it is never read or scanned."""
        return attach_expense_receipt(car_id, expense_id, receipt_path)

    @mcp.tool()
    def panam_upload_car_photo(car_id: int, photo_path: str) -> dict:
        """Full team token only: upload or replace a car's photo (local JPEG, PNG or WebP, <=5 MB). The portal shows
        it on the admin, owner and manager car cards and pages instead of the static fleet-page photo. Returns
        { carId, photo: { url, type, sizeBytes, sha256, version, updatedAt }, replaced, writeLogId }."""
        return upload_car_photo(car_id, photo_path)

    @mcp.tool()
    def panam_remove_car_photo(car_id: int) -> dict:
        """Full team token only: remove a car's uploaded photo. The car shows its static fleet-page photo again."""
        return remove_car_photo(car_id)

    @mcp.tool()
    def panam_download_car_photo(car_id: int, save_to: str) -> dict:
        """Save a car's uploaded photo to a new local file path (full, read or expense token)."""
        return download_car_photo(car_id, save_to)

    @mcp.tool()
    def panam_list_car_blocks(car_id: int, from_date: str | None = None, to_date: str | None = None) -> dict:
        """List a car's service and blocked date ranges (full, read or expense token). Optional from_date / to_date
        (YYYY-MM-DD) keep only blocks that overlap that range. Returns { carId, blocks: [{ id, carId, startDate,
        endDate, kind, reason, note, maintenanceItemId, source, agentName, createdAt }], blocksAvailable }."""
        return list_car_blocks(car_id, from_date, to_date)

    @mcp.tool()
    def panam_create_car_block(car_id: int, start_date: str, end_date: str | None = None, kind: str = "service",
                               reason: str | None = None, note: str | None = None,
                               maintenance_item_id: int | None = None) -> dict:
        """Full team token only: mark days on a car as service or blocked. Dates are YYYY-MM-DD, inclusive; leave
        end_date empty for a single day. kind is "service" (in for service / maintenance) or "blocked". Optional
        reason, note, and maintenance_item_id (a maintenance item of the same car). The days show on the admin car
        utilization calendar and the owner utilization views. Returns { carId, block, writeLogId }."""
        return create_car_block(car_id, start_date, end_date, kind, reason, note, maintenance_item_id)

    @mcp.tool()
    def panam_delete_car_block(car_id: int, block_id: int) -> dict:
        """Full team token only: remove one service or blocked date range (block_id from panam_list_car_blocks).
        Returns { carId, deleted, writeLogId }."""
        return delete_car_block(car_id, block_id)

    @mcp.tool()
    def panam_remove_expense_receipt(car_id: int, expense_id: int) -> dict:
        """Full team token only: remove the receipt from a car expense. The expense stays."""
        return remove_expense_receipt(car_id, expense_id)

    @mcp.tool()
    def panam_download_expense_receipt(car_id: int, expense_id: int, save_to: str) -> dict:
        """Save a car expense's receipt to a new local file path (full, read or expense token)."""
        return download_expense_receipt(car_id, expense_id, save_to)

    @mcp.tool()
    def panam_add_business_expense(name: str, category: str, amount_cents: int, entry_date: str,
                                   note: str | None = None, receipt_path: str | None = None) -> dict:
        """Full team token only: add one Panamerica business operating expense (the business's own cost, not a
        car's, not reimbursed, not billed to an owner), optionally with a receipt file. name (<=120 chars) is the
        vendor and item; category (<=60) e.g. Equipment & Cleaning, Supplies, Software, Marketing, Insurance,
        Fees & Licenses, Other. amount_cents positive integer; entry_date YYYY-MM-DD; note (<=500) optional,
        no emails or phone numbers."""
        return add_business_expense(name, category, amount_cents, entry_date, note, receipt_path)

    @mcp.tool()
    def panam_get_business_expense(business_expense_id: int) -> dict:
        """Read one Panamerica business operating expense by id (full or read team token). Returns the same
        entry shape as create, including receipt metadata or null. 404 if the id is unknown."""
        return get_business_expense(business_expense_id)

    @mcp.tool()
    def panam_update_business_expense(business_expense_id: int, name: str | None = None,
                                      category: str | None = None, amount_cents: int | None = None,
                                      entry_date: str | None = None, note: str | None = None,
                                      expected_updated_at: str | None = None) -> dict:
        """Full team token only: correct a business operating expense. Only the fields you pass change
        (name, category, amount_cents, entry_date, note). The row is updated in place, never deleted.
        Same validation as create: amount_cents a positive integer, entry_date YYYY-MM-DD, length limits.
        Pass expected_updated_at from the last read. If you omit it, this tool reads the row first and
        sends that updatedAt. A stale value is refused and nothing is saved."""
        return update_business_expense(
            business_expense_id, name, category, amount_cents, entry_date, note, expected_updated_at
        )

    @mcp.tool()
    def panam_attach_business_expense_receipt(business_expense_id: int, receipt_path: str) -> dict:
        """Full team token only: attach or replace the receipt (local PDF, JPG, PNG or HEIC, <=10 MB) on a
        business expense."""
        return attach_business_expense_receipt(business_expense_id, receipt_path)

    @mcp.tool()
    def panam_remove_business_expense_receipt(business_expense_id: int) -> dict:
        """Full team token only: remove the receipt from a business expense. The expense stays."""
        return remove_business_expense_receipt(business_expense_id)

    @mcp.tool()
    def panam_download_business_expense_receipt(business_expense_id: int, save_to: str) -> dict:
        """Save a business expense's receipt to a new local file path (full or read token)."""
        return download_business_expense_receipt(business_expense_id, save_to)

    @mcp.tool()
    def panam_update_expense(car_id: int, expense_id: int, entry_date: str | None = None,
                             category: str | None = None, amount_cents: int | None = None,
                             note: str | None = None) -> dict:
        """Correct an expense. Only the fields you pass change."""
        return update_expense(car_id, expense_id, entry_date, category, amount_cents, note)

    @mcp.tool()
    def panam_delete_expense(car_id: int, expense_id: int) -> dict:
        """Remove an expense the connector itself created (a mistaken entry). Admin-entered rows are refused."""
        return delete_expense(car_id, expense_id)

    @mcp.tool()
    def panam_propose_expense_batch(entries: list[dict]) -> dict:
        """Propose expenses for approval. Writes NOTHING.

        entries: 1-20 objects with car_id, entry_date (YYYY-MM-DD), category, amount_cents, note (<=200
        chars, no emails, phone numbers or guest names). The result has the batch id, the exact summary
        lines (car, date, category, amount, note) and summary_hash. Show those exact lines to the owner
        as an approval card, with the portal approval page. An admin approves or declines EACH line in
        the portal; asking in chat is not approval and the portal will not accept it. Then commit it.
        """
        return propose_expense_batch(entries)

    @mcp.tool()
    def panam_get_expense_batch(batch_id: int) -> dict:
        """Status of a proposed batch (pending, approved, rejected, committed or expired) and of each line.

        Every entry has its own decision: pending, approved or declined; statusLines lists them. The batch
        stays pending until every line is decided. Commit once it reads approved: only approved lines are written.
        """
        return get_expense_batch(batch_id)

    @mcp.tool()
    def panam_commit_expense_batch(batch_id: int, summary_hash: str) -> dict:
        """Write an approved batch, once. Refused unless an admin approved this exact summary_hash in the portal.

        Writes ONLY the lines the admin approved (declined lines are never written) and is refused while any
        line is still pending. Do not call this before the owner decided every line.
        """
        return commit_expense_batch(batch_id, summary_hash)

    @mcp.tool()
    def panam_list_income(car_id: int, month: str | None = None) -> dict:
        """Trip income for one car (imported Turo/Wheelbase trips plus manual entries). month is YYYY-MM."""
        return list_income(car_id, month)

    @mcp.tool()
    def panam_add_income(car_id: int, start_date: str, end_date: str, payout_cents: int,
                         gross_cents: int | None = None, platform_fees_cents: int | None = None,
                         tax_cents: int | None = None) -> dict:
        """Add one trip's income by hand (for trips not covered by a platform import).

        payout_cents is the platform's actual net payout for the trip. The trip length
        (start_date to end_date) sets the fee tier: under 7 days 20%, 7-21 days 15%,
        over 21 days 10%; the statement figures the fee. Do not duplicate a trip that a
        Turo or Wheelbase import already has.
        """
        return add_income(car_id, start_date, end_date, payout_cents, gross_cents, platform_fees_cents, tax_cents)

    @mcp.tool()
    def panam_update_income(car_id: int, income_id: int, start_date: str | None = None,
                            end_date: str | None = None, payout_cents: int | None = None,
                            gross_cents: int | None = None, platform_fees_cents: int | None = None,
                            tax_cents: int | None = None) -> dict:
        """Correct a manual income entry. Imported trips are read-only (fix them by re-import)."""
        return update_income(car_id, income_id, start_date, end_date, payout_cents, gross_cents,
                             platform_fees_cents, tax_cents)

    @mcp.tool()
    def panam_delete_income(car_id: int, income_id: int) -> dict:
        """Remove a manual income entry the connector itself created."""
        return delete_income(car_id, income_id)

    @mcp.tool()
    def panam_get_statement(car_id: int, month: str | None = None) -> dict:
        """Read-only monthly statement: income, expenses, management fee, running balance, payout due."""
        return get_statement(car_id, month)

    @mcp.tool()
    def panam_get_write_log(car_id: int | None = None, limit: int = 50) -> dict:
        """Recent connector writes (newest first) with agent name, action, before and after."""
        return get_write_log(car_id, limit)

    @mcp.tool()
    def panam_get_car_manager(car_id: int) -> dict:
        """Read-only: who manages this car today (America/New_York).

        Returns {as_of, car_id, manager, owner_type}. manager is null when nobody is assigned,
        else {id, name, since (assignment start date), contact_ref ("manager:<id>"),
        has_portal_account}. owner_type is "company" (Panamerica-owned) or "client".
        No owner names, emails, or phone numbers: map contact_ref to a contact yourself.
        """
        return get_car_manager(car_id)

    @mcp.tool()
    def panam_list_car_managers() -> dict:
        """Read-only: today's manager for every car. {as_of, assignments: [{car_id, manager, owner_type}]}.

        Same item shape as panam_get_car_manager. Use it to route a car question to the right person.
        """
        return list_car_managers()

    @mcp.tool()
    def panam_get_manager(manager_id: int) -> dict:
        """One manager by id: id, name, active, balanceOwedCents. Full or read token. Read-only."""
        return get_manager(manager_id)

    @mcp.tool()
    def panam_get_manager_ledger(manager_id: int, from_date: str | None = None, to_date: str | None = None,
                                 limit: int | None = None) -> dict:
        """Read-only manager ledger: date, description, amountCents, owed/paid status, linked maintenance
        item or expense id, and runningBalanceOwedCents. Optional from_date, to_date (YYYY-MM-DD) and limit.
        Full or read token."""
        return get_manager_ledger(manager_id, from_date, to_date, limit)

    @mcp.tool()
    def panam_get_manager_amount_due(manager_id: int) -> dict:
        """Read-only amount due for one manager: amount due, partials paid this month, last payout.
        Figures match the admin and manager portal. Full or read token."""
        return get_manager_amount_due(manager_id)

    @mcp.tool()
    def panam_list_managers() -> dict:
        """Read-only: every manager with id, name, active (always true: managers have no inactive flag),
        has_portal_account, contact_ref, and assignedCars (open assignments: carId, startDate, car plate/make).
        Returns {as_of, managers: [...]}. Use it to find a manager id, e.g. Ariel, before assigning."""
        return list_managers()

    @mcp.tool()
    def panam_list_manager_assignments(manager_id: int) -> dict:
        """Read-only: one manager's car assignments, newest first, open and closed (endDate is exclusive).
        Returns {as_of, manager: {id, name, contact_ref}, assignments: [...]}. 404 manager_not_found."""
        return list_manager_assignments(manager_id)

    @mcp.tool()
    def panam_list_car_manager_history(car_id: int) -> dict:
        """Read-only: one car's manager history, newest first. Returns {as_of, carId, current, history}.
        current is the open assignment or null. 404 car_not_found."""
        return list_car_manager_history(car_id)

    @mcp.tool()
    def panam_create_manager(name: str, email: str | None = None, phone: str | None = None) -> dict:
        """Full team token: create a manager with a name and optional contact email or phone.
        Does not create a login, send an invite or email, or set a split. Split changes stay admin-only."""
        return create_manager(name, email, phone)

    @mcp.tool()
    def panam_assign_manager_car(manager_id: int, car_id: int, start_date: str, end_date: str | None = None) -> dict:
        """Full team token: assign car_id to manager_id from start_date, optional exclusive end_date.
        Overlap is refused with the same window rules as the admin managers page. start_date (YYYY-MM-DD)
        must be today (America/New_York) or later. A past start_date returns 409 backdate_not_allowed:
        backdating is admin-only."""
        return assign_manager_car(manager_id, car_id, start_date, end_date)

    @mcp.tool()
    def panam_end_manager_assignment(manager_id: int, assignment_id: int, end_date: str) -> dict:
        """Full team token: end an open assignment on end_date (exclusive). History is kept.
        end_date (YYYY-MM-DD) must be today (America/New_York) or later. A past end_date returns
        409 backdate_not_allowed: backdating is admin-only."""
        return end_manager_assignment(manager_id, assignment_id, end_date)

    @mcp.tool()
    def panam_list_manager_splits(manager_id: int) -> dict:
        """Read-only: one manager's dated split history. Full or read token.
        Returns {managerId, splits: [{rate, effectiveDate, createdAt, actor, note}]}.
        rate is basis points (5000 = 50%). effectiveDate is YYYY-MM-DD in America/New_York.
        404 manager_not_found. Expense and payout tokens are refused."""
        return list_manager_splits(manager_id)

    @mcp.tool()
    def panam_assign_car_manager(car_id: int, manager_id: int, start_date: str | None = None) -> dict:
        """Full team token only: assign manager_id to car_id, or move the car from its current manager.
        start_date (YYYY-MM-DD) defaults to today (America/New_York) and must be on or after the manager's first
        share rate. If another manager holds the car, their window closes on start_date, which must be after
        that window started (a move on the same day the current manager started is refused). Assigning the
        manager who already holds the car changes nothing (changed=false). Retired cars are refused (409).
        start_date must be today or later; a past date returns 409 backdate_not_allowed (backdating is admin-only).
        Returns {carId, changed, current, history, writeLogId}; 201 when changed. Logged in the write log."""
        return assign_car_manager(car_id, manager_id, start_date)

    @mcp.tool()
    def panam_unassign_car_manager(car_id: int, start_date: str | None = None) -> dict:
        """Full team token only: unassign car_id's open manager. The window is closed on start_date
        (YYYY-MM-DD, default today America/New_York; must be after the window started). History is kept.
        A car with no open manager changes nothing (changed=false). Returns {carId, changed, current, history,
        writeLogId}. Logged in the write log.
        start_date must be today or later; a past date returns 409 backdate_not_allowed (backdating is admin-only)."""
        return unassign_car_manager(car_id, start_date)

    @mcp.tool()
    def panam_get_business_financials(period: str | None = None, month: str | None = None) -> dict:
        """Read-only: Panamerica business financials as monthly rollups (full or read team token only).

        period is "all" (default) or "ytd"; month is YYYY-MM and wins over period. Returns {period, today,
        summary, managementFees, managerPay, retainedExtras, renterReimbursements}: money in cents, per month,
        no names, notes, owners, cars or trips. Retained extras and renter reimbursements count from 2026-11-01.
        The admin's expense and revenue line items are never returned.
        """
        return get_business_financials(period, month)

    @mcp.tool()
    def panam_get_owner_balance(owner_id: int, month: str | None = None) -> dict:
        """Read what one owner account is owed (payout token: only its allow-listed owner id; ops payout token: any owner).

        Returns {ownerId, month, as_of, amountDueCents, balanceCents, payouts: [...]}. amountDueCents is
        max(0, balanceCents): the exact amount to move. month is YYYY-MM, default the current month.
        """
        return get_owner_balance(owner_id, month)

    @mcp.tool()
    def panam_record_owner_payout(owner_id: int, period_month: str, paid_date: str, amount_cents: int,
                                  reference: str, note: str | None = None) -> dict:
        """Record an owner payout AFTER the money has moved (payout token: only its allow-listed owner id; ops payout token: any owner).

        reference is the X Money transaction id and must be unique: a repeat is refused with 409 and nothing is
        saved. period_month is YYYY-MM (this month or earlier), paid_date YYYY-MM-DD, amount_cents a positive
        whole number. note is optional, 80 characters or fewer, with no account numbers.
        """
        return record_owner_payout(owner_id, period_month, paid_date, amount_cents, reference, note)

    @mcp.tool()
    def panam_list_renter_charges(renter: str | None = None, car_id: int | None = None, booking: str | None = None,
                                  platform: str | None = None, status: str | None = None) -> dict:
        """List renter charges (tolls, fuel, fees, damage) with totals: paid versus open. Full or expense team token.

        Filters are optional: renter (part of the name), car_id, booking (exact booking id), platform
        (wheelbase/turo/direct), status (open/paid/waived/failed). Returns {totals, charges: [...]}.
        """
        return list_renter_charges(renter, car_id, booking, platform, status)

    @mcp.tool()
    def panam_get_renter_charge(charge_id: int) -> dict:
        """Read one renter charge with every card attempt (brand, last 4, amount, result, error)."""
        return get_renter_charge(charge_id)

    @mcp.tool()
    def panam_create_renter_charge(renter: str, platform: str, car_id: int, charge_type: str, description: str,
                                   amount_cents: int, tax_cents: int = 0, booking_id: str | None = None,
                                   evidence: dict | None = None) -> dict:
        """Log one charge billed to a renter, as part of charging them. Status starts open.

        platform wheelbase/turo/direct (booking_id required unless direct). charge_type toll/fuel/fee/damage/other.
        amount_cents before tax; tax_cents the tax the platform added. evidence is an object: SunPass transaction
        ids, toll lines (date, time, plaza, amount), estimate-basis text, screenshot refs. Never card numbers:
        anything with 13-19 digits in a row is refused. Exception: put SunPass transaction ids in
        evidence.sunpass_txn_id (digits only, 1-24 digits, as text or a list of such strings).
        """
        return create_renter_charge(renter, platform, car_id, charge_type, description, amount_cents, tax_cents,
                                    booking_id, evidence)

    @mcp.tool()
    def panam_update_renter_charge_status(charge_id: int, status: str, note: str | None = None) -> dict:
        """Waive a renter charge (status waived), or reopen a waived one (status open). Paid/failed follow attempts.

        Full team token only: the expense token is refused (renter_charge_status_scope).
        """
        return update_renter_charge_status(charge_id, status, note)

    @mcp.tool()
    def panam_log_renter_charge_attempt(charge_id: int, card_brand: str, card_last4: str, amount_cents: int,
                                        result: str, error: str | None = None, attempted_at: str | None = None) -> dict:
        """Log one card attempt on a renter charge, after trying the card. Brand and last 4 digits ONLY.

        card_brand visa/mastercard/amex/discover/other; card_last4 exactly 4 digits; result success/declined/error;
        error is the decline text; attempted_at ISO time with zone (default now). A success may not exceed the
        balance due. The charge becomes paid when successes cover the total, failed when the latest attempt failed.
        """
        return log_renter_charge_attempt(charge_id, card_brand, card_last4, amount_cents, result, error, attempted_at)

    @mcp.tool()
    def panam_preview_trip_import(csv_paths: list[str], platform: str | None = None) -> dict:
        """Stage a trip import preview from local CSV files (full team token only). Nothing is written to trips yet.

        csv_paths: ONE Turo trip earnings CSV, or TWO Wheelbase CSVs (reservations + transactions, any order).
        platform is optional (wheelbase/turo). Returns {importId, import: {status, counts: {total, matched,
        unmatched, ambiguous, invalid, alreadyImported, new}}, rows, unmatched, ambiguous, invalid,
        alreadyImported, reviewItems (unmapped transaction types and warnings), readyToCommit}. No guest data.
        Resolve only unambiguous rows yourself; flag anything unclear to Chris before committing.
        """
        return preview_trip_import(csv_paths, platform)

    @mcp.tool()
    def panam_get_trip_import(import_id: int) -> dict:
        """Read a staged, committed or discarded trip import: the same review payload as the preview."""
        return get_trip_import(import_id)

    @mcp.tool()
    def panam_resolve_import_row(import_id: int, row_id: int, action: str, car_id: int | None = None) -> dict:
        """Resolve one preview row: action match (needs car_id; the platform vehicle id is remembered for next
        time), skip (leave it out of the commit) or discard (delete an invalid or skipped row). Returns the
        updated review payload."""
        return resolve_import_row(import_id, row_id, action, car_id)

    @mcp.tool()
    def panam_commit_trip_import(import_id: int) -> dict:
        """Commit a preview: write its matched rows as trips. Safe to re-run with a fresh upload of the same CSVs
        (trips are updated in place, never duplicated). Refused while any row is unmatched or ambiguous. Rows in
        a closed period or on a retired car are skipped. Returns the review payload plus summary {inserted,
        updated, skipped, skippedInvalid, skippedClosedPeriod} and the skippedClosedPeriod lines."""
        return commit_trip_import(import_id)

    @mcp.tool()
    def panam_discard_trip_import(import_id: int) -> dict:
        """Drop a staged preview without writing anything. A committed import cannot be discarded."""
        return discard_trip_import(import_id)

    @mcp.tool()
    def panam_list_review_items(status: str | None = None, import_id: int | None = None,
                                car_id: int | None = None) -> dict:
        """List import review items. status is open (default), dismissed, resolved, or all.
        Optional import_id and car_id filters. Full or read token. Guest detail is redacted.
        Does not change trips or payments."""
        return list_review_items(status, import_id, car_id)

    @mcp.tool()
    def panam_get_review_item(review_item_id: int) -> dict:
        """Read one import review item. Full or read token. Guest detail is redacted."""
        return get_review_item(review_item_id)

    @mcp.tool()
    def panam_dismiss_review_item(review_item_id: int, note: str) -> dict:
        """Dismiss one open review item on a committed import. Full token only. note is 10 to 500
        characters. Stamps the review item resolved as dismissed and writes a log row. Does not
        change trips, Wheelbase payments, payouts, or any other money row. Already dismissed is
        idempotent. An item resolved another way is refused."""
        return dismiss_review_item(review_item_id, note)

    @mcp.tool()
    def panam_list_maintenance(status: str | None = None, priority: str | None = None, car_id: int | None = None,
                               manager_id: int | None = None, assigned_manager_id: int | None = None,
                               rental_impact: str | None = None, overdue: bool = False,
                               needs_record: bool = False) -> dict:
        """List maintenance items and the summary. status is open (default), all, or one status.
        Full or read token. Never returns an owner name or email."""
        return list_maintenance(status, priority, car_id, manager_id, assigned_manager_id, rental_impact,
                                overdue, needs_record)

    @mcp.tool()
    def panam_get_maintenance(item_id: int) -> dict:
        """One maintenance item, its activity, and its linked records."""
        return get_maintenance(item_id)

    @mcp.tool()
    def panam_list_maintenance_files(item_id: int) -> dict:
        """List files linked to a maintenance item: id, name, mime, size, uploaded_at, fileUrl.
        Full or read team token. Read-only."""
        return list_maintenance_files(item_id)

    @mcp.tool()
    def panam_download_maintenance_file(item_id: int, file_id: int, save_to: str) -> dict:
        """Save a file linked to this maintenance item to a new local path. Returns path, contentType,
        and sizeBytes. 404 if the file is not linked to that item. Full or read team token. Read-only."""
        return download_maintenance_file(item_id, file_id, save_to)

    @mcp.tool()
    def panam_upload_maintenance_file(
        item_id: int,
        kind: str,
        file_path: str | None = None,
        content: str | None = None,
        filename: str | None = None,
        content_type: str | None = None,
    ) -> dict:
        """Upload a file onto a maintenance item. Full token only. kind is quote, invoice, statement,
        photo or other. Send file_path (a local PDF, JPG, PNG or HEIC, <=10 MB) or content (base64)
        plus filename and optional content_type. Same storage as the admin UI. Does not change item
        status, approvals, estimates, or any money. List files with panam_list_maintenance_files."""
        return upload_maintenance_file(item_id, kind, file_path, content, filename, content_type)

    @mcp.tool()
    def panam_get_maintenance_approval(item_id: int) -> dict:
        """Read-only approval state for a maintenance item: current revision, submitted amount in cents,
        owner step status and timestamp, admin step status and timestamp, and revision history.
        Full or read team token. Does not approve or decline."""
        return get_maintenance_approval(item_id)

    @mcp.tool()
    def panam_list_expense_approvals(status: str | None = None) -> dict:
        """Read-only pending expense-approvals queue: item, car, ownerId, amount, stage, submittedAt.
        status defaults to pending. Full, read, or expense team token. Does not approve or decline."""
        return list_expense_approvals(status)

    @mcp.tool()
    def panam_add_maintenance(car_id: int, title: str, category: str, priority: str | None = None,
                              rental_impact: str | None = None, status: str | None = None,
                              estimate_cents: int | None = None, note: str | None = None,
                              assigned_manager_id: int | None = None, due_date: str | None = None,
                              vendor: str | None = None, odometer_mi: int | None = None) -> dict:
        """Add a maintenance item. category is one of the fleet categories (tires, brakes, ...).
        estimate_cents may be 0 (never negative). Optional at create: assigned_manager_id (a manager who manages
        this car), due_date (YYYY-MM-DD), vendor and odometer_mi (dash mileage, whole miles 0 to 2,000,000).
        Full token only. This does not create an expense."""
        return add_maintenance(car_id, title, category, priority, rental_impact, status, estimate_cents, note,
                               assigned_manager_id, due_date, vendor, odometer_mi=odometer_mi)

    @mcp.tool()
    def panam_update_maintenance(item_id: int, expected_version: int, title: str | None = None,
                                 description: str | None = None, category: str | None = None,
                                 priority: str | None = None, rental_impact: str | None = None,
                                 status: str | None = None, assigned_manager_id: int | None = None,
                                 blocked_reason: str | None = None, due_date: str | None = None,
                                 scheduled_date: str | None = None, vendor: str | None = None,
                                 estimate_cents: int | None = None, actual_cents: int | None = None,
                                 odometer_mi: int | None = None, completed_date: str | None = None,
                                 resolution_note: str | None = None, clear: list[str] | None = None) -> dict:
        """Edit a maintenance item. expected_version is the version from panam_get_maintenance.
        Omitted fields stay as they are. To remove a value, name it in clear, e.g.
        clear=["assigned_manager_id"] to unassign, or ["due_date", "vendor", "blocked_reason"].
        Clearable: description, assigned_manager_id, blocked_reason, due_date, scheduled_date, vendor,
        estimate_cents, actual_cents, odometer_mi, completed_date, resolution_note.
        Cannot reopen a completed or canceled item."""
        return update_maintenance(item_id, expected_version, {
            "title": title, "description": description, "category": category, "priority": priority,
            "rentalImpact": rental_impact, "status": status, "assignedManagerId": assigned_manager_id,
            "blockedReason": blocked_reason, "dueDate": due_date, "scheduledDate": scheduled_date,
            "vendor": vendor, "estimateCents": estimate_cents, "actualCents": actual_cents,
            "odometerMi": odometer_mi, "completedDate": completed_date, "resolutionNote": resolution_note,
        }, clear=clear)

    @mcp.tool()
    def panam_add_maintenance_note(item_id: int, text: str) -> dict:
        """Append a note to a maintenance item. The note stays on the item."""
        return add_maintenance_note(item_id, text)

    @mcp.tool()
    def panam_link_maintenance(item_id: int, link_type: str, target_id: int | None = None,
                               request_id: int | None = None, position: int | None = None,
                               document_kind: str | None = None) -> dict:
        """Link an existing expense or expense-request entry. Does not create an expense.
        link_type expense needs target_id. expense_request_entry needs target_id, or request_id and position.
        A reimbursement cannot be linked."""
        return link_maintenance(item_id, link_type, target_id, request_id, position, document_kind)

    @mcp.tool()
    def panam_unlink_maintenance(item_id: int, link_id: int) -> dict:
        """Soft-unlink a record. The expense or request line is not deleted."""
        return unlink_maintenance(item_id, link_id)

    @mcp.tool()
    def panam_list_owners() -> dict:
        """Full team token only: list owner profiles. { owners: [{ id, name, email, createdAt }] }. Profile fields
        only: no payout, bank, tax, W-9 or password data. email is read-only (it is the owner's sign-in identity)."""
        return list_owners()

    @mcp.tool()
    def panam_get_owner(owner_id: int) -> dict:
        """Full team token only: one owner's profile. { owner: { id, name, email, createdAt } }. 404 if unknown."""
        return get_owner(owner_id)

    @mcp.tool()
    def panam_update_owner(owner_id: int, name: str) -> dict:
        """Full team token only: rename an owner (for example fix a spelling). name is trimmed, 1-120 characters.
        Cannot change email, admin/owner roles, payout, bank, tax or W-9 data. Returns { owner: {...} }."""
        return update_owner(owner_id, name)

    @mcp.tool()
    def panam_create_owner(
        name: str, email: str, promo_first_month: str | None = None, promo_start_date: str | None = None
    ) -> dict:
        """Full team token only: create an owner, same rules as the Admin UI's Add Owner. name is trimmed (1-120
        characters); email is trimmed and lower-cased and must be unique (409 conflict if it already has a portal
        account). promo_first_month is the one-time 50% first-month management fee promo month (YYYY-MM). Leave it
        unset (or pass "") for no promo: the portal stores null when promoFirstMonth is omitted.
        promo_start_date is the rolling 30-day 50% promo start date (YYYY-MM-DD): trip days in
        [promo_start_date, promo_start_date + 30 days) get 50% off across all of the owner's cars, and trips that
        cross either end are prorated by day. When set it governs instead of promo_first_month. Leave it unset
        (or pass "") for none: the portal stores null when promoStartDate is omitted (never today's date).
        Cannot set admin roles or a password, and sends no invite. Returns 201
        { owner: { id, name, email, createdAt, promoFirstMonth, promoStartDate } }."""
        if promo_first_month is None and promo_start_date is None:
            return create_owner(name, email)
        return create_owner(
            name,
            email,
            _UNSET if promo_first_month is None else promo_first_month,
            promo_start_date=_UNSET if promo_start_date is None else promo_start_date,
        )

    @mcp.tool()
    def panam_create_car(owner_id: int, year: int, make: str, model: str, color: str, license_plate: str,
                         vin: str, insurance_status: str | None = None, insurance_type: str | None = None) -> dict:
        """Full team token only: create a car for an existing owner (owner_id), same rules as the Admin UI's Add Car.
        year is 1980 through next year; make, model and color 1-40 characters; license_plate letters, numbers, spaces
        or hyphens (12 max, upper-cased); vin 17 characters without I, O or Q (409 conflict if it already exists).
        Unknown owner_id is a 400 validation error. Returns 201 { car: { id, ownerId, year, make, model, color,
        licensePlate, vin, createdAt, updatedAt, insuranceStatus, insuranceType }, writeLogId }. Optional
        insurance_status (active, pending, inactive) and insurance_type (liability_only, full_coverage) default to
        not set. Then use panam_upload_car_photo(car id, path)."""
        return create_car(owner_id, year, make, model, color, license_plate, vin,
                          insurance_status=insurance_status, insurance_type=insurance_type)

    return mcp


def main() -> None:
    build_server().run()  # stdio


if __name__ == "__main__":
    main()
