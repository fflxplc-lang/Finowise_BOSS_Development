# RIYA Phase B3 Recovery & Restart Validation Report

**Date:** 2026-12-17  
**Environment:** Windows 11 (8 GB RAM)  
**Overall Status:** **NOT VERIFIED** (Read-Only `PRAGMA integrity_check` = `ok` on Legacy DBs; Phase B3 Runtime & WAL Recovery Missing)

---

## 1. Validation Checklist

| Check | Status | Evidence |
|---|---|---|
| Restart RIYA backend while preserving database | **NOT VERIFIED** | No Phase B3 backend directory or running server on `127.0.0.1:8000` exists on `C:\` or `E:\`. |
| Confirm SQLite opens successfully after restart | **NOT VERIFIED** | Blocked by missing Phase B3 backend. |
| Confirm schema migration version remains correct | **NOT VERIFIED** | Neither `C:\Riya\memory\security.db` nor the Nov 23 backup `security.db` contains a schema migration version table or Phase B3 tables. |
| Confirm WAL recovery and database accessibility | **FAIL / NOT VERIFIED** | Both on-disk `security.db` files report `PRAGMA journal_mode = delete` (not `wal`); no `-wal` / `-shm` files exist for `security.db`. |
| Run `PRAGMA integrity_check` | **PASS** | Read-only check returned `ok` for both `C:\Riya\memory\security.db` and `Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107\memory\security.db`. |
| Confirm Memory records remain retrievable | **NOT VERIFIED** | No SQLite `memory` table exists in either `security.db` on disk; JSON files (`C:\Riya\long_term.json` and `C:\Riya\memory\long_term.json`) remain readable on disk. |
| Verify dashboard sessions, messages, and task records persist | **NOT VERIFIED** | No `chat_sessions`, `chat_messages`, or `tasks` tables exist in on-disk `security.db` files, and no `/api/v1/chat/*` or `/api/v1/tasks` backend is present. |
| Confirm no data loss or unexpected duplication | **NOT VERIFIED** | Cannot verify across restart without the Phase B3 backend. |

---

## 2. Smallest Corrective Action

1. Deploy the Phase B3 backend containing the SQLite schema migrations (`memory`, dashboard `sessions`/`messages`/`tasks`, migration version tracking) and WAL journal configuration.
2. Start, populate controlled test records, restart, and re-run `PRAGMA integrity_check`, WAL recovery, and API retrieval checks.
