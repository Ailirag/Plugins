// Simulate a loaded worker ignoring IPC cleanup and never emitting ready.
process.removeAllListeners('disconnect');
setInterval(() => {}, 1_000);
