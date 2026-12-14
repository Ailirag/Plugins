# Universal Engineering Agent Skills

Compact, high-signal `SKILL.md` pack for coding agents (Antigravity, DeepSeek Harness, Codex, Claude Code, Cursor), combining proven practices from `obra/superpowers`, `mattpocock/skills`, and `garrytan/gstack` with an explicit **Entry-Point Inventory & Untrusted-Boundary QA** protocol.

## Included Skills

| Skill | Phase | Purpose |
|---|---|---|
| `eng-grill-spec` | Pre-code | Short targeted grilling, compact `SPEC.md`, Entry-Point Inventory, engineering plan review |
| `systematic-debug-tdd` | Build / Fix | 4-phase root-cause debugging + Red-Green-Refactor TDD + mock anti-patterns |
| `boundary-qa` | QA / Acceptance | Mandatory coverage of every entry point (UI, HTTP API, **LLM/MCP tools**, CLI, IPC) + dirty-input fuzz matrix + contract-fidelity mocks |
| `adversarial-review` | Review / Gate | Fresh-evidence completion law, clean-context review, anti-sycophancy feedback loop |
| `release-hygiene` | Ship | Deslop/diff audit, build & mirror parity, public-repo safety check, destructive-command guard |

## Installation

Copy the skill folders into your agent's global skills directory:
- **Antigravity:** `~/.gemini/config/skills/`
- **Codex:** `~/.codex/skills/`
- **DSH / Shared Agents:** `~/.agents/skills/`
- **Claude Code:** `~/.claude/skills/`
