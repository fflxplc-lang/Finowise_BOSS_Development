# RIYA Unified Project (Backend + Dashboard)

This workspace combines the RIYA Python backend (`main.py`, `core/`, `security/`, `dashboard/`, `actions/`, `plugins/`, `memory/`, `skills/`, `vendor/`) and the React 19 + Vite 8 dashboard (`src/`, `index.html`, `package.json`, `vite.config.ts`, `dist/`) into a single unified project.

## Quick Start

### 1. Unified Web Mode (Recommended — Backend + React Dashboard on Port 8000)
```powershell
python start_riya.py
```
Then open `http://127.0.0.1:8000` (or pass `--open` to launch your browser automatically).
The security subsystem UI is also available at `http://127.0.0.1:8000/security`.

### 2. Development Mode (Backend `:8000` + Vite HMR `:3000`)
```powershell
python start_riya.py --dev
```

### 3. Desktop Voice & Avatar Mode (PyQt6 + Gemini Live + Dashboard)
```powershell
python start_riya.py --desktop
```

## Build & Verification Commands

- Frontend type-check & build:
  ```powershell
  npm run lint
  npm run build
  ```
- Backend & unified `/api/v1/*` integration tests:
  ```powershell
  python -m pytest tests/test_unified_v1_integration.py tests/test_native_skills_migration.py tests/test_policy_gate.py tests/test_email_security.py tests/test_step2e_intelligence.py -q
  ```
