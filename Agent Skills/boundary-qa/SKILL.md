---
name: boundary-qa
description: Universal Entry-Point Inventory, Untrusted-Boundary Fuzz Matrix, Contract-Fidelity Mocks, and live smoke protocol to eliminate blind spots between UI tests, mocks, and real callers (especially LLM/MCP tools, HTTP APIs, CLI, and IPC). Use before finishing any feature, bugfix, or release — pairs with product-acceptance for full UI/domain QA.
---

# Boundary QA & Entry-Point Protocol (`boundary-qa`)

**Why this exists:** Projects with 500+ passing unit tests and green Playwright UI tests still break in production when an untested entry point (e.g., an LLM/MCP tool, HTTP endpoint, CLI flag, or IPC handler) receives an incomplete or malformed payload and crashes with `TypeError: Cannot read properties of undefined`.

## Step 1. Build the Entry-Point Inventory (Mandatory)
List **every** public surface in the project/change. No surface may be skipped:

| Surface | Examples | Required Coverage |
|---|---|---|
| **UI** | Buttons, forms, drawers, modals | Happy path + empty/invalid form + visual PNG check |
| **HTTP / WS API** | REST routes, RPC actions, SSE | Happy path + auth + `400` validation + `0` HTTP 5xx |
| **LLM / MCP Tools** | `ctx.tools.register`, MCP handlers, `agentOperate` | **Every action** tested with minimal valid payload + dirty/incomplete payload matrix |
| **CLI / Scripts** | Args, env vars, stdin, exit codes | Missing args, spaces/Cyrillic paths, non-zero exit on error |
| **Extensions / IPC / Events** | Plugin hooks, message handlers, webhooks | Missing/stale IDs, duplicate events, concurrent calls |
| **Persistence / Config** | JSON/YAML/SQLite loaders, migrations | Corrupt/empty/missing file, version mismatch |

## Step 2. Untrusted-Boundary Fuzz Matrix (For Every Action / Endpoint / Tool)
Run a single parameterized negative test suite across **every** public action/tool/endpoint with:
1. `undefined`, `null`, `{}` (empty input)
2. **Flat / unwrapped payload** (fields passed at top level instead of nested wrapper like `item:` / `data:`)
3. **Missing each required field** one by one
4. **Wrong types** for string/path/id/object fields (`123`, `true`, `[]`, `{}`, `""`, `"   "`)
5. **Hostile values:** path traversal (`../`), relative path where absolute is required, unknown ID, stale revision

### Strict Oracle
- **PASS:** Throws/returns a structured validation error (`400` / `ok: false` / `INVALID_*`) naming the missing or invalid field.
- **FAIL (P0/P1 Blocker):** Any raw `TypeError` (`Cannot read properties of undefined`, `is not a function`, `ERR_INVALID_ARG_TYPE`), `ReferenceError`, unhandled rejection, or `HTTP 500`.

## Step 3. Contract-Fidelity Mocks
- Any mock of a host/OS/SDK dependency (`fs.resolve`, `fetch`, DB client, shell, registry) **MUST enforce the same type/null strictness as the real host** (e.g., calling `.startsWith()` or throwing on non-string args).
- Never let a mock silently coerce `undefined` into `""` or `process.cwd()` unless the real host guarantees it.

## Step 4. Schema-to-Handler Parity (Especially for LLM/MCP Tools)
- Tool descriptions and JSON schemas must explicitly name required fields and nesting shape (avoid opaque `{ type: 'object', additionalProperties: true }` without documenting required keys).
- Handler validation must run **before** any `.startsWith()`, `.trim()`, `path.*`, `fs.*`, or external service call.

## Step 5. Live Surface Smoke
- Verify at least one real end-to-end call per changed surface (not only UI — also real tool/API/CLI invocation).
- For full multi-profile UI/Desktop/1C/Docker/SQL release acceptance, run `product-acceptance` alongside this skill.
