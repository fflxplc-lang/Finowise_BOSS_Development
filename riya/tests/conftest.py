"""Pytest session isolation for RIYA tests.

Prevents tests from mutating the live `memory/security.db`, `memory/long_term.json`,
or audit log during automated test execution. Copies `memory/security.db` read-only
into a temporary directory once per pytest session so schema and pre-seeded data
(e.g. native_skills) remain available without polluting production records.
"""
from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

import pytest


@pytest.fixture(scope="session", autouse=True)
def _isolate_security_db():
    import security.database as sdb
    from core import audit_logger

    orig_db_path = sdb.DB_PATH
    orig_get_db = sdb.get_security_db
    orig_audit_path = getattr(audit_logger, "LOG_PATH", None)

    tmpdir = Path(tempfile.mkdtemp(prefix="riya_pytest_iso_"))
    iso_db_path = tmpdir / "security.db"
    if orig_db_path.exists():
        shutil.copy2(orig_db_path, iso_db_path)

    iso_db = sdb.SecurityDatabase(iso_db_path)
    sdb.DB_PATH = iso_db_path
    sdb.get_security_db = lambda: iso_db
    if hasattr(sdb, "_db_singleton"):
        sdb._db_singleton = iso_db

    # Redirect any existing cached singleton references on security modules
    try:
        import security.admin_auth as aa
        if getattr(aa, "_auth_service", None) is not None:
            aa._auth_service.db = iso_db
    except Exception:
        pass
    if orig_audit_path is not None:
        audit_logger.LOG_PATH = tmpdir / "audit.jsonl"

    try:
        yield iso_db_path
    finally:
        sdb.DB_PATH = orig_db_path
        sdb.get_security_db = orig_get_db
        if orig_audit_path is not None:
            audit_logger.LOG_PATH = orig_audit_path
        shutil.rmtree(tmpdir, ignore_errors=True)
