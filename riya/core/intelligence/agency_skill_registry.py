"""
JARVIS Agency Skill Registry
Read-only discovery and loading of Agency Agents Markdown instructions.
Agency content is guidance only; it is never executed as Python code.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class AgencySkill:
    skill_id: str
    name: str
    description: str
    category: str
    file_path: Path


class AgencySkillRegistry:
    def __init__(self, repository_root: str | Path | None = None):
        project_root = Path(__file__).resolve().parents[2]
        self.repository_root = (
            Path(repository_root).resolve()
            if repository_root
            else (project_root / "vendor" / "agency-agents").resolve()
        )
        self._skills: dict[str, AgencySkill] = {}
        self.refresh()

    @staticmethod
    def _parse_frontmatter(content: str) -> dict[str, str] | None:
        lines = content.splitlines()

        if not lines or lines[0].strip() != "---":
            return None

        try:
            end = lines.index("---", 1)
        except ValueError:
            return None

        metadata = {}
        for line in lines[1:end]:
            match = re.match(r"^\s*(name|description)\s*:\s*(.*?)\s*$", line)
            if not match:
                continue

            key, value = match.groups()
            value = value.strip()

            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]

            metadata[key] = value

        return metadata if metadata.get("name") else None

    def refresh(self) -> int:
        """Discover valid specialist Markdown files without executing them."""
        self._skills.clear()

        if not self.repository_root.is_dir():
            return 0

        divisions_file = self.repository_root / "divisions.json"

        try:
            divisions_data = json.loads(
                divisions_file.read_text(encoding="utf-8-sig")
            )
            divisions = divisions_data.get("divisions", {})
        except (OSError, json.JSONDecodeError, AttributeError):
            return 0

        for category in divisions:
            category_dir = self.repository_root / category

            if not category_dir.is_dir():
                continue

            for file_path in category_dir.rglob("*.md"):
                try:
                    resolved_path = file_path.resolve()
                    resolved_path.relative_to(self.repository_root)
                    content = resolved_path.read_text(
                        encoding="utf-8-sig",
                        errors="replace"
                    )
                except (OSError, ValueError):
                    continue

                metadata = self._parse_frontmatter(content)
                if not metadata:
                    continue

                skill_id = resolved_path.relative_to(
                    self.repository_root
                ).with_suffix("").as_posix()

                self._skills[skill_id] = AgencySkill(
                    skill_id=skill_id,
                    name=metadata["name"],
                    description=metadata.get("description", ""),
                    category=category,
                    file_path=resolved_path,
                )

        return len(self._skills)

    def list_skills(self, category: str | None = None) -> list[AgencySkill]:
        skills = list(self._skills.values())

        if category:
            skills = [
                skill for skill in skills
                if skill.category.lower() == category.lower()
            ]

        return sorted(skills, key=lambda item: (item.category, item.name))

    def search(self, query: str, limit: int = 10) -> list[AgencySkill]:
        """Search specialist names, descriptions and categories."""
        terms = [term.lower() for term in query.split() if term]
        if not terms:
            return []

        scored = []

        for skill in self._skills.values():
            name = skill.name.lower()
            description = skill.description.lower()
            category = skill.category.lower()

            score = sum(
                4 if term in name else
                2 if term in description else
                1 if term in category else 0
                for term in terms
            )

            if score:
                scored.append((score, skill))

        scored.sort(key=lambda item: (-item[0], item[1].name))
        return [skill for _, skill in scored[:max(1, limit)]]

    def load_instructions(self, skill_id: str) -> str | None:
        """Load a registered skill's Markdown body. Never executes its content."""
        skill = self._skills.get(skill_id)
        if not skill:
            return None

        try:
            content = skill.file_path.read_text(
                encoding="utf-8-sig",
                errors="replace"
            )
        except OSError:
            return None

        lines = content.splitlines()

        if lines and lines[0].strip() == "---":
            try:
                end = lines.index("---", 1)
                return "\n".join(lines[end + 1:]).strip()
            except ValueError:
                return None

        return None

    def get_skill(self, skill_id: str) -> AgencySkill | None:
        return self._skills.get(skill_id)

    @property
    def count(self) -> int:
        return len(self._skills)
