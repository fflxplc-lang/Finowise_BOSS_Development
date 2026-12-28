"""Step 7B tests: Verify sanitized Gemini authentication error propagation across all 7 remaining caller paths."""

from __future__ import annotations

import asyncio
import json
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from google.genai.errors import ClientError, ServerError
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import gemini

TEST_FAKE_KEY = "AIzaTEST_SECRET_VALUE_99999"


def _make_invalid_key_error() -> ClientError:
    return ClientError(
        400,
        {
            "error": {
                "code": 400,
                "status": "INVALID_ARGUMENT",
                "message": "API key not valid. Please pass a valid API key.",
                "details": [
                    {
                        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                        "reason": "API_KEY_INVALID",
                    }
                ],
            }
        },
    )


def _make_server_error() -> ServerError:
    return ServerError(500, {"error": {"code": 500, "message": "Internal server error"}})


def _mock_gemini_failure(monkeypatch, exc: Exception) -> MagicMock:
    """Force core.gemini.call() through a mocked client raising `exc` (no Live/network I/O)."""
    gemini._set_last_error("")
    monkeypatch.setattr(gemini, "api_key", lambda refresh=False: TEST_FAKE_KEY)
    monkeypatch.setattr(gemini, "_live_call", lambda *args, **kwargs: None)

    mock_models = MagicMock()
    mock_models.generate_content.side_effect = exc
    mock_client = SimpleNamespace(models=mock_models)
    monkeypatch.setattr(gemini, "client", lambda *a, **kw: mock_client)
    return mock_models


def _mock_gemini_text_response(monkeypatch, text: str) -> MagicMock:
    """Mock core.gemini.call() returning a single response object with `.text = text`."""
    gemini._set_last_error("")
    monkeypatch.setattr(gemini, "api_key", lambda refresh=False: TEST_FAKE_KEY)
    monkeypatch.setattr(gemini, "_live_call", lambda *args, **kwargs: None)

    mock_models = MagicMock()
    mock_models.generate_content.return_value = SimpleNamespace(text=text)
    mock_client = SimpleNamespace(models=mock_models)
    monkeypatch.setattr(gemini, "client", lambda *a, **kw: mock_client)
    return mock_models


def _assert_no_secret_leak(text: str, capsys_res) -> None:
    assert TEST_FAKE_KEY not in (text or "")
    assert TEST_FAKE_KEY not in (capsys_res.out or "")
    assert TEST_FAKE_KEY not in (capsys_res.err or "")


# ---------------------------------------------------------------------------
# 1. actions/dev_agent.py
# ---------------------------------------------------------------------------


def test_dev_agent_auth_failure_in_plan_project(monkeypatch, capsys):
    from actions import dev_agent

    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())
    spoken: list[str] = []

    res = dev_agent._build_project(
        description="Build a calculator",
        language="python",
        project_name="calc_test",
        timeout=5,
        speak=spoken.append,
    )
    assert res == gemini.AUTH_FAILURE_MESSAGE
    assert spoken == [gemini.AUTH_FAILURE_MESSAGE]
    _assert_no_secret_leak(res, capsys.readouterr())


def test_dev_agent_auth_failure_in_write_file(monkeypatch, tmp_path, capsys):
    from actions import dev_agent

    monkeypatch.setattr(dev_agent, "PROJECTS_DIR", tmp_path)
    monkeypatch.setattr(dev_agent, "_open_vscode", lambda *a, **kw: None)
    monkeypatch.setattr(
        dev_agent,
        "_plan_project",
        lambda desc, lang: {
            "project_name": "demo_proj",
            "files": [{"path": "main.py", "purpose": "entry", "imports": []}],
            "entry_point": "main.py",
            "run_command": "python main.py",
            "dependencies": [],
        },
    )
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())
    spoken: list[str] = []

    res = dev_agent._build_project(
        description="Build a demo app",
        language="python",
        project_name="demo_proj",
        timeout=5,
        speak=spoken.append,
    )
    assert res == gemini.AUTH_FAILURE_MESSAGE
    assert spoken == [gemini.AUTH_FAILURE_MESSAGE]
    assert not (tmp_path / "demo_proj" / "main.py").exists()
    _assert_no_secret_leak(res, capsys.readouterr())


def test_dev_agent_auth_failure_in_fix_files(monkeypatch, tmp_path, capsys):
    from actions import dev_agent

    monkeypatch.setattr(dev_agent, "PROJECTS_DIR", tmp_path)
    monkeypatch.setattr(dev_agent, "_open_vscode", lambda *a, **kw: None)
    monkeypatch.setattr(
        dev_agent,
        "_plan_project",
        lambda desc, lang: {
            "project_name": "fix_proj",
            "files": [{"path": "main.py", "purpose": "entry", "imports": []}],
            "entry_point": "main.py",
            "run_command": "python main.py",
            "dependencies": [],
        },
    )
    monkeypatch.setattr(dev_agent, "_write_file", lambda **kw: "print(broken)\n")
    monkeypatch.setattr(
        dev_agent,
        "_run_project",
        lambda *a, **kw: 'Traceback (most recent call last):\n  File "main.py", line 1\nNameError: name \'broken\' is not defined',
    )
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())
    spoken: list[str] = []

    res = dev_agent._build_project(
        description="Build a buggy app",
        language="python",
        project_name="fix_proj",
        timeout=5,
        speak=spoken.append,
    )
    assert res == gemini.AUTH_FAILURE_MESSAGE
    assert spoken == [gemini.AUTH_FAILURE_MESSAGE]
    _assert_no_secret_leak(res, capsys.readouterr())


def test_dev_agent_non_auth_failure_preserves_existing_message(monkeypatch):
    from actions import dev_agent

    _mock_gemini_failure(monkeypatch, _make_server_error())
    res = dev_agent._build_project(
        description="Build a calculator",
        language="python",
        project_name="calc_test",
        timeout=5,
    )
    assert res.startswith("Planning failed:")
    assert "every Gemini model on the ladder failed" in res


# ---------------------------------------------------------------------------
# 2. actions/file_processor.py
# ---------------------------------------------------------------------------


def test_file_processor_auth_failure_image(monkeypatch, tmp_path, capsys):
    from actions import file_processor

    img_path = tmp_path / "sample.png"
    Image.new("RGB", (20, 20), color="red").save(img_path)
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())

    res = file_processor.file_processor({"file_path": str(img_path), "action": "describe"})
    assert gemini.AUTH_FAILURE_MESSAGE in res
    assert "every Gemini model on the ladder failed" not in res
    _assert_no_secret_leak(res, capsys.readouterr())


def test_file_processor_auth_failure_text(monkeypatch, tmp_path, capsys):
    from actions import file_processor

    txt_path = tmp_path / "notes.txt"
    txt_path.write_text("Some sample notes for summarization.", encoding="utf-8")
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())

    res = file_processor.file_processor({"file_path": str(txt_path), "action": "summarize"})
    assert gemini.AUTH_FAILURE_MESSAGE in res
    assert "every Gemini model on the ladder failed" not in res
    _assert_no_secret_leak(res, capsys.readouterr())


def test_file_processor_auth_failure_unknown_type(monkeypatch, tmp_path, capsys):
    from actions import file_processor

    unk_path = tmp_path / "custom.xyzfile"
    unk_path.write_text("custom structured bytes", encoding="utf-8")
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())

    res = file_processor.file_processor({"file_path": str(unk_path), "action": "inspect"})
    assert gemini.AUTH_FAILURE_MESSAGE in res
    assert "every Gemini model on the ladder failed" not in res
    _assert_no_secret_leak(res, capsys.readouterr())


def test_file_processor_local_resize_works_without_gemini(monkeypatch, tmp_path):
    from actions import file_processor

    img_path = tmp_path / "photo.png"
    Image.new("RGB", (40, 40), color="blue").save(img_path)
    monkeypatch.setattr(
        gemini,
        "call",
        MagicMock(side_effect=AssertionError("Local resize should not call Gemini")),
    )

    res = file_processor.file_processor(
        {"file_path": str(img_path), "action": "resize", "width": 10, "height": 10}
    )
    assert "Resized from 40x40 to 10x10" in res
    assert (tmp_path / "photo_resized_10x10.png").exists()


def test_file_processor_non_auth_failure_keeps_ladder_message(monkeypatch, tmp_path):
    from actions import file_processor

    txt_path = tmp_path / "notes.txt"
    txt_path.write_text("Some sample notes for summarization.", encoding="utf-8")
    _mock_gemini_failure(monkeypatch, _make_server_error())

    res = file_processor.file_processor({"file_path": str(txt_path), "action": "summarize"})
    assert "every Gemini model on the ladder failed" in res
    assert gemini.AUTH_FAILURE_MESSAGE not in res


# ---------------------------------------------------------------------------
# 3. actions/flight_finder.py
# ---------------------------------------------------------------------------


def test_flight_finder_auth_failure_not_masked_as_no_flights(monkeypatch, capsys):
    from actions import flight_finder

    monkeypatch.setattr(
        flight_finder,
        "_search_flights_browser",
        lambda *a, **kw: ("Flight AA 100 $400 nonstop", "https://flights.example"),
    )
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())

    res = flight_finder.flight_finder(
        {"origin": "DEL", "destination": "BOM", "date": "2026-12-25"}
    )
    assert gemini.AUTH_FAILURE_MESSAGE in res
    assert "couldn't find any flights" not in res.lower()
    _assert_no_secret_leak(res, capsys.readouterr())


def test_flight_finder_genuine_empty_result_retains_spoken_fallback(monkeypatch):
    from actions import flight_finder

    monkeypatch.setattr(
        flight_finder,
        "_search_flights_browser",
        lambda *a, **kw: ("No flights available on this route", "https://flights.example"),
    )
    _mock_gemini_text_response(monkeypatch, "[]")

    res = flight_finder.flight_finder(
        {"origin": "DEL", "destination": "BOM", "date": "2026-12-25"}
    )
    assert "I couldn't find any flights from DEL to BOM on 2026-12-25" in res
    assert gemini.AUTH_FAILURE_MESSAGE not in res


def test_flight_finder_non_auth_failure_retains_fallback(monkeypatch):
    from actions import flight_finder

    monkeypatch.setattr(
        flight_finder,
        "_search_flights_browser",
        lambda *a, **kw: ("Flight AA 100 $400 nonstop", "https://flights.example"),
    )
    _mock_gemini_failure(monkeypatch, _make_server_error())

    res = flight_finder.flight_finder(
        {"origin": "DEL", "destination": "BOM", "date": "2026-12-25"}
    )
    assert "I couldn't find any flights from DEL to BOM on 2026-12-25" in res
    assert gemini.AUTH_FAILURE_MESSAGE not in res


# ---------------------------------------------------------------------------
# 4. actions/youtube_video.py
# ---------------------------------------------------------------------------


def test_youtube_video_auth_failure_save_true_writes_no_file(monkeypatch, tmp_path, capsys):
    from actions import youtube_video

    monkeypatch.setattr(youtube_video, "_TRANSCRIPT_OK", True)
    monkeypatch.setattr(youtube_video, "_get_transcript", lambda vid: "Transcript text here.")
    save_mock = MagicMock()
    monkeypatch.setattr(youtube_video, "_save_summary", save_mock)
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())

    res = youtube_video._handle_summarize(
        {"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "save": True},
        player=None,
        speak=None,
    )
    assert gemini.AUTH_FAILURE_MESSAGE in res
    assert "Summary complete" not in res
    save_mock.assert_not_called()
    _assert_no_secret_leak(res, capsys.readouterr())


def test_youtube_video_auth_failure_save_false(monkeypatch, capsys):
    from actions import youtube_video

    monkeypatch.setattr(youtube_video, "_TRANSCRIPT_OK", True)
    monkeypatch.setattr(youtube_video, "_get_transcript", lambda vid: "Transcript text here.")
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())

    res = youtube_video._handle_summarize(
        {"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "save": False},
        player=None,
        speak=None,
    )
    assert gemini.AUTH_FAILURE_MESSAGE in res
    _assert_no_secret_leak(res, capsys.readouterr())


def test_youtube_video_successful_summary_saves(monkeypatch, tmp_path):
    from actions import youtube_video

    monkeypatch.setattr(youtube_video, "_TRANSCRIPT_OK", True)
    monkeypatch.setattr(youtube_video, "_get_transcript", lambda vid: "Transcript text here.")
    _mock_gemini_text_response(monkeypatch, "Overview: Concise summary.")
    saved_file = tmp_path / "youtube_summary.txt"

    def _fake_save(content: str, url: str) -> str:
        saved_file.write_text(content, encoding="utf-8")
        return str(saved_file)

    monkeypatch.setattr(youtube_video, "_save_summary", _fake_save)

    res = youtube_video._handle_summarize(
        {"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "save": True},
        player=None,
        speak=None,
    )
    assert "Summary complete and saved to Desktop:" in res
    assert saved_file.read_text(encoding="utf-8") == "Overview: Concise summary."


def test_youtube_video_non_auth_failure_retains_reachability_message(monkeypatch):
    from actions import youtube_video

    monkeypatch.setattr(youtube_video, "_TRANSCRIPT_OK", True)
    monkeypatch.setattr(youtube_video, "_get_transcript", lambda vid: "Transcript text here.")
    _mock_gemini_failure(monkeypatch, _make_server_error())

    res = youtube_video._handle_summarize(
        {"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "save": False},
        player=None,
        speak=None,
    )
    assert res == "I couldn't reach Gemini to summarise that transcript, Boss."


# ---------------------------------------------------------------------------
# 5. actions/computer_control.py
# ---------------------------------------------------------------------------


def _mock_screen_capture(monkeypatch):
    from actions import computer_control

    fake_pyauto = SimpleNamespace(
        size=lambda: (1920, 1080),
        screenshot=lambda: Image.new("RGB", (10, 10), color="white"),
    )
    monkeypatch.setattr(computer_control, "pyautogui", fake_pyauto, raising=False)
    monkeypatch.setattr(computer_control, "_require_pyautogui", lambda: None)
    monkeypatch.setattr(computer_control, "_capture_desktop_state", lambda window_title=None: {})


def test_computer_control_screen_find_auth_failure_uses_shared_resolver(monkeypatch, capsys):
    from actions import computer_control

    _mock_screen_capture(monkeypatch)
    # Simulate legacy config file lacking a key while shared gemini.api_key() resolves env/key
    monkeypatch.setattr(computer_control, "_get_api_key", lambda: "")
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())

    res = computer_control.computer_control({"action": "screen_find", "description": "Submit button"})
    assert res == gemini.AUTH_FAILURE_MESSAGE
    assert res != "NOT_FOUND"
    _assert_no_secret_leak(res, capsys.readouterr())


def test_computer_control_vision_click_fallback_auth_failure(monkeypatch, capsys):
    from actions import computer_control

    _mock_screen_capture(monkeypatch)
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())

    res = computer_control._verified_vision_click_fallback("Save button")
    assert res == gemini.AUTH_FAILURE_MESSAGE
    assert "Element not found on screen" not in res
    _assert_no_secret_leak(res, capsys.readouterr())


def test_computer_control_genuine_not_found_preserved(monkeypatch):
    from actions import computer_control

    _mock_screen_capture(monkeypatch)
    _mock_gemini_text_response(monkeypatch, "NOT_FOUND")

    find_res = computer_control.computer_control({"action": "screen_find", "description": "Ghost button"})
    assert find_res == "NOT_FOUND"

    click_res = computer_control._verified_vision_click_fallback("Ghost button")
    assert "Element not found on screen via UIA or vision fallback" in click_res


def test_computer_control_non_auth_vision_failure_returns_not_found(monkeypatch):
    from actions import computer_control

    _mock_screen_capture(monkeypatch)
    _mock_gemini_failure(monkeypatch, _make_server_error())

    res = computer_control.computer_control({"action": "screen_find", "description": "Submit button"})
    assert res == "NOT_FOUND"


def test_computer_control_local_input_unaffected(monkeypatch):
    from actions import computer_control

    pressed: list[str] = []
    fake_pyauto = SimpleNamespace(press=lambda k: pressed.append(k))
    monkeypatch.setattr(computer_control, "pyautogui", fake_pyauto, raising=False)
    monkeypatch.setattr(computer_control, "_require_pyautogui", lambda: None)

    res = computer_control.computer_control({"action": "press", "key": "enter"})
    assert pressed == ["enter"]
    assert "Pressed: enter" in res


# ---------------------------------------------------------------------------
# 6. actions/crm_browser_agent.py
# ---------------------------------------------------------------------------


def _mock_crm_session(monkeypatch, snapshot: dict):
    from actions import crm_browser_agent

    fake_sess = MagicMock()
    fake_sess.browser_name = "chrome"
    fake_sess.connection_mode = "attached"
    fake_sess.run.return_value = snapshot.get("url", "https://crm.example.com/home")
    fake_sess.get_url.return_value = snapshot.get("url", "https://crm.example.com/home")
    fake_sess.format_snapshot_report.return_value = "LIVE SNAPSHOT REPORT"
    monkeypatch.setattr(crm_browser_agent, "get_shared_session", lambda **kw: fake_sess)
    monkeypatch.setattr(crm_browser_agent, "get_page_snapshot", lambda **kw: snapshot)
    return fake_sess


def test_crm_browser_agent_auth_failure_surfaces_notice(monkeypatch, capsys):
    from actions import crm_browser_agent

    snapshot = {
        "url": "https://crm.example.com/dashboard",
        "title": "CRM Home",
        "elements": [{"index": 1, "role": "button", "text": "Pipeline", "enabled": True}],
    }
    _mock_crm_session(monkeypatch, snapshot)
    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())

    res = crm_browser_agent.crm_browser_agent(
        {"goal": "Analyze pipeline metrics and pick the highest conversion tab"}
    )
    assert "[Gemini Auth Notice]" in res
    assert gemini.AUTH_FAILURE_MESSAGE in res
    assert "CRM Page Ready & Explored" in res
    _assert_no_secret_leak(res, capsys.readouterr())


def test_crm_browser_agent_heuristic_explore_skips_gemini(monkeypatch):
    from actions import crm_browser_agent

    snapshot = {
        "url": "https://crm.example.com/dashboard",
        "title": "CRM Home",
        "elements": [{"index": 1, "role": "button", "text": "Leads", "enabled": True}],
    }
    _mock_crm_session(monkeypatch, snapshot)
    monkeypatch.setattr(
        gemini,
        "as_json",
        MagicMock(side_effect=AssertionError("Exploration goal must not invoke Gemini")),
    )

    res = crm_browser_agent.crm_browser_agent({"goal": "Explore this CRM page"})
    assert "CRM Page Ready & Explored" in res
    assert "[Gemini Auth Notice]" not in res


def test_crm_browser_agent_non_auth_planner_failure_preserves_plain_exploration(monkeypatch):
    from actions import crm_browser_agent

    snapshot = {
        "url": "https://crm.example.com/dashboard",
        "title": "CRM Home",
        "elements": [{"index": 1, "role": "button", "text": "Pipeline", "enabled": True}],
    }
    _mock_crm_session(monkeypatch, snapshot)
    _mock_gemini_failure(monkeypatch, _make_server_error())

    res = crm_browser_agent.crm_browser_agent(
        {"goal": "Analyze pipeline metrics and pick the highest conversion tab"}
    )
    assert "CRM Page Ready & Explored" in res
    assert "[Gemini Auth Notice]" not in res
    assert gemini.AUTH_FAILURE_MESSAGE not in res


def test_crm_browser_agent_successful_llm_planning_returns_steps(monkeypatch):
    from actions import crm_browser_agent

    snapshot = {
        "url": "https://crm.example.com/dashboard",
        "title": "CRM Home",
        "elements": [{"index": 2, "role": "button", "text": "Reports", "enabled": True}],
    }
    expected = [{"action": "click", "element_index": 2, "description": "Reports"}]
    gemini._set_last_error("")
    monkeypatch.setattr(gemini, "as_json", lambda *a, **kw: expected)

    steps = crm_browser_agent._plan_steps_from_goal_and_snapshot(
        goal="Inspect conversion charts",
        snap=snapshot,
        use_llm=True,
    )
    assert steps == expected


# ---------------------------------------------------------------------------
# 7. main.py — asyncio.to_thread ContextVar boundary
# ---------------------------------------------------------------------------


def _run_on_thread_loop(callable_with_loop):
    loop = asyncio.new_event_loop()
    ready = threading.Event()

    def _runner():
        asyncio.set_event_loop(loop)
        ready.set()
        loop.run_forever()

    t = threading.Thread(target=_runner, daemon=True)
    t.start()
    ready.wait(timeout=2.0)
    try:
        return callable_with_loop(loop)
    finally:
        loop.call_soon_threadsafe(loop.stop)
        t.join(timeout=2.0)
        loop.close()


def test_main_disconnected_rest_fallback_crosses_thread_contextvar(monkeypatch, capsys):
    import main

    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())

    async def _call():
        return await asyncio.to_thread(main.JarvisLive._disconnected_rest_fallback, "hello")

    reply, err = asyncio.run(_call())
    assert reply == ""
    assert err == gemini.AUTH_FAILURE_MESSAGE
    _assert_no_secret_leak(err, capsys.readouterr())


def test_main_on_text_command_auth_failure_surfaces_without_reconnect(monkeypatch, capsys):
    import main

    _mock_gemini_failure(monkeypatch, _make_invalid_key_error())
    monkeypatch.setattr(main, "_load_system_prompt", lambda: "SYSTEM")

    done = threading.Event()
    ui_logs: list[str] = []
    states: list[str] = []
    spoken: list[str] = []
    reconnect_calls: list[tuple] = []

    live = main.JarvisLive.__new__(main.JarvisLive)
    live.session = None
    live._asst_name = "Riya"
    live.ui = SimpleNamespace(
        write_log=ui_logs.append,
        set_state=lambda s: (states.append(s), done.set() if s == "LISTENING" else None),
        muted=False,
    )
    live.speak = spoken.append
    live.request_reconnect = lambda **kw: reconnect_calls.append((kw,))

    def _drive(loop):
        live._loop = loop
        live._on_text_command("what is the time")
        assert done.wait(timeout=5.0), "Timed out waiting for _on_text_command auth handling"

    _run_on_thread_loop(_drive)

    assert f"ERR: {gemini.AUTH_FAILURE_MESSAGE}" in ui_logs
    assert spoken == [gemini.AUTH_FAILURE_MESSAGE]
    assert reconnect_calls == []
    _assert_no_secret_leak("\n".join(ui_logs + spoken), capsys.readouterr())


def test_main_on_text_command_empty_non_auth_response_retains_reconnect(monkeypatch):
    import main

    _mock_gemini_text_response(monkeypatch, "")
    monkeypatch.setattr(main, "_load_system_prompt", lambda: "SYSTEM")

    done = threading.Event()
    ui_logs: list[str] = []
    spoken: list[str] = []
    reconnect_calls: list[dict] = []

    live = main.JarvisLive.__new__(main.JarvisLive)
    live.session = None
    live._asst_name = "Riya"
    live.ui = SimpleNamespace(
        write_log=ui_logs.append,
        set_state=lambda s: None,
        muted=False,
    )
    live.speak = spoken.append
    live.request_reconnect = lambda **kw: (reconnect_calls.append(kw), done.set())

    def _drive(loop):
        live._loop = loop
        live._on_text_command("say something")
        assert done.wait(timeout=5.0), "Timed out waiting for _on_text_command reconnect fallback"

    _run_on_thread_loop(_drive)

    assert len(reconnect_calls) == 1
    assert not any(gemini.AUTH_FAILURE_MESSAGE in msg for msg in ui_logs + spoken)
