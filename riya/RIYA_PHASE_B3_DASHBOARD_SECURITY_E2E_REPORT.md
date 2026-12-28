# RIYA Phase B3 Dashboard & Security E2E Report

**Date:** 2026-12-17  
**Frontend Target:** `e:\Nova newww AOI COMB\riya-dashboard` (`http://localhost:3000` via Vite dev server)  
**Overall Status:** **PARTIAL PASS / NOT VERIFIED** (Demo Mode, Build/Lint, and 8 Tabs PASS; Live Backend CRUD & Auth/RBAC E2E Blocked; 1 Frontend Error-Handling Bug Found)

---

## 1. Frontend Build & Static Checks

| Check | Command | Result | Duration |
|---|---|---|---|
| TypeScript Lint | `npm run lint` (`tsc --noEmit`) | **PASS** (exit 0) | < 24s |
| Production Build | `npm run build` (`vite build`) | **PASS** (exit 0, 1665 modules transformed; `dist/index.html` 0.75 kB, CSS 36.20 kB, JS 314.60 kB) | 16.46s |

---

## 2. Browser E2E Validation (`http://localhost:3000`)

Verified via browser subagent against live Vite dev server (evidence screenshot: `final_step_23.png`, visited origin `http://localhost:3000`, `blocked_origins: none`):

| Requirement | Status | Observed Behavior |
|---|---|---|
| 8 Workspace Tabs preserved | **PASS** | Confirmed in `src/App.tsx:993-1000` and rendered in session view (`ui-g4 (Demo)`): `Terminal`, `Live Activity`, `Plan & Tasks`, `Files & Code`, `Agents`, `Browser`, `API & Tools`, `System Monitor`. |
| Long-Term Memory panel loads | **PASS** | Settings -> `Long-Term Memory` renders cleanly in both Demo Mode and unauthenticated Live Mode. |
| Demo Mode uses isolated mock data | **PASS** | Clicking `Demo Mode` shows `DEMO (MOCK)` badge, `Demo Mode: isolated mock memory preview (Live SQLite untouched).`, `MOCK` badge, and single mock entry (`demo` / `mode` / `Isolated mock memory entry`). `Remember` form and `Forget` buttons are hidden. |
| Demo data never enters SQLite | **PASS** | `src/state/useRiyaDashboard.ts:623-634` guards `rememberMemory` and `forgetMemory` with `if (demoMode) return;`; exiting Demo Mode clears mock entries and leaves Live state untouched. |
| Unauthenticated Live Mode isolation | **PARTIAL / FAIL (UI Bug)** | Exiting Demo Mode shows `Backend SQLite (0 entries synced)` and `UNAVAILABLE` badge (no mock data shown). Submitting `Remember` (`e2e_test_key`) sends zero `/api/` HTTP requests and preserves `0 entries synced`, **but** triggers an unhandled console rejection: `Uncaught (in promise) Error: Not authenticated` at `src/api/client.ts:34` (`src/App.tsx:376-386` `onSubmit` has `try ... finally` with no `catch`). |
| Live Mode reads actual SQLite-backed Memory | **NOT VERIFIED** | Backend on `127.0.0.1:8000` unavailable (`/api/v1/health` returns Vite proxy `502 Bad Gateway`). |
| Live Create, Retrieve, Delete actions via UI | **NOT VERIFIED** | Blocked by missing backend on port `8000`. |
| Authentication, RBAC, CSRF, Session Ownership | **NOT VERIFIED (Live v1)** | Client sends `Authorization: Bearer <token>` and `X-CSRF-Token` on non-GET requests (`src/api/client.ts:79-86`), and `AuthModal` enforces 2-step login UI, but live server verification could not run without backend. *(Legacy backend unit security checks in Nov 23 backup `test_email_security.py` passed 13/13.)* |
| Secrets & Memory values not exposed in logs | **NOT VERIFIED (Live)** | No live backend running to inspect runtime logs. |

Minor visual layout observations from Browser QA (non-blocking):
- In Demo session view at `1440x900`, the floating `DEMO (MOCK)` / `Exit Demo` pill overlaps the `Chat Max` / `Panel Max` buttons.
- In Settings -> Long-Term Memory, the horizontal `Remember` form inputs/button clip slightly on the right edge of the card.

---

## 3. Smallest Corrective Action

1. Add a `catch` block to the `Long-Term Memory` form `onSubmit` handler in `src/App.tsx:376-386` to catch `ApiError` (e.g., `401 Not authenticated`) and render an inline error notice instead of an unhandled promise rejection.
2. Start the Phase B3 backend on `127.0.0.1:8000` and execute authenticated Browser E2E tests for Login, RBAC, CSRF, Session Ownership, and Live Memory Create/Retrieve/Delete.
