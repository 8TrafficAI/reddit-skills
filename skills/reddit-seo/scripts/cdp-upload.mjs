#!/usr/bin/env node
/**
 * Trusted file upload over raw CDP.
 *
 * Why this exists: Reddit's uploader ignores synthetic events. Setting `input.files` from page
 * JavaScript sticks on the element but the Lit component never reacts, and a dispatched
 * `DragEvent` is ignored the same way — both are untrusted. `DOM.setFileInputFiles` sets the
 * files at protocol level, which the page cannot distinguish from a human picking a file.
 *
 * The other half of the problem is *reaching* the input. Reddit's composer keeps it inside a
 * shadow root, so CSS selectors (and therefore agent-browser's `upload`) can't see it. Instead we
 * evaluate a shadow-piercing walk that RETURNS the element, which gives us a Runtime objectId,
 * and hand that objectId straight to DOM.setFileInputFiles.
 */

const PORT = process.env.RDTX_CDP_PORT || '9223';

async function wsUrl() {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  const tabs = await r.json();
  const page = tabs.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
  if (!page) throw new Error('no page target on CDP');
  return page.webSocketDebuggerUrl;
}

/** Minimal CDP client: send commands, await matching ids, surface protocol errors. */
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; }
  static async connect() {
    const url = await wsUrl();
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws failed')); });
    const c = new CDP(ws);
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && c.pending.has(msg.id)) {
        const { res, rej } = c.pending.get(msg.id); c.pending.delete(msg.id);
        msg.error ? rej(new Error(`${msg.error.message} (${msg.error.code})`)) : res(msg.result);
      } else if (msg.method) c.events.push(msg);
    };
    return c;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.delete(id)) rej(new Error(`${method} timed out`)); }, 30_000);
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

/**
 * Walk the whole tree including shadow roots and return the matching file input as an object
 * reference. `returnByValue: false` is the important part — we want the handle, not a serialised copy.
 */
const LIST_INPUTS = `
(() => {
  const out = [];
  const walk = (root, d = 0) => {
    if (d > 10) return;
    for (const el of root.querySelectorAll('*')) {
      if (el.tagName === 'INPUT' && el.type === 'file') out.push(el);
      if (el.shadowRoot) walk(el.shadowRoot, d + 1);
    }
  };
  walk(document);
  return out;
})()`;

export async function uploadTrusted(files, { accept = 'image', clickFirst = null } = {}) {
  const cdp = await CDP.connect();
  try {
    await cdp.send('DOM.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // A real CDP mouse click is trusted, which is what makes the composer reveal its input.
    if (clickFirst) {
      const box = await cdp.send('Runtime.evaluate', {
        expression: `(() => { const b = document.querySelector(${JSON.stringify(clickFirst)})?.getBoundingClientRect();
                     return b ? JSON.stringify({x: b.x + b.width/2, y: b.y + b.height/2}) : null; })()`,
        returnByValue: true,
      });
      if (box.result?.value) {
        const { x, y } = JSON.parse(box.result.value);
        for (const type of ['mousePressed', 'mouseReleased']) {
          await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
        }
        await new Promise((r) => setTimeout(r, 1200));
      }
    }

    // Reddit's composer keeps several file inputs mounted at once — placeholders for the other
    // post types. setFileInputFiles succeeds silently against the inert ones, so the command
    // returning is not evidence of anything. Try each and keep whichever actually holds the file.
    const all = await cdp.send('Runtime.evaluate', { expression: LIST_INPUTS, returnByValue: false });
    const props = await cdp.send('Runtime.getProperties', { objectId: all.result.objectId, ownProperties: true });
    const candidates = props.result.filter((p) => /^\d+$/.test(p.name) && p.value?.objectId);
    if (!candidates.length) return { ok: false, error: 'no file input found (searched shadow roots)' };

    const attempts = [];
    for (const [i, p] of candidates.entries()) {
      const objectId = p.value.objectId;
      const meta = JSON.parse((await cdp.send('Runtime.callFunctionOn', {
        objectId, returnByValue: true,
        functionDeclaration: `function(){ return JSON.stringify({ accept: (this.accept||'').slice(0,40) }); }`,
      })).result.value);
      if (!new RegExp(accept).test(meta.accept)) continue;
      try { await cdp.send('DOM.setFileInputFiles', { files, objectId }); } catch { /* inert */ }
      const after = JSON.parse((await cdp.send('Runtime.callFunctionOn', {
        objectId, returnByValue: true,
        functionDeclaration: `function(){ return JSON.stringify({ n: this.files.length,
          names: [...this.files].map(f => f.name), sizes: [...this.files].map(f => f.size) }); }`,
      })).result.value);
      attempts.push({ index: i, accept: meta.accept, took: after.n > 0 });
      if (after.n > 0) return { ok: true, input_index: i, accept: meta.accept, ...after, attempts };
    }
    return { ok: false, error: 'every matching input silently rejected the file', attempts };
  } finally {
    cdp.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const click = process.argv.find((a) => a.startsWith('--click='))?.slice(8) || null;
  if (!files.length) { console.error('usage: cdp-upload.mjs <file...> [--click=<selector>]'); process.exit(64); }
  uploadTrusted(files, { clickFirst: click })
    .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.ok ? 0 : 70); })
    .catch((e) => { console.log(JSON.stringify({ ok: false, error: String(e.message || e) }, null, 2)); process.exit(70); });
}
