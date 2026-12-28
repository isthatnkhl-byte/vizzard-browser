const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

const repoRoot = path.resolve(__dirname, "../..");
const { AgentDomService } = require(path.join(repoRoot, "dist-electron/electron/main/browser/agentDom.js"));
const { DownloadQuarantine, waitForElectronDownloadItem } = require(path.join(repoRoot, "dist-electron/electron/main/agent/browserWatch.js"));
const { runBrowserScript } = require(path.join(repoRoot, "dist-electron/electron/main/agent/browserRun.js"));
const { WEBMCP_PAGE_BRIDGE_SCRIPT, discoverTabWebMcpTools, invokeTabWebMcpTool } = require(path.join(repoRoot, "dist-electron/electron/main/browser/webMcp.js"));
const { TabOperationsGuard } = require(path.join(repoRoot, "dist-electron/electron/main/core/tabOperations.js"));

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAIL: ${msg}`);
}

function page(title, body, script = "") {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}${script ? `<script>${script}</script>` : ""}</body></html>`;
}

function startFixture() {
  const oracleRows = Array.from({ length: 125 }, (_, i) => ({
    id: i + 1,
    name: i % 3 === 0 ? `José ${i + 1}` : i % 3 === 1 ? `प्रिया ${i + 1}` : `田中 ${i + 1}`,
    city: "Austin, TX",
    amount: (i + 1) * 10,
  }));
  const oracleSum = oracleRows.reduce((s, r) => s + r.amount, 0);

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/upload") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Upload Lab",
        `<input id="f-vis" type="file" />
         <input id="f-hid" type="file" style="opacity:0;width:10px;height:10px" />
         <input id="f-mul" type="file" multiple />`
      ));
    }
    if (u.pathname === "/downloads") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("Downloads Lab",
        `<button id="dl-blob" type="button">Export Blob CSV</button>`,
        `document.getElementById('dl-blob').addEventListener('click',()=>{const blob=new Blob(['id,name\\n1,BlobRow\\n'],{type:'text/csv'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='export.csv';a.click();});`
      ));
    }
    if (u.pathname === "/directory") {
      const p = Math.max(1, Math.min(5, Number(u.searchParams.get("page") || 1)));
      const slice = oracleRows.slice((p - 1) * 25, p * 25);
      const trs = slice.map((r) => `<tr class="dir-row"><td>${r.id}</td><td>${r.name}</td><td>${r.city}</td><td class="amt">${r.amount}</td></tr>`).join("");
      const next = p < 5 ? `<a rel="next" href="/directory?page=${p + 1}">Next</a>` : "";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(page(`Directory ${p}`, `<table><tbody>${trs}</tbody></table>${next}`));
    }
    if (u.pathname === "/webmcp") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(page("WebMCP Lab", `<h1>WebMCP Store</h1>`));
    }
    res.writeHead(404); res.end("not found");
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r({ origin: `http://127.0.0.1:${srv.address().port}`, oracleSum, close: () => new Promise((c) => srv.close(() => c())) })));
}

app.whenReady().then(async () => {
  const fx = await startFixture();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-p4-smoke-"));
  const f1 = path.join(tmpDir, "a.txt");
  const f2 = path.join(tmpDir, "b.txt");
  fs.writeFileSync(f1, "alpha");
  fs.writeFileSync(f2, "beta");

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
    id: "p4-smoke",
    webContents: wc,
    isControlActiveForAgent: () => true,
    setAgentCursor: () => {},
    getViewportBounds: () => ({ width: 1280, height: 800 }),
    agentOperations: new TabOperationsGuard(),
  });
  const report = {};

  try {
    // T16: visible, hidden opacity:0, multiple uploads + block direct click on input[type=file]
    await win.loadURL(`${fx.origin}/upload`);
    const uRead = await dom.readPage(false);
    const visFile = uRead.elements.find((e) => (e.role || "").toLowerCase().includes("button") || e.tag === "input");
    const upVis = await dom.uploadFile("#f-vis", [f1]);
    const upHid = await dom.uploadFile("#f-hid", [f1]);
    const upMul = await dom.uploadFile("#f-mul", [f1, f2]);
    assert(upVis.success && upHid.success && upMul.success, `T16 upload failed: ${JSON.stringify([upVis, upHid, upMul])}`);
    const counts = await wc.executeJavaScript(`({ vis: document.getElementById('f-vis').files.length, hid: document.getElementById('f-hid').files.length, mul: document.getElementById('f-mul').files.length })`);
    assert(counts.vis === 1 && counts.hid === 1 && counts.mul === 2, `T16 counts=${JSON.stringify(counts)}`);

    // Direct click on input[type=file] blocked by verifyClickReceiver!
    const docRes = await dom.cdp.send("DOM.getDocument", { depth: 3 });
    const qRes = await dom.cdp.send("DOM.querySelector", { nodeId: docRes.root.nodeId, selector: "#f-vis" });
    const descRes = await dom.cdp.send("DOM.describeNode", { nodeId: qRes.nodeId });
    const chkFileClick = await dom.cdp.verifyClickReceiver(descRes.node.backendNodeId, 20, 20);
    assert(chkFileClick.blocked && chkFileClick.reason.includes("tab_upload"), `T16 file click not blocked: ${JSON.stringify(chkFileClick)}`);
    void visFile;
    report.T16 = { ok: true, counts, directFileClickBlocked: true };

    // T17: real blob: CSV download captured into DownloadQuarantine with SHA-256 + MotW
    const qDir = path.join(tmpDir, "q");
    const quarantine = new DownloadQuarantine(qDir);
    await win.loadURL(`${fx.origin}/downloads`);
    const dlRes = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("blob will-download timeout")), 5000);
      wc.session.once("will-download", (_ev, item) => {
        item.setSavePath(path.join(tmpDir, "blob-incoming.csv"));
        waitForElectronDownloadItem(item, quarantine, new AbortController().signal)
          .then((r) => { clearTimeout(timer); resolve(r); })
          .catch((e) => { clearTimeout(timer); reject(e); });
      });
      wc.executeJavaScript(`document.getElementById('dl-blob').click()`).catch(reject);
    });
    const expectedHash = crypto.createHash("sha256").update(Buffer.from("id,name\n1,BlobRow\n", "utf8")).digest("hex");
    assert(dlRes.sha256 === expectedHash && (process.platform !== "win32" || dlRes.motwApplied), `T17 dl=${JSON.stringify(dlRes)}`);
    report.T17 = { ok: true, name: dlRes.name, shaMatch: true, motwApplied: dlRes.motwApplied };

    // T19: 5-page 125-row Unicode + quoted-comma scrape in 1 runBrowserScript call
    await win.loadURL(`${fx.origin}/directory?page=1`);
    const scrapeOut = await runBrowserScript(
      `const rows = [];
       for (let p = 1; p <= 5; p++) {
         const evalRes = await page.evaluate(() => Array.from(document.querySelectorAll('.dir-row')).map(tr => {
           const tds = tr.querySelectorAll('td');
           return { id: Number(tds[0].textContent), name: tds[1].textContent, city: tds[2].textContent, amt: Number(tds[3].textContent) };
         }));
         const batch = JSON.parse(String(evalRes));
         for (const r of batch) rows.push(r);
         if (p < 5) await page.click('a[rel="next"]');
       }
       const sum = rows.reduce((s, r) => s + r.amt, 0);
       return { count: rows.length, sum, last: rows[rows.length - 1] };`,
      {
        signal: new AbortController().signal,
        format: (p) => p.text,
        screenshot: async () => undefined,
        act: async (step) => {
          if (step.action === "evaluate") {
            const val = await wc.executeJavaScript(step.script, true);
            return { page: { url: wc.getURL(), text: JSON.stringify(val) } };
          }
          if (step.action === "click") {
            await wc.executeJavaScript(`document.querySelector(${JSON.stringify(step.selector)})?.click()`, true);
            await new Promise((r) => setTimeout(r, 150));
            return { page: { url: wc.getURL(), text: "clicked" } };
          }
          return { page: { url: wc.getURL(), text: "" } };
        },
      },
    );
    assert(String(scrapeOut).includes('"count": 125') && String(scrapeOut).includes(`"sum": ${fx.oracleSum}`), `T19 scrape=${String(scrapeOut).slice(0, 300)}`);
    report.T19 = { ok: true, count: 125, oracleSum: fx.oracleSum };

    // T20: WebMCP imperative registration + discovery + 1-call invoke
    await win.loadURL(`${fx.origin}/webmcp`);
    await wc.executeJavaScript(WEBMCP_PAGE_BRIDGE_SCRIPT);
    await wc.executeJavaScript(`document.modelContext.registerTool({ name: 'search_catalog', description: 'Find items', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, annotations: { readOnlyHint: true }, execute: async (args) => ({ hits: [{ sku: 'K-1', query: args.q }] }) });`);
    const tools = await discoverTabWebMcpTools(wc);
    assert(tools.length === 1 && tools[0].name === "search_catalog", `T20 tools=${JSON.stringify(tools)}`);
    const inv = await invokeTabWebMcpTool(wc, tools[0], { q: "keyboard" });
    assert(inv.ok && inv.output.includes("K-1"), `T20 invoke=${JSON.stringify(inv)}`);
    report.T20 = { ok: true, discovered: tools.map((t) => t.name), invOk: inv.ok };

    console.log("PHASE4_ELECTRON_SMOKE_PASS", JSON.stringify(report, null, 2));
    win.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await fx.close();
    app.exit(0);
  } catch (err) {
    console.error("PHASE4_ELECTRON_SMOKE_FAIL", err && err.stack ? err.stack : err);
    try { win.destroy(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await fx.close();
    app.exit(1);
  }
});
