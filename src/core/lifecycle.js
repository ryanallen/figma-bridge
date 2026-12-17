import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

let starting;

export async function startDaemon(client) {
  if (starting) return starting;
  starting = start(client);
  try { return await starting; }
  finally { starting = undefined; }
}

async function start(client) {
  if ((await client.checkDaemon()).running) return;
  client.generateToken();
  const proc = spawn(process.execPath, [fileURLToPath(new URL('./daemon.js', import.meta.url))], {
    detached: true, windowsHide: true, stdio: 'ignore'
  });
  let failure;
  proc.once('error', error => { failure = error; });
  proc.once('exit', () => { failure ||= new Error(`Daemon could not start. Check whether port ${client.port} is in use.`); });
  proc.unref();
  const deadline = Date.now() + 10000;
  do {
    // Another CLI/MCP process may have won the race to bind the same port.
    if ((await client.checkDaemon()).running) return;
    if (failure) throw failure;
    await delay(100);
  } while (Date.now() < deadline);
  proc.kill(); // Only the process launched by this call, never a recorded PID.
  throw new Error('Daemon did not become ready within 10 seconds.');
}

export async function stopDaemon(client) {
  if (!(await client.checkDaemon()).running) return false;
  const response = await fetch(`${client.url}/shutdown`, {
    method: 'POST', headers: { 'X-Daemon-Token': client.readToken() },
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error(`Daemon refused shutdown (HTTP ${response.status}). An older daemon must be stopped before upgrading.`);
  await response.json();
  const deadline = Date.now() + 5000;
  do {
    if (!(await client.checkDaemon()).running) return true;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('Daemon did not shut down within 5 seconds.');
}

export async function restartDaemon(client) {
  await stopDaemon(client);
  await startDaemon(client);
}
