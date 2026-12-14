---
name: eng-grill-spec
description: Pre-code grilling, specification alignment, Entry-Point Inventory, and engineering plan review (combines mattpocock/skills grill-with-docs + gstack plan-eng-review). Use before starting any non-trivial feature, redesign, or multi-module change to surface edge cases, lock contracts, and prevent rework.
---

# Engineering Grill & Spec (`eng-grill-spec`)

**Core principle:** 5 minutes of structured grilling before coding saves hours of rework and missed edge cases.

## When to Use
- Starting a new feature, plugin, MCP tool, API endpoint, or refactor with ambiguous requirements.
- Changing data schemas, storage layouts, auth/permissions, or public contracts.
- Skip for trivial 1-line typos or already-specified bug fixes (use `systematic-debug-tdd` instead).

## Phase 1. Targeted Grill (Max 1–2 short rounds)
Instead of coding on assumptions, ask focused questions with a recommended default for each branch:
1. **Goal & Non-Goals:** What is explicitly *out* of scope?
2. **Entry Points (Surfaces):** How will callers invoke this? (UI, HTTP/WS API, **LLM/MCP tools**, CLI, IPC, config/files, cron/events).
3. **Failure & Edge Modes:** What should happen on missing/malformed input, timeouts, concurrency/races, offline/partial failure, or stale state?
4. **Compatibility & State:** Is migration of old persisted state required, or is reset acceptable?

## Phase 2. Materialize Compact Spec (`SPEC.md` or Plan)
Before writing production code, lock down:
- **Entry-Point Inventory:** Every public surface + exact input/output contract (required fields, types, error codes).
- **Invariants:** Rules that must NEVER break (e.g., no `TypeError` on untrusted input, no silent data loss, no widening of permissions/cwd).
- **Acceptance Oracles:** Exact commands and observable assertions that will prove "done".

## Phase 3. Engineering Plan Review (`plan-eng-review` Checklist)
Quickly audit the plan before editing code:
- [ ] **Concurrency & Ordering:** Can two calls race on the same resource, lock, file, or revision?
- [ ] **Boundary Validation:** Is every external input (including LLM tool calls!) validated *before* string/path/DB/FS calls?
- [ ] **Timeouts & Cleanup:** Are timers, child processes, temp dirs, and locks always cleaned up in `finally`?
- [ ] **Blast Radius:** What existing callers, tests, or sibling plugins/mirrors could break?
- [ ] **Smallest Clean Slice:** Are we avoiding over-engineering and unnecessary abstractions?
