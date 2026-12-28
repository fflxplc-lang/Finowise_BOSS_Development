# RIYA Phase B3 SQLite Migration Safety Plan

**Date:** 2026-12-17  
**Status:** **NOT READY FOR MIGRATION (BLOCKED ON MISSING PHASE B3 BACKEND CODE)**

---

## 1. Pre-Migration Database Identification

Two distinct `memory/security.db` files exist on disk (no `security.db` exists inside `e:\Nova newww AOI COMB\riya-dashboard`):

1. **`C:\Riya\memory\security.db`** (`2026-11-06 21:37:28`)
   - `PRAGMA journal_mode`: `delete`
   - `PRAGMA busy_timeout`: `5000`
   - `PRAGMA integrity_check`: `ok`
   - Tables (12): `_lock_probe`, `admin_activity_logs`, `admin_users`, `auth_events`, `connected_accounts`, `email_scans`, `oauth_tokens`, `security_alerts`, `security_approvals`, `security_settings`, `sqlite_sequence`, `threat_detections`.
   - **Missing:** `native_skills`, `schema_migrations`, `memory_entries`, `memory_sessions`.

2. **`C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107\memory\security.db`** (`2026-11-23`)
   - `PRAGMA journal_mode`: `delete`
   - `PRAGMA busy_timeout`: `5000`
   - `PRAGMA integrity_check`: `ok`
   - Tables (13): All 12 above **plus** `native_skills`.
   - **Missing:** `schema_migrations`, `memory_entries`, `memory_sessions`.

*(Note: A third identical Nov 23 backup DB exists at `Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_124414\memory\security.db`. None of these are modified.)*

---

## 2. Verification of the 10 Root JSON-Only Memory Keys

Direct comparison of `long_term.json` vs. `memory/long_term.json` in both `C:\Riya` and `Backup_215107` confirmed the exact 10 root-only keys not yet present in `memory/long_term.json` (and not yet in SQLite because `memory_entries` does not exist):

1. `creator_introduction`
2. `creator_identity`
3. `critical_address_rule`
4. `system_alerts_and_wakefulness`
5. `ram_reminder_rule`
6. `wakefulness_and_sleep_protocol`
7. `memory_confirmation_rule`
8. `favorite_beverage`
9. `deployment_rule`
10. `chrome_gpt_autonomous_agent`

Both `long_term.json` and `memory/long_term.json` are intact and uncorrupted on disk.

---

## 3. Mandatory Safety Rules Before Any Future Migration

1. **Identify Active Target DB First:** Confirm with the user whether the intended live database is `C:\Riya\memory\security.db`, a restored active backend copy of `Backup_215107\memory\security.db`, or another external active DB. **Never run migration against an unidentified DB.**
2. **Never Overwrite or Reset `security.db`:** Do not copy an older `security.db` over a newer active DB, and never delete/recreate `security.db`.
3. **Preserve JSON Sources:** Keep both root `long_term.json` and `memory/long_term.json` intact as non-destructive read-only migration inputs.
4. **Verify Schema Version & Additive DDL:** Before running migration, ensure the recovered Phase B3 `security/database.py` creates `schema_migrations`, `memory_entries`, `memory_sessions`, secondary indexes, `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`, and `PRAGMA busy_timeout = 5000` **additively** (`CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`).
5. **Verify Idempotency & Existing Table Row Counts:** Record pre-migration row counts for all 10+ existing Security/Auth tables (`admin_users`, `auth_events`, `admin_activity_logs`, `oauth_tokens`, `connected_accounts`, `email_scans`, `threat_detections`, `security_alerts`, `security_approvals`, `security_settings`, `native_skills`), run import twice, and assert identical counts and `norm_key` deduplication.
