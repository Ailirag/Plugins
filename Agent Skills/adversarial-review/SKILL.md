---
name: adversarial-review
description: Independent clean-context code review, anti-sycophancy review reception, and evidence-gated completion verification (adapted from obra/superpowers requesting-code-review + receiving-code-review + verification-before-completion). Use before claiming any task done, before committing/shipping, or when processing review/audit feedback.
---

# Adversarial Review & Verification Gate (`adversarial-review`)

## Part 1. Iron Law of Completion (`verification-before-completion`)

```
NO COMPLETION CLAIMS WITHOUT FRESH VERIFICATION EVIDENCE
```

Before claiming tests pass, build succeeds, bug is fixed, or work is ready:
1. **IDENTIFY** the exact command(s) that prove every claim.
2. **RUN** the full command fresh **after** the last edit (never rely on a previous run or "should pass").
3. **READ** the full output, exit code, and pass/fail/skip counts.
4. **VERIFY** that every claim matches actual output — if anything failed or was skipped, report it plainly.

## Part 2. Independent Clean-Context Review (`requesting-code-review`)
For non-trivial changes, perform a review pass with a fresh lens (subagent or second model, e.g. read-only Codex audit) checking:
1. **Entry-Point Coverage:** Does every surface in the Entry-Point Inventory have positive + negative tests?
2. **Raw Crash Audit:** Search touched files for unguarded `.startsWith`, `.trim`, `.split`, `.map`, `JSON.parse`, `path.*`, `fs.*` on external input.
3. **State & Concurrency:** Stale revisions, partial failures, unclosed resources, temp file leaks.
4. **Scope & Parity:** No unrelated edits, no forgotten build artifacts, all target copies/mirrors in sync.

## Part 3. Anti-Sycophancy Feedback Loop (`receiving-code-review`)
When receiving feedback from a human, reviewer, or audit tool:
1. **READ** the entire comment without reacting.
2. **VERIFY** the claim directly against the actual codebase and runtime.
3. **EVALUATE** technical soundness for *this* codebase (do not blindly break working invariants).
4. **RESPOND** with concise technical facts — either implement with a test, or push back with evidence.

**Forbidden performative filler:** Never write *"You're absolutely right!"*, *"Great point!"*, *"Excellent catch!"*. State the technical fact and act.
