const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

const repoRoot = path.resolve(__dirname, "../..");
const { AgentDomService } = require(path.join(repoRoot, "dist-electron/electron/main/browser/agentDom.js"));
const { waitForPageCondition } = require(path.join(repoRoot, "dist-electron/electron/main/agent/browserWatch.js"));
const { createPageDiffer, filterSnapshotLines } = require(path.join(repoRoot, "dist-electron/electron/main/browser/pageDiff.js"));
const { TabOperationsGuard } = require(path.join(repoRoot, "dist-electron/electron/main/core/tabOperations.js"));

function estTokens(s) {
  return Math.ceil(String(s || "").length / 4);
}

function htmlPage(title, body, script = "") {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}${script ? `<script>${script}</script>` : ""}</body></html>`;
}

function buildCatalog(count) {
  const out = [];
  for (let i = 1; i <= count; i++) {
    out.push(`<li><span>Item #${i}</span> <span>SKU-${i}</span> <span>$${(9.99 + (i % 50)).toFixed(2)}</span> <button type="button">Add</button></li>`);
  }
  return out.join("");
}

function buildRows(count, mode) {
  const out = [];
  for (let i = 1; i <= count; i++) {
    const st = mode === "critical" ? (i <= 4 ? "CRITICAL error" : "OK") : mode === "shuffled" ? `SHUF-${i}-${(i * 7919) % 997}` : (i % 50 === 0 ? "CRITICAL error" : "ACTIVE");
    out.push(`<tr role="row"><td>Row ${i}</td><td>Svc-${i}</td><td>${st}</td></tr>`);
  }
  return out.join("");
}

async function getUnusedPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close((err) => (err ? reject(err) : resolve(p)));
    });
    s.on("error", reject);
  });
}

async function startFixture() {
  const timers = new Set();
  const srv = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (pathname === "/ok") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(htmlPage("Fixture Alpha", `<header><h1>Fixture Alpha</h1><nav><a href="/spa">Go SPA</a><a href="/dashboard">Dashboard</a><a href="/visibility-trap">Catalog</a><a href="/status/500">Status 500</a><a href="/auth/basic">Auth 401</a></nav></header><main><button type="button">Acknowledge</button></main>`));
    }
    if (pathname === "/status/500") {
      res.writeHead(500, { "content-type": "text/html" });
      return res.end(htmlPage("Error 500", `<h1>Internal Test Error 500</h1>`));
    }
    if (pathname === "/auth/basic") {
      res.writeHead(401, { "content-type": "text/html", "www-authenticate": 'Basic realm="test"' });
      return res.end(htmlPage("Auth Required", `<h1>401 Unauthorized</h1>`));
    }
    if (pathname === "/hop1") {
      res.writeHead(302, { location: "/hop2" });
      return res.end();
    }
    if (pathname === "/hop2") {
      res.writeHead(302, { location: "/spa/final" });
      return res.end();
    }
    if (pathname === "/spa/final") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(htmlPage("SPA Final", `<main><h1>Final Hop Destination</h1><p>302 redirect chain done.</p></main>`));
    }
    if (pathname === "/api/product/42") {
      const t = setTimeout(() => {
        timers.delete(t);
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: 42, title: "Quantum Keyboard", price: "$199.00" }));
        }
      }, 300);
      timers.add(t);
      res.on("close", () => clearTimeout(t));
      return;
    }
    if (pathname === "/spa" || pathname.startsWith("/spa/product/")) {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(htmlPage("SPA Fixture",
        `<main id="view"><h1>SPA Home</h1><a href="/hop1" id="link-hop">Hop Redirect</a><button type="button" id="btn-prod">Load Product</button><a href="#/specs" id="link-specs">Specs Hash Route</a><button type="button" id="btn-noop">No-Op Ping</button><div id="slot"></div></main>`,
        `const view = document.getElementById('view');
         window.addEventListener('hashchange', () => {
           if (location.hash === '#/specs') {
             view.innerHTML = '<h1>Hardware Specifications</h1><p>Polling rate: 8000 Hz</p><button id="back">Back Home</button>';
           }
         });
         document.getElementById('btn-prod').addEventListener('click', async () => {
           history.pushState({}, '', '/spa/product/42');
           document.getElementById('slot').textContent = 'Loading...';
           const data = await (await fetch('/api/product/42')).json();
           document.getElementById('slot').innerHTML = '<h2>' + data.title + '</h2><p>' + data.price + '</p>';
         });`
      ));
    }
    if (pathname === "/visibility-trap") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(htmlPage("Visibility Trap",
        `<section id="summary">
           <h1>Order Summary</h1>
           <div style="opacity:0">ORDER CONFIRMED #99912</div>
           <div style="visibility:hidden">CRITICAL ERROR: Payment failed</div>
           <button type="button" style="display:none">Delete All Data</button>
           <div style="display:contents"><span>Live Total: $49.99</span></div>
           <div style="position:absolute;left:-9999px;top:10px;width:200px;height:40px"><button type="button">OFFSCREEN DECOY BUTTON</button></div>
           <button type="button" id="btn-pay">Proceed to Checkout</button>
         </section><ul id="catalog">${buildCatalog(1500)}</ul>`
      ));
    }
    if (pathname === "/dashboard") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(htmlPage("Dashboard",
        `<header><h1>Operations Dashboard</h1></header>
         <nav>${Array.from({ length: 40 }, (_, i) => `<a href="#s${i}">Sidebar Link ${i + 1}</a>`).join("")}</nav>
         <div><button id="f-crit">Critical</button><button id="f-shuf">Shuffle All</button></div>
         <table><thead><tr role="row"><th role="columnheader">ID</th><th role="columnheader">Svc</th><th role="columnheader">Status</th></tr></thead><tbody id="rows">${buildRows(300, "all")}</tbody></table>`,
        `document.getElementById('f-crit').addEventListener('click', () => { document.getElementById('rows').innerHTML = ${JSON.stringify(buildRows(300, "critical"))}; });
         document.getElementById('f-shuf').addEventListener('click', () => { document.getElementById('rows').innerHTML = ${JSON.stringify(buildRows(300, "shuffled"))}; });`
      ));
    }
    if (pathname === "/api/ready") {
      const t = setTimeout(() => { timers.delete(t); if (!res.writableEnded) { res.writeHead(200, { "content-type": "application/json" }); res.end('{"ready":true}'); } }, 900);
      timers.add(t);
      res.on("close", () => clearTimeout(t));
      return;
    }
    if (pathname === "/wait/xhr") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(htmlPage("Wait XHR", `<main id="m"><p>Loading...</p></main>`, `fetch('/api/ready').then(() => { const b = document.createElement('button'); b.id = 'ready-btn'; b.textContent = 'Ready Now'; document.getElementById('m').appendChild(b); });`));
    }
    if (pathname === "/wait/judge") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(htmlPage("Wait Judge", `<div style="opacity:0">Accepted</div><div id="status">Running...</div>`, `setTimeout(() => { document.getElementById('status').textContent = 'Accepted'; }, 6500);`));
    }
    if (pathname === "/ping") {
      res.writeHead(204);
      return res.end();
    }
    if (pathname === "/hang-image") {
      const t = setTimeout(() => {
        timers.delete(t);
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"));
        }
      }, 10000);
      timers.add(t);
      res.on("close", () => clearTimeout(t));
      return;
    }
    if (pathname === "/wait/beacons") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(htmlPage("Beacons", `<h1>Beacon Page</h1><img src="/hang-image" width="32" height="32" />`, `setInterval(() => fetch('/ping').catch(() => {}), 500);`));
    }
    if (pathname === "/wait/shimmer") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(htmlPage("Shimmer", `<div id="p">Pulse</div><button id="noop">No-Op</button>`, `const el=document.getElementById('p');let f=0;const t=()=>{f++;el.style.opacity=String(0.5+0.5*Math.sin(f/4));el.classList.toggle('alt',f%2===0);requestAnimationFrame(t);};requestAnimationFrame(t);`));
    }
    if (pathname === "/wait/monaco") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(htmlPage("Monaco", `<div class="monaco-editor"><div class="view-line"><span>class</span><span> </span><span>Solution</span><span> { </span><span>int</span><span> </span><span>solve</span><span>() {} }</span></div></div>`));
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const closedPort = await getUnusedPort();
  return {
    origin: `http://127.0.0.1:${port}`,
    closedPortUrl: `http://127.0.0.1:${closedPort}/`,
    close: async () => {
      for (const t of timers) clearTimeout(t);
      await new Promise((r) => srv.close(() => r()));
    },
  };
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAIL: ${msg}`);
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
    id: "smoke-tab",
    webContents: wc,
    isControlActiveForAgent: () => true,
    setAgentCursor: () => {},
    getViewportBounds: () => ({ width: 1280, height: 800 }),
    agentOperations: new TabOperationsGuard(),
  });
  const cdp = dom.cdp;
  const report = {};

  try {
    // T01: /ok + refused port did-fail-load + 401/500
    const t01Start = Date.now();
    await win.loadURL(`${fixture.origin}/ok`);
    const okRead = await dom.readPage("auto");
    const t01Ms = Date.now() - t01Start;
    assert(okRead.title === "Fixture Alpha", `T01 title=${okRead.title}`);
    assert(!okRead.screenshotBase64, "T01 should not capture screenshot on semantic DOM");

    let failDesc = "";
    const onFail = (_e, _c, desc, _u, isMain) => { if (isMain) failDesc = desc; };
    wc.once("did-fail-load", onFail);
    try { await win.loadURL(fixture.closedPortUrl); } catch {}
    assert(failDesc.includes("REFUSED") || failDesc.includes("ERR_CONNECTION_REFUSED"), `T01 failDesc=${failDesc}`);
    report.T01 = { ok: true, openToSnapMs: t01Ms, refusedError: failDesc };

    // T02: 302 chain + pushState + 300ms fetch + HashRouter #/specs + no-op
    await win.loadURL(`${fixture.origin}/spa`);
    const differ = createPageDiffer();
    const spaRead = await dom.readPage(false);
    differ.formatDetailed(spaRead.url, spaRead.formattedSnapshot, { loaderId: spaRead.loaderId });

    // Hop 302
    const hopBtn = spaRead.elements.find((e) => (e.name || "").includes("Hop Redirect"));
    assert(hopBtn, "T02 Hop Redirect missing");
    await dom.clickElement(hopBtn.elementId);
    await dom.waitForClickSettle(`${fixture.origin}/spa`, { maxWaitMs: 600, quietMs: 120 });
    await new Promise((r) => setTimeout(r, 100));
    assert(wc.getURL().endsWith("/spa/final"), `T02 expected /spa/final got ${wc.getURL()}`);

    // Load Product (pushState + 300ms fetch)
    await win.loadURL(`${fixture.origin}/spa`);
    const spaRead2 = await dom.readPage(false);
    const prodBtn = spaRead2.elements.find((e) => (e.name || "").includes("Load Product"));
    assert(prodBtn, "T02 Load Product missing");
    const prodT0 = Date.now();
    await dom.clickElement(prodBtn.elementId);
    await dom.waitForClickSettle(`${fixture.origin}/spa`, { maxWaitMs: 420, navMaxWaitMs: 1200, quietMs: 100 });
    const prodSnap = await dom.readPage(false);
    const prodMs = Date.now() - prodT0;
    assert(prodSnap.textSnippet.includes("Quantum Keyboard") && prodSnap.textSnippet.includes("$199.00"),
      `T02 product fetch not settled! ms=${prodMs} text=${prodSnap.textSnippet}`);

    // HashRouter #/specs emits FULL replacement
    const specsBtn = prodSnap.elements.find((e) => (e.name || "").includes("Specs Hash Route"));
    assert(specsBtn, "T02 Specs link missing");
    const beforeHashDiff = differ.formatDetailed(prodSnap.url, prodSnap.formattedSnapshot, { loaderId: prodSnap.loaderId });
    void beforeHashDiff;
    await dom.clickElement(specsBtn.elementId);
    await dom.waitForClickSettle(prodSnap.url, { maxWaitMs: 420, quietMs: 100 });
    const specsSnap = await dom.readPage(false);
    const hashDiff = differ.formatDetailed(specsSnap.url, specsSnap.formattedSnapshot, { loaderId: specsSnap.loaderId });
    assert(hashDiff.kind === "full" && hashDiff.reason === "url_changed", `T02 HashRouter diff=${JSON.stringify(hashDiff)}`);
    report.T02 = { ok: true, prodSettleMs: prodMs, hashRouteKind: hashDiff.kind, hashRouteReason: hashDiff.reason };

    // T03: opacity:0 ghost-text trap, display:contents, left:-9999px decoy, 1500-item catalog
    await win.loadURL(`${fixture.origin}/visibility-trap`);
    const vt = await dom.readPage("auto");
    const combinedVt = `${vt.formattedSnapshot}\n${vt.textSnippet}`;
    assert(!combinedVt.includes("ORDER CONFIRMED #99912"), "T03 leaked opacity:0 ghost text!");
    assert(!combinedVt.includes("CRITICAL ERROR: Payment failed"), "T03 leaked visibility:hidden text!");
    assert(!combinedVt.includes("Delete All Data"), "T03 leaked display:none button!");
    assert(!combinedVt.includes("OFFSCREEN DECOY BUTTON"), "T03 leaked left:-9999px decoy!");
    assert(combinedVt.includes("Live Total: $49.99"), "T03 dropped display:contents Live Total!");
    assert(!vt.screenshotBase64, "T03 auto-captured screenshot on semantic DOM!");
    const vtTokens = estTokens(vt.formattedSnapshot);
    report.T03 = { ok: true, snapTokens: vtTokens, elements: vt.elements.length, screenshotAttached: Boolean(vt.screenshotBase64), ghostLeaks: 0 };

    // T04: dashboard diff + filter
    await win.loadURL(`${fixture.origin}/dashboard`);
    const d1 = await dom.readPage(false);
    const dDiff = createPageDiffer();
    dDiff.formatDetailed(d1.url, d1.formattedSnapshot, { loaderId: d1.loaderId });
    const filtered = filterSnapshotLines(d1.summaryLines, { filter: "/critical|error/i", compact: true });
    report.T04 = { ok: true, baselineTokens: estTokens(d1.formattedSnapshot), filteredTokens: estTokens(filtered.join("\n")) };

    // T05a: /wait/xhr (900ms)
    await win.loadURL(`${fixture.origin}/wait/xhr`);
    const wXhr = await waitForPageCondition(wc, cdp, { selector: "#ready-btn", waitMs: 3000 });
    assert(!wXhr.unmet && wXhr.elapsedMs >= 750 && wXhr.elapsedMs <= 1600, `T05a xhr elapsed=${wXhr.elapsedMs} unmet=${wXhr.unmet}`);

    // T05b: /wait/judge (6500ms with opacity:0 decoy at t=0!)
    await win.loadURL(`${fixture.origin}/wait/judge`);
    const wJudge = await waitForPageCondition(wc, cdp, { text: "Accepted" });
    assert(!wJudge.unmet && wJudge.elapsedMs >= 5800, `T05b judge decoy tripped or timed out! elapsed=${wJudge.elapsedMs} unmet=${wJudge.unmet}`);

    // T05c: /wait/beacons (hanging 10s img + 500ms ping)
    await win.loadURL(`${fixture.origin}/wait/beacons`);
    await new Promise((r) => setTimeout(r, 80));
    const wBeacon = await waitForPageCondition(wc, cdp, { load: "networkidle" });
    assert(wBeacon.matched === "networkidle" && wBeacon.elapsedMs <= 1600, `T05c beacon idle=${JSON.stringify(wBeacon)}`);

    // T05d: /wait/shimmer (60fps rAF opacity/class churn on no-op click)
    await win.loadURL(`${fixture.origin}/wait/shimmer`);
    const shT0 = Date.now();
    const shSettle = await dom.waitForClickSettle(`${fixture.origin}/wait/shimmer`, { maxWaitMs: 320, quietMs: 90 });
    const shMs = Date.now() - shT0;

    // T05e: /wait/monaco (split spans)
    await win.loadURL(`${fixture.origin}/wait/monaco`);
    const wMonaco = await waitForPageCondition(wc, cdp, { text: "class Solution" });
    assert(!wMonaco.unmet && wMonaco.elapsedMs <= 800, `T05e monaco=${JSON.stringify(wMonaco)}`);

    report.T05 = {
      ok: true,
      xhrMs: wXhr.elapsedMs,
      judgeMs: wJudge.elapsedMs,
      beaconIdleMs: wBeacon.elapsedMs,
      beaconMatched: wBeacon.matched,
      shimmerSettle: shSettle,
      shimmerMs: shMs,
      monacoMs: wMonaco.elapsedMs,
    };

    console.log("PHASE1_ELECTRON_SMOKE_PASS", JSON.stringify(report, null, 2));
    win.destroy();
    await fixture.close();
    app.exit(0);
  } catch (err) {
    console.error("PHASE1_ELECTRON_SMOKE_FAIL", err && err.stack ? err.stack : err);
    try { win.destroy(); } catch {}
    await fixture.close();
    app.exit(1);
  }
});
