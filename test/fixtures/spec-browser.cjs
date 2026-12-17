const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const vm = require('node:vm');

// Simulate Chrome's pipe and DOM; run the actual page scripts without a Figma login.
exports.createChrome = ({ html, scenario = 'ready', record = () => {} }) => {
  const proc = new EventEmitter();
  proc.stdio = [null, null, null, new PassThrough(), new PassThrough()];
  proc.kill = () => { record({ event: 'kill' }); proc.emit('exit', 0); };
  let buffer = '', clipboard = html, navigations = 0, reads = 0, checks = 0, copies = 0;
  let phase = scenario === 'login' ? 'login' : 'ready';
  const location = { href: 'about:blank' };
  const design = { checked: true, click() {
    record({ event: 'design' }); this.checked = true; phase = 'ready';
    location.href = location.href.replace('&m=dev', '');
  } };
  const canvas = { getAttribute: () => 'Figma Design, 1 item selected', focus: () => record({ event: 'focus' }) };
  const context = vm.createContext({
    URL, location,
    document: {
      body: { innerText: scenario === 'denied' ? "You don't have access to this file" : '' },
      querySelectorAll: () => phase === 'open' ? [{
        textContent: 'Open here instead', getClientRects: () => [{}],
        click: () => { record({ event: 'open-here' }); phase = 'dev'; design.checked = false; location.href += '&m=dev'; }
      }] : [],
      querySelector: (selector) => {
        if (['login', 'home', 'open'].includes(phase) || ['waiting', 'denied'].includes(scenario)) return null;
        return selector.startsWith('input') ? design : canvas;
      }
    },
    navigator: { clipboard: {
      writeText: async (value) => { record({ event: 'clear', value }); clipboard = value; },
      read: async () => {
        record({ event: 'read' });
        if (!clipboard) return [];
        return [{ types: ['text/html'], getType: async () => {
          if (scenario === 'race' && reads++ === 0) throw new Error('InvalidStateError: Clipboard data has changed');
          return { size: scenario === 'oversize' ? 16 * 1024 * 1024 + 1 : Buffer.byteLength(clipboard), text: async () => clipboard };
        } }];
      }
    } }
  });
  const reply = (id, result, error) => {
    if (proc.stdio[4].destroyed) return;
    const bytes = Buffer.from(JSON.stringify({ id, result, error }) + '\0');
    // Real pipe messages can be split across reads.
    proc.stdio[4].write(bytes.subarray(0, 7));
    proc.stdio[4].write(bytes.subarray(7));
  };
  const receive = async ({ id, method, params = {} }) => {
    record({ method, ...(method === 'Runtime.evaluate' ? {} : { params }) });
    if (method === 'Browser.close') { proc.emit('exit', 0); return; }
    if (scenario === 'closed' && method === 'Target.createTarget') { proc.emit('exit', 1); return; }
    if (method === 'Target.createTarget') return reply(id, { targetId: 'page' });
    if (method === 'Target.attachToTarget') return reply(id, { sessionId: 'session' });
    if (method === 'Page.navigate') {
      location.href = params.url;
      if (scenario === 'login') {
        if (++navigations === 1) location.href = 'https://www.figma.com/login';
        else phase = 'open';
      }
      if (scenario === 'wrong-selection') location.href = params.url.replace('node-id=1-1', 'node-id=9-9');
    }
    if (method === 'Browser.grantPermissions' && scenario === 'permission-error') {
      return reply(id, undefined, { message: 'Clipboard permission unavailable' });
    }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown') {
      record({ event: 'copy' });
      if (scenario !== 'blocked-copy') clipboard = html;
      if (scenario === 'loading-images' && copies++ === 0) {
        const meta = html.match(/\(figmeta\)([A-Za-z0-9+/=]+)\(\/figmeta\)/)[1];
        const value = JSON.parse(Buffer.from(meta, 'base64').toString());
        delete value.imageHashes;
        clipboard = html.replace(meta, Buffer.from(JSON.stringify(value)).toString('base64'));
      }
    }
    if (method === 'Runtime.evaluate') {
      if (scenario === 'unresponsive') return;
      if (phase === 'login' && checks++ > 0) { phase = 'home'; location.href = 'https://www.figma.com/files/recent'; }
      try { return reply(id, { result: { value: await vm.runInContext(params.expression, context) } }); }
      catch (error) { return reply(id, { exceptionDetails: { exception: { description: error.message } } }); }
    }
    reply(id, {});
  };
  proc.stdio[3].on('data', (chunk) => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      receive(message).catch((error) => proc.emit('error', error));
    }
  });
  return proc;
};
