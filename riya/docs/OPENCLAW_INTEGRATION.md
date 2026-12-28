# OpenClaw library in Riya

Location: `vendor/openclaw-agents/` (skills, plugin manifests and the rest of the OpenClaw repo; `node_modules` omitted).

Wiring (read-only; nothing from OpenClaw is ever imported or executed):
- `core/intelligence/openclaw_catalog.py` indexes `.agents/skills`, `skills/`, `extensions/*/skills` and `extensions/*/openclaw.plugin.json`.
- `actions/openclaw_skills.py` exposes the tool `openclaw_skills` (auto-discovered, also listed in `actions/_manifest.json`).
  Actions: `search_skills`, `read_skill`, `search_plugins`, `list_plugins`, `stats`.

Plugins are catalogued only: they are Node/TypeScript and cannot run inside Riya's Python plugin loader.
To run one, use OpenClaw itself (`pnpm install` in `vendor/openclaw-agents`).

## Riya uses these on her own
- `main.py` adds a "RIYA SKILLS AND PLUGINS" instruction to her system prompt: for any real task she searches `openclaw_skills` first, reads the matching skill, and does the work with her existing tools.
- `actions/openclaw_runtime.py` adds the tool `openclaw_run`, which runs OpenClaw CLI commands (plugins, channels, memory, etc.).
  Every run appears on the HUD and only executes after you press CONFIRM.

One-time setup for `openclaw_run` (Node 24.16+ below 25, or 26.1+):
    cd vendor/openclaw-agents
    pnpm install
    pnpm build
Until then Riya still uses all skills, and `openclaw_run` tells her what is missing.
