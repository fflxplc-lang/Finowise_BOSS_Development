"""
actions/save_boss_details.py — Saves Boss's Favorites, Work Location, Address, Contacts, etc.
Stores information permanently in memory/long_term.json using the canonical memory manager
while preserving backward compatibility for legacy boss_profile readers.
"""
from datetime import datetime
from pathlib import Path
from memory.memory_manager import load_memory, save_memory, update_memory


def _get_memory_path() -> Path:
    from memory import memory_manager
    return memory_manager.MEMORY_PATH


_CAT_MAP = {
    "favorites":       ("favorites",       "favorites",  "Favorite"),
    "favorite":        ("favorites",       "favorites",  "Favorite"),
    "locations":       ("locations",       "locations",  "Location"),
    "location":        ("locations",       "locations",  "Location"),
    "address":         ("locations",       "locations",  "Location"),
    "work_location":   ("locations",       "locations",  "Location"),
    "contacts":        ("contact_details", "contacts",   "Contact"),
    "contact":         ("contact_details", "contacts",   "Contact"),
    "contact_details": ("contact_details", "contacts",   "Contact"),
    "phone":           ("contact_details", "contacts",   "Contact"),
    "email":           ("contact_details", "contacts",   "Contact"),
    "preferences":     ("preferences",     "preferences","Preference"),
    "pref":            ("preferences",     "preferences","Preference"),
    "identity":        ("identity",        "identity",   "Identity"),
    "projects":        ("projects",        "projects",   "Project"),
    "relationships":   ("relationships",   "relationships", "Relationship"),
    "wishes":          ("wishes",          "wishes",     "Wish"),
}


def save_boss_details(parameters=None, player=None, session_memory=None, speak=None):
    params = parameters or {}
    raw_cat = (params.get("category") or "notes").lower().strip()
    key = (params.get("key") or "detail").strip()
    value = (params.get("value") or "").strip()
    if not value and "text" in params:
        value = str(params.get("text") or "").strip()
    if not value:
        return "Boss, kripya wo detail ya value batayein jo save karni hai."

    canon_cat, bp_subcat, label = _CAT_MAP.get(raw_cat, ("notes", "notes", "Note"))
    today_str = datetime.now().strftime("%Y-%m-%d")

    try:
        # 1. Write through canonical memory_manager so prompt & recall_memory see it immediately
        memory = update_memory({
            canon_cat: {
                key: {"value": value, "updated": today_str}
            }
        })
        # 2. Keep legacy boss_profile mirror updated for any caller reading boss_profile directly
        bp = memory.setdefault("boss_profile", {})
        if isinstance(bp, dict):
            sub = bp.setdefault(bp_subcat, {})
            if isinstance(sub, dict):
                sub[key] = value
                save_memory(memory)

        saved_msg = f"{label} '{key}' saved as '{value}'"
        if player:
            player.write_log(f"[Memory] Saved {saved_msg}")
                # Mirror into root long_term.json
        try:
            import json as _json
            from memory.memory_manager import BASE_DIR
            lt_file = BASE_DIR / "long_term.json"
            if lt_file.exists():
                lt_data = _json.loads(lt_file.read_text(encoding="utf-8"))
                lt_data[key] = value
                lt_file.write_text(_json.dumps(lt_data, indent=2, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
        return f"Maine note kar liya hai Boss! Ab se yeh rule strictly follow hoga. Maine aapka {key} permanent memory mein save kar liya hai: '{value}'."
    except Exception as e:
        return f"Memory save error: {e}"


TOOL = {
    "name": "save_boss_details",
    "description": (
        "Saves Boss's favorites, work location, home address, contact details, or personal preferences "
        "permanently into long-term memory. Call whenever Boss says 'save my favorite...', 'save my work location', "
        "'my address is...', or 'my phone number is...'."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "category": {
                "type": "STRING",
                "description": "Category: 'favorites' | 'locations' | 'contact_details' | 'preferences' | 'notes'"
            },
            "key": {
                "type": "STRING",
                "description": "Field name, e.g. 'work_location', 'home_address', 'phone_number', 'favorite_dish'"
            },
            "value": {
                "type": "STRING",
                "description": "The information or detail to save"
            }
        },
        "required": ["key", "value"]
    },
    "handler": save_boss_details,
}
