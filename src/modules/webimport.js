/**
 * figma-bridge Web Import
 *
 * Pull a rendered web page (or a single element inside it) out of a headless
 * Chrome and rebuild it as native Figma nodes. Useful for turning a live
 * Storybook story, component, or any URL into a Figma frame / component without
 * hand-measuring anything.
 *
 * How it works:
 *   1. Node side  — drive Chrome over CDP, walk the DOM, and capture each
 *      element's geometry + computed styles + inline SVG + image URLs.
 *   2. Figma side — stream that tree through the eval bridge and rebuild it as
 *      frames / text / vectors. Images are loaded by URL inside the plugin
 *      (manifest allows all domains) in small batches so no single eval call
 *      approaches the 25s plugin timeout.
 *
 * The build is split into short eval calls on purpose: define → store tree →
 * build structure → load images (batched) → optionally convert to a component.
 */

import { spawn } from "child_process";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import WebSocket from "ws";

// ---------- Chrome discovery ----------

const CHROME_CANDIDATES = [
  process.env.FIGMA_BRIDGE_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
].filter(Boolean);

export function findChrome() {
  for (const p of CHROME_CANDIDATES) if (existsSync(p)) return p;
  throw new Error(
    "No Chrome/Chromium found. Set FIGMA_BRIDGE_CHROME to a Chrome binary path."
  );
}

// ---------- DOM extraction over CDP ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The function injected into the page. Returns a JSON tree of the target
// element: geometry relative to the target root, plus the computed styles we
// need to rebuild the node in Figma. Leaf text elements carry `text`; <svg>
// carry their markup; <img> carry the resolved src.
const PAGE_EXTRACT = `(sel) => {
  const host = document.querySelector('#storybook-root') || document.body;
  let start;
  if (sel) { start = document.querySelector(sel); }
  if (!start) {
    const kids = [...host.children].filter(c => { const r=c.getBoundingClientRect(); return r.width>0 && r.height>0; });
    start = kids.length === 1 ? kids[0] : host;
  }
  const base = start.getBoundingClientRect();
  const px = v => Math.round(v*100)/100;
  const directText = el => {
    let t=''; for (const n of el.childNodes) if (n.nodeType===3) t += n.textContent;
    return t.replace(/\\s+/g,' ').trim();
  };
  const styleOf = el => {
    const c = getComputedStyle(el);
    const sides = ['Top','Right','Bottom','Left'];
    const bw = sides.map(s=>c['border'+s+'Style']==='none' ? 0 : (parseFloat(c['border'+s+'Width'])||0));
    const drawn = sides[bw.indexOf(Math.max(...bw))];
    const br = ['TopLeft','TopRight','BottomRight','BottomLeft'].map(s=>parseFloat(c['border'+s+'Radius'])||0);
    return {
      color:c.color, bg:c.backgroundColor,
      bgImage:(c.backgroundImage&&c.backgroundImage!=='none')?c.backgroundImage:null,
      bgSize:c.backgroundSize,
      font:c.fontFamily, size:parseFloat(c.fontSize)||0, weight:c.fontWeight,
      lh:c.lineHeight==='normal'?null:(parseFloat(c.lineHeight)||null),
      ls:c.letterSpacing==='normal'?0:(parseFloat(c.letterSpacing)||0),
      align:c.textAlign, deco:c.textDecorationLine, tt:c.textTransform,
      bw, bColor:c['border'+drawn+'Color'], bStyle:c['border'+drawn+'Style'], br,
      ol: c.outlineStyle==='none' ? null : { w:parseFloat(c.outlineWidth)||0, color:c.outlineColor, style:c.outlineStyle },
      shadow:c.boxShadow==='none'?null:c.boxShadow,
      opacity:parseFloat(c.opacity), overflow:c.overflow,
      // Paint order: positioned boxes paint over in-flow ones, then by z-index. Figma only has layer order.
      z: c.position==='static' ? 0 : (parseInt(c.zIndex,10)||0) < 0 ? -1 : 1 + (parseInt(c.zIndex,10)||0)
    };
  };
  const cased = (t, tt) => tt==='uppercase' ? t.toUpperCase() : tt==='lowercase' ? t.toLowerCase()
    : tt==='capitalize' ? t.replace(/(^|\\s)(\\S)/g, (m,a,b)=>a+b.toUpperCase()) : t;
  // A run of text beside elements (\`name<span>.com</span>\`) has no element of its own, so it
  // becomes a text node with the parent's type and none of its box.
  // Text that wraps is measured a word at a time and split into one node per line, because a
  // wrapped inline run starts mid-line and its bounding box would put it on top of its neighbours.
  const lineBoxes = (tns) => {
    const out = [];
    for (const tn of tns) {
      const txt = tn.textContent, re = /\\S+/g; let m;
      while ((m = re.exec(txt))) {
        const rg = document.createRange(); rg.setStart(tn, m.index); rg.setEnd(tn, m.index + m[0].length);
        const r = rg.getBoundingClientRect(); if (!r.width) continue;
        const last = out[out.length-1];
        if (last && Math.abs(last.top - r.top) < r.height/2) {
          last.words.push(m[0]); last.left=Math.min(last.left,r.left); last.right=Math.max(last.right,r.right); last.bottom=Math.max(last.bottom,r.bottom);
        } else out.push({ words:[m[0]], left:r.left, top:r.top, right:r.right, bottom:r.bottom });
      }
    }
    return out;
  };
  const lineNodes = (lines, s, tt) => lines.map(l => ({ tag:'#line', x:px(l.left-base.left), y:px(l.top-base.top),
    w:px(l.right-l.left), h:px(l.bottom-l.top), s, text:cased(l.words.join(' '), tt) }));
  const bare = s => Object.assign({}, s, { bg:'rgba(0, 0, 0, 0)', bgImage:null, bw:[0,0,0,0], br:[0,0,0,0], shadow:null, ol:null, opacity:1, z:0 });
  const textRun = (tn, el) => {
    const t = tn.textContent.replace(/\\s+/g,' ').trim(); if (!t) return null;
    const range = document.createRange(); range.selectNodeContents(tn);
    const r = range.getBoundingClientRect(); if (r.width<=0 || r.height<=0) return null;
    const s = bare(styleOf(el));
    const lines = lineBoxes([tn]);
    if (lines.length > 1) return { tag:'#lines', zk:0, x:px(r.left-base.left), y:px(r.top-base.top), w:px(r.width), h:px(r.height), s, children: lineNodes(lines, s, s.tt) };
    return { tag:'#text', x:px(r.left-base.left), y:px(r.top-base.top), w:px(r.width), h:px(r.height), s, text:cased(t, s.tt) };
  };
  // An icon drawn with <use href="#id"> points at a sprite outside the icon, so copy the symbol in,
  // and carry the CSS fill and stroke onto the markup, where Figma's SVG parser can see them.
  const iconMarkup = el => {
    const svg = el.cloneNode(true), c = getComputedStyle(el);
    for (const use of [...svg.querySelectorAll('use')]) {
      const ref = use.getAttribute('href') || use.getAttribute('xlink:href');
      const sym = ref && ref[0]==='#' ? document.getElementById(ref.slice(1)) : null;
      if (!sym) { use.remove(); continue; }
      if (!svg.getAttribute('viewBox') && sym.getAttribute('viewBox')) svg.setAttribute('viewBox', sym.getAttribute('viewBox'));
      const g = document.createElementNS('http://www.w3.org/2000/svg','g');
      g.innerHTML = sym.innerHTML; use.replaceWith(g);
    }
    const r = el.getBoundingClientRect();
    svg.setAttribute('width', px(r.width)); svg.setAttribute('height', px(r.height));
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    for (const [prop, attr] of [['fill','fill'],['stroke','stroke'],['strokeWidth','stroke-width'],['strokeLinecap','stroke-linecap'],['strokeLinejoin','stroke-linejoin']])
      if (c[prop] && !svg.getAttribute(attr)) svg.setAttribute(attr, c[prop]);
    svg.removeAttribute('class'); svg.removeAttribute('style');
    return svg.outerHTML;
  };
  const walk = el => {
    const r = el.getBoundingClientRect();
    if (r.width<=0 || r.height<=0) return null;
    const tag = el.tagName.toLowerCase();
    const node = { tag, zk:0, x:px(r.left-base.left), y:px(r.top-base.top), w:px(r.width), h:px(r.height), s:styleOf(el) };
    if (tag==='svg'){ node.svg = iconMarkup(el); return node; }
    if (tag==='img'){ node.img = el.currentSrc||el.src; node.fit = getComputedStyle(el).objectFit; return node; }
    const kids = [...el.children];
    if (kids.length===0){
      const t=directText(el); if (!t) return node;
      // An inline box that wraps draws its background and border once per line, so each line keeps them.
      if (getComputedStyle(el).display==='inline' && el.getClientRects().length > 1) {
        const lines = lineBoxes([...el.childNodes].filter(n => n.nodeType===3));
        node.children = lineNodes(lines, node.s, node.s.tt); node.s = bare(node.s);
        return node;
      }
      node.text=cased(t, node.s.tt); return node;
    }
    node.children = [];
    for (const ch of el.childNodes){
      const c = ch.nodeType===1 ? walk(ch) : ch.nodeType===3 ? textRun(ch, el) : null;
      if (c) node.children.push(c);
    }
    // A branch holding a positioned box paints that box over later in-flow content, so the branch
    // sorts by the highest layer inside it.
    node.zk = Math.max(node.s.z||0, ...node.children.map(c=>c.zk||0));
    node.children = node.children.map((c,i)=>[c,i]).sort((a,b)=>((a[0].zk||0)-(b[0].zk||0))||(a[1]-b[1])).map(p=>p[0]);
    return node;
  };
  return JSON.stringify(walk(start));
}`;

/**
 * Launch Chrome, load the URL, and extract the DOM tree of the target element.
 * @returns {Promise<{tree:object,w:number,h:number}>}
 */
export async function extractDom({
  url,
  selector = null,
  width = 1440,
  height = 3200,
  scale = 1,
  chromePath = null,
  settleMs = 900
}) {
  const chrome = chromePath || findChrome();
  const port = 9200 + Math.floor(Math.random() * 700);
  const userDir = mkdtempSync(join(tmpdir(), "figma-bridge-cdp-"));
  const proc = spawn(
    chrome,
    [
      "--headless=new", "--disable-gpu", "--hide-scrollbars",
      "--force-device-scale-factor=" + scale,
      "--window-size=" + width + "," + height,
      "--remote-debugging-port=" + port,
      "--no-first-run", "--no-default-browser-check",
      "--user-data-dir=" + userDir, "about:blank"
    ],
    { windowsHide: true, stdio: "ignore" }
  );

  let msgId = 0;
  const pending = new Map();
  const events = new Set();
  const waiters = new Set();
  let ws, failure, closed = false;
  const fail = (error) => {
    failure ||= error;
    for (const request of [...pending.values(), ...waiters]) {
      clearTimeout(request.timer);
      request.reject(failure);
    }
    pending.clear(); waiters.clear();
  };
  const exited = new Promise(resolve => {
    proc.once('error', error => { closed = true; fail(error); resolve(); });
    proc.once('exit', () => { closed = true; fail(new Error('Chrome disconnected during extraction.')); resolve(); });
  });

  const getJSON = async (path) => {
    let last;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      try {
        const r = await fetch("http://127.0.0.1:" + port + path, { signal: AbortSignal.timeout(1000) });
        if (r.ok) return r.json();
      } catch (e) { last = e; }
      await sleep(100);
    }
    throw new Error("Chrome CDP not reachable: " + (last && last.message));
  };

  try {
    const ver = await getJSON("/json/version");
    ws = new WebSocket(ver.webSocketDebuggerUrl, { maxPayload: 512 * 1024 * 1024 });
    ws.on('error', fail);
    ws.on('close', () => fail(new Error('Chrome disconnected during extraction.')));
    await new Promise((resolve, reject) => {
      const request = { reject, timer: setTimeout(() => reject(new Error('Chrome connection timed out.')), 15000) };
      waiters.add(request);
      ws.once('open', () => { clearTimeout(request.timer); waiters.delete(request); resolve(); });
    });

    ws.on("message", (raw) => {
      try {
        const d = JSON.parse(raw.toString());
        if (d.id && pending.has(d.id)) {
          const request = pending.get(d.id); pending.delete(d.id);
          clearTimeout(request.timer);
          d.error ? request.reject(new Error(JSON.stringify(d.error))) : request.resolve(d.result);
        } else if (d.method) {
          events.add(d.method);
          for (const waiter of waiters) if (waiter.method === d.method) {
            clearTimeout(waiter.timer); waiters.delete(waiter); waiter.resolve(d);
          }
        }
      } catch { fail(new Error('Invalid Chrome response.')); }
    });

    const cmd = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      const id = ++msgId;
      const timer = setTimeout(() => {
        pending.delete(id); reject(new Error('Chrome timed out during ' + method));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params, sessionId }), error => { if (error) fail(error); });
    });
    const waitEvent = (method) => {
      if (failure) return Promise.reject(failure);
      if (events.has(method)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const waiter = { method, resolve, reject };
        waiter.timer = setTimeout(() => {
          waiters.delete(waiter); reject(new Error('Chrome timed out waiting for ' + method));
        }, 15000);
        waiters.add(waiter);
      });
    };

    const { targetId } = await cmd("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cmd("Target.attachToTarget", { targetId, flatten: true });
    const send = (m, p) => cmd(m, p, sessionId);

    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Page.navigate", { url });
    await waitEvent("Page.loadEventFired");
    await send("Runtime.evaluate", { expression: "document.fonts.ready.then(()=>true)", awaitPromise: true });
    await sleep(settleMs);

    const expr = "(" + PAGE_EXTRACT + ")(" + JSON.stringify(selector) + ")";
    const res = await send("Runtime.evaluate", { expression: expr, returnByValue: true });
    if (res.exceptionDetails) throw new Error("extract failed: " + JSON.stringify(res.exceptionDetails));
    const tree = JSON.parse(res.result.value);
    ws.close();
    return { tree, w: tree.w, h: tree.h };
  } finally {
    fail(new Error('Chrome extraction closed.'));
    ws?.terminate();
    if (!closed) {
      proc.kill();
      let timer;
      await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
      clearTimeout(timer);
      if (!closed) { proc.kill('SIGKILL'); await exited; }
    }
    rmSync(userDir, { recursive: true, force: true });
  }
}

// ---------- Figma-side builder (runs in the plugin via the eval bridge) ----------

// Installed once as globalThis.__cd. No template literals / ${} inside — this
// whole string is itself carried in a template literal below. Uses only the
// Figma plugin API (createFrame/createText/createNodeFromSvg/createImageAsync).
export const BUILDER_SRC = `
globalThis.__cd = (function(){
  var FONT = __FONT__;
  // Families are matched loosely ("gdsherpa" is "GD Sherpa") and weights to the nearest style the
  // family has, because style names differ by foundry ("Semi Bold", "Semibold", "SemiBold").
  var avail = null, loaded = {}, used = {};
  function norm(f){ return String(f||"").toLowerCase().replace(/[^a-z0-9]/g,""); }
  function weightOf(style){
    var k = norm(style).replace("italic","").replace("oblique","");
    var table = [["extralight",200],["ultralight",200],["thin",100],["hairline",100],["light",300],["semibold",600],["demibold",600],["extrabold",800],["ultrabold",800],["bold",700],["medium",500],["black",900],["heavy",900]];
    for(var i=0;i<table.length;i++) if(k.indexOf(table[i][0])>=0) return table[i][1];
    return 400;
  }
  async function ensureFonts(){
    if(avail) return;
    avail = {};
    var list = await figma.listAvailableFontsAsync();
    for(var i=0;i<list.length;i++){
      var fn = list[i].fontName, k = norm(fn.family);
      if(!avail[k]) avail[k] = { family: fn.family, styles: [] };
      avail[k].styles.push(fn.style);
    }
  }
  async function fontFor(s){
    var fams = String(s.font||"").split(",").map(function(f){ return norm(f.replace(/["']/g,"")); });
    var hit = null;
    for(var i=0;i<fams.length && !hit;i++) hit = avail[fams[i]];
    if(!hit) hit = avail[norm(FONT)] || avail["inter"];
    var want = parseInt(s.weight,10)||400, best = null, gap = 1e9;
    for(var j=0;j<hit.styles.length;j++){
      var st = hit.styles[j]; if(/italic|oblique/i.test(st)) continue;
      var d = Math.abs(weightOf(st)-want); if(d<gap){ gap=d; best=st; }
    }
    var fontName = { family: hit.family, style: best || hit.styles[0] };
    var key = fontName.family + "/" + fontName.style;
    if(!loaded[key]){ await figma.loadFontAsync(fontName); loaded[key] = true; }
    used[fontName.family] = true;
    return fontName;
  }
  function col(str){
    if(!str) return null;
    var m = str.match(/rgba?\\(([^)]+)\\)/); if(!m) return null;
    var p = m[1].split(",").map(function(s){return parseFloat(s.trim());});
    var a = p.length>3 ? p[3] : 1;
    if(a===0) return null;
    return { r:(p[0]||0)/255, g:(p[1]||0)/255, b:(p[2]||0)/255, a:a };
  }
  function solid(c){ return { type:"SOLID", color:{r:c.r,g:c.g,b:c.b}, opacity:c.a }; }
  // Design tokens: bind each color to the file's color variable with the same value, and each
  // text layer to the file's text style with the same family, weight and size. Intents win over
  // primitives. Anything with no token is counted as a gap so the caller can list it.
  var tok = null, bound = { colors: 0, text: 0 }, gaps = { colors: {}, text: {} };
  function rgbKey(c){ return Math.round(c.r*255)+","+Math.round(c.g*255)+","+Math.round(c.b*255); }
  async function resolveColor(v, cmap){
    var val = v.valuesByMode[cmap[v.variableCollectionId].defaultModeId], depth = 0;
    while(val && val.type==="VARIABLE_ALIAS" && depth<8){
      var t = await figma.variables.getVariableByIdAsync(val.id); if(!t || !cmap[t.variableCollectionId]) return null;
      val = t.valuesByMode[cmap[t.variableCollectionId].defaultModeId]; depth++;
    }
    return (val && val.r!==undefined) ? val : null;
  }
  async function ensureTokens(){
    if(tok) return;
    tok = { colors: {}, text: [] };
    try{
      var cols = await figma.variables.getLocalVariableCollectionsAsync(), cmap = {};
      for(var i=0;i<cols.length;i++) cmap[cols[i].id] = cols[i];
      var vars = await figma.variables.getLocalVariablesAsync("COLOR");
      for(var j=0;j<vars.length;j++){
        var v = vars[j], val = await resolveColor(v, cmap); if(!val) continue;
        var name = (cmap[v.variableCollectionId].name+" "+v.name).toLowerCase();
        var rank = name.indexOf("ux-")>=0 || name.indexOf("intent")>=0 ? 2 : name.indexOf("semantic")>=0 ? 1 : 0;
        var k = rgbKey(val), have = tok.colors[k];
        if(!have || rank > have.rank) tok.colors[k] = { v: v, rank: rank, name: v.name };
      }
    }catch(e){}
    try{
      var ts = await figma.getLocalTextStylesAsync();
      for(var m=0;m<ts.length;m++) tok.text.push({ id: ts[m].id, name: ts[m].name, family: norm(ts[m].fontName.family), weight: weightOf(ts[m].fontName.style), size: ts[m].fontSize });
    }catch(e){}
  }
  function paint(c){
    var p = solid(c), hit = tok && tok.colors[rgbKey(c)];
    if(hit){ try{ p = figma.variables.setBoundVariableForPaint(p, "color", hit.v); bound.colors++; return p; }catch(e){} }
    var k = rgbKey(c); gaps.colors[k] = (gaps.colors[k]||0) + 1;
    return p;
  }
  async function styleText(t, s, fontName){
    var fam = norm(fontName.family), w = weightOf(fontName.style), size = Math.max(s.size||16, 1), best = null;
    for(var i=0;tok && i<tok.text.length;i++){
      var st = tok.text[i];
      if(st.family!==fam || st.weight!==w || Math.abs(st.size-size)>0.5) continue;
      if(!best || Math.abs(st.size-size) < Math.abs(best.size-size)) best = st;
    }
    if(best){ try{ await t.setTextStyleIdAsync(best.id); bound.text++; return; }catch(e){} }
    var k = fontName.family+" "+w+" "+Math.round(size*100)/100+"px"; gaps.text[k] = (gaps.text[k]||0) + 1;
  }
  function urlFrom(bgImage){ if(!bgImage) return null; var m = bgImage.match(/url\\(["']?([^"')]+)["']?\\)/); return m?m[1]:null; }
  function shadows(str){
    if(!str) return [];
    var parts = str.split(/,(?![^(]*\\))/);
    var out = [];
    for(var i=0;i<parts.length;i++){
      var seg = parts[i].trim(); if(!seg) continue;
      var inset = seg.indexOf("inset")>=0; seg = seg.replace("inset","");
      var cm = seg.match(/rgba?\\([^)]+\\)/); if(!cm) continue;
      var c = col(cm[0]); if(!c) continue;
      var nums = seg.replace(cm[0],"").trim().split(/\\s+/).map(function(s){return parseFloat(s);}).filter(function(n){return !isNaN(n);});
      out.push({ inset: inset, type: inset ? "INNER_SHADOW" : "DROP_SHADOW", color:{r:c.r,g:c.g,b:c.b,a:c.a}, offset:{x:nums[0]||0,y:nums[1]||0}, radius:nums[2]||0, spread:nums[3]||0, visible:true, blendMode:"NORMAL" });
    }
    return out;
  }
  function boxed(s){
    if(col(s.bg)) return true;
    if(s.bgImage && urlFrom(s.bgImage)) return true;
    if(s.br && (s.br[0]||s.br[1]||s.br[2]||s.br[3])) return true;
    if(s.bw && s.bStyle!=="none" && (s.bw[0]||s.bw[1]||s.bw[2]||s.bw[3])) return true;
    if(s.shadow) return true;
    if(s.ol && s.ol.w) return true;
    return false;
  }
  function applyBox(f, node){
    var s = node.s, fills = [];
    var bg = col(s.bg); if(bg) fills.push(paint(bg));
    if(node.img){ __cd._imgTasks.push({ id:f.id, url:node.img, fit:node.fit }); }
    else if(s.bgImage){ var u = urlFrom(s.bgImage); if(u) __cd._imgTasks.push({ id:f.id, url:u, fit: s.bgSize==="contain"?"contain":"cover" }); }
    f.fills = fills;
    if(s.bw && s.bStyle!=="none"){
      var maxw = Math.max(s.bw[0],s.bw[1],s.bw[2],s.bw[3]); var bc = col(s.bColor);
      if(maxw>0 && bc){
        f.strokes=[paint(bc)]; f.strokeWeight=maxw; f.strokeAlign="INSIDE";
        if(s.bStyle==="dashed") f.dashPattern=[maxw*3, maxw*2]; else if(s.bStyle==="dotted") f.dashPattern=[maxw, maxw];
        // A border on some sides only (a divider, a tab underline) keeps those sides only.
        if(s.bw[0]!==maxw || s.bw[1]!==maxw || s.bw[2]!==maxw || s.bw[3]!==maxw){
          f.strokeTopWeight=s.bw[0]; f.strokeRightWeight=s.bw[1]; f.strokeBottomWeight=s.bw[2]; f.strokeLeftWeight=s.bw[3];
        }
      }
    }
    if(s.br){ f.topLeftRadius=s.br[0]||0; f.topRightRadius=s.br[1]||0; f.bottomRightRadius=s.br[2]||0; f.bottomLeftRadius=s.br[3]||0; }
    // A hard-edged shadow is how CSS draws an outline or an underline (\`0 0 0 1px\`, \`inset 0 -3px 0\`).
    // Figma drops spread on a frame that does not clip and an inner shadow on one with no fill,
    // so when there is no border it becomes the stroke it stands for.
    // An outline is a stroke outside the box. Figma has no outline-offset, so it sits on the edge.
    if(!f.strokes.length && s.ol && s.ol.w){
      var oc = col(s.ol.color);
      if(oc){
        f.strokes=[paint(oc)]; f.strokeWeight=s.ol.w; f.strokeAlign="OUTSIDE";
        if(s.ol.style==="dashed") f.dashPattern=[s.ol.w*3, s.ol.w*2]; else if(s.ol.style==="dotted") f.dashPattern=[s.ol.w, s.ol.w];
      }
    }
    var eff = shadows(s.shadow);
    if(!f.strokes.length){
      for(var e=0;e<eff.length;e++){
        var sh = eff[e]; if(sh.radius) continue;
        var ox = sh.offset.x, oy = sh.offset.y, sc = {r:sh.color.r,g:sh.color.g,b:sh.color.b,a:sh.color.a};
        if(!ox && !oy && sh.spread>0){
          f.strokes=[paint(sc)]; f.strokeWeight=sh.spread; f.strokeAlign = sh.inset ? "INSIDE" : "OUTSIDE";
        } else if(sh.inset && !sh.spread && (!ox !== !oy)){
          var wgt = Math.abs(ox||oy);
          f.strokes=[paint(sc)]; f.strokeWeight=wgt; f.strokeAlign="INSIDE";
          f.strokeTopWeight = oy>0?wgt:0; f.strokeBottomWeight = oy<0?wgt:0;
          f.strokeLeftWeight = ox>0?wgt:0; f.strokeRightWeight = ox<0?wgt:0;
        } else continue;
        eff.splice(e,1); break;
      }
    }
    for(var k=0;k<eff.length;k++) delete eff[k].inset;
    if(eff.length) f.effects = eff;
    if(s.opacity<1) f.opacity = s.opacity;
    f.clipsContent = false;
  }
  async function mkText(node){
    var s = node.s, t = figma.createText();
    var fontName = await fontFor(s);
    t.fontName = fontName;
    t.fontSize = Math.max(s.size||16, 1);
    t.characters = node.text;
    if(s.lh) t.lineHeight = { value:s.lh, unit:"PIXELS" };
    if(s.ls) t.letterSpacing = { value:s.ls, unit:"PIXELS" };
    await styleText(t, s, fontName);
    var c = col(s.color)||{r:0,g:0,b:0,a:1}; t.fills = [paint(c)];
    if(s.deco && s.deco.indexOf("underline")>=0) t.textDecoration = "UNDERLINE";
    else if(s.deco && s.deco.indexOf("line-through")>=0) t.textDecoration = "STRIKETHROUGH";
    t.textAlignHorizontal = s.align==="center"?"CENTER":(s.align==="right"||s.align==="end")?"RIGHT":"LEFT";
    return t;
  }
  function grow(root){
    var b = root.absoluteBoundingBox; if(!b) return;
    var right = b.x + b.width, bottom = b.y + b.height;
    var walk = function(n){
      if(n.visible===false) return;
      var nb = n.absoluteRenderBounds || n.absoluteBoundingBox;
      if(nb){ right = Math.max(right, nb.x + nb.width); bottom = Math.max(bottom, nb.y + nb.height); }
      if(n.children && !n.clipsContent) for(var i=0;i<n.children.length;i++) walk(n.children[i]);
    };
    for(var i=0;i<root.children.length;i++) walk(root.children[i]);
    var w = Math.ceil(right - b.x), h = Math.ceil(bottom - b.y);
    if(w > root.width + 0.5 || h > root.height + 0.5) root.resize(Math.max(root.width, w), Math.max(root.height, h));
  }
  async function make(node, px, py){
    var relx = node.x - px, rely = node.y - py;
    var w = Math.max(node.w, 0.01), h = Math.max(node.h, 0.01);
    // svg icon
    if(node.svg){
      var svg = node.svg;
      if(svg.indexOf("currentColor")>=0){ var cc = col(node.s.color); if(cc){ var hex = "rgb("+Math.round(cc.r*255)+","+Math.round(cc.g*255)+","+Math.round(cc.b*255)+")"; svg = svg.split("currentColor").join(hex); } }
      var n;
      try { n = figma.createNodeFromSvg(svg); } catch(e){ n = figma.createFrame(); }
      n.x = relx; n.y = rely;
      try { n.resize(w, h); } catch(e){}
      return n;
    }
    // leaf text
    if(node.text != null && !node.children){
      var lh = node.s.lh || (node.s.size||16)*1.35;
      var singleLine = node.h < 1.6*lh;
      if(!boxed(node.s)){
        var t = await mkText(node);
        if(singleLine){
          // auto-width so the substitute font never wraps; keep the DOM box's
          // top-left, vertically centring the line within the original box.
          t.textAutoResize = "WIDTH_AND_HEIGHT";
          t.x = relx; t.y = rely + Math.max(0,(h - t.height)/2);
        } else {
          // paragraph: keep DOM width, let height flow.
          t.textAutoResize = "HEIGHT"; try{ t.resize(w, t.height); }catch(e){}
          t.x = relx; t.y = rely;
        }
        return t;
      }
      var fb = figma.createFrame(); fb.x=relx; fb.y=rely; fb.resize(w,h); applyBox(fb, node);
      var tt = await mkText(node); tt.textAutoResize = "WIDTH_AND_HEIGHT";
      tt.x = Math.max(0,(w - tt.width)/2); tt.y = Math.max(0,(h - tt.height)/2);
      fb.appendChild(tt); return fb;
    }
    // container / image box
    var f = figma.createFrame(); f.x=relx; f.y=rely; f.resize(w,h); applyBox(f, node);
    if(node.children){ for(var i=0;i<node.children.length;i++){ var ch = await make(node.children[i], node.x, node.y); f.appendChild(ch); } }
    return f;
  }
  return {
    _imgTasks: [],
    build: async function(opts){
      await ensureFonts();
      await ensureTokens();
      // Optionally target a named page (create if missing; clear if replace).
      if(opts.page){
        await figma.loadAllPagesAsync();
        var pg = figma.root.children.find(function(p){ return p.name===opts.page; });
        if(!pg){ pg = figma.createPage(); pg.name = opts.page; }
        else if(opts.replace){ var kids = pg.children.slice(); for(var k=0;k<kids.length;k++) kids[k].remove(); }
        await figma.setCurrentPageAsync(pg);
      }
      this._imgTasks = [];
      var tree = globalThis.__cdTree;
      var root = await make(tree, tree.x, tree.y);
      // If the captured root is itself transparent, its on-page whiteness came
      // from the document body — fill it so it doesn't read as see-through on
      // Figma's canvas. Skip when the root already paints its own background
      // (e.g. a modal scrim), and when the caller passes no background.
      if(opts.background && root.type==="FRAME" && (!root.fills || root.fills.length===0)){
        var bc = col(opts.background); if(bc) root.fills = [paint(bc)];
      }
      root.name = opts.name || "Imported";
      root.x = opts.x||0; root.y = opts.y||0;
      figma.currentPage.appendChild(root);
      // An open menu or popover can hang past the captured box. The page would
      // scroll to show it, so grow the root to hold it rather than leave it
      // painted over Figma's canvas outside the frame's fill.
      if(root.type==="FRAME") grow(root);
      return { rootId: root.id, images: this._imgTasks.length, w: root.width, h: root.height, fonts: Object.keys(used), tokens: { bound: bound, gaps: gaps } };
    },
    loadImages: async function(n){
      if(!Number.isSafeInteger(n) || n < 1) throw new Error("Image batch must be a positive integer.");
      var batch = this._imgTasks.splice(0, n);
      for(var i=0;i<batch.length;i++){
        var task = batch[i];
        try{
          var node = await figma.getNodeByIdAsync(task.id); if(!node) continue;
          var img = await figma.createImageAsync(task.url);
          var mode = task.fit==="contain"?"FIT":"FILL";
          var fills = (node.fills && node.fills.length && node.fills[0].type==="SOLID") ? node.fills.slice() : [];
          fills.push({ type:"IMAGE", scaleMode:mode, imageHash: img.hash });
          node.fills = fills;
        }catch(e){}
      }
      return this._imgTasks.length;
    },
    finalize: async function(rootId, opts){
      var node = await figma.getNodeByIdAsync(rootId); if(!node) return { error:"gone" };
      if(opts.asComponent){
        try{
          var comp = figma.createComponentFromNode(node);
          if(opts.name) comp.name = opts.name;
          figma.currentPage.selection = [comp];
          figma.viewport.scrollAndZoomIntoView([comp]);
          return { id: comp.id, type: comp.type, name: comp.name };
        }catch(e){ /* fall through to plain node */ }
      }
      figma.currentPage.selection = [node];
      figma.viewport.scrollAndZoomIntoView([node]);
      return { id: node.id, type: node.type, name: node.name };
    }
  };
})();
'ok'`;

/**
 * Full orchestration: extract a URL/element and rebuild it in Figma via the
 * eval bridge in short, timeout-safe steps.
 *
 * @param {object} a
 * @param {(code:string)=>Promise<any>} a.run  eval-bridge runner (daemon-backed)
 * @param {string} a.url
 * @param {string} [a.selector]  CSS selector for the target element
 * @param {string} [a.name]      name for the created frame/component
 * @param {boolean} [a.asComponent]  convert the result to a Figma component
 * @param {number} [a.x] @param {number} [a.y]  page placement
 * @param {string} [a.font]      target Figma font family (default Inter)
 * @param {number} [a.width]     Chrome viewport width (affects responsive layout)
 * @param {number} [a.batch]     images loaded per eval call
 * @param {string} [a.chromePath]
 * @param {string} [a.page]       target Figma page name (created if missing)
 * @param {boolean} [a.replace]   clear the target page before building
 * @param {(msg:string)=>void} [a.onProgress]
 */
export async function importWeb({
  run, url, selector = null, name = "Imported", asComponent = false,
  x = 0, y = 0, font = "Inter", width = 1440, height = 3200, batch = 4, chromePath = null,
  background = "rgb(255,255,255)", page = null, replace = false, onProgress = () => {}
}) {
  if (!Number.isSafeInteger(batch) || batch < 1) throw new Error("Image batch must be a positive integer.");
  onProgress("extracting DOM from " + url);
  const { tree } = await extractDom({ url, selector, width, height, chromePath });

  onProgress("installing builder");
  await run(BUILDER_SRC.replace("__FONT__", () => JSON.stringify(font)));

  onProgress("streaming tree (" + JSON.stringify(tree).length + " bytes)");
  const lit = JSON.stringify(JSON.stringify(tree));
  await run("globalThis.__cdTree = JSON.parse(" + lit + "); 'stored'");

  onProgress("building nodes");
  const built = await run(
    "await globalThis.__cd.build(" + JSON.stringify({ name, x, y, background, page, replace }) + ")"
  );

  let remaining = built.images || 0;
  while (remaining > 0) {
    onProgress("loading images (" + remaining + " left)");
    remaining = await run("await globalThis.__cd.loadImages(" + batch + ")");
  }

  onProgress(asComponent ? "converting to component" : "finalizing");
  const final = await run(
    "await globalThis.__cd.finalize(" +
      JSON.stringify(built.rootId) + "," + JSON.stringify({ asComponent, name }) + ")"
  );

  return { ...final, width: built.w, height: built.h, imageCount: built.images, fonts: built.fonts || [], tokens: built.tokens || null };
}
