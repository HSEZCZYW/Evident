const { spawn } = require('node:child_process');
const path = require('node:path');
const { setTimeout } = require('node:timers/promises');
const { HOST, PORT, SERVICE } = require('./server.cjs');
const { THREAD_ID } = require('./sessions.cjs');

const base = `http://${HOST}:${PORT}`;

async function healthy() {
  try {
    const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) });
    return response.ok && (await response.json()).service === SERVICE;
  } catch {
    return false;
  }
}

async function openPanel() {
  const thread = process.argv[2] ?? process.env.CODEX_THREAD_ID;
  if (!thread || !THREAD_ID.test(thread)) throw new Error('A Codex conversation ID is required.');
  if (!await healthy()) {
    const child = spawn(process.execPath, [path.join(__dirname, 'server.cjs')], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (await healthy()) break;
      await setTimeout(150);
    }
    if (!await healthy()) throw new Error(`The local Codex panel did not start on port ${PORT}.`);
  }
  process.stdout.write(`${base}/?${new URLSearchParams({ thread })}\n`);
}

openPanel().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
