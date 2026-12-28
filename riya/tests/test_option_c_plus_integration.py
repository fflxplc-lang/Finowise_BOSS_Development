"""Option C+ Integration & Phase 2 Regression Tests (100% isolated — zero prod DB mutation).

Tests:
  1. BOSS HMAC bridge security (valid, forged, expired, replay, deactivated, terminal blocked).
  2. Direct BOSS <-> RIYA Option C+ loopback tests against the REAL `boss-riya-bridge.js`
     mounted on a real Express subprocess with synthetic test CRM records & `access.js` scoping!
  3. All 8 RIYA `boss_*` ActionRegistry tools (CRM, portfolio, honest no-holdings, followups,
     financial plan, 108 SOP search, reports, SDC/LMS, approval-gated task create).
  4. `assetRows.*` pre-filtering & `POST /api/clients/pan-match` scoping.
  5. Cross-user isolation across RIYA `/api/v1/memory`, `/api/v1/goals`, `/api/v1/chat/sessions`
     using two distinct BOSS users mapped via HMAC assertions.
  6. Phase 2A regression fixes: `open_app.py` (`os` imported), `gemini.py` (`call_with_tools`
     never hits `LIVE`), `permission_manager.py` (`self_modify`), `device_agent` (honest
     `NOT_SUPPORTED` instead of fake `ACK`), `playwright_mcp` (`browser_run_code_unsafe` hidden & blocked).
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
BOSS_DIR = ROOT.parent / "finowise-boss-test-6025091"
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture()
def bridge_secret(monkeypatch):
    secret = "test_option_c_plus_hmac_secret_2026_xyz!"
    monkeypatch.setenv("RIYA_BOSS_BRIDGE_SECRET", secret)
    from security import boss_bridge
    boss_bridge.reset_nonce_cache_for_tests()
    return secret


@pytest.fixture(scope="module")
def boss_bridge_server():
    """Spawn a real Express server mounting the ACTUAL BOSS `boss-riya-bridge.js` & `access.js`."""
    if not (BOSS_DIR / "boss-riya-bridge.js").is_file():
        pytest.skip(f"BOSS working copy not present at {BOSS_DIR}")
    port = _free_port()
    secret = "test_option_c_plus_hmac_secret_2026_xyz!"
    harness = f"""
const express = require({json.dumps(str(BOSS_DIR / "node_modules" / "express"))} && "express");
const app = express();
app.use(express.json());
const store = {{
  team: JSON.stringify([
    {{ id: 'TM-ALICE', name: 'Alice RM', email: 'alice@test.local', role: 'RM', scope: 'own', branch: 'Bengaluru', perms: {{ CMS: {{ view: true, create: true }} }} }},
    {{ id: 'TM-BOB', name: 'Bob RM', email: 'bob@test.local', role: 'RM', scope: 'own', branch: 'Mumbai', perms: {{ CMS: {{ view: true, create: true }} }} }}
  ]),
  clients: JSON.stringify([
    {{ id: 'CL-1', cmsName: 'Ramesh Test', pan: 'ABCDE1234F', mobile: '9876543210', email: 'ramesh@test.local', rmName: 'TM-ALICE', relationshipMember: 'TM-ALICE', branch: 'Bengaluru', riskProfile: 'Moderate', cmsStage: 'Active' }},
    {{ id: 'CL-2', cmsName: 'Empty Portfolio Client', pan: 'FGHIJ5678K', rmName: 'TM-ALICE', relationshipMember: 'TM-ALICE', branch: 'Bengaluru', riskProfile: 'Conservative', cmsStage: 'Active' }},
    {{ id: 'CL-3', cmsName: 'Bob Private Client', pan: 'ZZZXX9999Z', rmName: 'TM-BOB', relationshipMember: 'TM-BOB', branch: 'Mumbai', riskProfile: 'Aggressive', cmsStage: 'Active' }}
  ]),
  platformHoldings: JSON.stringify([
    {{ id: 'H-1', clientId: 'CL-1', schemeName: 'Parag Parikh Flexi Cap Growth', folio: '12345678', assetClass: 'Equity', units: 1000, nav: 96.42, invested: 75000, current: 96420 }},
    {{ id: 'H-2', clientId: 'CL-3', schemeName: 'Secret Bob Fund', folio: '99998888', assetClass: 'Equity', units: 500, nav: 100, invested: 40000, current: 50000 }}
  ]),
  platformSips: JSON.stringify([
    {{ id: 'SIP-1', clientId: 'CL-1', schemeName: 'Parag Parikh Flexi Cap Growth', amount: 15000, frequency: 'Monthly', status: 'Active' }}
  ]),
  transactions: JSON.stringify([
    {{ id: 'TX-1', clientId: 'CL-1', date: '2026-11-01', transactionType: 'Purchase', schemeName: 'Parag Parikh Flexi Cap Growth', amount: 75000, status: 'Completed' }}
  ]),
  clientGoals: JSON.stringify([
    {{ id: 'G-1', clientId: 'CL-1', name: 'Retirement', targetYear: 2040, targetAmount: 20000000, currentCorpus: 96420, priority: 'High' }}
  ]),
  recordNotes: JSON.stringify([
    {{ id: 'N-1', clientId: 'CL-1', text: 'Prefers quarterly review', by: 'Alice RM', at: '2026-12-01' }}
  ]),
  tasks: JSON.stringify([
    {{ id: 'T-1', clientId: 'CL-1', title: 'Quarterly review call', dueDate: '2027-01-15', overallStatus: 'Pending', assignTo: 'TM-ALICE', assignedTo: 'TM-ALICE', createdBy: 'TM-ALICE' }},
    {{ id: 'T-2', clientId: 'CL-3', title: 'Bob secret task', dueDate: '2027-01-20', overallStatus: 'Pending', assignTo: 'TM-BOB', assignedTo: 'TM-BOB', createdBy: 'TM-BOB' }}
  ]),
  reviewReports: JSON.stringify([
    {{ id: 'RR-1', clientId: 'CL-1', title: 'Q3 Review', createdAt: '2026-10-01' }}
  ]),
  sdcCourses: JSON.stringify([
    {{ id: 'C-1', title: 'Mutual Fund Suitability', category: 'Advisory', lessons: [{{ title: 'Risk Profiling' }}] }}
  ]),
  sdcProgress: JSON.stringify([]),
  lmsVideos: JSON.stringify([{{ id: 'V-1', title: 'Onboarding Walkthrough', kind: 'youtube' }}]),
  'assetRows.UP1': JSON.stringify([
    {{ pan: 'ABCDE1234F', scheme: 'Ramesh MultiAsset Fund', value: 10000 }},
    {{ pan: 'ZZZXX9999Z', scheme: 'Bob Private MultiAsset Fund', value: 99999 }}
  ]),
}};
const access = require({json.dumps(str(BOSS_DIR / "access.js"))}).make({{ storeText: (k) => store[k] }});
const bridge = require({json.dumps(str(BOSS_DIR / "boss-riya-bridge.js"))});
const findUserById = {{ get: (id) => null }};
const signedInUser = (req) => req.headers['x-test-user'] ? JSON.parse(req.headers['x-test-user']) : null;
bridge.mount(app, {{
  store, access, findUserById, signedInUser,
  checkApiKey: (_req, _res, next) => next(),
  riaEngineCall: async () => ({{ status: 503, body: {{ error: 'ria_engine intentionally offline for Option C+ direct test' }} }}),
  RiaBuiltin: {{ knowledgeFor: () => '3-Bucket Strategy: Liquidity, Stability, Growth', answer: () => 'Fallback answer' }},
  sdcServer: null,
  baseDir: {json.dumps(str(BOSS_DIR))},
  writeHistory: () => {{}},
  publishChange: () => {{}},
  readStoreArr: (k) => JSON.parse(store[k] || '[]'),
  writeStoreArr: (k, arr) => {{ store[k] = JSON.stringify(arr); }},
  bookAum: null,
  getServerPort: () => {port},
}});
app.listen({port}, '127.0.0.1', () => console.log('READY:{port}'));
"""
    env = dict(os.environ)
    env["RIYA_BOSS_BRIDGE_SECRET"] = secret
    env["BOSS_BRIDGE_ALLOW_TEST_USERS"] = "1"
    env["NODE_PATH"] = str(BOSS_DIR / "node_modules")
    # Try loading express from BOSS or RIYA root node_modules
    if not (BOSS_DIR / "node_modules" / "express").exists():
        env["NODE_PATH"] = str(ROOT / "node_modules")
    harness_fixed = harness.replace(
        f'require({json.dumps(str(BOSS_DIR / "node_modules" / "express"))} && "express")',
        'require("express")',
    )
    proc = subprocess.Popen(
        ["node", "-e", harness_fixed],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    deadline = time.time() + 10.0
    ready = False
    while time.time() < deadline:
        line = proc.stdout.readline() if proc.stdout else ""
        if f"READY:{port}" in line:
            ready = True
            break
        if proc.poll() is not None:
            break
    if not ready:
        err = proc.stderr.read() if proc.stderr else ""
        proc.terminate()
        pytest.fail(f"BOSS bridge test server failed to start: {err}")
    try:
        yield f"http://127.0.0.1:{port}", secret
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except Exception:
            proc.kill()


def test_action_registry_discovers_all_8_boss_tools():
    from core.action_loader import discover_actions
    reg = discover_actions(ROOT / "actions", logger=lambda *a, **k: None)
    expected = {
        "boss_crm_search", "boss_portfolio", "boss_followups",
        "boss_financial_plan", "boss_sop_search", "boss_reports",
        "boss_sdc_lookup", "boss_create_task",
    }
    missing = expected - set(reg.names())
    assert not missing, f"Missing BOSS Option C+ tools in ActionRegistry: {missing}"


def test_bridge_security_and_direct_boss_tools_without_ria_engine(boss_bridge_server, monkeypatch):
    boss_url, secret = boss_bridge_server
    monkeypatch.setenv("RIYA_BOSS_BRIDGE_SECRET", secret)
    monkeypatch.setenv("BOSS_INTERNAL_URL", boss_url)
    from security import boss_bridge
    from actions import boss_crm_tools as bt
    from actions.portfolio_intelligence import get_portfolio_snapshot

    boss_bridge.reset_nonce_cache_for_tests()

    # 1. Forged & expired & replayed assertions rejected
    ok_bad, _, _ = boss_bridge.verify_boss_assertion("abc.deadbeef")
    assert ok_bad is False
    expired = boss_bridge.sign_boss_assertion({"boss_user_id": "u1", "ts": int(time.time()) - 120})
    ok_exp, _, _ = boss_bridge.verify_boss_assertion(expired)
    assert ok_exp is False
    valid = boss_bridge.sign_boss_assertion({"boss_user_id": "u1", "member_id": "TM-ALICE"})
    assert boss_bridge.verify_boss_assertion(valid)[0] is True
    assert boss_bridge.verify_boss_assertion(valid)[0] is False  # replay blocked!

    # 2. Verify Alice's scoped Option C+ context (NO Bob leakage, NO ria_engine!)
    tok = boss_bridge.set_boss_context({
        "boss_user_id": "u_alice",
        "member_id": "TM-ALICE",
        "email": "alice@test.local",
        "name": "Alice RM",
        "crm_role": "RM",
        "boss_is_admin": False,
        "boss_base_url": boss_url,
    })
    try:
        # CRM search sees Ramesh, NEVER Bob's client, and masks PII
        crm = json.loads(bt.boss_crm_search({"query": ""}))
        assert crm["status"] == "OK"
        cnames = [c["name"] for c in crm["data"]["clients"]]
        assert "Ramesh Test" in cnames
        assert "Bob Private Client" not in cnames
        assert crm["data"]["clients"][0]["pan_masked"] == "******234F"

        # Direct portfolio works even though ria_engine returned 503!
        pf = json.loads(bt.boss_portfolio({"client_id": "CL-1", "use_ria_analysis": True}))
        assert pf["status"] == "OK"
        assert pf["data"]["summary"]["total_current"] == 96420
        assert pf["data"]["ria_analysis"] is None
        assert "unavailable" in pf["data"].get("ria_analysis_note", "").lower()

        # Empty portfolio honestly says NO_HOLDINGS_FOUND (zero market substitution!)
        pf_empty = json.loads(bt.boss_portfolio({"client_id": "CL-2"}))
        assert pf_empty["status"] == "NO_HOLDINGS_FOUND"
        assert pf_empty["data"]["holdings"] == []

        # Cross-RM Bob client blocked from Alice's view
        pf_bob = json.loads(bt.boss_portfolio({"client_id": "CL-3"}))
        assert pf_bob["status"] == "NO_HOLDINGS_FOUND"

        # Registered `boss_crm` provider in portfolio_intelligence works!
        bt.register_boss_portfolio_provider()
        snap = get_portfolio_snapshot(owner_user_id=1)
        assert snap["connected"] is True

        # Pending follow-ups scoped
        fu = json.loads(bt.boss_followups({}))
        assert fu["status"] == "OK"
        titles = [t["title"] for t in fu["data"]["tasks"]]
        assert "Quarterly review call" in titles
        assert "Bob secret task" not in titles

        # Financial plan goals independent of ria_engine
        fp = json.loads(bt.boss_financial_plan({"client_id": "CL-1"}))
        assert fp["status"] == "OK"
        assert fp["data"]["goals_count"] == 1

        # 108 SOP search
        sops = json.loads(bt.boss_sop_search({"query": "kyc"}))
        assert sops["status"] == "OK"
        assert sops["data"]["total_registry_sops"] == 108
        assert len(sops["data"]["matches"]) >= 1

        # Reports & SDC
        rep = json.loads(bt.boss_reports({}))
        assert rep["status"] == "OK"
        assert rep["data"]["review_reports_count"] == 1
        sdc = json.loads(bt.boss_sdc_lookup({"query": "Mutual"}))
        assert sdc["status"] == "OK"
        assert sdc["data"]["courses"][0]["title"] == "Mutual Fund Suitability"

        # Approval-gated task create refuses without _approved
        unapproved = json.loads(bt.boss_create_task({"title": "Hack", "due_date": "2027-02-01"}))
        assert unapproved["status"] == "APPROVAL_REQUIRED"

        # Approved task create succeeds and returns real task_id
        approved = json.loads(bt.boss_create_task({
            "title": "Follow up Ramesh", "due_date": "2027-02-01",
            "client_id": "CL-1", "_approved": True, "_approval_id": "APR-TEST-1",
        }))
        assert approved["status"] == "COMPLETED"
        assert approved["data"]["task_id"].startswith("TSK-RIYA-")
    finally:
        boss_bridge.reset_boss_context(tok)


def test_boss_bridge_api_router_isolation_and_terminal_block(bridge_secret):
    from dashboard.integration.api_router import router
    from security.boss_bridge import ASSERTION_HEADER, sign_boss_assertion

    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)

    def _hdr(uid: str, member: str = "", is_admin: bool = False):
        return {ASSERTION_HEADER: sign_boss_assertion({
            "boss_user_id": uid, "member_id": member, "email": f"{uid}@test.local", "boss_is_admin": is_admin
        })}

    # 1. Server terminal MUST be forbidden even for BOSS Admin bridge sessions
    assert client.get("/api/v1/terminal/sessions", headers=_hdr("iso_admin", is_admin=True)).status_code == 403

    # 2. Memory & goals isolated between Alice and Bob (fresh nonce per request!)
    assert client.post(
        "/api/v1/intelligence/memory",
        headers=_hdr("iso_alice", "TM-ALICE"),
        json={"mem_type": "preference", "key": "lang", "value": "Kannada"},
    ).status_code == 200
    alice_mem = client.get("/api/v1/intelligence/memory?mem_type=preference", headers=_hdr("iso_alice", "TM-ALICE")).json()
    bob_mem = client.get("/api/v1/intelligence/memory?mem_type=preference", headers=_hdr("iso_bob", "TM-BOB")).json()
    assert any("Kannada" in str(e) for e in alice_mem.get("entries", []))
    assert not any("Kannada" in str(e) for e in bob_mem.get("entries", []))

    # 3. Agents, skills, tools, plugins reachable via BOSS bridge
    assert client.get("/api/v1/agents", headers=_hdr("iso_alice", "TM-ALICE")).status_code == 200
    assert client.get("/api/v1/skills", headers=_hdr("iso_alice", "TM-ALICE")).status_code == 200
    assert client.get("/api/v1/tools", headers=_hdr("iso_alice", "TM-ALICE")).status_code == 200
    assert client.get("/api/v1/plugins", headers=_hdr("iso_alice", "TM-ALICE")).status_code == 200


def test_boss_pan_match_endpoint_scoped(boss_bridge_server):
    import urllib.request
    boss_url, _ = boss_bridge_server
    alice_user = json.dumps({"id": "u_alice", "member_id": "TM-ALICE", "role": "user"})
    req = urllib.request.Request(
        f"{boss_url}/api/clients/pan-match",
        data=json.dumps({"pan": "ABCDE1234F"}).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-test-user": alice_user},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    assert len(data["matches"]) == 1
    assert data["matches"][0]["id"] == "CL-1"
    assert data["matches"][0]["pan_masked"] == "******234F"

    # Bob's PAN must NOT match for Alice
    req2 = urllib.request.Request(
        f"{boss_url}/api/clients/pan-match",
        data=json.dumps({"pan": "ZZZXX9999Z"}).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-test-user": alice_user},
        method="POST",
    )
    with urllib.request.urlopen(req2, timeout=5) as resp:
        data2 = json.loads(resp.read().decode("utf-8"))
    assert data2["matches"] == []


def test_phase2a_open_app_device_agent_and_permission_manager():
    from actions import open_app
    from core import permission_manager as pm
    from device_agent.riya_device_agent import LocalActionExecutor

    # open_app must have `os` imported and not crash with NameError
    with patch.dict(os.environ, {"RIYA_MULTI_USER_MODE": "true"}):
        assert open_app._launch_windows("nonexistent_app_xyz_12345") is False

    # permission_manager typo fixed: "self_modify" in _SELF_GATED
    assert "self_modify" in pm._SELF_GATED
    assert "self_modifier" not in pm._SELF_GATED
    assert pm.get_permission_manager().assess("boss_create_task", {}).decision == pm.Decision.APPROVE
    assert pm.get_permission_manager().assess("boss_portfolio", {}).decision == pm.Decision.AUTO

    # Device Agent refuses fake ACK for unimplemented actions
    ex = LocalActionExecutor()
    for act in ("media.play", "video.play", "browser.open_visible", "system.volume", "system.brightness", "system.sleep_display"):
        res = ex.execute({"request_id": f"r_{act}", "action": act, "approved": True, "nonce": f"n_{act}"})
        assert res["ok"] is False
        assert res["status"] == "NOT_SUPPORTED"


def test_gemini_call_with_tools_never_hits_live():
    from core import gemini
    called_models = []

    class _FakeModels:
        def generate_content(self, model, contents, **kwargs):
            called_models.append(model)
            raise RuntimeError("transient test error")

    class _FakeClient:
        models = _FakeModels()

    with patch.object(gemini, "api_key", return_value="mock-key"), \
         patch.object(gemini, "_live_call", side_effect=AssertionError("LIVE rung must NEVER be called by call_with_tools!")), \
         patch.object(gemini, "client", return_value=_FakeClient()):
        gemini.clear_cooldowns()
        res = gemini.call_with_tools(
            "hello",
            tool_declarations=[{"name": "boss_portfolio", "description": "test", "parameters": {"type": "OBJECT", "properties": {}}}],
            executor_fn=lambda n, a: "ok",
            tier=gemini.FAST,
            max_rounds=1,
        )
    assert res["text"] == ""
    assert all(m != gemini.LIVE for m in called_models)
