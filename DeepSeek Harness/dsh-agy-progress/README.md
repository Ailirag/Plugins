# Antigravity progress

DSH 0.2.2-rc.3 Host/Client bundle. Shows the bridge’s current stage below the composer while the selected session is running. It does not add messages, reasoning, or Session events. Empty state is intentional when there is no active scoped bridge request, including when the bridge is unavailable.

Requires the `@local/dsh-agy-conversation-scope` header bundle and a managed bridge on `127.0.0.1:8400` with authenticated `GET /v1/agy/status`. DSH’s existing `AGY_BRIDGE_KEY` credential reference is resolved Host-side for each read. The browser sends a session ID to the authenticated same-origin Host route; it receives only a known stage and optional component counts. The bearer credential, raw bridge response, and bridge request ID never cross into the browser. The relay cannot forward to another destination or follow redirects.

Run `node --test progress.test.js` and `node --check client.js` from this folder. The tests use mock credentials and transport; they do not install the bundle or contact the bridge. Live activation and browser appearance require separate verification.
