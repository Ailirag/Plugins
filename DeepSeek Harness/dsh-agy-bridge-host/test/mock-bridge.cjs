const http = require('node:http');
const key = process.env.AGY_BRIDGE_KEY;
const port = Number(process.env.AGY_BRIDGE_PORT);
// Deliberate output to ensure neither stdio stream reaches the supervisor.
console.log(key);
console.error(key);
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${key}`) {
    res.writeHead(401).end();
    return;
  }
  res.end(JSON.stringify({
    leakedEnvironment: Boolean(process.env.AGY_BRIDGE_KEY || process.env.ELECTRON_RUN_AS_NODE),
    sandbox: process.env.AGY_BRIDGE_SANDBOX,
    address: server.address().address,
  }));
});
server.on('error', error => {
  process.send({ type: 'agy-bridge-listener-error', code: error.code === 'EADDRINUSE' ? error.code : 'LISTENER_ERROR' });
  process.exitCode = 1;
  process.disconnect();
});
server.listen(port, '127.0.0.1', () => process.send({
  type: 'agy-bridge-ready', port, protocolRevision: process.mockRevision ?? 2, authenticated: Boolean(key),
}));
process.once('disconnect', () => process.exit(process.exitCode || 0));
