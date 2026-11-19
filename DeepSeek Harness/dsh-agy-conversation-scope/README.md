# Antigravity conversation scope

A DSH Host bundle for Desktop DSH `0.2.2-rc.3`. For ordinary inference on provider `antigravity` with one of the two **exact** resolved base URLs `http://127.0.0.1:8400/v1` (managed) or `http://127.0.0.1:8399/v1` (legacy rollback), it sends `x-agy-conversation` as the 64 lowercase hex characters of SHA-256 over the UTF-8 DSH Session ID. No raw ID is sent by this bundle. Resumed sessions keep their ID; forks get a new ID. Auxiliary calls and calls without a Session ID are left unchanged. It does not modify messages, tools, models, or routing.

The header is a cache partition hint, not authentication or evidence that two requests have identical history. The bridge still receives the complete request; any reused ACP state must be validated against its expected conversation prefix and options. The header is not forwarded upstream by this bundle.

## Test and activate

- Run `node --test index.test.js` from this directory. This uses fake middleware dispatches and does not call the bridge or a model.
- Do not install in the live desktop profile until the bridge supports the optional header. After authorization, install this **directory** via DSH **Plugins → Add plugin** or `plugin_manager` with operation `install_bundle` and this absolute path. Check `application` in the installation result rather than assuming activation. A local directory installation links this checkout; no profile YAML or dependency installation scripts are needed.
- A no-paid integration smoke can use an isolated DSH profile with a mock OpenAI completions handler bound to the exact URL **only when that port is available**. Alternatively test a throwaway copy of the bundle with its literal URL changed to point to a mock on a free port. Do not change the live bridge or active profile for the smoke. Verify repeated normal calls carry the same header, a fork carries a distinct header, and calls without a conversation do not carry one. Disable or remove the bundle in Plugins to roll back after activation.
