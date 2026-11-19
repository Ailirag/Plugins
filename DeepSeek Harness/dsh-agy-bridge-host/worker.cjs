'use strict';

// Bridge CJS bootstrap. The configured source is trusted local Host code, not
// a workspace tool input. It owns listen/authentication and its ACP children.
if (!process.connected) process.exit(1);
// The toggle is needed before Electron starts, not for any ACP grandchildren.
delete process.env.ELECTRON_RUN_AS_NODE;
// Give the candidate's synchronous disconnect handler first chance at ACP
// cleanup. Also exit if the Host disappeared before the candidate loaded.
process.once('disconnect', () => setImmediate(() => process.exit(process.exitCode || 0)));
process.once('message', message => {
  if (!process.connected) return;
  if (message?.type !== 'agy-bridge-start' || typeof message.key !== 'string' ||
      !/^[!-~]+$/.test(message.key)) process.exit(1);
  process.env.AGY_BRIDGE_PORT = String(message.port);
  // Force the candidate's sandbox option on, without claiming that it's an
  // isolation boundary. The candidate reads its key during synchronous load.
  process.env.AGY_BRIDGE_SANDBOX = '1';
  process.env.AGY_BRIDGE_KEY = message.key;
  try {
    require(message.source);
  } finally {
    delete process.env.AGY_BRIDGE_KEY;
  }
});
