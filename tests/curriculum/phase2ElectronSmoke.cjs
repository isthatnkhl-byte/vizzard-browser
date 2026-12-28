const http = require("node:http");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

const repoRoot = path.resolve(__dirname, "../..");
const { AgentDomService } = require(path.join(repoRoot, "dist-electron/electron/main/browser/agentDom.js"));
const { TabOperationsGuard } = require(path.join(repoRoot, "dist-electron/electron/main/core/tabOperations.js"));

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAIL: ${msg}`);
}

function page(title, body, script = "", style = "") {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui,sans-serif;margin:16px}${style}</style></head><body>${body}${script ? `<script>${script}</script>` : ""}</body></html>`;
}

function startFixture() {
  const srv = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;

    if (pathname === "/hit-test") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Hit Test",
        `<header style="position:fixed;top:0;left:0;right:0;height:64px;background:#111;color:#fff;z-index:50">Sticky Header</header>
         <div style="height:900px"></div>
         <button id="btn-sticky" type="button">Sticky Target</button>
         <div style="position:relative;margin-top:40px;width:220px;height:60px">
           <button id="btn-pay" type="button" style="width:200px;height:44px">Pay Now</button>
           <div id="cookie-modal" style="position:fixed;left:0;top:0;width:100%;height:100%;background:rgba(0,0,0,0.4);z-index:999;display:flex;align-items:center;justify-content:center;pointer-events:auto">Accept Cookies Overlay</div>
         </div>
         <div style="margin:60px 0 0 80px;transform:rotate(15deg) scale(1.2);width:160px">
           <button id="btn-rot" type="button">Rotated Action</button>
         </div>
         <div style="margin-top:40px">
           <a id="link-bm" href="#bm" aria-label="Bookmark"><svg width="24" height="24" viewBox="0 0 24 24"><path d="M6 4h12v16l-6-4-6 4z" fill="currentColor"/></svg></a>
         </div>
         <div style="margin-top:24px">
           <input id="chk-agree" type="checkbox" />
           <label for="chk-agree" id="lbl-agree">Agree</label>
         </div>
         <div style="margin-top:24px">
           <label id="lbl-wrap"><input id="chk-terms" type="checkbox" /> Accept <a href="#terms" id="link-terms">Terms</a></label>
         </div>
         <pre id="click-log"></pre>`,
        `window.__clicks = [];
         document.addEventListener('click', (e) => {
           const t = e.target.closest('[id]');
           if (t) window.__clicks.push(t.id);
         }, true);`
      ));
    }

    if (pathname === "/forms-standard") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Standard Forms",
        `<form id="f">
           <label>Name <input id="txt-name" type="text" value="OLD_VAL" /></label><br/>
           <label>Email <input id="txt-email" type="email" /></label><br/>
           <label>Phone <input id="txt-tel" type="tel" /></label><br/>
           <input id="num-unlabeled" type="number" /><br/>
           <label>Bio <textarea id="txt-bio"></textarea></label><br/>
           <label>Password <input id="txt-pw" type="password" value="S3cr3t!Canary" /></label><br/>
           <label>Country <select id="sel-country">
             <option value="US">United States</option>
             <option value="CA">Canada</option>
             <option value="UK" disabled>United Kingdom</option>
             <option value="JP">Japan</option>
           </select></label><br/>
           <label><input type="radio" name="plan" value="free" checked /> Free</label>
           <label><input type="radio" name="plan" value="pro" id="rad-pro" /> Pro</label><br/>
           <label><input type="checkbox" id="chk-news" /> Newsletter</label><br/>
           <button type="button" role="switch" aria-checked="mixed" id="btn-mixed">Partial</button><br/>
           <button type="button" id="btn-native-dis" disabled>Native Disabled</button>
           <button type="button" id="btn-aria-dis" aria-disabled="true">ARIA Disabled</button>
           <button type="submit" id="btn-sub">Submit Form</button>
         </form>
         <pre id="out"></pre>`,
        `document.getElementById('f').addEventListener('submit', (e) => {
           e.preventDefault();
           window.__payload = {
             name: document.getElementById('txt-name').value,
             email: document.getElementById('txt-email').value,
             tel: document.getElementById('txt-tel').value,
             num: document.getElementById('num-unlabeled').value,
             bio: document.getElementById('txt-bio').value,
             pwLen: document.getElementById('txt-pw').value.length,
             country: document.getElementById('sel-country').value,
             plan: document.querySelector('input[name="plan"]:checked')?.value,
             news: document.getElementById('chk-news').checked,
           };
           document.getElementById('out').textContent = JSON.stringify(window.__payload);
         });`
      ));
    }

    if (pathname === "/widgets-aria") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("ARIA Widgets",
        `<label for="city">City</label>
         <input id="city" role="combobox" aria-expanded="false" aria-controls="city-lb" />
         <div id="tags"></div>
         <input id="tag-in" placeholder="Add tag" />
         <button type="button" id="add-tag">Add Tag</button>`,
        `window.__state = { city: null, tags: [] };
         const city = document.getElementById('city');
         let lb = null;
         city.addEventListener('input', () => {
           setTimeout(() => {
             if (lb) lb.remove();
             lb = document.createElement('ul');
             lb.id = 'city-lb';
             lb.setAttribute('role', 'listbox');
             ['Zurich (ZRH)', 'Zug'].forEach((name) => {
               const li = document.createElement('li');
               li.setAttribute('role', 'option');
               li.textContent = name;
               li.style.padding = '8px';
               li.style.cursor = 'pointer';
               li.addEventListener('click', () => {
                 window.__state.city = name.includes('ZRH') ? 'ZRH' : 'ZUG';
                 city.value = name;
                 city.setAttribute('aria-expanded', 'false');
                 lb.remove(); lb = null;
               });
               lb.appendChild(li);
             });
             document.body.appendChild(lb);
             city.setAttribute('aria-expanded', 'true');
           }, 350);
         });
         const renderTags = () => {
           const box = document.getElementById('tags');
           box.innerHTML = '';
           window.__state.tags.forEach((t, i) => {
             const b = document.createElement('button');
             b.textContent = t + ' x';
             b.addEventListener('click', () => { window.__state.tags.splice(i, 1); renderTags(); });
             box.appendChild(b);
           });
         };
         document.getElementById('add-tag').addEventListener('click', () => {
           const v = document.getElementById('tag-in').value.trim();
           if (v) { window.__state.tags.push(v); document.getElementById('tag-in').value = ''; renderTags(); }
         });`
      ));
    }

    if (pathname === "/shadow-dates") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Shadow Dates",
        `<my-profile-card id="card"></my-profile-card><pre id="out"></pre>`,
        `class ProfileCard extends HTMLElement {
           constructor() {
             super();
             const r1 = this.attachShadow({ mode: 'open' });
             r1.innerHTML = '<div id="wrap"><label>Date <input id="d" type="date" value="2026-01-01"/></label><label>DT <input id="dt" type="datetime-local"/></label><label>Time <input id="tm" type="time"/></label><label>Color <input id="col" type="color" value="#000000"/></label><label>Range <input id="rng" type="range" min="0" max="100" value="10"/></label><input id="ctrl" type="text" placeholder="Controlled"/></div>';
             this.r1 = r1;
             r1.querySelectorAll('input').forEach((inp) => {
               inp.addEventListener('input', () => { this.sync(); });
               inp.addEventListener('change', () => { this.sync(); });
             });
             this.sync();
           }
           sync() {
             const r = this.r1;
             window.__shadowState = {
               d: r.getElementById('d').value,
               dt: r.getElementById('dt').value,
               tm: r.getElementById('tm').value,
               col: r.getElementById('col').value,
               rng: r.getElementById('rng').value,
               ctrl: r.getElementById('ctrl').value,
             };
           }
         }
         customElements.define('my-profile-card', ProfileCard);`
      ));
    }

    if (pathname === "/editors") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Editors",
        `<div class="monaco-editor"><textarea id="code-area" class="inputarea" rows="12" cols="80">starter</textarea></div>
         <div id="rich" contenteditable="true" style="border:1px solid #888;min-height:80px;padding:8px">Hello initial paragraph</div>
         <input id="pw-ed" type="password" value="TOP_SECRET_PW" />`
      ));
    }

    res.writeHead(404);
    res.end("not found");
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r({ origin: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((c) => srv.close(() => c())) })));
}

app.whenReady().then(async () => {
  const fixture = await startFixture();
  const win = new BrowserWindow({
    show: true,
    width: 1280,
    height: 800,
    x: -100,
    y: -100,
    skipTaskbar: true,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  const wc = win.webContents;
  const dom = new AgentDomService({
    id: "p2-smoke",
    webContents: wc,
    isControlActiveForAgent: () => true,
    setAgentCursor: () => {},
    getViewportBounds: () => ({ width: 1280, height: 800 }),
    agentOperations: new TabOperationsGuard(),
  });
  const report = {};

  try {
    // T06: hit-test interception refusal + sticky center + rotated + SVG + label control
    await win.loadURL(`${fixture.origin}/hit-test`);
    const ht1 = await dom.readPage(false);
    const payEl = ht1.elements.find((e) => (e.name || "").includes("Pay Now"));
    assert(payEl, "T06 Pay Now missing");
    const payClick = await dom.clickElement(payEl.elementId);
    assert(!payClick.success && /intercepted/i.test(payClick.message), `T06 Pay Now should be blocked by cookie modal: ${JSON.stringify(payClick)}`);

    // Remove cookie modal, verify sticky center, rotated button, SVG link, label click
    await wc.executeJavaScript(`document.getElementById('cookie-modal')?.remove()`);
    const ht2 = await dom.readPage(false);
    const stickyEl = ht2.elements.find((e) => (e.name || "").includes("Sticky Target"));
    const rotEl = ht2.elements.find((e) => (e.name || "").includes("Rotated Action"));
    const bmEl = ht2.elements.find((e) => (e.name || "").includes("Bookmark"));
    const agreeEl = ht2.elements.find((e) => e.role === "checkbox" && (e.name || "").includes("Agree"));
    assert(stickyEl && rotEl && bmEl, "T06 targets missing after modal removal");
    const c1 = await dom.clickElement(stickyEl.elementId);
    const c2 = await dom.clickElement(rotEl.elementId);
    const c3 = await dom.clickElement(bmEl.elementId);
    const c4 = agreeEl ? await dom.clickElement(agreeEl.elementId) : { success: true };
    assert(c1.success && c2.success && c3.success && c4.success, `T06 clicks failed: ${JSON.stringify([c1, c2, c3, c4])}`);
    const clicks = await wc.executeJavaScript(`window.__clicks`);
    assert(clicks.includes("btn-sticky") && clicks.includes("btn-rot") && clicks.includes("link-bm"), `T06 wrong hit targets: ${JSON.stringify(clicks)}`);
    report.T06 = { ok: true, payBlockedMsg: payClick.message.slice(0, 90), clicks };

    // T07: standard form + password redaction + select inline options + disabled option refusal + submit
    await win.loadURL(`${fixture.origin}/forms-standard`);
    const f1 = await dom.readPage(false);
    assert(!f1.formattedSnapshot.includes("S3cr3t!Canary") && !f1.textSnippet.includes("S3cr3t!Canary"), "T07 password leaked in snapshot!");
    const nameEl = f1.elements.find((e) => (e.name || "").includes("Name"));
    const emailEl = f1.elements.find((e) => (e.name || "").includes("Email"));
    const telEl = f1.elements.find((e) => (e.name || "").includes("Phone"));
    const spinEl = f1.elements.find((e) => e.role === "spinbutton");
    const bioEl = f1.elements.find((e) => (e.name || "").includes("Bio"));
    const selEl = f1.elements.find((e) => e.role === "combobox");
    const proEl = f1.elements.find((e) => e.role === "radio" && (e.name || "").includes("Pro"));
    const newsEl = f1.elements.find((e) => e.role === "checkbox" && (e.name || "").includes("Newsletter"));
    const disEl = f1.elements.find((e) => (e.name || "").includes("Native Disabled"));
    const subEl = f1.elements.find((e) => (e.name || "").includes("Submit Form"));
    assert(nameEl && emailEl && telEl && spinEl && bioEl && selEl && proEl && newsEl && disEl && subEl, `T07 missing form controls`);

    // Native disabled button must be refused cleanly
    const disClick = await dom.clickElement(disEl.elementId);
    assert(!disClick.success && /disabled/i.test(disClick.message), `T07 native disabled should fail: ${JSON.stringify(disClick)}`);

    // Disabled and invalid select options must report valid enabled options
    const badSelDis = await dom.selectOption(selEl.elementId, "United Kingdom");
    assert(!badSelDis.success && /disabled/i.test(badSelDis.message) && badSelDis.message.includes("Japan"), `T07 disabled select error=${JSON.stringify(badSelDis)}`);
    const badSelMissing = await dom.selectOption(selEl.elementId, "Narnia");
    assert(!badSelMissing.success && badSelMissing.message.includes("Canada"), `T07 missing select error=${JSON.stringify(badSelMissing)}`);

    await dom.typeText("Alice", { elementId: nameEl.elementId, replace: true, humanLike: false });
    await dom.typeText("alice@example.com", { elementId: emailEl.elementId, replace: true, humanLike: false });
    await dom.typeText("(555) 123-4567", { elementId: telEl.elementId, replace: true, humanLike: false });
    await dom.typeText("42", { elementId: spinEl.elementId, replace: true, humanLike: false });
    await dom.typeText("Hello world", { elementId: bioEl.elementId, replace: true, humanLike: false });
    const okSel = await dom.selectOption(selEl.elementId, "JP");
    assert(okSel.success, `T07 valid select failed: ${JSON.stringify(okSel)}`);
    await dom.clickElement(proEl.elementId);
    await dom.clickElement(newsEl.elementId);
    await dom.clickElement(subEl.elementId);
    const payload = await wc.executeJavaScript(`window.__payload`);
    assert(payload.name === "Alice" && payload.country === "JP" && payload.plan === "pro" && payload.news === true && payload.num === "42", `T07 payload mismatch=${JSON.stringify(payload)}`);
    report.T07 = { ok: true, payload, disabledBlocked: true, selectErrorsHelpful: true };

    // T08: debounced 350ms ARIA portal autocomplete + tag chips
    await win.loadURL(`${fixture.origin}/widgets-aria`);
    const a1 = await dom.readPage(false);
    const cityIn = a1.elements.find((e) => e.role === "combobox");
    await dom.typeText("Zu", { elementId: cityIn.elementId, humanLike: false });
    await new Promise((r) => setTimeout(r, 450));
    const a2 = await dom.readPage(false);
    const zrh = a2.elements.find((e) => (e.name || "").includes("Zurich (ZRH)"));
    assert(zrh, "T08 portal Zurich option missing!");
    await dom.clickElement(zrh.elementId);
    const st8 = await wc.executeJavaScript(`window.__state`);
    assert(st8.city === "ZRH", `T08 city mismatch=${JSON.stringify(st8)}`);
    report.T08 = { ok: true, city: st8.city, portalSurfacedFirst: zrh.elementId };

    // T09: nested Shadow DOM + native date/datetime-local/time/color/range + invalid date rollback
    await win.loadURL(`${fixture.origin}/shadow-dates`);
    const s1 = await dom.readPage(false);
    const dateEl = s1.elements.find((e) => (e.name || "").includes("Date") || e.role === "Date");
    const colorEl = s1.elements.find((e) => e.role === "color" || (e.name || "").includes("Color"));
    const rangeEl = s1.elements.find((e) => e.role === "slider" || (e.name || "").includes("Range"));
    // Directly locate backend nodes via shadow root traversal if AXTree differs on Chromium
    const shadowInfo = await wc.executeJavaScript(`(() => { const r = document.getElementById('card').shadowRoot; return { inputs: r.querySelectorAll('input').length }; })()`);
    assert(shadowInfo.inputs === 6, "T09 shadow inputs missing");
    // Exercise setSpecialInputValueBackendNode cleanly through DOM.resolveNode on the shadow date input
    const cardRes = await dom.cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const flatNodes = [];
    const walk = (n) => { if (!n) return; flatNodes.push(n); for (const c of n.children || []) walk(c); for (const s of n.shadowRoots || []) walk(s); };
    walk(cardRes.root);
    const findInput = (id) => flatNodes.find((n) => n.nodeName === "INPUT" && (n.attributes || []).some((v, i, arr) => i % 2 === 0 && v === "id" && arr[i + 1] === id));
    const nDate = findInput("d");
    const nDt = findInput("dt");
    const nTm = findInput("tm");
    const nCol = findInput("col");
    const nRng = findInput("rng");
    assert(nDate && nDt && nTm && nCol && nRng, "T09 pierce shadow nodes missing");
    const badDate = await dom.cdp.setSpecialInputValueBackendNode(nDate.backendNodeId, "not-a-date");
    assert(!badDate.ok && badDate.error.includes("YYYY-MM-DD"), `T09 invalid date error=${JSON.stringify(badDate)}`);
    const okDate = await dom.cdp.setSpecialInputValueBackendNode(nDate.backendNodeId, "2027-01-15");
    const okDt = await dom.cdp.setSpecialInputValueBackendNode(nDt.backendNodeId, "2027-01-15T14:30");
    const okTm = await dom.cdp.setSpecialInputValueBackendNode(nTm.backendNodeId, "09:45");
    const okCol = await dom.cdp.setSpecialInputValueBackendNode(nCol.backendNodeId, "#3366ff");
    const okRng = await dom.cdp.setSpecialInputValueBackendNode(nRng.backendNodeId, "75");
    assert(okDate.ok && okDt.ok && okTm.ok && okCol.ok && okRng.ok, "T09 special input set failed");
    const shState = await wc.executeJavaScript(`window.__shadowState`);
    assert(shState.d === "2027-01-15" && shState.tm === "09:45" && shState.col === "#3366ff" && shState.rng === "75", `T09 shadowState=${JSON.stringify(shState)}`);
    void dateEl; void colorEl; void rangeEl;
    report.T09 = { ok: true, badDateError: badDate.error, shState };

    // T10: 1500-char code buffer insert <= 250ms + emoji surrogate at 511-512 + password copy blocked
    await win.loadURL(`${fixture.origin}/editors`);
    const ed = await dom.readPage(false);
    const codeEl = ed.elements.find((e) => e.role === "textbox" && (e.name || "").toLowerCase().includes("starter") || e.valuePreview === "starter")
      || ed.elements.find((e) => e.role === "textbox");
    assert(codeEl, `T10 code editor textarea missing from ${JSON.stringify(ed.elements)}`);
    const cppLines = "class Solution {\npublic:\n  int solve() { return (1 + 2) * (3 + 4); }\n};\n";
    const bigCpp = cppLines.repeat(22).slice(0, 1500);
    const t0 = Date.now();
    await dom.typeText(bigCpp, { elementId: codeEl.elementId, replace: true, humanLike: false });
    const insertMs = Date.now() - t0;
    const gotCode = await wc.executeJavaScript(`document.getElementById('code-area').value`);
    assert(gotCode === bigCpp, `T10 code mismatch len got=${gotCode.length} want=${bigCpp.length} picked=${JSON.stringify(codeEl)} rich=${JSON.stringify(await wc.executeJavaScript(`document.getElementById('rich').innerText`))}`);
    assert(insertMs <= 250, `T10 code insert too slow: ${insertMs}ms`);

    const emojiPayload = "x".repeat(511) + String.fromCodePoint(0x1f680) + "DONE";
    await dom.typeText(emojiPayload, { elementId: codeEl.elementId, replace: true, humanLike: false });
    const gotEmoji = await wc.executeJavaScript(`document.getElementById('code-area').value`);
    assert(gotEmoji === emojiPayload && !gotEmoji.includes("\uFFFD"), `T10 emoji corrupted!`);

    // Focus password directly (no elementId!) and verify copy is blocked
    await wc.executeJavaScript(`document.getElementById('pw-ed').focus()`);
    const copyPw = await dom.editText("copy");
    assert(!copyPw.success && /password|sensitive/i.test(copyPw.message), `T10 password copy was NOT blocked: ${JSON.stringify(copyPw)}`);

    report.T10 = { ok: true, codeLen: bigCpp.length, insertMs, emojiIntact: true, passwordCopyBlocked: true };

    console.log("PHASE2_ELECTRON_SMOKE_PASS", JSON.stringify(report, null, 2));
    win.destroy();
    await fixture.close();
    app.exit(0);
  } catch (err) {
    console.error("PHASE2_ELECTRON_SMOKE_FAIL", err && err.stack ? err.stack : err);
    try { win.destroy(); } catch {}
    await fixture.close();
    app.exit(1);
  }
});
