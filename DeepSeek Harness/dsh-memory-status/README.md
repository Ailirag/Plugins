# @local/dsh-memory-status

A slim full-width line in `shell.bottom` that shows the state of the personal
memory pipe for this machine: the VPS hub and the local relay, the delivery
queue, the last capture scan, the device name, and whether the current folder
is excluded from memory (GT Shared and the configured exclude roots).

## How it works

1. The Host half answers `GET /memory-status/status` (same origin, behind the
   composition's connection trust fence). It reads only status metadata:
   `~/.personal-memory/state/capture-status.json`,
   `~/.personal-memory/state/supervisor-status.json`,
   `~/.personal-memory/app/projects.json`, and the two loopback health
   endpoints (`127.0.0.1:37880` relay, `127.0.0.1:37882` hub).
2. The workspace folder is taken from the most recently active Session
   (`session/created`, `api-session/activity`), with the newest session
   projection cache as the cold-start fallback. Exclusion repeats the rules of
   `~/.personal-memory/app/scope.py`: a `gt shared` path segment and the
   configured `exclude_roots`.
3. The Client half paints one line: tone dot, device, hub state, queue,
   captured DSH events (accepted / GT-excluded), the age of the last scan, and
   a badge: `personal memory` or `GT — memory off`. Hover shows the full
   reading. The line refreshes every 30 s and when the tab becomes visible.

## Digests and topics panel

Clicking the `events` counter opens a panel with three tabs:

- **Digests** — recent personal-memory digests (title, topic, device, source,
  relative time, two-line excerpt); a click expands the full text, a project
  chip filters the page, and `Show more` pages through the hub.
- **Topics** — every topic (project) with its digest count and the last update;
  a click jumps to that topic's digests.
- **GT** — why the current folder is excluded: the path, the reason, the rule,
  the configured extra exclusions, and how many events were excluded per
  harness. It also states that no digests are created from GT folders.

Clicking the `GT` counter or the GT badge opens the same panel on the GT tab.
The lists are served by the Host half from the hub's read-only API
(`/api/observations`, `/api/projects`) and are cached for a few seconds.

No memory content is written anywhere: the bar is a health reading, and the
panel is a read-only list.

## Verification limits

The workspace is estimated from the last active Session because `shell.bottom`
has no Session binding; after switching to an older Session without activity
the badge may lag until the next turn or refresh.
