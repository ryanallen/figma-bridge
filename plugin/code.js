/**
 * Figma Bridge plugin
 *
 * Connects Claude Code to Figma via WebSocket
 * No debug port needed, no patching required.
 */

// Show minimal UI (needed for WebSocket connection)
figma.showUI(__html__, { width: 320, height: 232, themeColors: true });

// Helper function for base64 encoding (available to executed code)
function btoa(str) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  let i = 0;

  while (i < str.length) {
    const remaining = str.length - i;
    const a = str.charCodeAt(i++);
    const b = i < str.length ? str.charCodeAt(i++) : 0;
    const c = i < str.length ? str.charCodeAt(i++) : 0;

    const bitmap = (a << 16) | (b << 8) | c;

    result += chars[(bitmap >> 18) & 63];
    result += chars[(bitmap >> 12) & 63];
    result += remaining > 1 ? chars[(bitmap >> 6) & 63] : '=';
    result += remaining > 2 ? chars[bitmap & 63] : '=';
  }

  return result;
}

// Execute code with auto-return and timeout protection
async function executeCode(code, timeoutMs = 25000) {
  let trimmed = code.trim();

  // Don't add return if code already starts with return
  if (!trimmed.startsWith('return ')) {
    const isSimpleExpr = !trimmed.includes(';');
    const isIIFE = trimmed.startsWith('(function') || trimmed.startsWith('(async function');
    const isArrowIIFE = trimmed.startsWith('(() =>') || trimmed.startsWith('(async () =>');

    if (isSimpleExpr || isIIFE || isArrowIIFE) {
      trimmed = `return ${trimmed}`;
    } else {
      const lastSemicolon = trimmed.lastIndexOf(';');
      if (lastSemicolon !== -1) {
        const beforeLast = trimmed.substring(0, lastSemicolon + 1);
        const lastStmt = trimmed.substring(lastSemicolon + 1).trim();
        if (lastStmt && !lastStmt.startsWith('return ')) {
          trimmed = beforeLast + ' return ' + lastStmt;
        }
      }
    }
  }

  const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
  const fn = new AsyncFunction('figma', 'btoa', `return (async () => { ${trimmed} })()`);

  // Execute with timeout protection
  const execPromise = fn(figma, btoa);
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Execution timeout (${timeoutMs/1000}s)`)), timeoutMs);
  });

  try { return await Promise.race([execPromise, timeoutPromise]); }
  finally { clearTimeout(timer); }
}

// Handle messages from UI (WebSocket bridge)
figma.ui.onmessage = async (msg) => {
  if (msg.type === 'pairing:get') {
    const token = await figma.clientStorage.getAsync('figma-bridge-token');
    figma.ui.postMessage({ type: 'pairing', token: typeof token === 'string' ? token : '' });
  }
  if (msg.type === 'pairing:save' && /^[a-f0-9]{64}$/.test(msg.token)) {
    await figma.clientStorage.setAsync('figma-bridge-token', msg.token);
  }
  if (msg.type === 'eval') {
    try {
      const result = await executeCode(msg.code);
      figma.ui.postMessage({ type: 'result', id: msg.id, result: result });
    } catch (error) {
      figma.ui.postMessage({ type: 'result', id: msg.id, error: error.message });
    }
  }

  if (msg.type === 'connected') {
    sendContext(true);
    figma.notify('Figma Bridge connected', { timeout: 2000 });
  }

  // The UI iframe saw the tab come forward or go to the back
  if (msg.type === 'visibility') {
    figma.ui.postMessage({
      type: 'context',
      file: figma.root.name,
      page: figma.currentPage.name,
      visible: msg.visible,
      active: msg.visible
    });
  }

  if (msg.type === 'disconnected') {
    figma.notify('Figma Bridge disconnected', { timeout: 2000 });
  }

  if (msg.type === 'error') {
    figma.notify('Figma Bridge: ' + msg.message, { error: true });
  }
};

// Tell the daemon which file this is and whether the owner is in it, so it
// sends commands to the file in focus. Any selection or page change, or the
// tab coming forward, marks this file the active one.
function sendContext(active) {
  figma.ui.postMessage({
    type: 'context',
    file: figma.root.name,
    page: figma.currentPage.name,
    visible: typeof document === 'undefined' ? null : document.visibilityState !== 'hidden',
    active: active
  });
}

figma.on('selectionchange', () => sendContext(true));
figma.on('currentpagechange', () => sendContext(true));

// Keep plugin alive
figma.on('close', () => {
  // Plugin closed
});

console.log('Figma Bridge plugin started');
