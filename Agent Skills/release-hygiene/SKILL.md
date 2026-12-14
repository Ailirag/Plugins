---
name: release-hygiene
description: Pre-commit and pre-release hygiene: AI-slop cleanup (deslop), mirror/version parity, workspace cleanliness, and destructive-command safety (adapted from gstack careful + deslop + document-release and superpowers finishing-a-development-branch). Use before committing, pushing, or publishing any release.
---

# Release Hygiene & Safety (`release-hygiene`)

## 1. Deslop & Diff Audit
Before staging/committing:
- Run `git status -sb` and `git diff --stat`.
- Remove unused imports, leftover debug logs, dead helper functions, and duplicate boilerplate introduced during iteration.
- Confirm **zero** stray scratch/temp artifacts (`.dsh/`, `.tmp/`, `*.log`, `__pycache__`, untracked test outputs) remain in the repo.

## 2. Build, Version & Mirror Parity
- If the project has a build/bundle step (e.g., `build-client.mjs`, `tsc`, `cargo build`), rebuild **after** the final source edit and verify bundle parity.
- Verify version strings match across `package.json`, runtime metadata, and docs if a version was bumped.
- If the project is mirrored across multiple repos (e.g., local workspace + corporate distro + GitHub), verify exact file parity and run each repo's pre-publish gate.
- Check public-repo safety before pushing to any public GitHub repo: grep the diff for internal IPs, corporate hosts, tokens, passwords, or private paths.

## 3. Destructive-Command Guard (`careful`)
Stop and double-check (or ask user confirmation) before running:
- `git push --force`, `git reset --hard`, `git clean -fdx`
- `rm -rf` / `Remove-Item -Recurse -Force` outside `%TEMP%`
- Database writes/migrations on production, or modifying live user profiles
- Publishing / deploying to external mirrors or package registries without explicit user approval

## 4. Clean Handoff Summary
Report:
- Exact commit hashes / branches / pushed targets
- Exact verification commands run and their numeric pass/fail counts
- Any explicitly unchecked or deferred items (honesty rule — never hide gaps)
