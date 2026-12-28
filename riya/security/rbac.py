"""
security/rbac.py — Role-Based Access Control (RBAC) matrix for RIYA Security.
Defines Admin, Security Analyst, and Viewer roles with explicit permission checks.
"""

from enum import Enum
from typing import Set, Dict, Any, Optional


class Role(str, Enum):
    ADMIN = "Admin"
    SECURITY_ANALYST = "Security Analyst"
    VIEWER = "Viewer"


class Permission(str, Enum):
    VIEW_SECURITY_OVERVIEW = "view_security_overview"
    VIEW_ALERTS = "view_alerts"
    VIEW_EMAIL_METRICS = "view_email_metrics"
    VIEW_EMAIL_HEADERS = "view_email_headers"
    VIEW_AUDIT_LOGS = "view_audit_logs"
    VIEW_CONNECTED_ACCOUNTS = "view_connected_accounts"
    VIEW_APPROVALS = "view_approvals"
    TRIGGER_INBOX_SCAN = "trigger_inbox_scan"
    TRIGGER_PHISHING_SIM = "trigger_phishing_sim"
    MANAGE_CONNECTED_ACCOUNTS = "manage_connected_accounts"
    MANAGE_SECURITY_SETTINGS = "manage_security_settings"
    RESOLVE_ALERTS = "resolve_alerts"
    APPROVE_CRITICAL_ACTIONS = "approve_critical_actions"
    MANAGE_USERS = "manage_users"


# RBAC Matrix mapping roles to granted permissions
ROLE_PERMISSIONS: Dict[Role, Set[Permission]] = {
    Role.ADMIN: set(Permission),  # All permissions
    Role.SECURITY_ANALYST: {
        Permission.VIEW_SECURITY_OVERVIEW,
        Permission.VIEW_ALERTS,
        Permission.VIEW_EMAIL_METRICS,
        Permission.VIEW_EMAIL_HEADERS,
        Permission.VIEW_AUDIT_LOGS,
        Permission.VIEW_CONNECTED_ACCOUNTS,
        Permission.VIEW_APPROVALS,
        Permission.TRIGGER_INBOX_SCAN,
        Permission.TRIGGER_PHISHING_SIM,
        Permission.RESOLVE_ALERTS,
    },
    Role.VIEWER: {
        Permission.VIEW_SECURITY_OVERVIEW,
        Permission.VIEW_ALERTS,
        Permission.VIEW_EMAIL_METRICS,
        Permission.VIEW_APPROVALS,
    },
}


def has_permission(role_name: str, permission: Permission) -> bool:
    """Check if the given role string has the requested permission."""
    try:
        role = Role(role_name)
    except (ValueError, KeyError):
        return False
    granted = ROLE_PERMISSIONS.get(role, set())
    return permission in granted


def get_role_permissions(role_name: str) -> Set[str]:
    """Return set of permission strings for a given role."""
    try:
        role = Role(role_name)
    except (ValueError, KeyError):
        return set()
    return {p.value for p in ROLE_PERMISSIONS.get(role, set())}
