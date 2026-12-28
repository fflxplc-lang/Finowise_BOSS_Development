# RIYA + BOSS Phase 3 — Changelog

## Files Modified in Phase 3
| File | Change |
|---|---|
| `RIYA/dashboard/integration/api_router.py` | Explicitly propagated `session.get("boss_context")` into `asyncio.to_thread(_run_chat)` with `try/finally reset_boss_context()` so FastAPI sync-dependency thread hops never drop BOSS context. |
| `RIYA/core/intelligence/agent_orchestrator.py` | Propagated `contextvars.copy_context().run(...)` into `ThreadPoolExecutor`; kept `"my portfolio"` routed to `portfolio_check` while `"client portfolio"` routes to `boss_portfolio`. |
| `RIYA/core/intelligence/intent_understanding.py` | Moved all 8 BOSS domain intents (`boss_followups`, `boss_sop_search`, `boss_portfolio`, `boss_financial_plan`, `boss_reports`, `boss_sdc_lookup`, `boss_create_task`, `boss_crm_search`) ahead of generic `self._RESEARCH_PATTERNS`. |
| `RIYA/core/intelligence/planning_engine.py` | Added `elif domain.startswith("boss_"):` branch routing directly to `ExecutionAgent` + the resolved `boss_*` tool. |
| `RIYA/actions/boss_crm_tools.py` | Omitted empty `"error"` key from JSON envelopes (prevents `VerificationEngine` false failures) and added `_clean_query()` filler-word stripping for natural queries. |
| `RIYA/core/permission_manager.py` | Reclassified `smart_notifications` plugin to `_LOW` (enables live `PluginRegistry` execution). |
| `RIYA/actions/playwright_mcp_tool.py` | Defaulted `scale="css"` for `@playwright/mcp@0.0.88` `browser_take_screenshot` before schema validation. |
| `RIYA/tests/test_step2a_foundation.py` | Excluded `.venv`, `.build_venv`, `dist_desktop`, `build`, `dist` from Python undefined-name AST scan. |
| `RIYA/tests/test_unified_v1_integration.py` | Cached class-level boss session token so back-to-back tests don't collide on TOTP replay protection (zero weakening of replay protection). |
| `RIYA/tests/test_gemini_auth_shortcircuit.py` | Updated `test_6` expectation to reflect intentional 1 transient retry on `504 DEADLINE_EXCEEDED`. |
| `RIYA/tests/test_gemini_error_propagation.py` | Updated `test_06` expectation to assert honest `DEGRADED` status when Gemini fails and `IntelligenceEngine` fallback answers. |

No new dependencies were installed. All Phase 2 files remain intact.
