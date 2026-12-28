"""actions/plugin_control.py — Open and control plugins manager / creator from voice or text commands."""

TOOL = {
    "name": "manage_plugins",
    "description": (
        "Open the Plugin Manager, create a new plugin/skill, or browse and select a plugin file. "
        "Use this when the user says 'open plugins', 'create plugin', 'plugin manager', 'select plugin', "
        "'manage skills', or asks to plug in a new tool."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": "The action to perform: 'open' (open manager), 'create' (open plugin creator), or 'list'",
            }
        },
        "required": [],
    },
}

def _list_plugins_summary() -> str:
    """List actual Python plugins and OpenClaw catalog manifest counts (works headlessly)."""
    from pathlib import Path
    base = Path(__file__).resolve().parent.parent
    lines = ["Plugins Inventory:"]
    try:
        from core.plugin_loader import discover_plugins
        reg = discover_plugins(base / "plugins", core_tool_names=set(), logger=lambda _m: None)
        ui_list = reg.list_for_ui()
        if ui_list:
            for p in ui_list:
                state = "enabled" if p.get("enabled") else ("disabled" if p.get("valid") else f"invalid: {p.get('error')}")
                lines.append(f"- [Python Plugin] {p['name']} ({p['file']}): {state} — {p.get('description', '')}")
        else:
            lines.append("- No Python plugins found in plugins/.")
    except Exception as exc:
        lines.append(f"- Python plugin scan failed: {exc}")

    try:
        from core.intelligence.openclaw_catalog import OpenClawCatalog
        cat = OpenClawCatalog(base / "vendor" / "openclaw-agents")
        dist_built = (base / "vendor" / "openclaw-agents" / "dist").is_dir()
        lines.append(
            f"- [OpenClaw Catalog] {cat.plugin_count} Node/TS plugin manifests "
            f"(runtime built: {'YES' if dist_built else 'NO — dist/ missing'})"
        )
    except Exception as exc:
        lines.append(f"- OpenClaw plugin catalog scan failed: {exc}")

    return "\n".join(lines)


def run(parameters: dict, player=None, session_memory=None) -> str:
    action = str((parameters or {}).get("action", "open")).lower().strip()
    if action in ("list", "show", "status", "inventory"):
        return _list_plugins_summary()

    if not player:
        return _list_plugins_summary() + "\n\n(Visual Plugin Manager window is unavailable in headless mode.)"

    try:
        if "create" in action:
            if hasattr(player, "_open_plugin_creator"):
                player._open_plugin_creator()
                return "Boss, I have opened the Plugin Creator so you can write and plug in your new tool."
        if hasattr(player, "_open_plugin_manager"):
            player._open_plugin_manager()
            return "Boss, I have opened the Plugin Manager. You can select, create, or manage your plugins directly."
        return "Boss, Plugin Manager is not accessible in this mode.\n\n" + _list_plugins_summary()
    except Exception as e:
        return f"Boss, could not open Plugin Manager: {e}"


TOOL["handler"] = run
