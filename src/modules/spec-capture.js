import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { MAX_CLIPBOARD_BYTES, parseFigmaUrl, readClipboardSpecs } from './native-specs.js';
import { summarizeSpecs, writeSpecOutput } from './specs.js';

/** One local paste, then close. The signed-in viewer is controlled by the user or their UI agent. */
export async function startSpecCapture({ url, outFile, assetsDir, timeoutMs = 300000 }) {
  if (!outFile) throw new Error('Live clipboard capture requires an output file. Use --out specs.json.');
  const viewerUrl = url ? parseFigmaUrl(url).viewerUrl : null;
  const path = `/capture/${randomBytes(24).toString('hex')}`;
  const nonce = randomBytes(24).toString('base64');
  const controller = new AbortController();
  let origin, timer, partialOut, busy = false, finished = false, accept, reject;
  const result = new Promise((res, rej) => { accept = res; reject = rej; });
  // MCP returns the capture URL immediately; expiration must not become an unhandled rejection.
  result.catch(() => {});
  const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>figma-bridge · Read Figma specs</title>
<style>body{font:16px system-ui,sans-serif;line-height:1.6;max-width:680px;margin:64px auto;padding:0 24px;color:#17212b;background:#f7f9fb}main{background:white;padding:32px;border:1px solid #d8dfe6;border-radius:12px}h1{font-size:26px;margin-top:0}a{color:#075ead}textarea{box-sizing:border-box;width:100%;min-height:130px;margin-top:12px;padding:16px;font:inherit;border:2px dashed #758798;border-radius:8px}textarea:focus{outline:3px solid #80baff}#status{white-space:pre-wrap}small{color:#52606d}</style>
<main><h1>Read Figma specs</h1>
<ol><li>${viewerUrl ? `<a href="${viewerUrl}" target="_blank" rel="noopener noreferrer">Open the selected frame in Figma</a>` : 'Open your Figma file and select a frame'}.</li>
<li>Use normal Design/view mode. Right-click the frame and choose <strong>Copy</strong>.</li>
<li>Return here and paste below. figma-bridge will save the specs and requested images.</li></ol>
<label for="capture">Paste the copied Figma frame</label>
<textarea id="capture" autofocus placeholder="Click here, then press ⌘V or Ctrl+V"></textarea>
<p id="status" role="status" aria-live="polite">Waiting for a frame…</p>
<small>This page receives one copy on your computer. It closes its connection after saving. Copy/export must be allowed by the file owner.</small></main>
<script nonce="${nonce}">
const box=document.getElementById('capture'), status=document.getElementById('status');
box.addEventListener('paste', async event => {
  event.preventDefault();
  if (box.disabled) return;
  const html=event.clipboardData.getData('text/html');
  if (!html.includes('(figma)')) { status.textContent='No Figma frame found. Use normal Copy on the selected frame, then paste again.'; return; }
  box.disabled=true; status.textContent='Reading specs and saving images…';
  try {
    const response=await fetch(location.pathname, {method:'POST',headers:{'Content-Type':'text/plain'},body:html});
    const data=await response.json();
    if (!response.ok) throw new Error(data.error);
    status.textContent='Saved to '+data.out+'\\n'+data.treeNodes+' nodes in the selection tree, '+data.components+' components, '+data.variables+' variables, '+data.savedImages+'/'+data.images+' images saved.'+'\\nOverrides: '+data.overrides.applied+' applied, '+data.overrides.inactive+' inactive, '+data.overrides.unresolved+' unresolved.'+(data.warnings.length?'\\n'+data.warnings.join('\\n'):'');
    if (data.failedImages) {
      status.textContent+='\\nImages are incomplete. Reload the Figma viewer, copy the frame again, and paste here to retry. Saved images will be reused.';
      box.disabled=false; box.focus();
    } else box.value=data.status==='partial'?'Saved with unresolved content. Review the warnings. You can close this tab.':'Capture complete. You can close this tab.';
  } catch(error) { status.textContent=error.message+' You can retry, or start a new capture if this session expired.'; box.disabled=false; box.focus(); }
});
</script></html>`;
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const reply = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    if (request.headers.host !== new URL(origin).host || request.url !== path) return reply(404, { error: 'Capture not found.' });
    if (request.method === 'GET') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`
      });
      return response.end(html);
    }
    if (request.method !== 'POST' || request.headers.origin !== origin || request.headers['content-type'] !== 'text/plain') {
      return reply(403, { error: 'Paste into the local capture page.' });
    }
    if (busy || finished) return reply(409, { error: 'A capture is already being processed.' });
    if (Number(request.headers['content-length']) > MAX_CLIPBOARD_BYTES) {
      request.resume();
      return reply(413, { error: 'Clipboard exceeds 16 MiB.' });
    }
    busy = true;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_CLIPBOARD_BYTES) throw new Error('Clipboard exceeds 16 MiB.');
        chunks.push(chunk);
      }
      const specs = await readClipboardSpecs(Buffer.concat(chunks).toString('utf8'), { assetsDir, url, signal: controller.signal });
      if (finished) throw new Error('Capture expired. Start another capture.');
      const out = writeSpecOutput(specs, outFile);
      const summary = { out, ...summarizeSpecs(specs) };
      if (summary.failedImages) {
        partialOut = out;
        return reply(200, summary);
      }
      finished = true;
      clearTimeout(timer);
      response.once('finish', () => server.close());
      reply(200, summary);
      accept(summary);
    } catch (error) { reply(400, { error: error.message }); }
    finally { busy = false; }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  origin = `http://127.0.0.1:${server.address().port}`;
  const close = () => {
    controller.abort(new Error('Clipboard capture cancelled or expired.'));
    if (!finished) {
      finished = true;
      reject(new Error(partialOut ? `Capture expired or was cancelled with incomplete images. Partial specs are saved to ${partialOut}. Start a new capture to retry.` : 'Clipboard capture expired or was cancelled. Start a new capture and paste a freshly copied frame.'));
    }
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
  };
  timer = setTimeout(close, timeoutMs);
  return { captureUrl: origin + path, viewerUrl, outFile: resolve(outFile), expiresInSeconds: timeoutMs / 1000, result, close };
}
