"""Centralized filesystem and execution security policy for RIYA actions."""
import os
import re
import time
import threading
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional


BASE_DIR = Path(__file__).resolve().parent.parent
HOME_DIR = Path.home()

_BLOCKED_NAMES = {
    "api_keys.json",
    "api_keys.json.bak_latency",
    "master_security.key",
    "credentials.json",
    "security.db",
    "security.db-wal",
    "security.db-shm",
    "long_term.json",
    ".env",
    ".env.local",
    "id_rsa",
    "id_ed25519",
    "jarvis.key",
}

_BLOCKED_PARTS = {
    ".git",
    "__pycache__",
    ".backups_self_modify",
    ".backups_phase2",
    ".backups_pre_migration",
    ".backups_step2a",
}


class RiskTier:
    """Security risk classification tiers for action execution."""
    READ_ONLY = "READ_ONLY"
    LOW_RISK = "LOW_RISK"
    MEDIUM_RISK = "MEDIUM_RISK"
    HIGH_RISK = "HIGH_RISK"
    CRITICAL = "CRITICAL"
    DENIED = "DENIED"  # refused outright; never offered to the user for confirmation


# Subcommands whose sole purpose is to print a stored credential to stdout. A
# confirmation prompt is not adequate protection here: the secret would still
# land in logs and the conversation buffer once approved.
#
# Flags/values that request a credential be echoed verbatim.
_CREDENTIAL_ECHO_PATTERN = re.compile(
    r"(secret|token|passw(or)?d|api[_-]?key|credential|private[_-]?key"
    r"|gh[/\\]hosts\.ya?ml|\.netrc|\.git-credentials|\.docker[/\\]config\.json"
    r"|\.aws[/\\]credentials|\.kube[/\\]config)", re.IGNORECASE
)

# Shell wrappers that would print a credential without a dedicated subcommand.
_CREDENTIAL_PRINT_BINS = frozenset({"env", "printenv", "set", "export", "cat", "type", "echo", "printf"})


def _is_credential_print(args: List[str]) -> bool:
    """True when the argument vector asks a tool to disclose a stored credential."""
    if not args:
        return False
    lowered = [a.lower() for a in args]

    # git config --get-regexp .*secret.*  /  git config --get user.password
    if lowered[0] == "git" and len(lowered) >= 2 and lowered[1] == "config":
        reads_value = any(a in ("--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list")
                          for a in lowered[2:])
        if reads_value and any(_CREDENTIAL_ECHO_PATTERN.search(a) for a in lowered[2:]):
            return True

    first = lowered[0]
    second = lowered[1] if len(lowered) > 1 else ""

    # gh auth token / gh auth status -t|--show-token
    if first == "gh" and second == "auth":
        rest = lowered[2:]
        if rest and rest[0] == "token":
            return True
        if rest and rest[0] == "status" and any(r in ("-t", "--show-token") for r in rest[1:]):
            return True

    # Generic credential echo: printenv GH_TOKEN, cat ~/.config/gh/hosts.yml, echo $GH_TOKEN
    if first in _CREDENTIAL_PRINT_BINS:
        if any(_CREDENTIAL_ECHO_PATTERN.search(a) for a in lowered[1:]):
            return True

    # --show-token / --print-token on any tool
    if any(a in ("--show-token", "--print-token", "--reveal-token") for a in lowered):
        return True

    return False


class PolicyViolationError(PermissionError):
    """Raised when an action attempts a prohibited filesystem or execution operation."""


def _resolved(path):
    try:
        return Path(path).expanduser().resolve()
    except (OSError, RuntimeError, TypeError, ValueError) as exc:
        raise PolicyViolationError(f"Invalid file path: {exc}") from exc


def _inside(path, directory):
    try:
        _resolved(path).relative_to(_resolved(directory))
        return True
    except (ValueError, PolicyViolationError):
        return False


def _is_sensitive(path):
    p = _resolved(path)
    if p.name.lower() in _BLOCKED_NAMES:
        return True
    if any(part.lower() in _BLOCKED_PARTS for part in p.parts):
        return True
    if p.suffix.lower() in {".pem", ".p12", ".pfx"}:
        return True
    if p.name.lower().endswith((".key", ".secret")):
        return True
    if "certs" in {part.lower() for part in p.parts}:
        return True
    return False


def is_sensitive_path(path) -> bool:
    """Public, fail-closed check used by file actions and the permission manager."""
    try:
        return _is_sensitive(path)
    except PolicyViolationError:
        return True


# Single source of truth for command risk. Everything here is Level 3: the
# Boss can approve it on the HUD, but it never runs silently.
_HIGH_RISK_COMMAND_RE = re.compile(
    r"(?i)(netsh\s+advfirewall\s+(set|reset|delete|add)"
    r"|set-mppreference|add-mppreference|remove-mppreference"
    r"|set-netfirewallprofile|disable-netfirewallrule|enable-netfirewallrule"
    r"|(sc|set-service|stop-service|start-service)\s+(\S+\s+)?(windefend|mpssvc)"
    r"|reg\s+(add|delete)\s+\S*windows\s+defender"
    r"|vssadmin\s+delete\s+shadows|bcdedit\s+/set"
    r"|set-executionpolicy|net\s+user\s+\S+\s+\S+"
    r"|shutdown\s+/[sr]|stop-computer|restart-computer"
    r"|remove-item\s+.*-recurse|rm\s+-rf\s+/|format\s+[a-z]:|cipher\s+/w|diskpart)"
)

_CREDENTIAL_PATH_RE = re.compile(
    r"(?i)(\.env\b|api[_-]?keys?\.json|credentials?\.json|master_security\.key"
    r"|\bid_rsa\b|\bid_ed25519\b|\.netrc|\.git-credentials|\.aws[\\/]credentials"
    r"|\.kube[\\/]config|gh[\\/]hosts\.ya?ml|\.docker[\\/]config\.json)"
)

_CREDENTIAL_READ_RE = re.compile(
    r"(?i)\b(gh\s+auth\s+token|gh\s+auth\s+status\s+(-t|--show-token)"
    r"|(cat|type|more|get-content|printenv|env|echo)\b[^\n]*"
    r"(\.env\b|api[_-]?key|token|secret|password|credential))"
)


def is_blocked_command(text: str) -> bool:
    """True for commands that would print a stored credential (never approvable)."""
    try:
        return is_credential_disclosure_text(text)
    except Exception:
        return True


def is_high_risk_command(text: str) -> bool:
    """True for power-off, recursive delete, and disk-destructive commands."""
    try:
        return bool(_HIGH_RISK_COMMAND_RE.search(str(text or "")))
    except Exception:
        return False


def is_credential_disclosure_text(text: str) -> bool:
    """True when free text asks a tool to print a stored secret."""
    raw = str(text or "")
    if not raw.strip():
        return False
    try:
        import shlex as _shlex
        if _is_credential_print(_shlex.split(raw)):
            return True
    except Exception:
        pass
    return bool(_CREDENTIAL_READ_RE.search(raw))


def mentions_credential_path(text: str) -> bool:
    try:
        return bool(_CREDENTIAL_PATH_RE.search(str(text or "")))
    except Exception:
        return True


class PolicyGate:
    def __init__(self, enforce_planning: bool = True):
        self.enforce_planning = enforce_planning
        self._lock = threading.Lock()
        self._audit_log: List[Dict[str, Any]] = []

    def verify_approved_plan(self, plan_id: str, owner_user_id: Optional[int] = None) -> bool:
        """Verify plan_id against persisted approved_plans registry when plan enforcement is enabled."""
        pid = (plan_id or "").strip()
        if not pid or not re.match(r"^[a-zA-Z0-9_\-]{4,64}$", pid) or pid.lower() in ("none", "null", "undefined"):
            return False
        enforce_registry = (
            os.environ.get("RIYA_ENFORCE_PLAN_REGISTRY", "").strip().lower() in ("1", "true", "yes")
            or os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes")
        )
        if not enforce_registry:
            return True
        try:
            from security.database import get_security_db
            return get_security_db().is_plan_approved(pid, owner_user_id=owner_user_id)
        except Exception:
            return False

    def check_can_modify(self, path, is_create=False, enforce_planning=False):
        target = _resolved(path)
        if not _inside(target, BASE_DIR):
            raise PolicyViolationError(
                f"Self Modifier can only change files inside the application folder: {BASE_DIR}"
            )
        if _is_sensitive(target):
            raise PolicyViolationError(
                f"Modifying protected security or credential file is blocked: {target.name}"
            )
        return True

    def write_file(self, path, content, author="unknown", enforce_planning=False):
        target = _resolved(path)

        if not _inside(target, HOME_DIR):
            raise PolicyViolationError(
                "Code Helper can only save files inside your Windows user folder."
            )

        if _is_sensitive(target):
            raise PolicyViolationError(
                f"Writing to a protected security or credential file is blocked: {target.name}"
            )

        if target.exists() and target.is_dir():
            raise PolicyViolationError("The requested save path is a directory.")

        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(str(content), encoding="utf-8")
        return target

    def classify_openclaw_risk(self, args: List[str]) -> str:
        """Classify the risk level of an OpenClaw CLI command invocation."""
        if not args:
            return RiskTier.LOW_RISK

        # Credential disclosure is refused outright, before any help/version or
        # tier logic can downgrade it.
        if _is_credential_print(args):
            return RiskTier.DENIED

        # Check for read-only help/version flags
        is_help_or_ver = (
            args in (["--version"], ["-v"], ["plugins", "list"])
            or args[-1] in ("--help", "-h")
        )
        mutating_keywords = {
            "install", "uninstall", "add", "remove", "delete", "rm", "update",
            "upgrade", "set", "write", "send", "post", "execute", "exec", "eval",
            "restart", "kill", "stop", "create", "modify", "patch", "enable", "disable"
        }
        has_mutating_word = any(a.lower() in mutating_keywords for a in args)

        if is_help_or_ver and not has_mutating_word:
            return RiskTier.READ_ONLY

        first = args[0].lower() if args else ""
        second = args[1].lower() if len(args) > 1 else ""

        # Safe inspection & read operations
        if first in ("status", "doctor", "health", "info", "help"):
            return RiskTier.LOW_RISK
        if first in ("skills", "models") and second in ("list", "show", "get"):
            return RiskTier.LOW_RISK
        if first in ("plugins", "channels", "cron", "sessions") and second in ("list", "show", "status"):
            return RiskTier.LOW_RISK

        # Medium risk operations (read message logs, telemetry, channel events)
        if first == "message" and second in ("read", "history", "tail", "list"):
            return RiskTier.MEDIUM_RISK

        # High risk operations (channel mutation, skill installs, plugin toggles)
        if first == "plugins" and second in ("install", "uninstall", "enable", "disable"):
            return RiskTier.HIGH_RISK
        if first == "message" and second in ("send", "broadcast", "post"):
            return RiskTier.HIGH_RISK
        if first in ("cron", "scheduler") and second in ("add", "remove", "delete", "edit"):
            return RiskTier.HIGH_RISK
        if first in ("gateway", "server") and second in ("restart", "reload", "stop"):
            return RiskTier.HIGH_RISK
        if first in ("config", "secrets") and second in ("set", "delete", "write"):
            return RiskTier.HIGH_RISK

        # Critical: arbitrary execution, shell commands, or unclassified modifiers
        if first in ("shell", "eval", "exec", "run", "raw", "spawn", "sudo"):
            return RiskTier.CRITICAL
        if has_mutating_word:
            return RiskTier.HIGH_RISK

        return RiskTier.MEDIUM_RISK

    def validate_argument_paths(self, args: List[str]) -> None:
        """Scan OpenClaw arguments for sensitive paths, blocked filenames, and directory traversals."""
        for arg in args:
            clean_arg = str(arg).strip().strip("\"'").replace("\\", "/")
            base_name = Path(clean_arg).name.lower()

            # Check blocked filenames
            if base_name in _BLOCKED_NAMES:
                raise PolicyViolationError(
                    f"Access to sensitive file '{base_name}' is prohibited by Security PolicyGate."
                )

            # Check sensitive extensions
            if base_name.endswith((".key", ".secret", ".pem", ".p12", ".pfx")):
                raise PolicyViolationError(
                    f"Access to cryptographic key/secret '{base_name}' is blocked."
                )

            # Check blocked path segments
            parts = [p.lower() for p in Path(clean_arg).parts]
            for blocked in _BLOCKED_PARTS:
                if blocked.lower() in parts:
                    raise PolicyViolationError(
                        f"Access to protected directory segment '{blocked}' is prohibited."
                    )
            if "certs" in parts:
                raise PolicyViolationError(
                    "Access to internal certificate folders is prohibited."
                )

            # Directory traversal / out-of-workspace absolute path prevention
            if ".." in parts or Path(clean_arg).is_absolute():
                try:
                    resolved = Path(clean_arg).resolve()
                    if not _inside(resolved, BASE_DIR):
                        raise PolicyViolationError(
                            f"Path outside allowed application directory is blocked: '{clean_arg}'"
                        )
                except PolicyViolationError:
                    raise
                except Exception:
                    raise PolicyViolationError(f"Suspicious path traversal in argument: '{clean_arg}'")

            # Check protected system files
            if base_name in ("passwd", "shadow", "hosts", "sam", "system", "security"):
                raise PolicyViolationError(
                    f"Access to protected system file '{base_name}' is prohibited."
                )

    def validate_openclaw_command(
        self,
        command: str,
        args: List[str],
        parameters: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        """
        Validate OpenClaw command execution against security rules.
        Enforces argument sanitation, path protection, risk classification,
        plan ID requirements, and audit logging.
        Fails closed on any security violation.
        """
        if not command or not args:
            raise PolicyViolationError("Command arguments cannot be empty.")

        params = parameters or {}
        plan_id = str(params.get("plan_id", "")).strip()

        # Block shell chaining / injection characters in arguments
        injection_patterns = [";", "&&", "||", "|", "`", "$("]
        for arg in args:
            for pat in injection_patterns:
                if pat in arg:
                    err = f"Command injection character sequence '{pat}' detected in argument '{arg}'."
                    self.log_audit(
                        event_type="openclaw_blocked",
                        command=command,
                        risk_tier=RiskTier.CRITICAL,
                        plan_id=plan_id,
                        decision="BLOCKED",
                        details=err
                    )
                    raise PolicyViolationError(err)

        # Validate arguments for sensitive paths
        try:
            self.validate_argument_paths(args)
        except PolicyViolationError as pve:
            self.log_audit(
                event_type="openclaw_blocked",
                command=command,
                risk_tier=RiskTier.CRITICAL,
                plan_id=plan_id,
                decision="BLOCKED",
                details=str(pve)
            )
            raise

        # Classify risk level
        risk_tier = self.classify_openclaw_risk(args)

        # Credential disclosure: no plan_id, no user confirmation, no execution.
        if risk_tier == RiskTier.DENIED:
            err = ("Credential-printing command refused: this subcommand discloses a stored "
                   "secret and cannot be approved or executed.")
            self.log_audit(
                event_type="credential_disclosure_denied",
                command=command,
                risk_tier=RiskTier.DENIED,
                plan_id=plan_id,
                decision="DENIED",
                details=f"{err} Arguments: {args}"
            )
            raise PolicyViolationError(err)

        # Plan ID governance
        if (self.enforce_planning or params.get("enforce_planning", True)) and risk_tier in (RiskTier.HIGH_RISK, RiskTier.CRITICAL):
            if not plan_id:
                err = f"High-risk OpenClaw operation '{args[0]}' requires an approved Plan ID before execution."
                self.log_audit(
                    event_type="openclaw_blocked",
                    command=command,
                    risk_tier=risk_tier,
                    plan_id=plan_id,
                    decision="BLOCKED",
                    details=err
                )
                raise PolicyViolationError(err)
            if not re.match(r"^[a-zA-Z0-9_\-]{4,64}$", plan_id) or plan_id.lower() in ("none", "null", "undefined"):
                err = f"Invalid Plan ID format '{plan_id}'. Must be an approved plan identifier (e.g. 'plan_12345678' or 'PLAN-2026-001')."
                self.log_audit(
                    event_type="openclaw_blocked",
                    command=command,
                    risk_tier=risk_tier,
                    plan_id=plan_id,
                    decision="BLOCKED",
                    details=err
                )
                raise PolicyViolationError(err)
            if not self.verify_approved_plan(plan_id, owner_user_id=params.get("owner_user_id")):
                err = f"Plan ID '{plan_id}' is not registered as an approved, unexpired plan."
                self.log_audit(
                    event_type="openclaw_blocked",
                    command=command,
                    risk_tier=risk_tier,
                    plan_id=plan_id,
                    decision="BLOCKED",
                    details=err,
                )
                raise PolicyViolationError(err)

        decision = "ALLOWED" if risk_tier == RiskTier.READ_ONLY else "APPROVAL_REQUIRED"

        # Audit log the validation
        self.log_audit(
            event_type="openclaw_validate",
            command=command,
            risk_tier=risk_tier,
            plan_id=plan_id,
            decision=decision,
            details=f"Arguments: {args}"
        )

        return {
            "allowed": True,
            "risk_tier": risk_tier,
            "plan_id": plan_id,
            "requires_approval": risk_tier != RiskTier.READ_ONLY,
            "command": command,
            "args": args,
        }

    def log_audit(
        self,
        event_type: str,
        command: str,
        risk_tier: str,
        plan_id: str = "",
        decision: str = "ALLOWED",
        details: str = ""
    ) -> Dict[str, Any]:
        """Record a structured security audit entry."""
        entry = {
            "timestamp": datetime.now().isoformat(),
            "event_type": event_type,
            "command": str(command)[:500],
            "risk_tier": risk_tier,
            "plan_id": plan_id or "N/A",
            "decision": decision,
            "details": str(details)[:1000]
        }
        with self._lock:
            self._audit_log.append(entry)
            if len(self._audit_log) > 500:
                self._audit_log.pop(0)

        # Best effort attempt to record in security database audit logs
        try:
            from security.database import get_security_db
            db = get_security_db()
            with db.get_connection() as conn:
                conn.execute("""
                    INSERT INTO auth_events (event_type, username, ip_address, user_agent, status, details, created_at)
                    VALUES (?, ?, '127.0.0.1', 'PolicyGate', ?, ?, ?);
                """, (event_type, f"RIYA_Agent [Plan: {plan_id or 'none'}]", decision, f"Risk: {risk_tier} | {command}", entry["timestamp"]))
                conn.commit()
        except Exception:
            pass

        return entry

    def get_audit_log(self, limit: int = 50) -> List[Dict[str, Any]]:
        """Retrieve recent security audit log entries."""
        with self._lock:
            return list(self._audit_log[-limit:])

    def clear_audit_log(self) -> None:
        """Clear in-memory audit log entries (for testing)."""
        with self._lock:
            self._audit_log.clear()


_GATE = PolicyGate(enforce_planning=True)


def get_policy_gate():
    return _GATE
