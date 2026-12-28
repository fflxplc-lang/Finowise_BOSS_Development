"""
Local & Company OpenAI-Compatible LLM client for RIYA (Single Door Provider).

Supports two self-hosted/company backends alongside the default Google Gemini
primary gateway:

  - "ollama" (native /api/chat endpoint, default port 11434)
  - "openai" (any OpenAI-compatible server: vLLM, LM Studio, Ollama /v1,
              LocalAI, Jan, llama.cpp server, or enterprise gateway)

Key Phase 2 guarantees:
  - Normalized base URLs (never produces /v1/v1 duplicate paths).
  - Optional Bearer authentication from env or config/api_keys.json (never logged).
  - Explicit per-provider max_tokens and timeout_s (no hardcoded 150-token cap).
  - Full OpenAI-compat branch in call_llm_text() and multi-turn call_with_tools().
  - Honest tool-loop completion tracking (`tool_loop_complete` is True only
    when tool calls executed, returned results, AND the model finished reasoning).
  - Primary provider defaults to "gemini" via RIYA_PRIMARY_PROVIDER env var for
    instant zero-code rollback.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable, Generator

import requests

# Matches a sentence boundary: [.!?] followed by whitespace, or a blank line.
# Avoids splitting on decimals (3.5) because those have no space after the dot.
_SENT_END = re.compile(r'(?<=[.!?])\s+|(?<=\n)\s*\n')


def get_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).resolve().parent.parent


BASE_DIR = get_base_dir()
CONFIG_PATH = BASE_DIR / "config" / "api_keys.json"

_DEFAULTS = {
    "llm_url": "http://localhost:11434",
    "llm_model": "llama3.2",
    "llm_provider": "ollama",
    "openai_max_tokens": 1024,
    "openai_timeout_s": 30,
    "ollama_max_tokens": 512,
    "ollama_timeout_s": 120,
}

_OPENAI_ALIASES = frozenset({"openai", "openai-compat", "company", "vllm", "lmstudio", "localai", "jan", "llamacpp"})


def _load_config() -> dict:
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}


def normalize_openai_base_url(raw_url: str) -> str:
    """Return origin/path root WITHOUT trailing slashes or trailing `/v1` segments.

    Prevents `/v1/v1/chat/completions` and `/v1/v1/models` regardless of whether
    the admin enters `http://host:8000`, `http://host:8000/v1`, `.../v1/`, or `.../v1/v1`.
    """
    u = str(raw_url or "").strip().rstrip("/")
    while u.lower().endswith("/v1"):
        u = u[:-3].rstrip("/")
    return u


def _openai_endpoint(path: str, base_url: str | None = None) -> str:
    raw = base_url if base_url is not None else get_llm_settings()[0]
    root = normalize_openai_base_url(raw)
    suffix = path if path.startswith("/") else f"/{path}"
    if not suffix.lower().startswith("/v1/"):
        suffix = f"/v1{suffix}"
    return f"{root}{suffix}"


def get_primary_provider() -> str:
    """Return active primary provider for Single Door routing.

    Defaults to ``"gemini"`` so existing RIYA behavior never changes unless
    explicitly switched via ``RIYA_PRIMARY_PROVIDER`` (instant rollback switch).
    """
    raw = os.environ.get("RIYA_PRIMARY_PROVIDER", "").strip().lower()
    if not raw:
        raw = str(_load_config().get("primary_provider") or "gemini").strip().lower()
    if raw in _OPENAI_ALIASES:
        return "openai"
    if raw == "ollama":
        return "ollama"
    return "gemini"


def get_llm_provider() -> str:
    """Returns 'ollama' or 'openai' (covers vLLM, LM Studio, LocalAI, Jan, enterprise gateways)."""
    raw = os.environ.get("RIYA_COMPANY_MODEL_PROVIDER", "").strip().lower()
    if not raw:
        raw = str(_load_config().get("llm_provider", "ollama")).strip().lower()
    return "openai" if raw in _OPENAI_ALIASES else "ollama"


def get_llm_settings() -> tuple[str, str]:
    """Returns (base_url, model_name). Env vars override config/api_keys.json."""
    cfg = _load_config()
    url = (
        os.environ.get("RIYA_COMPANY_MODEL_URL", "").strip()
        or str(cfg.get("llm_url", _DEFAULTS["llm_url"]))
    ).rstrip("/")
    model = (
        os.environ.get("RIYA_COMPANY_MODEL_NAME", "").strip()
        or str(cfg.get("llm_model", _DEFAULTS["llm_model"]))
    ).strip()
    return url, model


def get_llm_api_key() -> str:
    """Return optional Bearer API key for OpenAI-compatible/company server (never logged)."""
    for env_name in ("RIYA_COMPANY_MODEL_API_KEY", "OPENAI_COMPAT_API_KEY"):
        val = os.environ.get(env_name, "").strip()
        if val:
            return val
    cfg = _load_config()
    for key_name in ("llm_api_key", "company_model_api_key"):
        val = str(cfg.get(key_name) or "").strip()
        if val:
            return val
    return ""


def get_llm_headers(extra: dict[str, str] | None = None) -> dict[str, str]:
    """Build request headers including optional Authorization Bearer token."""
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    api_key = get_llm_api_key()
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    if extra:
        headers.update(extra)
    return headers


def get_llm_limits(provider: str | None = None) -> tuple[int, int]:
    """Return (max_tokens, timeout_s) for the selected provider."""
    prov = (provider or get_llm_provider()).lower()
    cfg = _load_config()
    if prov == "openai":
        def_tok = int(cfg.get("llm_max_tokens") or _DEFAULTS["openai_max_tokens"])
        def_to = int(cfg.get("llm_timeout_s") or _DEFAULTS["openai_timeout_s"])
    else:
        def_tok = int(cfg.get("llm_max_tokens") or _DEFAULTS["ollama_max_tokens"])
        def_to = int(cfg.get("llm_timeout_s") or _DEFAULTS["ollama_timeout_s"])
    env_tok = os.environ.get("RIYA_COMPANY_MODEL_MAX_TOKENS", "").strip()
    env_to = os.environ.get("RIYA_COMPANY_MODEL_TIMEOUT_S", "").strip()
    try:
        max_tokens = int(env_tok) if env_tok else def_tok
    except ValueError:
        max_tokens = def_tok
    try:
        timeout_s = int(env_to) if env_to else def_to
    except ValueError:
        timeout_s = def_to
    return max(64, min(max_tokens, 8192)), max(5, min(timeout_s, 180))


def supports_tool_calling() -> bool:
    """Fail-closed check: only True when tool support is explicitly enabled/verified."""
    env_val = os.environ.get("RIYA_COMPANY_MODEL_SUPPORTS_TOOLS", "").strip().lower()
    if env_val in ("1", "true", "yes"):
        return True
    if env_val in ("0", "false", "no"):
        return False
    cfg = _load_config()
    return bool(cfg.get("llm_supports_tools", False))


def _lower_schema_types(obj: Any) -> Any:
    """Recursively convert Gemini uppercase JSON Schema types (OBJECT, STRING...) to OpenAI lowercase."""
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k == "type" and isinstance(v, str):
                out[k] = v.lower()
            else:
                out[k] = _lower_schema_types(v)
        return out
    if isinstance(obj, list):
        return [_lower_schema_types(x) for x in obj]
    return obj


def convert_tool_declarations_to_openai(tool_declarations: list[dict] | None) -> list[dict]:
    """Convert RIYA/Gemini FunctionDeclaration dicts into OpenAI `tools` payload format."""
    out: list[dict] = []
    for d in tool_declarations or []:
        if not isinstance(d, dict) or not d.get("name"):
            continue
        params = _lower_schema_types(d.get("parameters") or {"type": "object", "properties": {}})
        if not isinstance(params, dict):
            params = {"type": "object", "properties": {}}
        out.append({
            "type": "function",
            "function": {
                "name": str(d["name"]),
                "description": str(d.get("description") or "")[:900],
                "parameters": params,
            },
        })
    return out


def probe_openai_capabilities(timeout: int = 5) -> dict[str, Any]:
    """Probe /v1/models with normalized URL & Bearer auth (never claims tool support without config)."""
    url, model = get_llm_settings()
    endpoint = _openai_endpoint("/v1/models", url)
    try:
        resp = requests.get(endpoint, headers=get_llm_headers(), timeout=timeout)
        if resp.status_code != 200:
            return {
                "ok": False,
                "endpoint": endpoint,
                "status_code": resp.status_code,
                "models": [],
                "model_present": False,
                "supports_tools": False,
                "error": f"HTTP {resp.status_code}",
            }
        data = resp.json() if resp.content else {}
        models = [m.get("id") for m in (data.get("data") or []) if isinstance(m, dict) and m.get("id")]
        return {
            "ok": True,
            "endpoint": endpoint,
            "status_code": 200,
            "models": models,
            "model_present": (not models) or (model in models),
            "supports_tools": supports_tool_calling(),
            "error": None,
        }
    except Exception as exc:
        return {
            "ok": False,
            "endpoint": endpoint,
            "status_code": None,
            "models": [],
            "model_present": False,
            "supports_tools": False,
            "error": f"{type(exc).__name__}: {exc}",
        }


def ensure_ollama_running(timeout: int = 15) -> bool:
    """
    For Ollama: ping /api/tags; auto-launch 'ollama serve' if not running.
    For OpenAI-compatible providers: ping normalized /v1/models with Bearer auth.
    """
    url, _ = get_llm_settings()
    provider = get_llm_provider()

    if provider == "openai":
        health = _openai_endpoint("/v1/models", url)
        try:
            ok = requests.get(health, headers=get_llm_headers(), timeout=5).status_code == 200
            if ok:
                print(f"[LLM] OpenAI-compatible server reachable at {health}")
            else:
                print(f"[LLM] Server at {health} returned non-200. Is it running?")
            return ok
        except Exception:
            print(
                f"[LLM] Cannot reach OpenAI-compatible server at {health}.\n"
                "      Make sure vLLM / LM Studio / LocalAI / Ollama is running."
            )
            return False

    health = f"{url}/api/tags"

    def _is_up() -> bool:
        try:
            return requests.get(health, timeout=3).status_code == 200
        except Exception:
            return False

    if _is_up():
        return True

    print("[LLM] Ollama not running — launching 'ollama serve'…")
    try:
        kwargs: dict = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
        if sys.platform == "win32":
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        subprocess.Popen(["ollama", "serve"], **kwargs)
    except FileNotFoundError:
        print("[LLM] 'ollama' command not found. Install Ollama from https://ollama.com")
        return False
    except Exception as e:
        print(f"[LLM] Could not launch Ollama: {e}")
        return False

    deadline = time.time() + timeout
    while time.time() < deadline:
        time.sleep(1.0)
        if _is_up():
            print("[LLM] Ollama started successfully.")
            return True

    print("[LLM] Ollama did not respond within the timeout.")
    return False


def warmup_model(system_prompt: str | None = None) -> bool:
    """Pre-load the model (and prime Ollama's KV prefix cache where supported)."""
    url, model = get_llm_settings()
    provider = get_llm_provider()
    print(f"[LLM] Warming up '{model}' ({provider})…")

    messages: list[dict] = []
    if system_prompt:
        messages.append({"role": "system", "content": system_prompt})
    messages.append({"role": "user", "content": "hi"})

    if provider == "openai":
        endpoint = _openai_endpoint("/v1/chat/completions", url)
        payload = {"model": model, "messages": messages, "stream": False, "max_tokens": 1}
        try:
            resp = requests.post(endpoint, headers=get_llm_headers(), json=payload, timeout=180)
            resp.raise_for_status()
            print(f"[LLM] '{model}' ready (OpenAI-compatible server).")
            return True
        except Exception as e:
            print(f"[LLM] Warmup failed (non-fatal): {e}")
            return False

    payload = {
        "model": model,
        "messages": messages,
        "stream": False,
        "keep_alive": -1,
        "options": {"num_predict": 1, "num_gpu": 99},
    }
    try:
        resp = requests.post(f"{url}/api/chat", json=payload, timeout=180)
        resp.raise_for_status()
        print(f"[LLM] '{model}' loaded and KV cache primed.")
        return True
    except Exception as e:
        print(f"[LLM] Warmup failed (non-fatal): {e}")
        return False


def check_model_available(log: Callable | None = None) -> bool:
    """Check whether the configured model is pulled in Ollama (or listed on OpenAI-compat)."""
    if get_llm_provider() != "ollama":
        return probe_openai_capabilities().get("model_present", False)

    url, model = get_llm_settings()
    try:
        resp = requests.get(f"{url}/api/tags", timeout=5)
        resp.raise_for_status()
        pulled = [m.get("name", "") for m in resp.json().get("models", [])]
        model_base = model.split(":")[0]
        found = any(
            m == model or m == model_base or m.startswith(model_base + ":")
            for m in pulled
        )
        if not found:
            available = ", ".join(pulled) if pulled else "none"
            warn = (
                f"WRN: Model '{model}' is not pulled in Ollama.\n"
                f"     Available: {available}\n"
                f"     Fix: ollama pull {model}"
            )
            print(warn)
            if log:
                log(f"WRN: '{model}' not found — run: ollama pull {model}")
        return found
    except Exception:
        return True


def _parse_openai_tool_calls(raw_tc: list[dict]) -> tuple[list[dict], list[str]]:
    """Normalize OpenAI tool_calls to RIYA format, recording malformed JSON safely."""
    tc_list: list[dict] = []
    errors: list[str] = []
    for t in raw_tc or []:
        fn = t.get("function") or {}
        name = str(fn.get("name") or "").strip()
        if not name:
            errors.append("tool_call missing function name")
            continue
        raw_args = fn.get("arguments")
        if isinstance(raw_args, str):
            try:
                parsed_args = json.loads(raw_args) if raw_args.strip() else {}
                if not isinstance(parsed_args, dict):
                    errors.append(f"tool '{name}' arguments decoded to non-object")
                    parsed_args = {}
            except json.JSONDecodeError as exc:
                errors.append(f"tool '{name}' malformed JSON arguments: {exc}")
                continue
        elif isinstance(raw_args, dict):
            parsed_args = raw_args
        else:
            parsed_args = {}
        tc_list.append({
            "id": str(t.get("id") or f"call_{len(tc_list) + 1}"),
            "function": {"name": name, "arguments": parsed_args},
        })
    return tc_list, errors


def call_llm(
    messages: list,
    tools: list | None = None,
    timeout: int | None = None,
    max_tokens: int | None = None,
) -> dict:
    """Non-streaming chat request. Routes to Ollama or OpenAI-compatible backend."""
    url, model = get_llm_settings()
    provider = get_llm_provider()
    def_max_tokens, def_timeout = get_llm_limits(provider)
    eff_max_tokens = int(max_tokens) if max_tokens is not None else def_max_tokens
    eff_timeout = int(timeout) if timeout is not None else def_timeout

    if provider == "openai":
        endpoint = _openai_endpoint("/v1/chat/completions", url)
        payload: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "stream": False,
            "max_tokens": eff_max_tokens,
        }
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"
        try:
            resp = requests.post(endpoint, headers=get_llm_headers(), json=payload, timeout=eff_timeout)
            resp.raise_for_status()
            data = resp.json()
            choice = (data.get("choices") or [{}])[0]
            msg = choice.get("message") or {}
            tc_list, tc_errors = _parse_openai_tool_calls(msg.get("tool_calls") or [])
            usage = data.get("usage") or {}
            return {
                "content": (msg.get("content") or "").strip(),
                "tool_calls": tc_list,
                "tool_parse_errors": tc_errors,
                "model": str(data.get("model") or model),
                "input_tokens": int(usage.get("prompt_tokens") or 0),
                "output_tokens": int(usage.get("completion_tokens") or 0),
            }
        except Exception as e:
            raise RuntimeError(f"OpenAI-compatible LLM call failed: {e}")

    endpoint = f"{url}/api/chat"
    payload = {
        "model": model,
        "messages": messages,
        "stream": False,
        "keep_alive": -1,
        "options": {"num_predict": eff_max_tokens, "num_gpu": 99},
    }
    if tools:
        payload["tools"] = tools

    try:
        resp = requests.post(endpoint, json=payload, timeout=eff_timeout)
        resp.raise_for_status()
        data = resp.json()
        msg = data.get("message") or {}
        return {
            "content": (msg.get("content") or "").strip(),
            "tool_calls": msg.get("tool_calls") or [],
            "tool_parse_errors": [],
            "model": str(data.get("model") or model),
            "input_tokens": int(data.get("prompt_eval_count") or 0),
            "output_tokens": int(data.get("eval_count") or 0),
        }
    except requests.exceptions.ConnectionError as e:
        print(f"[LLM] ConnectionError — trying to restart Ollama… ({e})")
        if ensure_ollama_running():
            try:
                resp = requests.post(endpoint, json=payload, timeout=eff_timeout)
                resp.raise_for_status()
                data = resp.json()
                msg = data.get("message") or {}
                return {
                    "content": (msg.get("content") or "").strip(),
                    "tool_calls": msg.get("tool_calls") or [],
                    "tool_parse_errors": [],
                    "model": str(data.get("model") or model),
                    "input_tokens": int(data.get("prompt_eval_count") or 0),
                    "output_tokens": int(data.get("eval_count") or 0),
                }
            except Exception:
                pass
        raise RuntimeError(
            f"Cannot connect to Ollama at {url}. "
            "Make sure Ollama is installed and run: ollama serve"
        )
    except requests.exceptions.Timeout:
        raise RuntimeError(f"Ollama request timed out after {eff_timeout} s.")
    except requests.exceptions.HTTPError as e:
        print(f"[LLM] HTTPError: {e.response.status_code} — {e.response.text[:200]}")
        raise RuntimeError(f"Ollama HTTP error: {e.response.status_code}")
    except Exception as e:
        print(f"[LLM] Unexpected error: {type(e).__name__}: {e}")
        raise RuntimeError(f"LLM call failed: {e}")


def call_llm_text(
    prompt: str,
    system: str | None = None,
    model: str | None = None,
    timeout: int | None = None,
    max_tokens: int | None = None,
) -> str:
    """Simple text-only generation (no tools). Works for BOTH OpenAI-compat and Ollama."""
    url, default_model = get_llm_settings()
    provider = get_llm_provider()
    def_max_tokens, def_timeout = get_llm_limits(provider)
    eff_max_tokens = int(max_tokens) if max_tokens is not None else def_max_tokens
    eff_timeout = int(timeout) if timeout is not None else def_timeout
    m = model or default_model

    messages: list[dict] = []
    if system:
        messages.append({"role": "system", "content": system})
    messages.append({"role": "user", "content": prompt})

    if provider == "openai":
        endpoint = _openai_endpoint("/v1/chat/completions", url)
        payload = {
            "model": m,
            "messages": messages,
            "stream": False,
            "max_tokens": eff_max_tokens,
        }
        try:
            resp = requests.post(endpoint, headers=get_llm_headers(), json=payload, timeout=eff_timeout)
            resp.raise_for_status()
            choice = (resp.json().get("choices") or [{}])[0]
            return ((choice.get("message") or {}).get("content") or "").strip()
        except Exception as e:
            raise RuntimeError(f"OpenAI-compatible LLM text call failed: {e}")

    endpoint = f"{url}/api/chat"
    payload = {
        "model": m,
        "messages": messages,
        "stream": False,
        "keep_alive": -1,
        "options": {"num_predict": eff_max_tokens},
    }

    try:
        resp = requests.post(endpoint, json=payload, timeout=eff_timeout)
        resp.raise_for_status()
        return (resp.json().get("message", {}).get("content") or "").strip()
    except requests.exceptions.ConnectionError:
        if ensure_ollama_running():
            try:
                resp = requests.post(endpoint, json=payload, timeout=eff_timeout)
                resp.raise_for_status()
                return (resp.json().get("message", {}).get("content") or "").strip()
            except Exception:
                pass
        raise RuntimeError(
            f"Cannot connect to Ollama at {url}. "
            "Make sure Ollama is installed and run: ollama serve"
        )
    except Exception as e:
        raise RuntimeError(f"LLM text call failed: {e}")


def call_with_tools(
    user_message: str,
    tool_declarations: list[dict] | None,
    executor_fn: Callable[[str, dict], Any],
    system_instruction: str = "",
    prior_messages: list[dict] | None = None,
    max_rounds: int = 5,
    timeout: int | None = None,
    max_tokens: int | None = None,
    on_step: Callable[[str, str, Any, int], Any] | None = None,
) -> dict[str, Any]:
    """Multi-turn tool-calling loop for OpenAI-compat / Ollama mirroring core/gemini.py.

    Verification guarantee (Issue 2):
        `tool_loop_complete` is True ONLY when:
          - If no tool calls were requested: non-empty final text was produced.
          - If tool calls were requested: EVERY requested tool executed, its result
            was fed back into the conversation, AND the model finished with a
            non-empty final answer (no malformed tool JSON, no unresolved tool round).
    """
    provider = get_llm_provider()
    url, model = get_llm_settings()
    def_max_tokens, def_timeout = get_llm_limits(provider)
    eff_max_tokens = int(max_tokens) if max_tokens is not None else def_max_tokens
    eff_timeout = int(timeout) if timeout is not None else def_timeout

    convo: list[dict[str, Any]] = []
    if system_instruction:
        convo.append({"role": "system", "content": system_instruction})
    for pm in (prior_messages or []):
        role = pm.get("role")
        content = pm.get("content")
        if role in ("user", "assistant") and isinstance(content, str) and content.strip():
            convo.append({"role": role, "content": content})
    convo.append({"role": "user", "content": str(user_message)})

    openai_tools = convert_tool_declarations_to_openai(tool_declarations) if tool_declarations else None

    tool_trace: list[dict[str, Any]] = []
    total_in = 0
    total_out = 0
    used_model = model
    final_text = ""
    last_error = ""
    tool_rounds = 0
    tool_loop_complete = False

    for round_idx in range(max(1, max_rounds)):
        try:
            res = call_llm(convo, tools=openai_tools, timeout=eff_timeout, max_tokens=eff_max_tokens)
        except Exception as exc:
            last_error = f"{type(exc).__name__}: {exc}"
            break

        total_in += int(res.get("input_tokens") or 0)
        total_out += int(res.get("output_tokens") or 0)
        if res.get("model"):
            used_model = str(res["model"])

        parse_errors = res.get("tool_parse_errors") or []
        if parse_errors:
            last_error = "; ".join(parse_errors)
            tool_loop_complete = False
            break

        tcalls = res.get("tool_calls") or []
        if not tcalls:
            final_text = (res.get("content") or "").strip()
            tool_loop_complete = bool(final_text)
            if not final_text and not last_error:
                last_error = f"{provider} returned empty final response."
            break

        tool_rounds += 1
        assistant_msg: dict[str, Any] = {"role": "assistant", "content": res.get("content") or ""}
        if provider == "openai":
            assistant_msg["tool_calls"] = [
                {
                    "id": tc["id"],
                    "type": "function",
                    "function": {
                        "name": tc["function"]["name"],
                        "arguments": json.dumps(tc["function"].get("arguments") or {}),
                    },
                }
                for tc in tcalls
            ]
        else:
            assistant_msg["tool_calls"] = tcalls
        convo.append(assistant_msg)

        for tc in tcalls:
            fn = tc.get("function") or {}
            tname = str(fn.get("name") or "")
            targs = fn.get("arguments") if isinstance(fn.get("arguments"), dict) else {}
            t0 = time.time()
            status = "success"
            if on_step:
                try:
                    on_step("tool_started", tname, targs, round_idx + 1)
                except Exception:
                    pass
            try:
                output = executor_fn(tname, targs)
            except TimeoutError as exc:
                output = f"Tool '{tname}' timed out: {exc}"
                status = "timeout"
            except Exception as exc:
                output = f"Tool '{tname}' error: {type(exc).__name__}: {exc}"
                status = "failed"
            dur_ms = round((time.time() - t0) * 1000, 1)
            out_str = str(output)
            trace_entry = {
                "name": tname,
                "args": targs,
                "status": "ok" if status == "success" else status,
                "duration_ms": dur_ms,
                "result_preview": out_str[:400],
            }
            tool_trace.append(trace_entry)
            if on_step:
                try:
                    on_step("tool_finished", tname, trace_entry, round_idx + 1)
                except Exception:
                    pass
            tool_msg: dict[str, Any] = {"role": "tool", "content": out_str[:6000]}
            if provider == "openai":
                tool_msg["tool_call_id"] = tc["id"]
                tool_msg["name"] = tname
            convo.append(tool_msg)
    else:
        if not final_text:
            last_error = f"{provider} exceeded max_rounds ({max_rounds}) without finishing reasoning."
            tool_loop_complete = False

    return {
        "text": final_text,
        "tool_trace": tool_trace,
        "model": used_model,
        "provider": provider,
        "input_tokens": total_in,
        "output_tokens": total_out,
        "tool_rounds": tool_rounds,
        "tool_loop_complete": tool_loop_complete,
        "auth_error": "",
        "last_error": last_error,
        "endpoint": _openai_endpoint("/v1/chat/completions", url) if provider == "openai" else f"{url}/api/chat",
    }


def _stream_openai(
    messages: list,
    tools: list | None,
    timeout: int | None = None,
    max_tokens: int | None = None,
) -> Generator[dict, None, None]:
    """Streaming SSE backend for OpenAI-compatible servers (normalized URL + Bearer auth)."""
    url, model = get_llm_settings()
    endpoint = _openai_endpoint("/v1/chat/completions", url)
    def_max_tokens, def_timeout = get_llm_limits("openai")
    eff_max_tokens = int(max_tokens) if max_tokens is not None else def_max_tokens
    eff_timeout = int(timeout) if timeout is not None else def_timeout

    payload: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "stream": True,
        "max_tokens": eff_max_tokens,
    }
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"

    try:
        with requests.post(endpoint, headers=get_llm_headers(), json=payload, timeout=eff_timeout, stream=True) as resp:
            resp.raise_for_status()
            full_content = ""
            buf = ""
            tc_fragments: dict[int, dict] = {}

            for raw in resp.iter_lines():
                if not raw:
                    continue
                line = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else raw
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    break
                try:
                    chunk = json.loads(data)
                except json.JSONDecodeError:
                    continue

                choice = (chunk.get("choices") or [{}])[0]
                delta = choice.get("delta") or {}
                text = delta.get("content") or ""

                full_content += text
                buf += text

                while True:
                    m = _SENT_END.search(buf)
                    if not m:
                        break
                    sentence = buf[: m.start() + 1].strip()
                    buf = buf[m.end():]
                    if sentence:
                        yield {"type": "sentence", "text": sentence}

                for tc in (delta.get("tool_calls") or []):
                    idx = tc.get("index", 0)
                    if idx not in tc_fragments:
                        tc_fragments[idx] = {"id": "", "function": {"name": "", "arguments": ""}}
                    frag = tc_fragments[idx]
                    frag["id"] = frag["id"] or tc.get("id", "")
                    fn = tc.get("function") or {}
                    frag["function"]["name"] += fn.get("name") or ""
                    frag["function"]["arguments"] += fn.get("arguments") or ""

                finish = choice.get("finish_reason")
                if finish in ("stop", "tool_calls", "length"):
                    break

            if buf.strip():
                yield {"type": "sentence", "text": buf.strip()}

            raw_tcs = [tc_fragments[i] for i in sorted(tc_fragments)]
            tool_calls, tc_errors = _parse_openai_tool_calls(raw_tcs)

            yield {
                "type": "done",
                "content": full_content.strip(),
                "tool_calls": tool_calls,
                "tool_parse_errors": tc_errors,
            }

    except requests.exceptions.ConnectionError:
        raise RuntimeError(f"Cannot reach OpenAI-compatible server at {endpoint}.")
    except requests.exceptions.Timeout:
        raise RuntimeError(f"OpenAI-compatible stream timed out after {eff_timeout} s.")
    except requests.exceptions.HTTPError as e:
        raise RuntimeError(f"OpenAI-compatible HTTP error: {e.response.status_code}")
    except Exception as e:
        raise RuntimeError(f"OpenAI-compatible stream failed: {e}")


def call_llm_stream(
    messages: list,
    tools: list | None = None,
    timeout: int | None = None,
    max_tokens: int | None = None,
) -> Generator[dict, None, None]:
    """Streaming chat request. Routes to Ollama or OpenAI-compatible backend."""
    provider = get_llm_provider()
    if provider == "openai":
        yield from _stream_openai(messages, tools, timeout=timeout, max_tokens=max_tokens)
        return

    url, model = get_llm_settings()
    endpoint = f"{url}/api/chat"
    def_max_tokens, def_timeout = get_llm_limits("ollama")
    eff_max_tokens = int(max_tokens) if max_tokens is not None else def_max_tokens
    eff_timeout = int(timeout) if timeout is not None else def_timeout

    payload: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "stream": True,
        "keep_alive": -1,
        "options": {"num_predict": eff_max_tokens, "num_gpu": 99},
    }
    if tools:
        payload["tools"] = tools

    def _do_stream() -> Generator[dict, None, None]:
        with requests.post(endpoint, json=payload, timeout=eff_timeout, stream=True) as resp:
            resp.raise_for_status()
            full_content = ""
            tool_calls: list = []
            buf = ""

            for raw in resp.iter_lines():
                if not raw:
                    continue
                try:
                    chunk = json.loads(raw)
                except json.JSONDecodeError:
                    continue

                msg = chunk.get("message") or {}
                delta = msg.get("content") or ""

                full_content += delta
                buf += delta

                while True:
                    m = _SENT_END.search(buf)
                    if not m:
                        break
                    sentence = buf[: m.start() + 1].strip()
                    buf = buf[m.end():]
                    if sentence:
                        yield {"type": "sentence", "text": sentence}

                tc = msg.get("tool_calls")
                if tc:
                    tool_calls.extend(tc)

                if chunk.get("done"):
                    if buf.strip():
                        yield {"type": "sentence", "text": buf.strip()}

                    yield {
                        "type": "done",
                        "content": full_content.strip(),
                        "tool_calls": tool_calls,
                    }
                    return

    try:
        yield from _do_stream()
    except requests.exceptions.ConnectionError as e:
        print(f"[LLM] Stream ConnectionError — trying to restart Ollama… ({e})")
        if ensure_ollama_running():
            yield from _do_stream()
            return
        raise RuntimeError(
            f"Cannot connect to Ollama at {url}. "
            "Make sure Ollama is installed and run: ollama serve"
        )
    except requests.exceptions.Timeout:
        raise RuntimeError(f"Ollama stream timed out after {eff_timeout} s.")
    except requests.exceptions.HTTPError as e:
        raise RuntimeError(f"Ollama HTTP error: {e.response.status_code}")
    except Exception as e:
        print(f"[LLM] Stream error: {type(e).__name__}: {e}")
        raise RuntimeError(f"LLM stream failed: {e}")
