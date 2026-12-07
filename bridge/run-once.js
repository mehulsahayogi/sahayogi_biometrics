'use strict';
// Runs exactly ONE bridge cycle (read device, upload) and exits. No loops, no automatic retries.
//   node bridge/run-once.js bridge/config.json [--force]
const path = require('node:path');
const { createBridge, loadConfig } = require('./index');

(async () => {
  const file = path.resolve(process.argv[2] || path.join(__dirname, 'config.json'));
  const cfg = loadConfig(file);
  const bridge = createBridge(cfg, (m) => console.log(`${new Date().toISOString()} ${m}`));
  try {
    const accepted = await bridge.cycle({ force: process.argv.includes('--force') });
    await bridge.heartbeat().catch((e) => console.log(`heartbeat failed: ${e.message}`));
    console.log(`DONE: ${accepted} new punches stored on the server. Device log count: ${bridge.state.deviceLogCount}`);
  } catch (e) {
    await bridge.heartbeat().catch(() => {});
    console.log(`FAILED: ${e.message}`);
    process.exitCode = 1;
  } finally { bridge.outbox.close(); }
})();
