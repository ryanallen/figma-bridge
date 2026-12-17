import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findChrome } from './webimport.js';
import { MAX_CLIPBOARD_BYTES, parseFigmaUrl, readClipboardSpecs } from './native-specs.js';

// shortcut: These are normal viewer controls; update them if Figma changes its UI.
function viewerState() {
  const page = new URL(location.href);
  if (page.origin !== 'https://www.figma.com') return { state: 'waiting' };
  const visible = (element) => element.getClientRects().length > 0;
  const openHere = [...document.querySelectorAll('button')].find((element) =>
    element.textContent.trim() === 'Open here instead' && visible(element));
  if (openHere) { openHere.click(); return { state: 'opening' }; }
  const design = document.querySelector('input[data-testid="toolbelt-mode-option-design"]');
  if (design && !design.checked) { design.click(); return { state: 'design' }; }
  const canvas = document.querySelector('[role="application"][aria-label^="Figma Design"]');
  if (canvas && page.searchParams.get('m') !== 'dev' && (!design || design.checked)) {
    return { state: /\b1 item selected\b/.test(canvas.getAttribute('aria-label')) ? 'ready' : 'selection', url: page.href };
  }
  if (/^\/files(?:\/|$)/.test(page.pathname)) return { state: 'home' };
  const text = document.body?.innerText || '';
  if (/You (?:don.t|do not) have access|You need access to this file|File not found/i.test(text)) {
    return { state: 'denied' };
  }
  return { state: 'waiting' };
}

async function clipboardHtml(limit) {
  for (const item of await navigator.clipboard.read({ unsanitized: ['text/html'] })) {
    if (!item.types.includes('text/html')) continue;
    const blob = await item.getType('text/html');
    if (blob.size > limit) throw new Error('Clipboard exceeds 16 MiB.');
    const html = await blob.text();
    if (html.includes('(figma)')) return html;
  }
  return null;
}

/** Copy through a dedicated, signed-in Chrome viewer. No direct Figma API calls. */
export async function readBrowserSpecs({ url, assetsDir, timeoutMs = 300000, signal, onProgress = () => {} }) {
  const expected = parseFigmaUrl(url);
  if (!expected.nodeId) throw new Error('Automatic capture needs a Figma URL with node-id. Select a frame and copy its link, or use --capture.');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Capture timeout must be positive.');
  signal?.throwIfAborted();
  const chrome = findChrome();
  const profile = join(homedir(), '.figma-bridge', 'chrome-profile');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  // Pipes keep browser control inside this process instead of exposing a debugging port.
  const proc = spawn(chrome, [
    '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-background-mode', '--new-window', 'about:blank'
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const controller = new AbortController();
  let nextId = 0, buffer = Buffer.alloc(0), failure, closed = false;
  const fail = (error) => {
    failure ||= error;
    controller.abort(failure);
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(failure); }
    pending.clear();
  };
  const exited = new Promise((resolve) => {
    proc.once('error', (error) => { closed = true; fail(error); resolve(); });
    proc.once('exit', () => {
      closed = true;
      fail(new Error('Chrome closed before capture finished. If the figma-bridge profile is already open, close its window and retry.'));
      resolve();
    });
  });
  const input = proc.stdio[3], output = proc.stdio[4];
  input.on('error', fail);
  output.on('error', fail);
  output.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_CLIPBOARD_BYTES * 2) return fail(new Error('Chrome response exceeds the size limit.'));
    let end;
    while ((end = buffer.indexOf(0)) !== -1) {
      const raw = buffer.subarray(0, end);
      buffer = buffer.subarray(end + 1);
      try {
        const message = JSON.parse(raw.toString('utf8'));
        const request = pending.get(message.id);
        if (!request) continue;
        clearTimeout(request.timer);
        pending.delete(message.id);
        if (message.error) request.reject(new Error(`Chrome: ${message.error.message}`));
        else request.resolve(message.result);
      } catch { fail(new Error('Invalid response from Chrome.')); }
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Chrome timed out during ${method}.`)); }, 15000);
    pending.set(id, { resolve, reject, timer });
    input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const cancel = () => fail(new Error('Figma capture cancelled.'));
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const timer = setTimeout(() => fail(new Error('Figma capture timed out. Finish signing in, check file access, and retry. Use --capture for manual Copy/Paste.')), timeoutMs);
  let specs;
  try {
    onProgress(`Opening Chrome with profile ${profile}. Sign in to Figma in that window if prompted; capture continues automatically.`);
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    const evaluate = async (expression) => {
      const result = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    await page('Page.enable');
    await page('Page.bringToFront');
    const navigate = async () => {
      const result = await page('Page.navigate', { url: expected.viewerUrl });
      if (result.errorText) throw new Error(`Cannot open Figma: ${result.errorText}`);
    };
    await navigate();
    let homeNavigated = false;
    while (true) {
      if (failure) throw failure;
      let state;
      try { state = await evaluate(`(${viewerState})()`); }
      catch (error) {
        if (!/Execution context was destroyed|Cannot find context/.test(error.message)) throw error;
      }
      if (state?.state === 'denied') throw new Error('This Figma account cannot view the file. Sign in with an account that has access.');
      if (state?.state === 'home' && !homeNavigated) { homeNavigated = true; await navigate(); }
      if (state?.state === 'ready') {
        const actual = parseFigmaUrl(state.url);
        if (actual.fileKey !== expected.fileKey || actual.nodeId !== expected.nodeId) {
          throw new Error('The viewer selection does not match the requested URL. Retry without changing the selection.');
        }
        break;
      }
      await delay(500);
    }
    onProgress('Copying the selected frame in Design mode…');
    await page('Page.bringToFront');
    await send('Browser.grantPermissions', { origin: 'https://www.figma.com', permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    for (let attempt = 0; attempt < 3; attempt++) {
      // Clear before each Copy so a blocked or failed copy cannot reuse an old snapshot.
      await evaluate('navigator.clipboard.writeText("")');
      await evaluate(`document.querySelector('[role="application"][aria-label^="Figma Design"]').focus()`);
      const copyKey = { key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers: process.platform === 'darwin' ? 4 : 2 };
      await page('Input.dispatchKeyEvent', { ...copyKey, type: 'keyDown', commands: ['copy'] });
      await page('Input.dispatchKeyEvent', { ...copyKey, type: 'keyUp' });
      const copyDeadline = Date.now() + 15000;
      let html;
      do {
        try { html = await evaluate(`(${clipboardHtml})(${MAX_CLIPBOARD_BYTES})`); }
        catch (error) {
          // Figma may still be replacing the clipboard between read() and getType().
          if (!/InvalidStateError: Clipboard data has changed/.test(error.message)) throw error;
        }
        if (html) break;
        if (failure) throw failure;
        await delay(250);
      } while (Date.now() < copyDeadline);
      if (!html) throw new Error('Figma did not provide a native copy. Check that copying/exporting is allowed, or retry with --capture.');
      onProgress('Reading native specs and saving requested images…');
      specs = await readClipboardSpecs(html, { url, assetsDir, signal: controller.signal });
      if (failure) throw failure;
      if (!Object.values(specs.assets).some((asset) => asset.needsFreshCopy && asset.status !== 'saved') || attempt === 2) break;
      onProgress('Figma has not supplied usable image links yet; waiting and copying again…');
      await delay(2000);
    }
    await send('Browser.resetPermissions');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    // A graceful close saves this profile's login; never touch the user's other Chrome windows.
    if (!closed) {
      input.write(JSON.stringify({ id: ++nextId, method: 'Browser.close' }) + '\0');
      await Promise.race([exited, delay(2000, undefined, { ref: false })]);
      if (!closed) proc.kill();
    }
    fail(new Error('Chrome capture closed.'));
    input.destroy();
    output.destroy();
  }
  signal?.throwIfAborted();
  return specs;
}
