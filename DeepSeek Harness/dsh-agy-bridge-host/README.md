# Antigravity ACP bridge for DSH Host

This Host bundle runs one authenticated Antigravity bridge worker on `127.0.0.1`, while the plugin is mounted and its DSH Host is alive. It does not run as a service, install tasks, or keep running after Host exit. It never adopts, probes, or terminates another process listening on the port. It does not modify the profile, routing, or credential store.

## Configuration and cutover

Install this directory from a checkout that also contains the sibling `dsh-agy-bridge` directory. The worker defaults to that checkout's bridge source; `source` can override it with a trusted absolute CommonJS path. The [bundle patch](cordis.patch.yml) selects port `8400` and protocol revision `2`; legacy port `8399` is left untouched. Before a separately approved rollout, verify the selected snapshot and configure the same `AGY_BRIDGE_KEY` reference for both the Host and all authorized clients. The value must be a nonempty printable ASCII token without spaces. Do not put it in the patch. A failed or missing resolution does not start the worker; after correcting the store, reload the plugin or restart the Host. A running worker captures its key at startup, so restart it when rotating the key.

An occupied port produces one waiting notice and a bind retry every 30 seconds while the Host is alive. The old daemon remains independent during this wait. Closing it is a separate operator action, not part of this bundle. The Host reports readiness only when **its own child** sends an authenticated-ready IPC message for the configured port and protocol revision. This confirms listener startup, not that `agy` is installed, authenticated, or can complete a model request. After an approved cutover, verify authenticated `/health`, anonymous rejection, and a real ACP smoke separately. The standard Windows `agy.exe` location is under `%LOCALAPPDATA%/agy/bin`; on POSIX the source uses `PATH`. Ambient `AGY_*`, Node launch options, and credential-like variables outside a small environment allowlist are not forwarded. The source enables `agy --sandbox`; this is not a claim of equivalent isolation to DSH tool permissions.

The pinned source is executable Host code, not an untrusted workspace input. It must synchronously capture `AGY_BRIDGE_KEY` at load, bind IPv4 loopback, send `agy-bridge-ready` only after the successful bind (`port`, `protocolRevision`, `authenticated`), report `EADDRINUSE` as an `agy-bridge-listener-error`, and clean up its ACP children synchronously on Node IPC disconnect. The Host trusts that reviewed code to implement these guarantees. Do not replace the source in place; select a separately reviewed snapshot.

## Shutdown and rollback

The Host starts the worker with its own Node executable (`ELECTRON_RUN_AS_NODE=1` only for Electron startup). The key crosses a private IPC channel, not argv or the spawn environment. The bootstrap removes the transient key and Electron flag before the worker serves requests or starts ACP sessions. The supervisor never logs raw subprocess output, resolved values, or exception text.

An ordinary plugin unload disconnects IPC, waits for the worker, and, if necessary, force-stops only its own worker after two seconds. The worker handles Host IPC EOF even if Cordis disposal was bypassed. A hard kill of a stuck worker cannot guarantee cleanup of its ACP descendants. Startup uses an eight-second readiness deadline; other worker failures back off from two seconds to at most 30 seconds, with at most five restarts until the worker remains ready for 60 seconds or the plugin is reloaded. Occupied-port retries do not spend the crash budget.

For rollback, disable the Host plugin via DSH and verify its owned listener has gone. Then choose one of these separate operator actions:

- If you have a separately reviewed legacy snapshot implementing the documented worker IPC, select it via `source` and `revision: 1`, then reactivate and verify it. Otherwise use the external-daemon option.
- To restore an external daemon, keep this bundle disabled, re-enable/start the previous daemon through its original operator-controlled mechanism, and verify its expected listener and authentication. The bundle never starts a rollback automatically.

## Isolated validation

From this directory run `node --test test/host.test.mjs`. The tests use mock-only sources, mock credentials, and OS-assigned loopback test ports; they do not load the real source or touch port 8399. The same tests can be executed with the installed `DSH_NODE_EXECUTABLE` and `ELECTRON_RUN_AS_NODE=1` on Desktop. The target Host contract was checked against the installed DSH 0.2.2-rc.3 Host plugin/credentials/runtime documentation and subprocess source. Native Node IPC is used instead of the DSH subprocess fd-7 control pipe because the source expects native `process.send` and `disconnect`.
