import asyncio
import importlib.util
import json
from pathlib import Path

import httpx
import pytest

_spec = importlib.util.spec_from_file_location(
    "panam_car_mcp", Path(__file__).resolve().parents[1] / "panam_car_mcp.py")
pm = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pm)

TOKEN = "test-team-token-0123456789abcdefghij"


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("PANAM_TEAM_TOKEN", TOKEN)
    monkeypatch.setenv("PANAM_AGENT_NAME", "Forge ⚡")
    monkeypatch.setenv("PANAM_API_BASE", "https://portal.test/")


def _transport(status=200, body=None, seen=None):
    def handler(req):
        if seen is not None:
            seen.append(req)
        return httpx.Response(status, json=body if body is not None else {})
    return httpx.MockTransport(handler)


def test_list_cars_sends_token_and_agent():
    seen = []
    out = pm.list_cars(transport=_transport(body={"cars": []}, seen=seen))
    assert out == {"cars": []}
    req = seen[0]
    assert str(req.url) == "https://portal.test/api/portal/team/cars"
    assert req.headers["authorization"] == f"Bearer {TOKEN}"
    assert req.headers["x-agent-name"] == "Forge %E2%9A%A1"


def test_add_expense_body():
    seen = []
    pm.add_expense(2, "2026-11-20", "maintenance", 4599, "Oil change", transport=_transport(201, {"expense": {}}, seen))
    req = seen[0]
    assert req.method == "POST"
    assert req.url.path == "/api/portal/team/cars/2/expenses"
    assert json.loads(req.content) == {
        "entryDate": "2026-11-20", "category": "maintenance", "amountCents": 4599, "note": "Oil change"}


@pytest.mark.parametrize("kwargs", [
    {"entry_date": "11/20/2026", "category": "maintenance", "amount_cents": 1},
    {"entry_date": "2026-11-20", "category": "commission", "amount_cents": 1},
    {"entry_date": "2026-11-20", "category": "maintenance", "amount_cents": 0},
    {"entry_date": "2026-11-20", "category": "maintenance", "amount_cents": 45.99},
    {"entry_date": "2026-11-20", "category": "maintenance", "amount_cents": 5_000_001},
])
def test_add_expense_rejects_bad_input_before_sending(kwargs):
    seen = []
    with pytest.raises(pm.CarConnectorError):
        pm.add_expense(2, transport=_transport(seen=seen), **kwargs)
    assert seen == []


def test_update_car_refuses_owner_field():
    with pytest.raises(pm.CarConnectorError):
        pm.update_car(1, {"ownerId": 2})


def test_add_income_body_and_month_param():
    seen = []
    pm.add_income(3, "2026-11-01", "2026-11-04", 30000, transport=_transport(201, {}, seen))
    assert json.loads(seen[0].content) == {"startDate": "2026-11-01", "endDate": "2026-11-04", "payoutCents": 30000}
    pm.get_statement(3, "2026-11", transport=_transport(body={}, seen=seen))
    assert seen[1].url.params["month"] == "2026-11"
    with pytest.raises(pm.CarConnectorError):
        pm.get_statement(3, "2026-13")


def test_errors_never_echo_token():
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.list_cars(transport=_transport(401, {"error": "unauthorized"}))
    assert "401" in str(ei.value) and TOKEN not in str(ei.value)

    def echo(req):
        return httpx.Response(400, text="bad " + req.headers["authorization"])
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.get_car(1, transport=httpx.MockTransport(echo))
    assert TOKEN not in str(ei.value)


def test_missing_agent_name(monkeypatch):
    monkeypatch.delenv("PANAM_AGENT_NAME")
    with pytest.raises(pm.CarConnectorError):
        pm.list_cars(transport=_transport())


def test_token_file(monkeypatch, tmp_path):
    monkeypatch.delenv("PANAM_TEAM_TOKEN")
    f = tmp_path / "token"
    f.write_text(TOKEN + "\n")
    monkeypatch.setenv("PANAM_TEAM_TOKEN_FILE", str(f))
    seen = []
    pm.list_cars(transport=_transport(seen=seen))
    assert seen[0].headers["authorization"] == f"Bearer {TOKEN}"


def test_tool_registration_has_no_payout_or_car_delete_tools():
    server = pm.build_server()
    names = {t.name for t in asyncio.run(server.list_tools())}
    assert names == set(pm.TOOL_NAMES)
    # The only payout tool is the owner-payout recorder (payout token, one allow-listed owner, unique reference).
    assert {n for n in names if "payout" in n} == {"panam_record_owner_payout"}
    assert not any(n == "panam_delete_car" or "close" in n for n in names)


MANAGER_ITEM = {
    "car_id": 2,
    "manager": {"id": 3, "name": "Ana Example", "since": "2026-11-01",
                "contact_ref": "manager:3", "has_portal_account": True},
    "owner_type": "company",
}


def test_get_car_manager_is_a_read_only_get():
    seen = []
    body = {"as_of": "2026-11-25", **MANAGER_ITEM}
    out = pm.get_car_manager(2, transport=_transport(body=body, seen=seen))
    assert out == body
    req = seen[0]
    assert req.method == "GET"
    assert str(req.url) == "https://portal.test/api/portal/team/cars/2/manager"
    assert req.headers["authorization"] == f"Bearer {TOKEN}"
    assert req.content == b""


def test_get_car_manager_rejects_bad_ids_before_sending():
    seen = []
    for bad in (0, -1, "2; drop", None):
        with pytest.raises(pm.CarConnectorError):
            pm.get_car_manager(bad, transport=_transport(seen=seen))
    assert seen == []


def test_get_car_manager_unknown_car_is_a_clear_error():
    with pytest.raises(pm.CarConnectorError, match="404"):
        pm.get_car_manager(999, transport=_transport(404, {"error": "car_not_found"}))


def test_list_car_managers_is_a_read_only_get():
    seen = []
    body = {"as_of": "2026-11-25", "assignments": [MANAGER_ITEM,
            {"car_id": 5, "manager": None, "owner_type": "client"}]}
    out = pm.list_car_managers(transport=_transport(body=body, seen=seen))
    assert out == body
    req = seen[0]
    assert req.method == "GET"
    assert str(req.url) == "https://portal.test/api/portal/team/managers/assignments"
    assert not any("phone" in k or "email" in k for item in out["assignments"] for k in item)


def test_manager_tools_are_registered_and_read_only():
    server = pm.build_server()
    tools = {t.name: t for t in asyncio.run(server.list_tools())}
    assert {"panam_get_car_manager", "panam_list_car_managers"} <= set(tools)
    assert set(tools["panam_get_car_manager"].inputSchema.get("properties", {})) == {"car_id"}
    assert set(tools["panam_list_car_managers"].inputSchema.get("properties", {})) == set()


READ_ONLY_403 = {"error": "read_only_token", "reason": "This token is read-only. Only GET is allowed."}


@pytest.mark.parametrize("call", [
    lambda t: pm.update_car(2, {"color": "Blue"}, transport=t),
    lambda t: pm.add_expense(2, "2026-11-20", "maintenance", 4599, "Oil change", transport=t),
    lambda t: pm.update_expense(2, 5, amount_cents=4800, transport=t),
    lambda t: pm.delete_expense(2, 5, transport=t),
    lambda t: pm.add_income(2, "2026-11-01", "2026-11-03", 25000, transport=t),
    lambda t: pm.update_income(2, 7, payout_cents=26000, transport=t),
    lambda t: pm.delete_income(2, 7, transport=t),
])
def test_write_with_read_only_token_is_a_clean_error(call):
    seen = []
    with pytest.raises(pm.CarConnectorError) as ei:
        call(_transport(403, READ_ONLY_403, seen))
    msg = str(ei.value)
    assert "read-only" in msg and "Nothing was saved" in msg
    assert TOKEN not in msg
    assert len(seen) == 1 and seen[0].method in ("POST", "PATCH", "DELETE")


def test_other_403_keeps_the_generic_message():
    with pytest.raises(pm.CarConnectorError, match="HTTP 403") as ei:
        pm.update_income(2, 7, payout_cents=1, transport=_transport(403, {"error": "imported_trip"}))
    assert "read-only" not in str(ei.value)


# ---- expense batches (create-only expense token with portal approval) ----

HASH = "a" * 64
ENTRY = {"car_id": 2, "entry_date": "2026-11-30", "category": "insurance", "amount_cents": 17482, "note": "Roamly"}


def test_propose_expense_batch_sends_the_entries_and_nothing_else():
    seen = []
    pm.propose_expense_batch([ENTRY], transport=_transport(201, {"batch": {"id": 1}}, seen))
    req = seen[0]
    assert req.method == "POST" and req.url.path == "/api/portal/team/expense-batches"
    assert json.loads(req.content) == {"entries": [{
        "entryDate": "2026-11-30", "category": "insurance", "amountCents": 17482, "note": "Roamly", "carId": 2}]}


@pytest.mark.parametrize("entries", [
    [],
    [ENTRY] * 21,
    [{**ENTRY, "category": "commission"}],
    [{**ENTRY, "amount_cents": 0}],
    [{**ENTRY, "car_id": 0}],
    [{**ENTRY, "approved": True}],
    ["not an object"],
])
def test_propose_expense_batch_rejects_bad_input_before_sending(entries):
    seen = []
    with pytest.raises(pm.CarConnectorError):
        pm.propose_expense_batch(entries, transport=_transport(201, {}, seen))
    assert seen == []


def test_commit_expense_batch_sends_only_the_hash():
    seen = []
    pm.commit_expense_batch(3, HASH, transport=_transport(201, {"expenses": []}, seen))
    req = seen[0]
    assert req.method == "POST" and req.url.path == "/api/portal/team/expense-batches/3/commit"
    assert json.loads(req.content) == {"summaryHash": HASH}
    with pytest.raises(pm.CarConnectorError):
        pm.commit_expense_batch(3, "short", transport=_transport(201, {}, seen))
    assert len(seen) == 1


def test_get_expense_batch_is_a_get():
    seen = []
    pm.get_expense_batch(3, transport=_transport(200, {"batch": {}}, seen))
    assert seen[0].method == "GET" and seen[0].url.path == "/api/portal/team/expense-batches/3"


def test_get_expense_batch_shows_each_line_status():
    batch = {"id": 3, "status": "pending", "entries": [
        {"position": 1, "line": "1. Corolla | 2026-11-30 | insurance | $174.82 | Roamly", "decision": "approved"},
        {"position": 2, "line": "2. Soul | 2026-11-30 | insurance | $74.74 | Roamly", "decision": "declined"},
        {"position": 3, "line": "3. Model 3 | 2026-11-30 | insurance | $165.72 | Roamly", "decision": "pending"},
    ]}
    result = pm.get_expense_batch(3, transport=_transport(200, {"batch": batch}))
    assert result["batch"]["statusLines"] == [
        "1. Corolla | 2026-11-30 | insurance | $174.82 | Roamly -> approved",
        "2. Soul | 2026-11-30 | insurance | $74.74 | Roamly -> declined",
        "3. Model 3 | 2026-11-30 | insurance | $165.72 | Roamly -> pending",
    ]
    # An old-style answer without decisions still reads as pending, and a body without entries is left alone.
    old = pm.get_expense_batch(3, transport=_transport(200, {"batch": {"entries": [{"line": "1. x"}]}}))
    assert old["batch"]["statusLines"] == ["1. x -> pending"]
    empty = pm.get_expense_batch(3, transport=_transport(200, {"batch": {"id": 3}}))
    assert empty["batch"]["statusLines"] == []


def test_commit_with_lines_still_pending_is_refused_cleanly():
    body = {"error": "forbidden", "reason": "approval_required", "pendingLines": 2}
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.commit_expense_batch(3, HASH, transport=_transport(403, body))
    assert "Nothing was saved" in str(ei.value)


def test_commit_without_approval_is_a_clean_error():
    body = {"error": "forbidden", "reason": "approval_required"}
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.commit_expense_batch(3, HASH, transport=_transport(403, body))
    assert "not approved" in str(ei.value) and "Nothing was saved" in str(ei.value)
    assert TOKEN not in str(ei.value)


def test_expense_token_scope_refusal_is_a_clean_error():
    body = {"error": "forbidden", "reason": "expense_token_scope"}
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.delete_expense(2, 5, transport=_transport(403, body))
    assert "expense token" in str(ei.value) and "Nothing was saved" in str(ei.value)


# ---- owner balance and payout (payout token) ----

PAYOUT_BODY = {"periodMonth": "2026-12", "paidDate": "2026-12-14", "amountCents": 123456,
               "reference": "XM-TXN-0001"}


def test_get_owner_balance_is_a_get_with_the_month():
    seen = []
    body = {"ownerId": 6, "amountDueCents": 100, "balanceCents": 100, "payouts": [], "as_of": "2026-12-14"}
    out = pm.get_owner_balance(6, "2026-12", transport=_transport(200, body, seen))
    assert out == body
    req = seen[0]
    assert req.method == "GET" and req.url.path == "/api/portal/team/owners/6/fleet-statement"
    assert req.url.params["month"] == "2026-12"
    assert req.headers["x-agent-name"]
    seen.clear()
    pm.get_owner_balance(6, transport=_transport(200, body, seen))
    assert "month" not in seen[0].url.params


@pytest.mark.parametrize("call", [
    lambda t: pm.get_owner_balance(0, transport=t),
    lambda t: pm.get_owner_balance(6, "2026-13", transport=t),
    lambda t: pm.record_owner_payout(6, "2026-12", "2026-12-14", 0, "XM-1", transport=t),
    lambda t: pm.record_owner_payout(6, "2026-12", "2026-12-14", True, "XM-1", transport=t),
    lambda t: pm.record_owner_payout(6, "2026-12", "2026-12-14", 10.5, "XM-1", transport=t),
    lambda t: pm.record_owner_payout(6, "2026-12", "2026-12-14", 100, "", transport=t),
    lambda t: pm.record_owner_payout(6, "2026-12", "2026-12-14", 100, "has space", transport=t),
    lambda t: pm.record_owner_payout(6, "2026-12", "2026-12-14", 100, "x" * 257, transport=t),
    lambda t: pm.record_owner_payout(6, "2026-12", "2026-12-14", 100, None, transport=t),
    lambda t: pm.record_owner_payout(6, "2026-13", "2026-12-14", 100, "XM-1", transport=t),
    lambda t: pm.record_owner_payout(6, "2026-12", "2026-02-30", 100, "XM-1", transport=t),
    lambda t: pm.record_owner_payout(6, "2026-12", "2026-12-14", 100, "XM-1", note="n" * 81, transport=t),
])
def test_owner_payout_bad_input_is_refused_before_sending(call):
    seen = []
    with pytest.raises(pm.CarConnectorError):
        call(_transport(201, {}, seen))
    assert seen == []


def test_record_owner_payout_sends_the_reference_and_accepts_long_numeric_ids():
    seen = []
    long_id = "1" * 256
    pm.record_owner_payout(6, "2026-12", "2026-12-14", 123456, long_id, note="Monday sweep",
                           transport=_transport(201, {"payout": {"id": 9}}, seen))
    req = seen[0]
    assert req.method == "POST" and req.url.path == "/api/portal/team/owners/6/payouts"
    assert json.loads(req.content) == {"periodMonth": "2026-12", "paidDate": "2026-12-14", "amountCents": 123456,
                                       "reference": long_id, "note": "Monday sweep"}


def test_duplicate_reference_is_a_clean_error():
    body = {"error": "conflict", "reason": "duplicate_reference", "existingPayoutId": 9}
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.record_owner_payout(6, "2026-12", "2026-12-14", 100, "XM-1", transport=_transport(409, body))
    assert "already exists" in str(ei.value) and "Nothing was saved" in str(ei.value)
    assert TOKEN not in str(ei.value)


@pytest.mark.parametrize("reason,needle", [("payout_token_only", "payout token"), ("payout_token_scope", "only read")])
def test_payout_token_refusals_are_clean_errors(reason, needle):
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.get_owner_balance(6, transport=_transport(403, {"error": "forbidden", "reason": reason}))
    assert needle in str(ei.value) and "Nothing was saved" in str(ei.value)


def test_owner_tools_are_registered_with_the_right_inputs():
    server = pm.build_server()
    tools = {t.name: t for t in asyncio.run(server.list_tools())}
    assert {"panam_get_owner_balance", "panam_record_owner_payout"} <= set(tools)
    assert set(tools["panam_get_owner_balance"].inputSchema["properties"]) == {"owner_id", "month"}
    assert set(tools["panam_record_owner_payout"].inputSchema["properties"]) == {
        "owner_id", "period_month", "paid_date", "amount_cents", "reference", "note"}
    assert set(tools["panam_record_owner_payout"].inputSchema["required"]) == {
        "owner_id", "period_month", "paid_date", "amount_cents", "reference"}


def test_amount_exceeds_due_is_a_clean_error():
    body = {"error": "amount_exceeds_due", "amountCents": 200, "amountDueCents": 100}
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.record_owner_payout(6, "2026-12", "2026-12-14", 200, "XM-1", transport=_transport(422, body))
    assert "more than the owner is currently owed" in str(ei.value) and "Nothing was saved" in str(ei.value)
    assert TOKEN not in str(ei.value)


def test_invalid_amount_is_a_clean_error():
    body = {"error": "invalid_amount"}
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.record_owner_payout(6, "2026-12", "2026-12-14", 100, "XM-1", transport=_transport(422, body))
    assert "positive whole number" in str(ei.value) and "Nothing was saved" in str(ei.value)


# --- renter charges (full team token only) ---------------------------------------------------------------

PAN = "4111111111111111"


def test_create_renter_charge_body():
    seen = []
    pm.create_renter_charge("Test Renter", "wheelbase", 3, "toll", "Tolls during the rental", 600, 69,
                            booking_id="TESTBOOK-1", evidence={"tolls": [{"plaza": "Test", "amountCents": 200}]},
                            transport=_transport(201, {"charge": {}}, seen))
    req = seen[0]
    assert req.method == "POST"
    assert req.url.path == "/api/portal/team/renter-charges"
    assert json.loads(req.content) == {
        "renter": "Test Renter", "platform": "wheelbase", "bookingId": "TESTBOOK-1", "carId": 3, "type": "toll",
        "description": "Tolls during the rental", "amountCents": 600, "taxCents": 69,
        "evidence": {"tolls": [{"plaza": "Test", "amountCents": 200}]}}


def test_log_attempt_sends_brand_and_last4_only():
    seen = []
    pm.log_renter_charge_attempt(7, "Visa", "0000", 669, "declined", error="Insufficient funds",
                                 attempted_at="2026-12-09T21:50:00-05:00", transport=_transport(201, {}, seen))
    req = seen[0]
    assert req.url.path == "/api/portal/team/renter-charges/7/attempts"
    assert json.loads(req.content) == {"cardBrand": "visa", "cardLast4": "0000", "amountCents": 669,
                                       "result": "declined", "error": "Insufficient funds",
                                       "attemptedAt": "2026-12-09T21:50:00-05:00"}


@pytest.mark.parametrize("call", [
    lambda t: pm.create_renter_charge("Renter " + PAN, "turo", 1, "fee", "x", 100, booking_id="B", transport=t),
    lambda t: pm.create_renter_charge("R", "turo", 1, "fee", "x", 100, booking_id="B",
                                      evidence={"note": "4111 1111 1111 1111"}, transport=t),
    lambda t: pm.log_renter_charge_attempt(1, "visa", PAN, 100, "success", transport=t),
    lambda t: pm.log_renter_charge_attempt(1, "visa", "123", 100, "success", transport=t),
    lambda t: pm.log_renter_charge_attempt(1, "visa", "1234", 100, "success", error="card " + PAN, transport=t),
    lambda t: pm.log_renter_charge_attempt(1, "diners", "1234", 100, "success", transport=t),
    lambda t: pm.update_renter_charge_status(1, "paid", transport=t),
    lambda t: pm.create_renter_charge("R", "cash", 1, "fee", "x", 100, transport=t),
])
def test_renter_charge_bad_input_or_pan_is_refused_before_sending(call):
    seen = []
    with pytest.raises(pm.CarConnectorError):
        call(_transport(201, {}, seen))
    assert seen == []


LONG_SUNPASS_ID = "1234567890123456"  # 16 digits: looks like a card number to the guard


def test_create_renter_charge_accepts_long_sunpass_txn_id_in_dedicated_evidence_field():
    for sunpass in (LONG_SUNPASS_ID, [LONG_SUNPASS_ID, "987654321098765"]):
        seen = []
        pm.create_renter_charge("Test Renter", "wheelbase", 3, "toll", "Tolls", 600, booking_id="TESTBOOK-1",
                                evidence={"sunpass_txn_id": sunpass}, transport=_transport(201, {"charge": {}}, seen))
        assert json.loads(seen[0].content)["evidence"] == {"sunpass_txn_id": sunpass}


@pytest.mark.parametrize("evidence,description", [
    ({"sunpassTransactionIds": [LONG_SUNPASS_ID]}, "Tolls"),
    ({"Sunpass_txn_id": LONG_SUNPASS_ID}, "Tolls"),
    ({"tolls": [{"sunpass_txn_id": LONG_SUNPASS_ID}]}, "Tolls"),
    ({"sunpass_txn_id": LONG_SUNPASS_ID, "note": "ref " + LONG_SUNPASS_ID}, "Tolls"),
    ({"sunpass_txn_id": LONG_SUNPASS_ID}, "Toll txn " + LONG_SUNPASS_ID),
])
def test_create_renter_charge_still_refuses_long_digits_outside_sunpass_txn_id(evidence, description):
    seen = []
    with pytest.raises(pm.CarConnectorError, match="card number"):
        pm.create_renter_charge("Test Renter", "wheelbase", 3, "toll", description, 600, booking_id="TESTBOOK-1",
                                evidence=evidence, transport=_transport(201, {}, seen))
    assert seen == []


@pytest.mark.parametrize("bad", [
    "1234-5678-9012-3456", "TXN 123", "", "1" * 25, 1234567890123456, [], [LONG_SUNPASS_ID, "12a"], None,
    {"id": LONG_SUNPASS_ID},
])
def test_create_renter_charge_refuses_malformed_sunpass_txn_id(bad):
    seen = []
    with pytest.raises(pm.CarConnectorError, match="sunpass_txn_id"):
        pm.create_renter_charge("Test Renter", "wheelbase", 3, "toll", "Tolls", 600, booking_id="TESTBOOK-1",
                                evidence={"sunpass_txn_id": bad}, transport=_transport(201, {}, seen))
    assert seen == []


def test_expense_token_status_change_gets_clear_error():
    body = {"error": "forbidden", "reason": "renter_charge_status_scope"}
    with pytest.raises(pm.CarConnectorError) as err:
        pm.update_renter_charge_status(1, "waived", transport=_transport(403, body))
    msg = str(err.value)
    assert "waiving or reopening" in msg and "full team token or an admin" in msg and "expense token" in msg


def test_list_renter_charges_filters():
    seen = []
    pm.list_renter_charges(renter="test", car_id=2, booking="B1", status="open", transport=_transport(200, {}, seen))
    assert seen[0].method == "GET"
    assert dict(seen[0].url.params) == {"renter": "test", "carId": "2", "booking": "B1", "status": "open"}


@pytest.mark.parametrize("status,body,needle", [
    (403, {"error": "forbidden", "reason": "renter_charges_scope"}, "full team token"),
    (422, {"error": "amount_exceeds_balance", "reason": "amount_exceeds_balance", "balanceCents": 3000}, "balance"),
    (409, {"error": "conflict", "reason": "charge_paid"}, "already paid"),
    (409, {"error": "conflict", "reason": "charge_waived"}, "already waived"),
])
def test_renter_charge_refusals_are_clean_errors(status, body, needle):
    with pytest.raises(pm.CarConnectorError, match=needle):
        pm.log_renter_charge_attempt(1, "visa", "1234", 100, "success", transport=_transport(status, body))


# ---- PANAM_PAYOUT_TOKEN_FILE routing (ops payout token for Helm) ----
PAYOUT_FILE_TOKEN = "test-ops-payout-token-0123456789abcdefg"


def _payout_file(tmp_path, monkeypatch, text=PAYOUT_FILE_TOKEN + "\n"):
    f = tmp_path / "ops-payout-token"
    f.write_text(text)
    monkeypatch.setenv("PANAM_PAYOUT_TOKEN_FILE", str(f))
    return f


def test_payout_tools_use_the_payout_token_file_and_other_tools_keep_the_team_token(monkeypatch, tmp_path):
    _payout_file(tmp_path, monkeypatch)
    seen = []
    pm.get_owner_balance(3, "2026-11", transport=_transport(200, {"ownerId": 3}, seen))
    pm.record_owner_payout(3, "2026-12", "2026-12-09", 2500, "XM-1", transport=_transport(201, {"payout": {}}, seen))
    pm.list_cars(transport=_transport(body={"cars": []}, seen=seen))
    pm.get_statement(2, "2026-11", transport=_transport(body={}, seen=seen))
    balance, payout, cars, statement = seen
    assert balance.url.path == "/api/portal/team/owners/3/fleet-statement"
    assert payout.url.path == "/api/portal/team/owners/3/payouts"
    assert balance.headers["authorization"] == f"Bearer {PAYOUT_FILE_TOKEN}"
    assert payout.headers["authorization"] == f"Bearer {PAYOUT_FILE_TOKEN}"
    assert cars.headers["authorization"] == f"Bearer {TOKEN}"
    assert statement.headers["authorization"] == f"Bearer {TOKEN}"


def test_payout_tools_fall_back_to_the_team_token_when_the_payout_file_is_unset(monkeypatch):
    monkeypatch.delenv("PANAM_PAYOUT_TOKEN_FILE", raising=False)
    seen = []
    pm.get_owner_balance(6, transport=_transport(200, {"ownerId": 6}, seen))
    pm.record_owner_payout(6, "2026-12", "2026-12-14", 100, "XM-1", transport=_transport(201, {"payout": {}}, seen))
    assert [r.headers["authorization"] for r in seen] == [f"Bearer {TOKEN}"] * 2


def test_payout_file_set_to_blank_counts_as_unset(monkeypatch):
    monkeypatch.setenv("PANAM_PAYOUT_TOKEN_FILE", "   ")
    seen = []
    pm.get_owner_balance(6, transport=_transport(200, {}, seen))
    assert seen[0].headers["authorization"] == f"Bearer {TOKEN}"


def test_payout_file_alone_serves_payout_tools_and_other_tools_report_no_team_token(monkeypatch, tmp_path):
    _payout_file(tmp_path, monkeypatch)
    monkeypatch.delenv("PANAM_TEAM_TOKEN")
    monkeypatch.setenv("PANAM_TEAM_TOKEN_FILE", str(tmp_path / "missing-team-token"))
    seen = []
    pm.get_owner_balance(3, transport=_transport(200, {}, seen))
    assert seen[0].headers["authorization"] == f"Bearer {PAYOUT_FILE_TOKEN}"
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.list_cars(transport=_transport(body={"cars": []}, seen=seen))
    assert "No team token" in str(ei.value)
    assert len(seen) == 1  # the car call was refused before any request


@pytest.mark.parametrize("text", [None, "", "  \n"])
def test_payout_file_missing_or_empty_never_falls_back_to_the_team_token(monkeypatch, tmp_path, text):
    f = tmp_path / "ops-payout-token"
    if text is not None:
        f.write_text(text)
    monkeypatch.setenv("PANAM_PAYOUT_TOKEN_FILE", str(f))
    seen = []
    for call in (lambda: pm.get_owner_balance(3, transport=_transport(200, {}, seen)),
                 lambda: pm.record_owner_payout(3, "2026-12", "2026-12-09", 100, "XM-1", transport=_transport(201, {}, seen))):
        with pytest.raises(pm.CarConnectorError) as ei:
            call()
        assert "PANAM_PAYOUT_TOKEN_FILE" in str(ei.value)
        assert TOKEN not in str(ei.value)
    assert seen == []  # nothing was sent with the team token


def test_payout_file_tilde_is_expanded(monkeypatch, tmp_path):
    (tmp_path / "ops-payout-token").write_text(PAYOUT_FILE_TOKEN)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PANAM_PAYOUT_TOKEN_FILE", "~/ops-payout-token")
    seen = []
    pm.get_owner_balance(3, transport=_transport(200, {}, seen))
    assert seen[0].headers["authorization"] == f"Bearer {PAYOUT_FILE_TOKEN}"


def test_payout_file_token_never_appears_in_errors(monkeypatch, tmp_path):
    _payout_file(tmp_path, monkeypatch)
    body = {"error": "forbidden", "reason": "payout_token_scope"}
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.get_owner_balance(3, transport=_transport(403, body))
    assert PAYOUT_FILE_TOKEN not in str(ei.value) and "Nothing was saved" in str(ei.value)
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.record_owner_payout(3, "2026-12", "2026-12-09", 100, "XM-1", transport=_transport(401, {}))
    assert PAYOUT_FILE_TOKEN not in str(ei.value)


# ---- trip imports (full team token only; never the payout token file) ----
WB_RES = "Booking ID,Status,Vehicle Internal ID,First Name,Email\n90000001,Returned,TEST001,Synthetic,x@example.test\n"
WB_TXN = "Date,Deposit Date,Reservation,Type,Credit,Debit\n2026-11-04,2026-11-06,#90000001 - Synthetic,Full Reservation Charge,$1.00,$0.00\n"


def _csv(tmp_path, name, text):
    f = tmp_path / name
    f.write_text(text)
    return str(f)


def test_preview_wheelbase_sends_both_csvs_as_json_in_either_order(tmp_path):
    seen = []
    txn = _csv(tmp_path, "transactions.csv", WB_TXN)
    res = _csv(tmp_path, "reservations.csv", WB_RES)
    pm.preview_trip_import([txn, res], transport=_transport(201, {"importId": 1}, seen))
    req = seen[0]
    assert req.method == "POST" and req.url.path == "/api/portal/team/imports"
    body = json.loads(req.content)
    assert body == {"platform": "wheelbase", "reservationsFilename": "reservations.csv", "reservations": WB_RES,
                    "transactionsFilename": "transactions.csv", "transactions": WB_TXN}
    assert req.headers["authorization"] == f"Bearer {TOKEN}"


def test_preview_turo_sends_one_csv_and_strips_a_bom(tmp_path):
    seen = []
    f = tmp_path / "trip_earnings_export.csv"
    f.write_bytes(b"\xef\xbb\xbfReservation ID,Guest\nT1,Someone\n")
    pm.preview_trip_import([str(f)], "Turo", transport=_transport(201, {}, seen))
    assert json.loads(seen[0].content) == {"platform": "turo", "filename": "trip_earnings_export.csv",
                                           "csv": "Reservation ID,Guest\nT1,Someone\n"}


@pytest.mark.parametrize("paths,platform", [
    ([], None),
    (["a.csv", "b.csv", "c.csv"], None),
    (["notes.txt"], None),
])
def test_preview_bad_paths_are_refused_before_sending(tmp_path, paths, platform):
    seen = []
    with pytest.raises(pm.CarConnectorError):
        pm.preview_trip_import([str(tmp_path / p) for p in paths], platform, transport=_transport(seen=seen))
    assert seen == []


def test_preview_refuses_wrong_platform_mixes_and_unknown_files(tmp_path):
    seen = []
    res = _csv(tmp_path, "reservations.csv", WB_RES)
    txn = _csv(tmp_path, "transactions.csv", WB_TXN)
    other = _csv(tmp_path, "other.csv", "a,b\n1,2\n")
    empty = _csv(tmp_path, "empty.csv", "  \n")
    for paths, platform in (([res], "wheelbase"), ([res, txn], "turo"), ([res, other], None), ([res, res], None),
                            ([empty], None), ([res], "outdoorsy")):
        with pytest.raises(pm.CarConnectorError):
            pm.preview_trip_import(paths, platform, transport=_transport(seen=seen))
    assert seen == []


def test_preview_refuses_files_over_the_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(pm, "MAX_IMPORT_BYTES", 10)
    with pytest.raises(pm.CarConnectorError, match="5 MB"):
        pm.preview_trip_import([_csv(tmp_path, "big.csv", "x" * 50)])


def test_import_reads_and_actions_hit_the_right_routes():
    seen = []
    t = _transport(200, {}, seen)
    pm.get_trip_import(7, transport=t)
    pm.resolve_import_row(7, 3, "match", 12, transport=t)
    pm.resolve_import_row(7, 4, "SKIP", transport=t)
    pm.resolve_import_row(7, 5, "discard", transport=t)
    pm.commit_trip_import(7, transport=t)
    pm.discard_trip_import(7, transport=t)
    assert [(r.method, r.url.path) for r in seen] == [
        ("GET", "/api/portal/team/imports/7"),
        ("POST", "/api/portal/team/imports/7/rows/3/match"),
        ("POST", "/api/portal/team/imports/7/rows/4/skip"),
        ("POST", "/api/portal/team/imports/7/rows/5/discard"),
        ("POST", "/api/portal/team/imports/7/commit"),
        ("POST", "/api/portal/team/imports/7/discard"),
    ]
    assert json.loads(seen[1].content) == {"carId": 12}
    assert seen[2].content == b""


@pytest.mark.parametrize("args", [(7, 3, "match", None), (7, 3, "skip", 12), (7, 3, "delete", None),
                                  (0, 3, "skip", None), (7, True, "skip", None)])
def test_resolve_row_bad_input_is_refused_before_sending(args):
    seen = []
    with pytest.raises(pm.CarConnectorError):
        pm.resolve_import_row(*args, transport=_transport(seen=seen))
    assert seen == []


def test_import_tools_use_the_team_token_even_when_a_payout_file_is_set(monkeypatch, tmp_path):
    _payout_file(tmp_path, monkeypatch)
    seen = []
    t = _transport(200, {}, seen)
    pm.preview_trip_import([_csv(tmp_path, "r.csv", WB_RES), _csv(tmp_path, "t.csv", WB_TXN)], transport=t)
    pm.get_trip_import(1, transport=t)
    pm.resolve_import_row(1, 2, "match", 3, transport=t)
    pm.commit_trip_import(1, transport=t)
    pm.discard_trip_import(1, transport=t)
    assert len(seen) == 5
    for req in seen:
        assert req.headers["authorization"] == f"Bearer {TOKEN}"
        assert PAYOUT_FILE_TOKEN not in req.headers["authorization"]


@pytest.mark.parametrize("status,body,needle", [
    (409, {"error": "conflict", "reason": "unresolved_rows"}, "unmatched or ambiguous"),
    (409, {"error": "conflict", "reason": "bad_row"}, "missing its payout"),
    (409, {"error": "conflict", "reason": "import_closed"}, "already committed or discarded"),
    (409, {"error": "conflict", "reason": "not_invalid"}, "only an invalid"),
    (409, {"error": "migration_pending", "reason": "x"}, "migration"),
    (403, {"error": "forbidden", "reason": "trip_import_scope"}, "full team token"),
])
def test_import_refusals_are_clean_errors(status, body, needle):
    with pytest.raises(pm.CarConnectorError) as ei:
        pm.commit_trip_import(1, transport=_transport(status, body))
    assert needle in str(ei.value) and "Nothing was" in str(ei.value)
    assert TOKEN not in str(ei.value)


def test_import_tools_are_registered_with_the_right_inputs():
    server = pm.build_server()
    tools = {t.name: t for t in asyncio.run(server.list_tools())}
    assert set(tools["panam_preview_trip_import"].inputSchema["properties"]) == {"csv_paths", "platform"}
    assert set(tools["panam_preview_trip_import"].inputSchema["required"]) == {"csv_paths"}
    assert set(tools["panam_get_trip_import"].inputSchema["properties"]) == {"import_id"}
    assert set(tools["panam_resolve_import_row"].inputSchema["properties"]) == {"import_id", "row_id", "action", "car_id"}
    assert set(tools["panam_resolve_import_row"].inputSchema["required"]) == {"import_id", "row_id", "action"}
    assert set(tools["panam_commit_trip_import"].inputSchema["properties"]) == {"import_id"}
    assert set(tools["panam_discard_trip_import"].inputSchema["properties"]) == {"import_id"}
    assert set(tools["panam_list_review_items"].inputSchema["properties"]) == {"status", "import_id", "car_id"}
    assert set(tools["panam_get_review_item"].inputSchema["properties"]) == {"review_item_id"}
    assert set(tools["panam_dismiss_review_item"].inputSchema["properties"]) == {"review_item_id", "note"}
    assert set(tools["panam_dismiss_review_item"].inputSchema["required"]) == {"review_item_id", "note"}


def test_review_item_tools_call_the_team_routes():
    seen = []
    pm.list_review_items(transport=_transport(body={"items": []}, seen=seen))
    assert seen[0].method == "GET"
    assert seen[0].url.path == "/api/portal/team/review-items"
    assert seen[0].url.params["status"] == "open"
    pm.list_review_items("all", 41, 7, transport=_transport(body={"items": []}, seen=seen))
    assert seen[1].url.params["status"] == "all"
    assert seen[1].url.params["importId"] == "41"
    assert seen[1].url.params["carId"] == "7"
    pm.get_review_item(22, transport=_transport(body={"item": {"id": 22}}, seen=seen))
    assert seen[2].url.path == "/api/portal/team/review-items/22"
    pm.dismiss_review_item(22, "clawback does not match the credit", transport=_transport(body={"item": {"id": 22}}, seen=seen))
    assert seen[3].method == "POST"
    assert seen[3].url.path == "/api/portal/team/review-items/22/dismiss"
    assert json.loads(seen[3].content) == {"note": "clawback does not match the credit"}


def test_get_business_financials_is_a_read_only_get_with_period_params():
    seen = []
    body = {"period": {"kind": "all"}, "today": "2026-12-12", "summary": {}, "managementFees": {}, "managerPay": {},
            "retainedExtras": {}, "renterReimbursements": {}}
    out = pm.get_business_financials(transport=_transport(body=body, seen=seen))
    assert out == body
    req = seen[0]
    assert req.method == "GET"
    assert req.url.path == "/api/portal/team/business-financials"
    assert req.url.query == b""
    assert req.headers["authorization"] == f"Bearer {TOKEN}"
    assert req.content == b""
    pm.get_business_financials("YTD", transport=_transport(body=body, seen=seen))
    assert seen[1].url.params["period"] == "ytd" and "month" not in seen[1].url.params
    pm.get_business_financials("ytd", "2026-11", transport=_transport(body=body, seen=seen))
    assert seen[2].url.params["month"] == "2026-11"
    pm.get_business_financials(None, "", transport=_transport(body=body, seen=seen))
    assert seen[3].url.query == b""


@pytest.mark.parametrize("kwargs", [
    {"period": "weekly"}, {"period": 7}, {"month": "2026-13"}, {"month": "11-2026"},
])
def test_get_business_financials_rejects_bad_input_before_sending(kwargs):
    seen = []
    with pytest.raises(pm.CarConnectorError):
        pm.get_business_financials(transport=_transport(seen=seen), **kwargs)
    assert seen == []


def test_get_business_financials_scope_refusal_is_a_clear_error():
    with pytest.raises(pm.CarConnectorError, match="403"):
        pm.get_business_financials(transport=_transport(403, {"error": "forbidden", "reason": "business_financials_scope"}))


def test_business_financials_tool_is_registered_and_read_only():
    server = pm.build_server()
    tools = {t.name: t for t in asyncio.run(server.list_tools())}
    assert "panam_get_business_financials" in tools
    assert set(tools["panam_get_business_financials"].inputSchema.get("properties", {})) == {"period", "month"}


def test_list_maintenance_query():
    seen = []
    pm.list_maintenance(status="open", priority="p1", car_id=4, overdue=True, needs_record=True,
                       transport=_transport(body={"items": []}, seen=seen))
    req = seen[0]
    assert req.url.path == "/api/portal/team/maintenance"
    assert req.url.params["status"] == "open"
    assert req.url.params["priority"] == "p1"
    assert req.url.params["carId"] == "4"
    assert req.url.params["overdue"] == "1"
    assert req.url.params["needsRecord"] == "1"


def test_add_and_link_maintenance_bodies():
    seen = []
    pm.add_maintenance(2, "Front tires", "tires", priority="p1", estimate_cents=54741,
                       transport=_transport(201, {"item": {}}, seen))
    assert json.loads(seen[0].content)["category"] == "tires"
    assert seen[0].url.path == "/api/portal/team/cars/2/maintenance"
    pm.link_maintenance(9, "expense", target_id=44, document_kind="invoice",
                        transport=_transport(201, {"link": {}}, seen))
    assert json.loads(seen[1].content) == {"linkType": "expense", "targetId": 44, "documentKind": "invoice"}
    assert seen[1].method == "POST"
    assert seen[1].url.path == "/api/portal/team/maintenance/9/links"
    pm.unlink_maintenance(9, 3, transport=_transport(body={"link": {}}, seen=seen))
    assert seen[2].method == "DELETE"
    assert seen[2].url.path == "/api/portal/team/maintenance/9/links/3"


def test_add_maintenance_sends_optional_odometer():
    seen = []
    pm.add_maintenance(2, "Oil change", "oil_fluids", odometer_mi=64200,
                       transport=_transport(201, {"item": {}}, seen))
    assert json.loads(seen[0].content)["odometerMi"] == 64200
    pm.add_maintenance(2, "Oil change", "oil_fluids", transport=_transport(201, {"item": {}}, seen))
    assert "odometerMi" not in json.loads(seen[1].content)


def test_link_maintenance_refuses_reimbursement_before_sending():
    seen = []
    with pytest.raises(pm.CarConnectorError, match="reimbursement"):
        pm.link_maintenance(1, "manager_reimbursement", target_id=5, transport=_transport(seen=seen))
    assert seen == []


def test_maintenance_token_scope_is_a_clear_error():
    with pytest.raises(pm.CarConnectorError, match="full team token"):
        pm.list_maintenance(transport=_transport(403, {"error": "forbidden", "reason": "maintenance_token_scope"}))


def test_maintenance_tools_are_registered():
    server = pm.build_server()
    names = {t.name for t in asyncio.run(server.list_tools())}
    assert {
        "panam_list_maintenance", "panam_get_maintenance", "panam_add_maintenance",
        "panam_update_maintenance", "panam_add_maintenance_note", "panam_link_maintenance",
        "panam_unlink_maintenance",
        "panam_list_maintenance_files", "panam_download_maintenance_file",
        "panam_upload_maintenance_file",
        "panam_get_maintenance_approval", "panam_list_expense_approvals",
    } <= names


def test_list_maintenance_files_and_approval_paths():
    seen = []
    pm.list_maintenance_files(45, transport=_transport(body={"files": []}, seen=seen))
    assert seen[0].method == "GET"
    assert seen[0].url.path == "/api/portal/team/maintenance/45/files"
    pm.get_maintenance_approval(45, transport=_transport(body={"revision": 1}, seen=seen))
    assert seen[1].url.path == "/api/portal/team/maintenance/45/approval"
    pm.list_expense_approvals(transport=_transport(body={"approvals": []}, seen=seen))
    assert seen[2].url.path == "/api/portal/team/expense-approvals"
    pm.list_expense_approvals("pending", transport=_transport(body={"approvals": []}, seen=seen))
    assert seen[3].url.params["status"] == "pending"


def test_upload_maintenance_file_posts_multipart_kind_and_file(tmp_path):
    path = tmp_path / "invoice.pdf"
    path.write_bytes(PDF_BYTES)
    seen = []
    out = pm.upload_maintenance_file(45, "invoice", file_path=str(path),
                                     transport=_transport(201, {"file": {"fileId": 9}}, seen))
    assert out == {"file": {"fileId": 9}}
    req = seen[0]
    assert req.method == "POST"
    assert req.url.path == "/api/portal/team/maintenance/45/files"
    body = req.content
    assert b'name="kind"' in body
    assert b"invoice" in body
    assert b'filename="invoice.pdf"' in body
    assert b"%PDF-1.4" in body


def test_upload_maintenance_file_accepts_base64_content():
    import base64
    seen = []
    encoded = base64.b64encode(PDF_BYTES).decode()
    pm.upload_maintenance_file(45, "photo", content=encoded, filename="part.pdf",
                               content_type="application/pdf",
                               transport=_transport(201, {"file": {"fileId": 3}}, seen))
    req = seen[0]
    assert req.method == "POST"
    assert req.url.path == "/api/portal/team/maintenance/45/files"
    assert b'name="kind"' in req.content
    assert b"photo" in req.content
    assert b'filename="part.pdf"' in req.content


def test_upload_maintenance_file_refuses_bad_kind_or_missing_bytes_before_sending(tmp_path):
    seen = []
    path = tmp_path / "invoice.pdf"
    path.write_bytes(PDF_BYTES)
    with pytest.raises(pm.CarConnectorError, match="kind"):
        pm.upload_maintenance_file(45, "receipt", file_path=str(path), transport=_transport(seen=seen))
    with pytest.raises(pm.CarConnectorError, match="file_path or content"):
        pm.upload_maintenance_file(45, "quote", transport=_transport(seen=seen))
    assert seen == []


def test_download_maintenance_file_saves_a_new_file(tmp_path):
    seen = []
    target = tmp_path / "invoice.pdf"
    out = pm.download_maintenance_file(45, 13, str(target), transport=_bytes_transport(PDF_BYTES, seen=seen))
    assert seen[0].method == "GET"
    assert seen[0].url.path == "/api/portal/team/maintenance/45/files/13"
    assert target.read_bytes() == PDF_BYTES
    assert out == {"path": str(target), "contentType": "application/pdf", "sizeBytes": len(PDF_BYTES)}




# ---- maintenance UAT fixes (clear fields, $0 estimate, assignee/due/vendor at create) ----

def test_update_maintenance_clear_sends_null_and_leaves_omitted_fields_out():
    seen = []
    pm.update_maintenance(7, 3, {"title": None, "vendor": None, "priority": "p1"},
                          clear=["assigned_manager_id", "due_date", "vendor", "blocked_reason"],
                          transport=_transport(body={"item": {}}, seen=seen))
    body = json.loads(seen[0].content)
    assert seen[0].method == "PATCH"
    assert seen[0].url.path == "/api/portal/team/maintenance/7"
    assert body == {
        "priority": "p1", "assignedManagerId": None, "dueDate": None, "vendor": None,
        "blockedReason": None, "expectedVersion": 3,
    }
    assert "title" not in body


def test_update_maintenance_clear_only_is_a_valid_update():
    seen = []
    pm.update_maintenance(7, 3, {}, clear=["assignedManagerId"], transport=_transport(body={"item": {}}, seen=seen))
    assert json.loads(seen[0].content) == {"assignedManagerId": None, "expectedVersion": 3}


def test_update_maintenance_without_clear_never_sends_null():
    seen = []
    pm.update_maintenance(7, 3, {"vendor": "Shop A", "dueDate": None, "assignedManagerId": None},
                          transport=_transport(body={"item": {}}, seen=seen))
    assert json.loads(seen[0].content) == {"vendor": "Shop A", "expectedVersion": 3}


@pytest.mark.parametrize("clear, match", [
    (["title"], "cannot clear"),
    (["status"], "cannot clear"),
    ("vendor", "list of field names"),
])
def test_update_maintenance_refuses_bad_clear_before_sending(clear, match):
    seen = []
    with pytest.raises(pm.CarConnectorError, match=match):
        pm.update_maintenance(7, 3, {}, clear=clear, transport=_transport(seen=seen))
    assert seen == []


def test_update_maintenance_refuses_set_and_clear_of_same_field():
    seen = []
    with pytest.raises(pm.CarConnectorError, match="both set and clear"):
        pm.update_maintenance(7, 3, {"vendor": "Shop A"}, clear=["vendor"], transport=_transport(seen=seen))
    assert seen == []


def test_update_maintenance_tool_passes_clear_through():
    server = pm.build_server()
    tools = {t.name: t for t in asyncio.run(server.list_tools())}
    assert "clear" in tools["panam_update_maintenance"].inputSchema["properties"]
    props = tools["panam_add_maintenance"].inputSchema["properties"]
    assert {"assigned_manager_id", "due_date", "vendor"} <= set(props)


def test_add_maintenance_allows_zero_estimate_and_rejects_negative():
    seen = []
    pm.add_maintenance(2, "Inspection", "inspection_registration", estimate_cents=0,
                       transport=_transport(201, {"item": {}}, seen))
    assert json.loads(seen[0].content)["estimateCents"] == 0
    with pytest.raises(pm.CarConnectorError, match="zero or more"):
        pm.add_maintenance(2, "Inspection", "inspection_registration", estimate_cents=-1,
                           transport=_transport(201, {"item": {}}, seen))
    assert len(seen) == 1


def test_add_maintenance_sets_assignee_due_date_and_vendor():
    seen = []
    pm.add_maintenance(2, "Front tires", "tires", status="assigned", assigned_manager_id=5,
                       due_date="2026-12-20", vendor="Tire Shop",
                       transport=_transport(201, {"item": {}}, seen))
    body = json.loads(seen[0].content)
    assert body["assignedManagerId"] == 5
    assert body["dueDate"] == "2026-12-20"
    assert body["vendor"] == "Tire Shop"
    assert body["status"] == "assigned"


def test_add_maintenance_omits_unset_optional_fields():
    seen = []
    pm.add_maintenance(2, "Front tires", "tires", transport=_transport(201, {"item": {}}, seen))
    assert json.loads(seen[0].content) == {"title": "Front tires", "category": "tires"}


@pytest.mark.parametrize("kwargs, match", [
    ({"assigned_manager_id": 0}, "assigned_manager_id"),
    ({"assigned_manager_id": "5"}, "assigned_manager_id"),
    ({"due_date": "12/20/2026"}, "due_date"),
    ({"vendor": "   "}, "vendor"),
    ({"vendor": "x" * 121}, "vendor"),
])
def test_add_maintenance_validates_new_fields_like_update(kwargs, match):
    seen = []
    with pytest.raises(pm.CarConnectorError, match=match):
        pm.add_maintenance(2, "Front tires", "tires", transport=_transport(seen=seen), **kwargs)
    with pytest.raises(pm.CarConnectorError, match=match):
        fields = {{"assigned_manager_id": "assignedManagerId", "due_date": "dueDate", "vendor": "vendor"}[k]: v
                  for k, v in kwargs.items()}
        pm.update_maintenance(7, 3, fields, transport=_transport(seen=seen))
    assert seen == []



# ---- receipts (FE-134) ----

PDF_BYTES = b"%PDF-1.4\n%test receipt\n"
PNG_BYTES = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR"


def _receipt(tmp_path, name="uber-recovery.pdf", content=PDF_BYTES):
    path = tmp_path / name
    path.write_bytes(content)
    return str(path)


def _multipart_parts(req):
    body = req.content
    assert req.headers["content-type"].startswith("multipart/form-data; boundary=")
    return body


def test_add_expense_with_receipt_sends_one_multipart_request(tmp_path):
    seen = []
    pm.add_expense(4, "2026-12-16", "other", 3273, "Uber recovery", receipt_path=_receipt(tmp_path),
                   transport=_transport(201, {"expense": {"id": 18}}, seen))
    assert len(seen) == 1
    req = seen[0]
    assert req.method == "POST"
    assert req.url.path == "/api/portal/team/cars/4/expenses"
    body = _multipart_parts(req)
    assert b'name="data"' in body
    assert json.dumps({"entryDate": "2026-12-16", "category": "other", "amountCents": 3273,
                       "note": "Uber recovery"}).encode() in body
    assert b'name="file"; filename="uber-recovery.pdf"' in body
    assert b"Content-Type: application/pdf" in body
    assert PDF_BYTES in body


def test_add_expense_without_receipt_stays_json():
    seen = []
    pm.add_expense(4, "2026-12-16", "other", 3273, None, transport=_transport(201, {"expense": {}}, seen))
    assert seen[0].headers["content-type"] == "application/json"


def test_attach_expense_receipt_backfills_an_existing_expense(tmp_path):
    seen = []
    out = pm.attach_expense_receipt(4, 18, _receipt(tmp_path, "receipt.png", PNG_BYTES),
                                    transport=_transport(200, {"expense": {"id": 18, "receipt": {"id": 7}}}, seen))
    assert out["expense"]["receipt"] == {"id": 7}
    req = seen[0]
    assert req.method == "PUT"
    assert req.url.path == "/api/portal/team/cars/4/expenses/18/receipt"
    body = _multipart_parts(req)
    assert b'filename="receipt.png"' in body
    assert b"Content-Type: image/png" in body


def test_remove_expense_receipt_is_a_delete():
    seen = []
    pm.remove_expense_receipt(4, 18, transport=_transport(200, {"expense": {}}, seen))
    assert seen[0].method == "DELETE"
    assert seen[0].url.path == "/api/portal/team/cars/4/expenses/18/receipt"


@pytest.mark.parametrize("name,content", [
    ("notes.txt", b"hello, not a receipt"),
    ("fake.pdf", b"GIF89a not really a pdf"),
    ("empty.pdf", b""),
])
def test_receipt_files_are_checked_before_sending(tmp_path, name, content):
    seen = []
    with pytest.raises(pm.CarConnectorError):
        pm.attach_expense_receipt(4, 18, _receipt(tmp_path, name, content), transport=_transport(seen=seen))
    assert seen == []


def test_receipt_over_the_cap_is_refused_before_sending(tmp_path, monkeypatch):
    monkeypatch.setattr(pm, "RECEIPT_MAX_BYTES", 10)
    seen = []
    with pytest.raises(pm.CarConnectorError, match="over 10 MB"):
        pm.add_expense(4, "2026-12-16", "other", 100, None, receipt_path=_receipt(tmp_path),
                       transport=_transport(seen=seen))
    assert seen == []


def test_missing_receipt_file_is_refused(tmp_path):
    with pytest.raises(pm.CarConnectorError, match="not found"):
        pm.attach_expense_receipt(4, 18, str(tmp_path / "nope.pdf"), transport=_transport())


def test_receipt_cap_matches_the_portal():
    ts = (Path(__file__).resolve().parents[3] / "lib/portal/receipts.ts").read_text()
    assert "export const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;" in ts
    assert pm.RECEIPT_MAX_BYTES == 10 * 1024 * 1024


def _bytes_transport(content, content_type="application/pdf", seen=None):
    def handler(req):
        if seen is not None:
            seen.append(req)
        return httpx.Response(200, content=content, headers={"content-type": content_type})
    return httpx.MockTransport(handler)


def test_download_expense_receipt_saves_a_new_file(tmp_path):
    seen = []
    target = tmp_path / "out.pdf"
    out = pm.download_expense_receipt(4, 18, str(target), transport=_bytes_transport(PDF_BYTES, seen=seen))
    assert seen[0].method == "GET"
    assert seen[0].url.path == "/api/portal/team/cars/4/expenses/18/receipt"
    assert target.read_bytes() == PDF_BYTES
    assert out == {"path": str(target), "contentType": "application/pdf", "sizeBytes": len(PDF_BYTES)}


def test_download_never_overwrites(tmp_path):
    target = tmp_path / "exists.pdf"
    target.write_bytes(b"keep me")
    with pytest.raises(pm.CarConnectorError, match="already exists"):
        pm.download_expense_receipt(4, 18, str(target), transport=_bytes_transport(PDF_BYTES))
    assert target.read_bytes() == b"keep me"


def test_add_business_expense_json_and_multipart(tmp_path):
    seen = []
    pm.add_business_expense("Shop vacuum", "Equipment & Cleaning", 8999, "2026-12-16", None,
                            transport=_transport(201, {"entry": {}}, seen))
    assert seen[0].url.path == "/api/portal/team/business-expenses"
    assert json.loads(seen[0].content) == {
        "name": "Shop vacuum", "category": "Equipment & Cleaning", "amountCents": 8999, "entryDate": "2026-12-16"}
    pm.add_business_expense("Shop vacuum", "Equipment & Cleaning", 8999, "2026-12-16", "Costco",
                            receipt_path=_receipt(tmp_path), transport=_transport(201, {"entry": {}}, seen))
    body = _multipart_parts(seen[1])
    assert b'name="data"' in body and b'name="file"' in body


@pytest.mark.parametrize("kwargs", [
    {"name": "", "category": "Supplies", "amount_cents": 100, "entry_date": "2026-12-16"},
    {"name": "x" * 121, "category": "Supplies", "amount_cents": 100, "entry_date": "2026-12-16"},
    {"name": "Vacuum", "category": "", "amount_cents": 100, "entry_date": "2026-12-16"},
    {"name": "Vacuum", "category": "Supplies", "amount_cents": 0, "entry_date": "2026-12-16"},
    {"name": "Vacuum", "category": "Supplies", "amount_cents": 100, "entry_date": "12/16/2026"},
])
def test_add_business_expense_rejects_bad_input_before_sending(kwargs):
    seen = []
    with pytest.raises(pm.CarConnectorError):
        pm.add_business_expense(transport=_transport(seen=seen), **kwargs)
    assert seen == []


def test_get_business_expense_reads_one_entry():
    seen = []
    out = pm.get_business_expense(3, transport=_transport(200, {"entry": {"id": 3}}, seen))
    assert out == {"entry": {"id": 3}}
    assert seen[0].method == "GET"
    assert seen[0].url.path == "/api/portal/team/business-expenses/3"


def test_update_business_expense_patches_only_passed_fields():
    seen = []
    pm.update_business_expense(3, amount_cents=9100, note="Costco receipt",
                               expected_updated_at="2026-12-16T12:00:00.000Z",
                               transport=_transport(200, {"entry": {}}, seen))
    assert seen[0].method == "PATCH"
    assert seen[0].url.path == "/api/portal/team/business-expenses/3"
    assert seen[0].headers["if-match"] == '"2026-12-16T12:00:00.000Z"'
    assert json.loads(seen[0].content) == {
        "amountCents": 9100, "note": "Costco receipt", "expectedUpdatedAt": "2026-12-16T12:00:00.000Z"}
    pm.update_business_expense(3, name="Shop vac", category="Supplies", entry_date="2026-12-11",
                               expected_updated_at="2026-12-16T12:00:00.000Z",
                               transport=_transport(200, {"entry": {}}, seen))
    assert json.loads(seen[1].content) == {
        "name": "Shop vac", "category": "Supplies", "entryDate": "2026-12-11",
        "expectedUpdatedAt": "2026-12-16T12:00:00.000Z"}


def test_update_business_expense_reads_updated_at_when_omitted():
    seen = []

    def handler(req):
        seen.append(req)
        if req.method == "GET":
            return httpx.Response(200, json={"entry": {"id": 3, "updatedAt": "2026-12-16T15:04:05.006Z"}})
        return httpx.Response(200, json={"entry": {"id": 3}})

    pm.update_business_expense(3, amount_cents=9100, transport=httpx.MockTransport(handler))
    assert [req.method for req in seen] == ["GET", "PATCH"]
    assert json.loads(seen[1].content)["expectedUpdatedAt"] == "2026-12-16T15:04:05.006Z"
    assert seen[1].headers["if-match"] == '"2026-12-16T15:04:05.006Z"'


def test_update_business_expense_rejects_bad_input_before_sending():
    seen = []
    with pytest.raises(pm.CarConnectorError, match="nothing to update"):
        pm.update_business_expense(3, expected_updated_at="2026-12-16T12:00:00.000Z",
                                   transport=_transport(seen=seen))
    with pytest.raises(pm.CarConnectorError):
        pm.update_business_expense(3, amount_cents=0, expected_updated_at="2026-12-16T12:00:00.000Z",
                                   transport=_transport(seen=seen))
    with pytest.raises(pm.CarConnectorError):
        pm.update_business_expense(3, entry_date="12/11/2026", expected_updated_at="2026-12-16T12:00:00.000Z",
                                   transport=_transport(seen=seen))
    with pytest.raises(pm.CarConnectorError):
        pm.update_business_expense(3, name="x" * 121, expected_updated_at="2026-12-16T12:00:00.000Z",
                                   transport=_transport(seen=seen))
    with pytest.raises(pm.CarConnectorError):
        pm.get_business_expense(0, transport=_transport(seen=seen))
    assert seen == []


def test_update_business_expense_period_closed_is_explained():
    with pytest.raises(pm.CarConnectorError, match="closed statement or payout period"):
        pm.update_business_expense(3, amount_cents=100, expected_updated_at="2026-12-16T12:00:00.000Z",
                                   transport=_transport(409, {"error": "conflict", "reason": "period_closed"}))


def test_update_business_expense_stale_is_explained():
    with pytest.raises(pm.CarConnectorError, match="changed since it was read"):
        pm.update_business_expense(3, amount_cents=100, expected_updated_at="2026-12-16T12:00:00.000Z",
                                   transport=_transport(409, {"error": "conflict", "reason": "stale"}))


def test_business_receipt_routes(tmp_path):
    seen = []
    pm.attach_business_expense_receipt(3, _receipt(tmp_path), transport=_transport(200, {"entry": {}}, seen))
    pm.remove_business_expense_receipt(3, transport=_transport(200, {"entry": {}}, seen))
    assert [(r.method, r.url.path) for r in seen] == [
        ("PUT", "/api/portal/team/business-expenses/3/receipt"),
        ("DELETE", "/api/portal/team/business-expenses/3/receipt"),
    ]
    target = tmp_path / "biz.pdf"
    pm.download_business_expense_receipt(3, str(target), transport=_bytes_transport(PDF_BYTES))
    assert target.read_bytes() == PDF_BYTES


@pytest.mark.parametrize("status,body,match", [
    (409, {"error": "conflict", "reason": "receipt_exists"}, "already has a receipt"),
    (403, {"error": "forbidden", "reason": "receipt_scope"}, "full team token"),
    (503, {"error": "receipts_unavailable", "reason": "migration_pending"}, "migration"),
    (503, {"error": "receipts_unavailable", "reason": "not_configured"}, "not switched on"),
    (413, {"error": "file_too_large"}, "over 10 MB"),
    (404, {"error": "not_found", "reason": "no_receipt"}, "no receipt"),
])
def test_receipt_refusals_are_explained(tmp_path, status, body, match):
    with pytest.raises(pm.CarConnectorError, match=match):
        pm.attach_expense_receipt(4, 18, _receipt(tmp_path), transport=_transport(status, body))


def test_business_expense_scope_refusal_is_explained(tmp_path):
    with pytest.raises(pm.CarConnectorError, match="business expenses need the full team token"):
        pm.attach_business_expense_receipt(3, _receipt(tmp_path),
                                           transport=_transport(403, {"error": "forbidden",
                                                                      "reason": "business_financials_scope"}))



# --- Car photos (FE-155) ---

_JPG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00"
_PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\r"
_WEBP = b"RIFF\x24\x00\x00\x00WEBPVP8 "


def _photo(tmp_path, name="car.jpg", content=_JPG):
    p = tmp_path / name
    p.write_bytes(content)
    return str(p)


def test_upload_car_photo_puts_multipart_to_the_car_photo_route(tmp_path):
    for name, content, kind in (("bmw.jpg", _JPG, b"image/jpeg"), ("bmw.png", _PNG, b"image/png"), ("bmw.webp", _WEBP, b"image/webp")):
        seen = []
        out = pm.upload_car_photo(8, _photo(tmp_path, name, content),
                                  transport=_transport(200, {"carId": 8, "photo": {"url": "/api/portal/car-photos/8?v=1"}}, seen))
        assert out["photo"]["url"] == "/api/portal/car-photos/8?v=1"
        req = seen[0]
        assert req.method == "PUT"
        assert req.url.path == "/api/portal/team/cars/8/photo"
        body = _multipart_parts(req)
        assert f'filename="{name}"'.encode() in body
        assert b"Content-Type: " + kind in body


def test_car_photo_files_are_checked_before_sending(tmp_path):
    for name, content in (("notes.txt", b"hello"), ("doc.pdf", b"%PDF-1.7"), ("fake.jpg", b"GIF89a"), ("empty.jpg", b"")):
        seen = []
        with pytest.raises(pm.CarConnectorError):
            pm.upload_car_photo(8, _photo(tmp_path, name, content), transport=_transport(seen=seen))
        assert seen == []
    seen = []
    with pytest.raises(pm.CarConnectorError):
        pm.upload_car_photo(8, str(tmp_path / "missing.jpg"), transport=_transport(seen=seen))
    assert seen == []


def test_car_photo_over_the_cap_is_refused_before_sending(tmp_path, monkeypatch):
    monkeypatch.setattr(pm, "CAR_PHOTO_MAX_BYTES", 4)
    seen = []
    with pytest.raises(pm.CarConnectorError, match="over 5 MB"):
        pm.upload_car_photo(8, _photo(tmp_path), transport=_transport(seen=seen))
    assert seen == []


def test_remove_car_photo_is_a_delete():
    seen = []
    pm.remove_car_photo(8, transport=_transport(200, {"carId": 8, "photo": None}, seen))
    assert seen[0].method == "DELETE"
    assert seen[0].url.path == "/api/portal/team/cars/8/photo"


def test_car_photo_portal_errors_are_explained(tmp_path):
    with pytest.raises(pm.CarConnectorError, match="full team token"):
        pm.upload_car_photo(8, _photo(tmp_path), transport=_transport(403, {"error": "forbidden", "reason": "car_photo_scope"}))
    with pytest.raises(pm.CarConnectorError, match="migration"):
        pm.upload_car_photo(8, _photo(tmp_path), transport=_transport(503, {"error": "car_photos_unavailable", "reason": "migration_pending"}))
    with pytest.raises(pm.CarConnectorError, match="over 5 MB"):
        pm.upload_car_photo(8, _photo(tmp_path), transport=_transport(413, {"error": "file_too_large"}))
    with pytest.raises(pm.CarConnectorError, match="no uploaded photo"):
        pm.download_car_photo(8, str(tmp_path / "out.jpg"), transport=_transport(404, {"error": "not_found", "reason": "no_photo"}))


def test_car_photo_tools_are_registered():
    for name in ("panam_upload_car_photo", "panam_remove_car_photo", "panam_download_car_photo"):
        assert name in pm.TOOL_NAMES



# ---- Car blocks (FE-156) ---------------------------------------------------------------------------


def test_list_car_blocks_gets_the_blocks_route_with_optional_range():
    seen = []
    out = pm.list_car_blocks(6, transport=_transport(body={"carId": 6, "blocks": []}, seen=seen))
    assert out == {"carId": 6, "blocks": []}
    assert seen[0].method == "GET"
    assert seen[0].url.path == "/api/portal/team/cars/6/blocks"
    pm.list_car_blocks(6, "2027-01-01", "2027-01-31", transport=_transport(body={"blocks": []}, seen=seen))
    assert seen[1].url.params["from"] == "2027-01-01"
    assert seen[1].url.params["to"] == "2027-01-31"
    with pytest.raises(pm.CarConnectorError, match="from_date"):
        pm.list_car_blocks(6, "01/18/2027", transport=_transport(seen=seen))


def test_create_car_block_posts_single_day_service_with_maintenance_item():
    seen = []
    pm.create_car_block(6, "2027-01-18", kind="service", reason="Rivian Service", maintenance_item_id=13,
                        transport=_transport(201, {"carId": 6, "block": {"id": 1}}, seen))
    req = seen[0]
    assert req.method == "POST"
    assert req.url.path == "/api/portal/team/cars/6/blocks"
    assert json.loads(req.content) == {
        "startDate": "2027-01-18", "endDate": "2027-01-18", "kind": "service",
        "reason": "Rivian Service", "maintenanceItemId": 13,
    }


def test_create_car_block_validates_before_sending():
    seen = []
    for kwargs in ({"end_date": "2027-01-17"}, {"kind": "repair"}, {"start_date": "2027-02-30"}, {"maintenance_item_id": 0}):
        args = {"car_id": 6, "start_date": "2027-01-18", **kwargs}
        with pytest.raises(pm.CarConnectorError):
            pm.create_car_block(transport=_transport(seen=seen), **args)
    assert seen == []


def test_delete_car_block_is_a_delete():
    seen = []
    pm.delete_car_block(6, 3, transport=_transport(200, {"carId": 6}, seen))
    assert seen[0].method == "DELETE"
    assert seen[0].url.path == "/api/portal/team/cars/6/blocks/3"


def test_car_block_portal_errors_are_explained():
    with pytest.raises(pm.CarConnectorError, match="migration for car blocks"):
        pm.create_car_block(6, "2027-01-18", transport=_transport(503, {"error": "car_blocks_unavailable", "reason": "migration_pending"}))
    with pytest.raises(pm.CarConnectorError, match="full team token"):
        pm.create_car_block(6, "2027-01-18", transport=_transport(403, {"error": "forbidden", "reason": "car_block_scope"}))
    with pytest.raises(pm.CarConnectorError, match="no block with that block_id"):
        pm.delete_car_block(6, 99, transport=_transport(404, {"error": "not_found", "reason": "block_not_found"}))


def test_car_block_tools_are_registered():
    for name in ("panam_list_car_blocks", "panam_create_car_block", "panam_delete_car_block"):
        assert name in pm.TOOL_NAMES


# ---- Owner profiles ---------------------------------------------------------------------------


def test_list_owners_gets_the_team_owners_route_with_team_token():
    seen = []
    out = pm.list_owners(transport=_transport(body={"owners": [{"id": 7, "name": "Nestor Soto"}]}, seen=seen))
    assert out == {"owners": [{"id": 7, "name": "Nestor Soto"}]}
    req = seen[0]
    assert req.method == "GET"
    assert str(req.url) == "https://portal.test/api/portal/team/owners"
    assert req.headers["authorization"] == f"Bearer {TOKEN}"
    assert req.headers["x-agent-name"] == "Forge %E2%9A%A1"


def test_get_owner_reads_one_profile():
    seen = []
    pm.get_owner(7, transport=_transport(body={"owner": {"id": 7}}, seen=seen))
    assert seen[0].method == "GET"
    assert seen[0].url.path == "/api/portal/team/owners/7"
    for bad in (0, -1, True, "7"):
        with pytest.raises(pm.CarConnectorError):
            pm.get_owner(bad, transport=_transport(seen=seen))
    assert len(seen) == 1


def test_update_owner_patches_only_the_trimmed_name():
    seen = []
    pm.update_owner(7, "  Nestor   Soto-Gonzalez ", transport=_transport(body={"owner": {}}, seen=seen))
    req = seen[0]
    assert req.method == "PATCH"
    assert req.url.path == "/api/portal/team/owners/7"
    assert json.loads(req.content) == {"name": "Nestor Soto-Gonzalez"}


def test_update_owner_rejects_bad_input_before_sending():
    seen = []
    for kwargs in ({}, {"name": None}, {"name": ""}, {"name": "   "}, {"name": 42}, {"name": "x" * 121}):
        with pytest.raises(pm.CarConnectorError):
            pm.update_owner(7, transport=_transport(seen=seen), **kwargs)
    with pytest.raises(pm.CarConnectorError):
        pm.update_owner(0, "Name", transport=_transport(seen=seen))
    assert seen == []


def test_owner_profile_portal_errors_surface():
    with pytest.raises(pm.CarConnectorError):
        pm.get_owner(999, transport=_transport(404, {"error": "not_found"}))
    with pytest.raises(pm.CarConnectorError):
        pm.update_owner(7, "Name", transport=_transport(403, {"error": "forbidden", "reason": "owner_profile_scope"}))


def test_owner_profile_tools_are_registered_and_payout_tools_unchanged():
    server = pm.build_server()
    names = {t.name for t in asyncio.run(server.list_tools())}
    for name in ("panam_list_owners", "panam_get_owner", "panam_update_owner"):
        assert name in names
    assert {n for n in names if "payout" in n} == {"panam_record_owner_payout"}
    assert not any("delete_owner" in n for n in names)



# ---- Create owner / create car ----------------------------------------------------------------


def test_create_owner_posts_trimmed_fields_and_omits_promo_by_default():
    # promoFirstMonth left out: the portal stores null (no promo).
    seen = []
    out = pm.create_owner("  Raeleigha   Barile ", " Raeleigha@Example.test ",
                          transport=_transport(201, {"owner": {"id": 9}}, seen=seen))
    assert out == {"owner": {"id": 9}}
    req = seen[0]
    assert req.method == "POST"
    assert req.url.path == "/api/portal/team/owners"
    assert req.headers["authorization"] == f"Bearer {TOKEN}"
    assert req.headers["x-agent-name"] == "Forge %E2%9A%A1"
    assert json.loads(req.content) == {"name": "Raeleigha Barile", "email": "raeleigha@example.test"}


def test_create_owner_promo_month_and_no_promo():
    seen = []
    pm.create_owner("A B", "a@example.test", "2027-01", transport=_transport(201, seen=seen))
    pm.create_owner("A B", "a@example.test", "", transport=_transport(201, seen=seen))
    pm.create_owner("A B", "a@example.test", None, transport=_transport(201, seen=seen))
    assert json.loads(seen[0].content)["promoFirstMonth"] == "2027-01"
    assert json.loads(seen[1].content)["promoFirstMonth"] is None
    assert json.loads(seen[2].content)["promoFirstMonth"] is None


def test_create_owner_rejects_bad_input_before_sending():
    seen = []
    bad = [
        {"name": "", "email": "a@example.test"},
        {"name": "   ", "email": "a@example.test"},
        {"name": 42, "email": "a@example.test"},
        {"name": "x" * 121, "email": "a@example.test"},
        {"name": "A", "email": "not-an-email"},
        {"name": "A", "email": ""},
        {"name": "A", "email": None},
        {"name": "A", "email": "a@example.test", "promo_first_month": "2027-13"},
        {"name": "A", "email": "a@example.test", "promo_first_month": "Jan 2027"},
        {"name": "A", "email": "a@example.test", "promo_first_month": 202701},
    ]
    for kwargs in bad:
        with pytest.raises(pm.CarConnectorError):
            pm.create_owner(transport=_transport(seen=seen), **kwargs)
    assert seen == []


def test_create_owner_duplicate_email_surfaces_409():
    with pytest.raises(pm.CarConnectorError):
        pm.create_owner("A", "a@example.test", transport=_transport(409, {"error": "conflict", "fields": {"email": "dup"}}))


CAR = dict(owner_id=9, year=2011, make="BMW", model="328i Convertible", color="Black",
           license_plate="abc 123", vin="wbaWL73571P123456")


def test_create_car_posts_normalized_body():
    seen = []
    out = pm.create_car(transport=_transport(201, {"car": {"id": 12}}, seen=seen), **CAR)
    assert out == {"car": {"id": 12}}
    req = seen[0]
    assert req.method == "POST"
    assert req.url.path == "/api/portal/team/cars"
    assert json.loads(req.content) == {
        "ownerId": 9, "year": 2011, "make": "BMW", "model": "328i Convertible", "color": "Black",
        "licensePlate": "ABC 123", "vin": "WBAWL73571P123456",
    }
    pm.create_car(transport=_transport(201, seen=seen), **{**CAR, "year": "2011"})
    assert json.loads(seen[1].content)["year"] == 2011


def test_create_car_rejects_bad_input_before_sending():
    seen = []
    for change in ({"owner_id": 0}, {"owner_id": "9"}, {"owner_id": True}, {"year": "11"}, {"year": 2011.5},
                   {"make": ""}, {"model": "  "}, {"color": "x" * 41}, {"license_plate": ""},
                   {"vin": "SHORT"}, {"vin": "WBAWL73571P12345I"}, {"vin": None}):
        with pytest.raises(pm.CarConnectorError):
            pm.create_car(transport=_transport(seen=seen), **{**CAR, **change})
    assert seen == []


def test_create_car_portal_errors_surface():
    with pytest.raises(pm.CarConnectorError):
        pm.create_car(transport=_transport(400, {"error": "validation", "fields": {"ownerId": "Owner not found."}}), **CAR)
    with pytest.raises(pm.CarConnectorError):
        pm.create_car(transport=_transport(409, {"error": "conflict", "fields": {"vin": "dup"}}), **CAR)


def test_create_tools_are_registered_with_schemas():
    server = pm.build_server()
    tools = {t.name: t for t in asyncio.run(server.list_tools())}
    assert "panam_create_owner" in pm.TOOL_NAMES and "panam_create_car" in pm.TOOL_NAMES
    owner = tools["panam_create_owner"].inputSchema
    assert set(owner["required"]) == {"name", "email"}
    assert "promo_first_month" in owner["properties"]
    car = tools["panam_create_car"].inputSchema
    assert set(car["required"]) == {"owner_id", "year", "make", "model", "color", "license_plate", "vin"}


def test_create_owner_promo_start_date():
    seen = []
    pm.create_owner("A B", "a@example.test", transport=_transport(201, seen=seen), promo_start_date="2027-01-15")
    pm.create_owner("A B", "a@example.test", transport=_transport(201, seen=seen), promo_start_date="")
    pm.create_owner("A B", "a@example.test", "2027-01", transport=_transport(201, seen=seen))
    assert json.loads(seen[0].content) == {
        "name": "A B", "email": "a@example.test", "promoStartDate": "2027-01-15"}
    assert json.loads(seen[1].content)["promoStartDate"] is None
    assert "promoStartDate" not in json.loads(seen[2].content)
    assert json.loads(seen[2].content)["promoFirstMonth"] == "2027-01"
    for bad in ["2027-02-30", "2027-01", "15/01/2027", 20270115]:
        with pytest.raises(pm.CarConnectorError):
            pm.create_owner("A B", "a@example.test", transport=_transport(201, seen=seen), promo_start_date=bad)
    assert len(seen) == 3


# ---- Car insurance status (FE-181, migration 0047) ---------------------------------------------------

def test_insurance_reads_pass_through_fields():
    car = {"id": 2, "insuranceStatus": "active", "insuranceType": "full_coverage"}
    assert pm.list_cars(transport=_transport(body={"cars": [car]}))["cars"][0] == car
    assert pm.get_car(2, transport=_transport(body={"car": car}))["car"] == car


def test_update_car_sends_insurance_fields():
    seen = []
    pm.update_car(2, {"insuranceStatus": "pending", "insuranceType": "liability_only"}, transport=_transport(seen=seen))
    req = seen[0]
    assert req.method == "PATCH"
    assert req.url.path == "/api/portal/team/cars/2"
    assert json.loads(req.content) == {"insuranceStatus": "pending", "insuranceType": "liability_only"}


def test_update_car_clears_insurance_with_empty_string():
    seen = []
    pm.update_car(2, {"insuranceStatus": "", "color": "Blue"}, transport=_transport(seen=seen))
    assert json.loads(seen[0].content) == {"color": "Blue", "insuranceStatus": None}
    pm.update_car(2, {"insuranceType": "not_set"}, transport=_transport(seen=seen))
    assert json.loads(seen[1].content) == {"insuranceType": None}


def test_update_car_normalizes_insurance_aliases_and_rejects_unknown():
    seen = []
    pm.update_car(2, {"insuranceStatus": "Uninsured", "insuranceType": "Full Coverage"}, transport=_transport(seen=seen))
    assert json.loads(seen[0].content) == {"insuranceStatus": "inactive", "insuranceType": "full_coverage"}
    for fields in ({"insuranceStatus": "expired"}, {"insuranceType": "collision"}, {"insuranceStatus": 3}):
        with pytest.raises(pm.CarConnectorError):
            pm.update_car(2, fields, transport=_transport(seen=seen))
    assert len(seen) == 1


def test_create_car_optional_insurance():
    seen = []
    pm.create_car(transport=_transport(201, seen=seen), insurance_status="active", insurance_type="liability_only", **CAR)
    body = json.loads(seen[0].content)
    assert body["insuranceStatus"] == "active"
    assert body["insuranceType"] == "liability_only"
    pm.create_car(transport=_transport(201, seen=seen), **CAR)
    assert "insuranceStatus" not in json.loads(seen[1].content)
    with pytest.raises(pm.CarConnectorError):
        pm.create_car(transport=_transport(201, seen=seen), insurance_status="bad", **CAR)
    assert len(seen) == 2


def test_insurance_tool_signatures():
    import asyncio

    tools = {t.name: t for t in asyncio.run(pm.build_server().list_tools())}
    update = tools["panam_update_car"].inputSchema["properties"]
    assert "insurance_status" in update and "insurance_type" in update
    create = tools["panam_create_car"].inputSchema["properties"]
    assert "insurance_status" in create and "insurance_type" in create
    assert "insurance_status" not in tools["panam_create_car"].inputSchema.get("required", [])


def test_manager_assignment_tools_call_the_team_routes():
    seen = []
    pm.list_managers(transport=_transport(body={"managers": []}, seen=seen))
    pm.list_manager_assignments(1, transport=_transport(body={}, seen=seen))
    pm.list_car_manager_history(10, transport=_transport(body={}, seen=seen))
    pm.assign_car_manager(10, 1, transport=_transport(201, {"changed": True}, seen=seen))
    pm.assign_car_manager(11, 1, "2026-12-26", transport=_transport(201, {}, seen=seen))
    pm.unassign_car_manager(10, transport=_transport(body={}, seen=seen))
    pm.unassign_car_manager(10, "2026-12-27", transport=_transport(body={}, seen=seen))
    got = [(r.method, r.url.path, r.url.query.decode(), r.content.decode() if r.content else "") for r in seen]
    assert got[0][:2] == ("GET", "/api/portal/team/managers")
    assert got[1][:2] == ("GET", "/api/portal/team/managers/1/assignments")
    assert got[2][:2] == ("GET", "/api/portal/team/cars/10/managers")
    assert got[3][:2] == ("POST", "/api/portal/team/cars/10/manager")
    assert json.loads(got[3][3]) == {"managerId": 1}
    assert json.loads(got[4][3]) == {"managerId": 1, "startDate": "2026-12-26"}
    assert got[5][:3] == ("DELETE", "/api/portal/team/cars/10/manager", "")
    assert got[6][:3] == ("DELETE", "/api/portal/team/cars/10/manager", "startDate=2026-12-27")
    assert seen[3].headers["authorization"] == f"Bearer {TOKEN}"


def test_manager_setup_tools_call_the_team_routes():
    seen = []
    pm.create_manager("Nora Setup", "nora@example.com", "3055550100", transport=_transport(201, {"manager": {"id": 4}}, seen=seen))
    pm.assign_manager_car(4, 10, "2026-11-01", transport=_transport(201, {"assignment": {"id": 8}}, seen=seen))
    pm.assign_manager_car(4, 11, "2026-12-01", "2026-12-15", transport=_transport(201, {}, seen=seen))
    pm.end_manager_assignment(4, 8, "2026-12-20", transport=_transport(body={}, seen=seen))
    got = [(r.method, r.url.path, r.content.decode() if r.content else "") for r in seen]
    assert got[0][:2] == ("POST", "/api/portal/team/managers")
    assert json.loads(got[0][2]) == {"name": "Nora Setup", "email": "nora@example.com", "phone": "3055550100"}
    assert got[1][:2] == ("POST", "/api/portal/team/managers/4/assignments")
    assert json.loads(got[1][2]) == {"car_id": 10, "start_date": "2026-11-01"}
    assert json.loads(got[2][2]) == {"car_id": 11, "start_date": "2026-12-01", "end_date": "2026-12-15"}
    assert got[3][:2] == ("PATCH", "/api/portal/team/managers/4/assignments/8")
    assert json.loads(got[3][2]) == {"end_date": "2026-12-20"}


def test_manager_assignment_tools_validate_before_sending():
    seen = []
    for fn, args in [
        (pm.assign_car_manager, (0, 1)),
        (pm.assign_car_manager, (10, 0)),
        (pm.assign_car_manager, (10, 1, "12/26/2026")),
        (pm.unassign_car_manager, (10, "yesterday")),
        (pm.list_manager_assignments, (-1,)),
    ]:
        with pytest.raises(pm.CarConnectorError):
            fn(*args, transport=_transport(seen=seen))
    assert seen == []


def test_manager_assignment_tools_are_registered():
    names = {"panam_list_managers", "panam_list_manager_assignments", "panam_list_car_manager_history",
             "panam_assign_car_manager", "panam_unassign_car_manager",
             "panam_get_manager", "panam_get_manager_ledger", "panam_get_manager_amount_due"}
    assert names <= set(pm.TOOL_NAMES)


def test_manager_ledger_paths():
    seen = []
    pm.get_manager(1, transport=_transport(body={"manager": {}}, seen=seen))
    assert seen[0].url.path == "/api/portal/team/managers/1"
    pm.get_manager_ledger(1, from_date="2026-12-01", to_date="2026-12-31", limit=20,
                          transport=_transport(body={"entries": []}, seen=seen))
    assert seen[1].url.path == "/api/portal/team/managers/1/ledger"
    assert seen[1].url.params["from"] == "2026-12-01"
    assert seen[1].url.params["to"] == "2026-12-31"
    assert seen[1].url.params["limit"] == "20"
    pm.get_manager_amount_due(1, transport=_transport(body={"owedCents": 0}, seen=seen))
    assert seen[2].url.path == "/api/portal/team/managers/1/payout-due"


def test_manager_split_tools_call_the_team_routes():
    seen = []
    pm.list_manager_splits(1, transport=_transport(body={"splits": []}, seen=seen))
    assert seen[0].method == "GET" and seen[0].url.path == "/api/portal/team/managers/1/splits"
    assert "panam_list_manager_splits" in pm.TOOL_NAMES
    assert "panam_add_manager_split" not in pm.TOOL_NAMES
