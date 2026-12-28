# RIYA + BOSS Phase 4 — Remaining Blockers (Dispositions)

| ID | Blocker | Type | Phase 4 Disposition |
|---|---|---|---|
| BLK-1 | Gemini 50-tool multi-round transient `503 UNAVAILABLE` / >55s timeout | External Upstream Stability | **OPEN (External)** — Single-turn `gemini-3.5-flash-lite` verified `LIVE` (`400ms`); multi-tool retry/fallback works cleanly; recommend tool-subset pruning for faster LLM turns & monitoring quota. |
| BLK-2 | Production BOSS DB (`data.json`/MySQL, `users.db`, `sops-pdf/*.pdf`) & staging deployment | Deployment Env | **OPEN (External)** — Ready for staging cutover using `RIYA_BOSS_PHASE4_DEPLOYMENT_CHECKLIST.md`. |
| BLK-3 | BOSS `tests/node_modules` (`playwright-core` `1.49.1`) not installed | External Test Dep | **OPEN (External)** — Chrome & Edge verified installed locally; run `cd tests && npm install` in staging CI to execute the 29 `ria-*.js` suites. |
| BLK-4 | 0 paired Windows Device Agents (`user_devices=0`) + 15 actions `NOT_SUPPORTED` | Hardware / Desktop | **OPEN (Optional Hardware)** — False `ACK`s eliminated; live hardware tests require pairing a Windows PC. |
| BLK-5 | `vendor/openclaw-agents/dist/` unbuilt | Optional Build | **OPEN (Optional)** — 180 OpenClaw plugin manifests remain catalog-only. |
| BLK-6 | Local Ollama unreachable (`127.0.0.1:11434`) | Optional Service | **OPEN (Optional)** — Start Ollama if offline LLM fallback is desired. |
| BLK-7 | `ALPHA_VANTAGE_API_KEY` unset | Optional Key | **OPEN (Optional)** — 6 AV MCP tools & 3 unit tests remain skipped. |
| BLK-8 | `search_nse_symbols` NSE HTTP 404 | Upstream API Change | **RESOLVED** — Yahoo Finance `.NS`/`.BO` fallback verified live returning pure JSON objects. |
| BLK-9 | SOP PDF full-text index | Enhancement | **OPEN (Optional)** — Metadata search over all 108 SOPs works live. |
| BLK-10 | 34 `native_skills` missing external CLI binaries | Optional Binaries | **OPEN (Optional)** — Honestly tracked as `blocked_missing_binary`. |
