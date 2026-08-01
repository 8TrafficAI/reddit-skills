#!/usr/bin/env node
/**
 * Image posts, driven through Reddit's real composer over CDP.
 *
 * Reddit's uploader ignores anything untrusted — `input.files` set from page JS sticks on the
 * element but the Lit component never reacts, and a dispatched DragEvent is ignored the same way.
 * Everything here goes through CDP instead (`DOM.setFileInputFiles`, `Input.dispatchMouseEvent`,
 * `Input.insertText`), which the page cannot distinguish from a human.
 *
 * The composer also keeps several file inputs mounted at once — placeholders for the other post
 * types — and `setFileInputFiles` succeeds *silently* against the inert ones. So we sweep the
 * candidates and keep whichever actually ends up holding the file. See cdp-upload.mjs.
 */

const PORT = process.env.RDTX_CDP_PORT || '9223';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect() {
  const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = tabs.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
  if (!page) throw new Error('no page target on CDP');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws failed')); });
  let id = 0; const pend = new Map();
  ws.onmessage = (m) => {
    const x = JSON.parse(m.data);
    if (x.id && pend.has(x.id)) {
      const { res, rej } = pend.get(x.id); pend.delete(x.id);
      x.error ? rej(new Error(x.error.message)) : res(x.result);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id; pend.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pend.delete(i)) rej(new Error(`${method} timed out`)); }, 30_000);
  });
  return { send, close: () => { try { ws.close(); } catch {} } };
}

/** Shadow-piercing walk returning live element handles, not serialised copies. */
const LIST = (sel) => `
(() => { const out=[]; const walk=(root,d=0)=>{ if(d>10) return;
  for(const el of root.querySelectorAll(${JSON.stringify(sel)})) out.push(el);
  for(const el of root.querySelectorAll('*')) if(el.shadowRoot) walk(el.shadowRoot,d+1); };
  walk(document); return out; })()`;

async function handles(send, sel) {
  const arr = await send('Runtime.evaluate', { expression: LIST(sel), returnByValue: false });
  const props = await send('Runtime.getProperties', { objectId: arr.result.objectId, ownProperties: true });
  return props.result.filter((p) => /^\d+$/.test(p.name) && p.value?.objectId).map((p) => p.value.objectId);
}

const call = (send, objectId, fn) =>
  send('Runtime.callFunctionOn', { objectId, returnByValue: true, functionDeclaration: fn })
    .then((r) => { try { return JSON.parse(r.result.value); } catch { return r.result.value; } });

async function clickAt(send, x, y) {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  }
}

export async function imagePost({ subreddit, title, images, flair = null, dryRun = true }) {
  const { send, close } = await connect();
  const steps = [];
  try {
    await send('Runtime.enable'); await send('DOM.enable'); await send('Page.enable');

    await send('Page.navigate', { url: `https://www.reddit.com/r/${subreddit}/submit/?type=IMAGE` });
    await sleep(7000);
    steps.push({ step: 'navigate', ok: true });

    // 1. upload — sweep candidates, keep the one that actually holds the file
    const inputs = await handles(send, 'input[type=file]');
    let uploaded = null;
    for (const oid of inputs) {
      const meta = await call(send, oid, `function(){ return JSON.stringify({accept:(this.accept||'').slice(0,40)}); }`);
      if (!/image/.test(meta.accept)) continue;
      try { await send('DOM.setFileInputFiles', { files: images, objectId: oid }); } catch { continue; }
      const after = await call(send, oid, `function(){ return JSON.stringify({n:this.files.length,names:[...this.files].map(f=>f.name)}); }`);
      if (after.n > 0) { uploaded = { accept: meta.accept, ...after }; break; }
    }
    if (!uploaded) { steps.push({ step: 'upload', ok: false }); return { ok: false, error: 'no input accepted the file', steps }; }
    steps.push({ step: 'upload', ok: true, ...uploaded });
    await sleep(6000);   // let Reddit push it to S3

    // 2. title — click to focus, then insert as trusted input
    const tAreas = await handles(send, 'textarea');
    let titled = false;
    for (const oid of tAreas) {
      const info = await call(send, oid, `function(){ const b=this.getBoundingClientRect();
        return JSON.stringify({ph:(this.placeholder||'').slice(0,20),x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)}); }`);
      if (!/title/i.test(info.ph)) continue;
      await clickAt(send, info.x, info.y); await sleep(400);
      await send('Input.insertText', { text: title });
      await sleep(900);
      const v = await call(send, oid, `function(){ return JSON.stringify({v:(this.value||'').slice(0,60)}); }`);
      titled = !!v.v; steps.push({ step: 'title', ok: titled, value: v.v }); break;
    }
    if (!titled) return { ok: false, error: 'title field not found', steps };

    // 3. flair, when the subreddit demands one
    if (flair) {
      const btns = await handles(send, 'button');
      for (const oid of btns) {
        const b = await call(send, oid, `function(){ const r=this.getBoundingClientRect();
          return JSON.stringify({t:(this.textContent||'').trim().slice(0,24),x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}); }`);
        if (/add tags|flair/i.test(b.t)) { await clickAt(send, b.x, b.y); await sleep(1800); break; }
      }
      const opts = await handles(send, 'button,[role=option],[role=radio]');
      for (const oid of opts) {
        const b = await call(send, oid, `function(){ const r=this.getBoundingClientRect();
          return JSON.stringify({t:(this.textContent||'').trim().slice(0,40),x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}); }`);
        if (b.t.toLowerCase() === flair.toLowerCase()) { await clickAt(send, b.x, b.y); await sleep(900); steps.push({ step: 'flair', ok: true, flair: b.t }); break; }
      }
      // confirm the flair dialog
      const applyBtns = await handles(send, 'button');
      for (const oid of applyBtns) {
        const b = await call(send, oid, `function(){ const r=this.getBoundingClientRect();
          return JSON.stringify({t:(this.textContent||'').trim().slice(0,16),x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}); }`);
        if (/^(apply|save|done)$/i.test(b.t)) { await clickAt(send, b.x, b.y); await sleep(1200); break; }
      }
    }

    // 4. locate Post — report its state whether or not we click it
    const btns = await handles(send, 'button');
    let post = null;
    for (const oid of btns) {
      const b = await call(send, oid, `function(){ const r=this.getBoundingClientRect();
        return JSON.stringify({t:(this.textContent||'').trim(),dis:this.disabled||this.getAttribute('aria-disabled')==='true',
          x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}); }`);
      if (/^post$/i.test(b.t) && b.x > 0) { post = b; break; }
    }
    if (!post) return { ok: false, error: 'Post button not found', steps };
    steps.push({ step: 'post_button', ok: true, disabled: post.dis });

    if (dryRun) {
      return { ok: true, dry_run: true, would_post: { subreddit, title, images, flair },
               post_button_enabled: !post.dis, steps,
               note: 'Composer is filled and staged. Nothing submitted — pass dryRun:false to click Post.' };
    }
    if (post.dis) return { ok: false, error: 'Post button is disabled — a required field is missing', steps };

    await clickAt(send, post.x, post.y);
    await sleep(9000);
    const url = await send('Runtime.evaluate', { expression: '(() => location.href)()', returnByValue: true });
    steps.push({ step: 'submit', ok: true });
    return { ok: true, posted: true, landed_on: url.result.value, steps };
  } finally { close(); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2);
  const get = (f, d = null) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : d; };
  const sub = a[0], title = a[1];
  const images = (get('--image') || '').split(',').filter(Boolean);
  if (!sub || !title || !images.length) {
    console.error('usage: image-post.mjs <sub> "<title>" --image a.png[,b.png] [--flair "X"] [--yes]');
    process.exit(64);
  }
  imagePost({ subreddit: sub, title, images, flair: get('--flair'), dryRun: !a.includes('--yes') })
    .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.ok ? 0 : 70); })
    .catch((e) => { console.log(JSON.stringify({ ok: false, error: String(e.message || e) }, null, 2)); process.exit(70); });
}
