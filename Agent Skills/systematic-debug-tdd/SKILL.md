---
name: systematic-debug-tdd
description: Four-phase root-cause debugging and Red-Green-Refactor TDD with mock anti-patterns (adapted from obra/superpowers systematic-debugging + test-driven-development). Use whenever diagnosing any bug, test failure, crash, or implementing new logic.
---

# Systematic Debugging & TDD (`systematic-debug-tdd`)

## Iron Laws
1. **NO FIXES WITHOUT ROOT CAUSE INVESTIGATION FIRST.** Symptom patches are failure.
2. **NO PRODUCTION FIX WITHOUT A FAILING REPRODUCTION TEST FIRST** (whenever testable).

## Part A. Four-Phase Root-Cause Debugging

### Phase 1. Reproduce & Gather Evidence
- Read the **exact** error message, stack trace, and failing input — do not paraphrase or guess.
- Reproduce reliably with the smallest possible command or isolated test.
- Trace the data flow backward from the crash site to the exact boundary where invalid state entered.

### Phase 2. Isolate the Root Cause
- Compare working vs. failing paths (e.g., UI path vs. LLM-tool path, mocked host vs. real host).
- Form **one** falsifiable hypothesis. Verify it directly in code/runtime before editing anything.
- **Stop-rule:** If 2 consecutive fix attempts fail, STOP patching — your mental model of the root cause is wrong. Re-read the code and runtime state from scratch.

### Phase 3. Red-Green-Refactor Fix
1. **RED:** Write a minimal regression test that reproduces the exact failure (including strict host-fidelity mocks if a real host method like `fs.resolve` throws on `undefined`). Run it and confirm it **fails for the right reason**.
2. **GREEN:** Implement the cleanest minimal fix at the root cause (not a band-aid downstream). Run the test and confirm it **passes**.
3. **REFACTOR:** Keep code clean, remove dead branches, and re-run the full relevant suite.

### Phase 4. Blast-Radius Check
- Check all sibling code paths for the same class of bug (e.g., if `save_item` crashed on missing `cwd`, check `save_workflow`, `save_draft`, `move_item`, `start_item`, etc.).

## Part B. Testing Anti-Patterns (Strictly Forbidden)
- **Soft Mocks:** Mocking a dependency to be more forgiving than the real host (e.g., `path.resolve` swallowing `undefined` when real `fs.resolve` calls `.startsWith()`).
- **Testing the Mock:** Asserting only that a mock was called without verifying real behavior/state.
- **Happy-Path-Only Tests:** Writing tests only after code exists with valid payloads that never exercise validation or error branches.
- **Silent Catch / Swallowed Assertions:** Wrapping assertions in `try/catch` that hides failures.
