const http = require("node:http");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

const repoRoot = path.resolve(__dirname, "../..");
const { AgentDomService } = require(path.join(repoRoot, "dist-electron/electron/main/browser/agentDom.js"));
const { waitForPageCondition } = require(path.join(repoRoot, "dist-electron/electron/main/agent/browserWatch.js"));
const { TabOperationsGuard } = require(path.join(repoRoot, "dist-electron/electron/main/core/tabOperations.js"));

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAIL: ${msg}`);
}

function page(title, body, script = "", style = "") {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui,sans-serif;margin:16px}${style}</style></head><body>${body}${script ? `<script>${script}</script>` : ""}</body></html>`;
}

async function startDualOrigin() {
  const srvB = http.createServer((req, res) => {
    const p = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (p === "/oopif-widget") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("OOPIF B",
        `<input id="b-in" placeholder="Widget note" /><button id="b-sub" type="button">Submit Frame</button><div id="b-status">Waiting</div>`,
        `document.getElementById('b-sub').addEventListener('click',()=>{document.getElementById('b-status').textContent='OOPIF OK';});`
      ));
    }
    res.writeHead(404); res.end("not found");
  });
  await new Promise((r) => srvB.listen(0, "127.0.0.1", r));
  const originB = `http://127.0.0.1:${srvB.address().port}`;

  const srvA = http.createServer((req, res) => {
    const p = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (p === "/frame-inner") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Inner A",
        `<button id="in-btn" type="button">Update Frame</button><div id="in-out">Initial</div>`,
        `document.getElementById('in-btn').addEventListener('click',()=>{setTimeout(()=>{document.getElementById('in-out').textContent='Frame Updated!';},180);});`
      ));
    }
    if (p === "/frames") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Frames Lab",
        `<h1>Frames Lab</h1>
         <iframe id="fr-same" src="/frame-inner" style="border:12px solid #444;padding:16px;margin-top:40px;transform:translateX(20px);width:360px;height:140px"></iframe>
         <iframe id="fr-oopif" src="${originB}/oopif-widget" style="width:360px;height:140px;margin-top:20px;display:block"></iframe>`
      ));
    }
    if (p === "/dialogs") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Dialogs Lab",
        `<button id="b-alert" type="button">Open Alert</button>
         <button id="b-confirm" type="button">Open Confirm</button>
         <button id="b-prompt" type="button">Open Prompt</button>
         <div id="dlg-out">Idle</div>`,
        `document.getElementById('b-alert').addEventListener('click',()=>{alert('Saved!');document.getElementById('dlg-out').textContent='alert-closed';});
         document.getElementById('b-confirm').addEventListener('click',()=>{document.getElementById('dlg-out').textContent=confirm('Proceed?')?'confirmed':'cancelled';});
         document.getElementById('b-prompt').addEventListener('click',()=>{const v=prompt('Enter label','default');document.getElementById('dlg-out').textContent='prompt:'+v;});`
      ));
    }
    if (p === "/scroll-lab") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Scroll Lab",
        `<div style="padding:8px;font-weight:bold">Medium (1127)</div>
         <div id="inner-pane" style="height:400px;overflow-y:auto;border:1px solid #999"><div id="inner-spacer" style="height:12000px;position:relative"></div></div>`,
        `const spacer = document.getElementById('inner-spacer');
         const pane = document.getElementById('inner-pane');
         const render = () => {
           const top = Math.floor(pane.scrollTop / 48);
           const html = [];
           for (let i = Math.max(1, top - 3); i <= Math.min(250, top + 16); i++) {
             const label = i === 112 ? '#' + i + ' Binary Tree Level Order' : '#' + i + ' Problem Item';
             html.push('<div style="position:absolute;left:8px;top:' + (i * 48) + 'px;height:40px">' + label + '</div>');
           }
           spacer.innerHTML = html.join('');
         };
         pane.addEventListener('scroll', render);
         render();`,
        `body{overflow:hidden;height:100vh}`
      ));
    }
    if (p === "/gestures") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Gestures Lab",
        `<div id="hover-zone" style="padding:12px;border:1px solid #555;display:inline-block">Hover Me</div>
         <div id="hover-menu" style="display:none"><a href="#pdf">Export PDF</a></div>
         <div style="display:flex;gap:40px;margin-top:24px">
           <div id="col-todo" style="width:160px;height:120px;border:2px dashed #888;padding:8px"><div id="card-1" style="background:#3b82f6;color:#fff;padding:10px;cursor:grab">Task Card</div></div>
           <div id="col-done" style="width:160px;height:120px;border:2px dashed #16a34a;padding:8px">Done</div>
         </div>`,
        `window.__dragEvents = { movesWithBtn1: 0, dropped: false };
         const hz = document.getElementById('hover-zone');
         hz.addEventListener('mouseenter',()=>{setTimeout(()=>{document.getElementById('hover-menu').style.display='block';},250);});
         let dragging = false;
         document.getElementById('card-1').addEventListener('mousedown',()=>{dragging=true;});
         document.addEventListener('mousemove',(e)=>{if(dragging && (e.buttons & 1)) window.__dragEvents.movesWithBtn1++;});
         document.addEventListener('mouseup',(e)=>{if(!dragging)return;dragging=false;const r=document.getElementById('col-done').getBoundingClientRect();if(e.clientX>=r.left&&e.clientX<=r.right&&e.clientY>=r.top&&e.clientY<=r.bottom){document.getElementById('col-done').appendChild(document.getElementById('card-1'));window.__dragEvents.dropped=true;}});`
      ));
    }
    if (p === "/vision") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Vision Lab",
        `<canvas id="game" width="900" height="550" style="border:1px solid #333;display:block"></canvas>
         <div id="chart-card" style="position:absolute;left:320px;top:180px;width:360px;height:260px;background:#fef3c7;border:2px solid #d97706"><button id="chart-btn" style="margin:40px">Cell OK</button></div>`,
        `window.__chartClicked=false;document.getElementById('chart-btn').addEventListener('click',()=>{window.__chartClicked=true;});const c=document.getElementById('game').getContext('2d');c.fillStyle='#1e293b';c.fillRect(0,0,900,550);c.fillStyle='#22c55e';c.fillRect(100,100,120,120);`
      ));
    }
    res.writeHead(404); res.end("not found");
  });
  await new Promise((r) => srvA.listen(0, "127.0.0.1", r));
  const originA = `http://127.0.0.1:${srvA.address().port}`;
  return { originA, originB, close: async () => { await new Promise((r) => srvA.close(() => r())); await new Promise((r) => srvB.close(() => r())); } };
}

app.whenReady().then(async () => {
  const fx = await startDualOrigin();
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
    id: "p3-smoke",
    webContents: wc,
    isControlActiveForAgent: () => true,
    setAgentCursor: () => {},
    getViewportBounds: () => ({ width: 1280, height: 800 }),
    agentOperations: new TabOperationsGuard(),
  });
  const report = {};

  try {
    // T11: same-origin iframe mutation detected by waitForClickSettle + waitForPageCondition
    await win.loadURL(`${fx.originA}/frames`);
    await new Promise((r) => setTimeout(r, 250));
    const fRead = await dom.readPage(false);
    const frBtn = fRead.elements.find((e) => (e.name || "").includes("Update Frame"));
    const oopifBtn = fRead.elements.find((e) => (e.name || "").includes("Submit Frame"));
    assert(frBtn, `T11 same-origin iframe button missing from ${JSON.stringify(fRead.elements.map((e) => e.name))}`);
    await dom.clickElement(frBtn.elementId);
    const settle = await dom.waitForClickSettle(`${fx.originA}/frames`, { maxWaitMs: 600, quietMs: 120 });
    const wFrame = await waitForPageCondition(wc, dom.cdp, { text: "Frame Updated!", waitMs: 2500 });
    assert(!wFrame.unmet, `T11 same-origin iframe wait failed: ${JSON.stringify(wFrame)}`);
    report.T11 = { ok: true, sameOriginSettle: settle, sameOriginWaitMs: wFrame.elapsedMs, oopifIndexed: Boolean(oopifBtn) };

    // T12: alert/confirm/prompt + deadlock fast-fail race
    await win.loadURL(`${fx.originA}/dialogs`);
    const dRead = await dom.readPage(false);
    const bAlert = dRead.elements.find((e) => (e.name || "").includes("Open Alert"));
    const bConfirm = dRead.elements.find((e) => (e.name || "").includes("Open Confirm"));
    const bPrompt = dRead.elements.find((e) => (e.name || "").includes("Open Prompt"));
    const alT0 = Date.now();
    const alClick = await dom.clickElement(bAlert.elementId);
    const alMs = Date.now() - alT0;
    assert(alClick.message.includes("Dialog opened: alert") && alMs <= 1200, `T12 alert click=${alMs}ms msg=${alClick.message}`);
    const raceT0 = Date.now();
    let raceErr = "";
    try { await dom.readPage(false); } catch (e) { raceErr = String(e.message || e); }
    const raceMs = Date.now() - raceT0;
    assert(raceErr.includes("<untrusted_dialog>") && raceMs <= 500, `T12 race=${raceMs}ms err=${raceErr}`);
    await dom.acceptDialog();

    await dom.clickElement(bConfirm.elementId);
    await dom.dismissDialog();
    assert((await wc.executeJavaScript(`document.getElementById('dlg-out').textContent`)) === "cancelled", "T12 confirm dismiss failed");

    await dom.clickElement(bConfirm.elementId);
    await dom.acceptDialog();
    assert((await wc.executeJavaScript(`document.getElementById('dlg-out').textContent`)) === "confirmed", "T12 confirm accept failed");

    const pClick = await dom.clickElement(bPrompt.elementId);
    let promptResult = "skipped-electron-unsupported";
    if (dom.getActiveDialog()) {
      await dom.acceptDialog("VizzardTest");
      promptResult = await wc.executeJavaScript(`document.getElementById('dlg-out').textContent`);
      assert(promptResult === "prompt:VizzardTest", `T12 prompt mismatch=${promptResult}`);
    } else {
      promptResult = await wc.executeJavaScript(`document.getElementById('dlg-out').textContent`);
    }
    report.T12 = { ok: true, alertClickMs: alMs, blockedReadFailMs: raceMs, confirmOk: true, promptClick: pClick.message, promptResult };

    // T13: virtualized #112 vs decoy "Medium (1127)" + nested #inner-pane scroll
    await win.loadURL(`${fx.originA}/scroll-lab`);
    const sc = await dom.scrollUntil({ matchText: "112", selector: "#inner-pane", stepPx: 520, maxScrolls: 20 });
    const winScrollY = await wc.executeJavaScript(`window.scrollY`);
    const innerTop = await wc.executeJavaScript(`document.getElementById('inner-pane').scrollTop`);
    assert(sc.found && (sc.extractedText || "").includes("#112 Binary Tree Level Order"), `T13 scrollUntil failed: ${JSON.stringify(sc)}`);
    assert(winScrollY === 0 && innerTop > 0, `T13 wrong container scrolled: winY=${winScrollY} innerTop=${innerTop}`);
    report.T13 = { ok: true, stepsTaken: sc.stepsTaken, innerTop, winScrollY };

    // T14: hover 250ms menu + dragElement with >= 8 buttons:1 mouseMoved events
    await win.loadURL(`${fx.originA}/gestures`);
    const gRead = await dom.readPage(false);
    const hz = await wc.executeJavaScript(`(() => { const r = document.getElementById('hover-zone').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; })()`);
    await dom.hoverElement({ x: hz.x, y: hz.y });
    await new Promise((r) => setTimeout(r, 320));
    const menuVis = await wc.executeJavaScript(`document.getElementById('hover-menu').style.display`);
    assert(menuVis === "block", `T14 hover menu didn't open: ${menuVis}`);

    const cardPt = await wc.executeJavaScript(`(() => { const r = document.getElementById('card-1').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; })()`);
    const donePt = await wc.executeJavaScript(`(() => { const r = document.getElementById('col-done').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; })()`);
    await dom.dragElement(cardPt, donePt);
    const dragInfo = await wc.executeJavaScript(`window.__dragEvents`);
    assert(dragInfo.dropped && dragInfo.movesWithBtn1 >= 8, `T14 drag failed: ${JSON.stringify(dragInfo)}`);
    void gRead;
    report.T14 = { ok: true, hoverOpened: true, dragInfo };

    // T15: dominant canvas auto-screenshot + cropped region savings >= 50%
    await win.loadURL(`${fx.originA}/vision`);
    const vAuto = await dom.readPage("auto");
    assert(Boolean(vAuto.screenshotBase64) && vAuto.autoScreenshotReason === "canvas_dominant", `T15 canvas auto-shot=${vAuto.autoScreenshotReason}`);
    const fullShot = await dom.captureScreenshotWithHiddenFallback(undefined, {});
    const cropShot = await dom.captureScreenshotWithHiddenFallback(undefined, { selector: "#chart-card" });
    assert(fullShot && cropShot && cropShot.base64.length < fullShot.base64.length * 0.5, `T15 crop not >=50% smaller: full=${fullShot?.base64.length} crop=${cropShot?.base64.length}`);
    report.T15 = {
      ok: true,
      autoReason: vAuto.autoScreenshotReason,
      fullShotChars: fullShot.base64.length,
      cropShotChars: cropShot.base64.length,
      reductionPct: Math.round((1 - cropShot.base64.length / fullShot.base64.length) * 100),
    };

    console.log("PHASE3_ELECTRON_SMOKE_PASS", JSON.stringify(report, null, 2));
    win.destroy();
    await fx.close();
    app.exit(0);
  } catch (err) {
    console.error("PHASE3_ELECTRON_SMOKE_FAIL", err && err.stack ? err.stack : err);
    try { win.destroy(); } catch {}
    await fx.close();
    app.exit(1);
  }
});
