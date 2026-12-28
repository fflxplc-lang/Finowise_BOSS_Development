# RIYA + BOSS Phase 3 — Remaining Blockers (External & Optional)

| ID | Blocker | Category | Impact | Required Action to Clear |
|---|---|---|---|---|
| BLK-1 | Live Gemini API quota (`429`) & `gemini-2.5-flash` availability | External Credential / Quota | Blocked live multi-tool LLM E2E turns (`E2E-15, 21, 31–34`) | Provide funded/higher-quota `GEMINI_API_KEY` or run local Ollama |
| BLK-2 | Production BOSS runtime DBs (`data.json`/MySQL, `users.db`, `sops-pdf/*.pdf`) & `RIYA_BOSS_BRIDGE_SECRET` | Deployment Env | Live staging browser UI click-tests not yet run on real CRM data | Deploy to `test.freedomlifex.in` with shared env secret |
| BLK-3 | BOSS `tests/node_modules` (`playwright-core`) missing | External Test Dep | 29 BOSS `tests/suites/ria-*.js` suites not executed | Run `cd tests && npm install` on staging CI |
| BLK-4 | 0 paired Windows Device Agents (`user_devices = 0`) + 15 actions honestly `NOT_SUPPORTED` | Hardware / Desktop | `E2E-26, 27, 28` blocked; local OS media/volume/visible browser unavailable on web | Implement real OS handlers & pair an authorized Windows PC |
| BLK-5 | `vendor/openclaw-agents/dist/` unbuilt | Optional Build | 180 OpenClaw plugin manifests & `openclaw_run` CLI blocked | Optional: run `pnpm install && pnpm build` inside `vendor/openclaw-agents/` |
| BLK-6 | Local Ollama unreachable (`127.0.0.1:11434`) | Optional Service | No offline LLM fallback running locally | Optional: start Ollama with `llama3.2` |
| BLK-7 | `ALPHA_VANTAGE_API_KEY` unset | Optional API Key | 6 AV MCP tools & 3 unit tests skipped | Optional: set key in `indian-market-mcp/.env` |
| BLK-8 | `search_nse_symbols` returns NSE HTTP 404 | Upstream API Change | Retired `/api/search` endpoint | Update fetcher to working autocomplete endpoint or use `search_mf` / Yahoo |
| BLK-9 | SOP PDF full-text index not built | Enhancement | Searches SOP titles/aliases/keywords/steps (108 SOPs) but not PDF body text | Optional Phase 4 enhancement |
| BLK-10 | 34 `native_skills` missing external CLI binaries | Optional Binaries | Remain honestly `blocked_missing_binary` | Install only if those specific CLI tools are desired |
