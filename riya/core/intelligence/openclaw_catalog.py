"""
JARVIS OpenClaw Catalog
Read-only discovery of OpenClaw agent skills and plugin manifests that live in
vendor/openclaw-agents. Skills are Markdown guidance and plugins are Node/TypeScript
packages, so nothing here is ever imported or executed: files are only read.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

_MAX_READ_BYTES = 400_000
_FM_LINE = re.compile(r"^(name|description)\s*:\s*(.*?)\s*$")


@dataclass(frozen=True)
class OpenClawSkill:
    skill_id: str       # e.g. "agent/autoreview", "bundled/github", "ext/discord/discord"
    name: str
    description: str
    source: str         # "agent" | "bundled" | "extension"
    file_path: Path


@dataclass(frozen=True)
class OpenClawPlugin:
    plugin_id: str
    name: str
    description: str
    categories: tuple
    path: Path


def _read(path: Path) -> str | None:
    try:
        with path.open("rb") as fh:
            return fh.read(_MAX_READ_BYTES).decode("utf-8-sig", errors="replace")
    except OSError:
        return None


def _frontmatter(content: str) -> tuple[dict, str]:
    lines = content.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, content
    try:
        end = lines.index("---", 1)
    except ValueError:
        return {}, content
    meta: dict[str, str] = {}
    for line in lines[1:end]:
        m = _FM_LINE.match(line)  # top-level keys only (no leading indent)
        if not m:
            continue
        key, value = m.groups()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        meta[key] = value
    return meta, "\n".join(lines[end + 1:]).strip()


class OpenClawCatalog:
    def __init__(self, repository_root: str | Path | None = None):
        project_root = Path(__file__).resolve().parents[2]
        self.root = (
            Path(repository_root).resolve()
            if repository_root
            else (project_root / "vendor" / "openclaw-agents").resolve()
        )
        self._skills: dict[str, OpenClawSkill] = {}
        self._plugins: dict[str, OpenClawPlugin] = {}
        self.refresh()

    # ---- discovery -------------------------------------------------------
    def _inside_root(self, path: Path) -> Path | None:
        try:
            resolved = path.resolve()
            resolved.relative_to(self.root)
            return resolved
        except (OSError, ValueError):
            return None

    def _add_skill(self, prefix: str, source: str, skill_md: Path, fallback: str) -> None:
        resolved = self._inside_root(skill_md)
        if not resolved:
            return
        content = _read(resolved)
        if content is None:
            return
        meta, _ = _frontmatter(content)
        name = meta.get("name") or fallback
        skill_id = f"{prefix}/{fallback}"
        self._skills[skill_id] = OpenClawSkill(
            skill_id, name, meta.get("description", ""), source, resolved
        )

    def refresh(self) -> int:
        self._skills.clear()
        self._plugins.clear()
        if not self.root.is_dir():
            return 0

        for skill_md in sorted((self.root / ".agents" / "skills").glob("*/SKILL.md")):
            self._add_skill("agent", "agent", skill_md, skill_md.parent.name)
        for skill_md in sorted((self.root / "skills").glob("*/SKILL.md")):
            self._add_skill("bundled", "bundled", skill_md, skill_md.parent.name)

        ext_root = self.root / "extensions"
        if ext_root.is_dir():
            for ext in sorted(p for p in ext_root.iterdir() if p.is_dir()):
                for skill_md in sorted((ext / "skills").glob("*/SKILL.md")):
                    self._add_skill(f"ext/{ext.name}", "extension", skill_md, skill_md.parent.name)
                manifest = ext / "openclaw.plugin.json"
                resolved = self._inside_root(manifest)
                text = _read(resolved) if resolved else None
                if text is None:
                    continue
                try:
                    data = json.loads(text)
                except json.JSONDecodeError:
                    continue
                if not isinstance(data, dict):
                    continue
                pid = str(data.get("id") or ext.name)
                self._plugins[pid] = OpenClawPlugin(
                    pid,
                    str(data.get("name") or pid),
                    str(data.get("description") or ""),
                    tuple(str(c) for c in data.get("categories", []) if c),
                    resolved.parent,
                )
        return len(self._skills)

    # ---- queries ---------------------------------------------------------
    @staticmethod
    def _score(terms: list[str], *fields: str) -> int:
        weights = (4, 2, 1)
        total = 0
        for term in terms:
            for w, text in zip(weights, fields):
                if term in text.lower():
                    total += w
                    break
        return total

    def search_skills(self, query: str, limit: int = 5) -> list[OpenClawSkill]:
        terms = [t.lower() for t in query.split() if t]
        if not terms:
            return []
        scored = [(self._score(terms, s.name, s.description, s.skill_id), s)
                  for s in self._skills.values()]
        scored = [x for x in scored if x[0]]
        scored.sort(key=lambda x: (-x[0], x[1].skill_id))
        return [s for _, s in scored[:max(1, limit)]]

    def search_plugins(self, query: str, limit: int = 8) -> list[OpenClawPlugin]:
        terms = [t.lower() for t in query.split() if t]
        if not terms:
            return []
        scored = [(self._score(terms, p.name, p.description, " ".join(p.categories) + " " + p.plugin_id), p)
                  for p in self._plugins.values()]
        scored = [x for x in scored if x[0]]
        scored.sort(key=lambda x: (-x[0], x[1].plugin_id))
        return [p for _, p in scored[:max(1, limit)]]

    def load_instructions(self, skill_id: str) -> str | None:
        skill = self._skills.get(skill_id)
        if not skill:
            return None
        content = _read(skill.file_path)
        if content is None:
            return None
        _, body = _frontmatter(content)
        return body or None

    def get_skill(self, skill_id: str) -> OpenClawSkill | None:
        return self._skills.get(skill_id)

    def list_skills(self, source: str | None = None) -> list[OpenClawSkill]:
        items = self._skills.values()
        if source:
            items = [s for s in items if s.source == source]
        return sorted(items, key=lambda s: s.skill_id)

    def list_plugins(self) -> list[OpenClawPlugin]:
        return sorted(self._plugins.values(), key=lambda p: p.plugin_id)

    @property
    def skill_count(self) -> int:
        return len(self._skills)

    @property
    def plugin_count(self) -> int:
        return len(self._plugins)
