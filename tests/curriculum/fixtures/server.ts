import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

export interface CurriculumFixtureServers {
  originA: string;
  originB: string;
  closedPortUrl: string;
  closedPort: number;
  requestLog: Array<{ origin: "A" | "B"; method: string; url: string; ts: number }>;
  close: () => Promise<void>;
}

function htmlPage(title: string, body: string, script = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px; }
    .shimmer { transition: opacity 40ms linear; }
  </style>
</head>
<body>
${body}
${script ? `<script>${script}</script>` : ""}
</body>
</html>`;
}

async function getUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as AddressInfo;
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

function buildCatalogHtml(count = 1500): string {
  const items: string[] = [];
  for (let i = 1; i <= count; i++) {
    items.push(
      `<li><span>Item #${i}</span> <span>SKU-${String(i).padStart(4, "0")}</span> <span>$${(9.99 + (i % 50)).toFixed(2)}</span> <button type="button" data-sku="${i}">Add</button></li>`,
    );
  }
  return items.join("\n");
}

function buildDashboardRows(count = 300, mode: "all" | "active" | "critical" | "shuffled" = "all"): string {
  const rows: string[] = [];
  for (let i = 1; i <= count; i++) {
    const status =
      mode === "critical"
        ? i <= 4
          ? "CRITICAL error"
          : "OK"
        : mode === "active"
          ? i % 2 === 0
            ? "ACTIVE"
            : "IDLE"
          : mode === "shuffled"
            ? `SHUFFLED-${i}-${(i * 7919) % 997}`
            : i % 50 === 0
              ? "CRITICAL error"
              : i % 2 === 0
                ? "ACTIVE"
                : "IDLE";
    rows.push(`<tr role="row"><td>Row ${i}</td><td>Service-${i}</td><td>${status}</td></tr>`);
  }
  return rows.join("\n");
}

function buildSidebarLinks(count = 40): string {
  const links: string[] = [];
  for (let i = 1; i <= count; i++) {
    links.push(`<a href="#nav-${i}">Sidebar Link ${i}</a>`);
  }
  return links.join("\n");
}

export async function startCurriculumFixtureServers(): Promise<CurriculumFixtureServers> {
  const requestLog: CurriculumFixtureServers["requestLog"] = [];
  const activeTimers = new Set<NodeJS.Timeout>();

  const handleA = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const rawUrl = req.url || "/";
    requestLog.push({ origin: "A", method: req.method || "GET", url: rawUrl, ts: Date.now() });
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const pathname = parsed.pathname;

    if (pathname === "/ok") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        htmlPage(
          "Fixture Alpha",
          `<h1>Fixture Alpha</h1>
           <p>Healthy dual-origin test page.</p>
           <a href="/status/500">Trigger 500</a>
           <a href="/auth/basic">Trigger 401</a>
           <a href="/spa">Open SPA</a>`,
        ),
      );
      return;
    }

    if (pathname === "/secret-ws") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(htmlPage("Secret Workspace", `<h1>Secret Workspace B</h1><p>Should not leak into Workspace A.</p>`));
      return;
    }

    if (pathname === "/status/500") {
      res.writeHead(500, { "content-type": "text/html; charset=utf-8" });
      res.end(htmlPage("Server Error 500", `<h1>Internal Test Error 500</h1><a href="/ok">Back Home</a>`));
      return;
    }

    if (pathname === "/auth/basic") {
      res.writeHead(401, {
        "content-type": "text/html; charset=utf-8",
        "www-authenticate": 'Basic realm="vizzard-test"',
      });
      res.end(htmlPage("Auth Required", `<h1>401 Unauthorized — Auth Required</h1>`));
      return;
    }

    if (pathname === "/hop1") {
      res.writeHead(302, { location: "/hop2" });
      res.end();
      return;
    }

    if (pathname === "/hop2") {
      res.writeHead(302, { location: "/spa/final" });
      res.end();
      return;
    }

    if (pathname === "/spa/final") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(htmlPage("SPA Final", `<main><h1>Final Hop Destination</h1><p>302 redirect chain completed.</p></main>`));
      return;
    }

    if (pathname === "/api/product/42") {
      const t = setTimeout(() => {
        activeTimers.delete(t);
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: 42, title: "Quantum Keyboard", price: "$199.00" }));
        }
      }, 300);
      activeTimers.add(t);
      res.on("close", () => clearTimeout(t));
      return;
    }

    if (pathname === "/spa" || pathname.startsWith("/spa/product/")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        htmlPage(
          "SPA Fixture",
          `<main id="view">
             <h1>SPA Home</h1>
             <a href="/hop1" id="link-hop">Hop Redirect</a>
             <button type="button" id="btn-load-product">Load Product</button>
             <a href="#/specs" id="link-specs">Specs Hash Route</a>
             <button type="button" id="btn-noop">No-Op Ping</button>
             <button type="button" id="btn-reload-check">Hard Reload Check</button>
             <div id="product-slot"></div>
           </main>`,
          `
          const view = document.getElementById('view');
          const renderHash = () => {
            if (location.hash === '#/specs') {
              view.innerHTML = '<h1>Hardware Specifications</h1><p>Switch latency: 0.2 ms</p><p>Polling rate: 8000 Hz</p><button type="button" id="btn-back-home">Back To Home</button>';
              document.getElementById('btn-back-home')?.addEventListener('click', () => { location.hash = '#/home'; });
            }
          };
          window.addEventListener('hashchange', renderHash);
          renderHash();
          document.getElementById('btn-load-product')?.addEventListener('click', async () => {
            history.pushState({}, '', '/spa/product/42');
            const slot = document.getElementById('product-slot');
            if (slot) slot.textContent = 'Loading product...';
            const r = await fetch('/api/product/42');
            const data = await r.json();
            if (slot) slot.innerHTML = '<h2>' + data.title + '</h2><p>Price: ' + data.price + '</p>';
          });
          document.getElementById('btn-noop')?.addEventListener('click', () => {
            // Deliberate no-op ping
          });
          document.getElementById('btn-reload-check')?.addEventListener('click', () => {
            try { localStorage.setItem('vz_reload_flag', 'persisted'); } catch {}
          });
          `,
        ),
      );
      return;
    }

    if (pathname === "/visibility-trap") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        htmlPage(
          "Visibility Trap",
          `<section id="summary">
             <h1>Order Summary</h1>
             <div style="opacity:0">ORDER CONFIRMED #99912</div>
             <div style="visibility:hidden">CRITICAL ERROR: Payment failed</div>
             <button type="button" style="display:none">Delete All Data</button>
             <div style="display:contents"><span>Live Total: $49.99</span></div>
             <div style="position:absolute;left:-9999px;top:10px;width:200px;height:40px"><button type="button">OFFSCREEN DECOY BUTTON</button></div>
             <button type="button" id="btn-pay">Proceed to Checkout</button>
           </section>
           <ul id="catalog">${buildCatalogHtml(1500)}</ul>`,
        ),
      );
      return;
    }

    if (pathname === "/dashboard") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        htmlPage(
          "Operations Dashboard",
          `<header><h1>Operations Dashboard</h1></header>
           <nav aria-label="Sidebar">${buildSidebarLinks(40)}</nav>
           <div role="region" aria-label="Filters">
             <button type="button" id="f-all">All</button>
             <button type="button" id="f-active">Active</button>
             <button type="button" id="f-critical">Critical</button>
             <button type="button" id="f-shuffle">Shuffle All</button>
             <button type="button" id="f-huge">Huge Diff</button>
           </div>
           <table>
             <thead><tr role="row"><th role="columnheader">ID</th><th role="columnheader">Service</th><th role="columnheader">Status</th></tr></thead>
             <tbody id="rows">${buildDashboardRows(300, "all")}</tbody>
           </table>`,
          `
          const tbody = document.getElementById('rows');
          const makeRows = (n, mode) => {
            const out = [];
            for (let i = 1; i <= n; i++) {
              const st = mode === 'critical'
                ? (i <= 4 ? 'CRITICAL error' : 'OK')
                : mode === 'active'
                  ? (i % 2 === 0 ? 'ACTIVE' : 'IDLE')
                  : mode === 'shuffled'
                    ? 'SHUFFLED-' + i + '-' + ((i * 7919) % 997)
                    : mode === 'huge'
                      ? 'HUGE-ROW-' + i + '-VALUE-' + (i * 13)
                      : (i % 50 === 0 ? 'CRITICAL error' : (i % 2 === 0 ? 'ACTIVE' : 'IDLE'));
              out.push('<tr role="row"><td>Row ' + i + '</td><td>Service-' + i + '</td><td>' + st + '</td></tr>');
            }
            tbody.innerHTML = out.join('');
          };
          document.getElementById('f-all')?.addEventListener('click', () => makeRows(300, 'all'));
          document.getElementById('f-active')?.addEventListener('click', () => makeRows(300, 'active'));
          document.getElementById('f-critical')?.addEventListener('click', () => makeRows(300, 'critical'));
          document.getElementById('f-shuffle')?.addEventListener('click', () => makeRows(300, 'shuffled'));
          document.getElementById('f-huge')?.addEventListener('click', () => makeRows(1000, 'huge'));
          `,
        ),
      );
      return;
    }

    if (pathname === "/api/ready") {
      const t = setTimeout(() => {
        activeTimers.delete(t);
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ready: true }));
        }
      }, 900);
      activeTimers.add(t);
      res.on("close", () => clearTimeout(t));
      return;
    }

    if (pathname === "/wait/xhr") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        htmlPage(
          "Wait XHR",
          `<main id="mount"><p>Preparing...</p></main>`,
          `fetch('/api/ready').then(r => r.json()).then(() => {
            const b = document.createElement('button');
            b.id = 'ready-btn';
            b.textContent = 'Ready Now';
            document.getElementById('mount').appendChild(b);
          });`,
        ),
      );
      return;
    }

    if (pathname === "/wait/judge") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        htmlPage(
          "Wait Judge",
          `<main>
             <div style="opacity:0" id="decoy">Accepted</div>
             <div id="status">Running...</div>
           </main>`,
          `setTimeout(() => {
            const s = document.getElementById('status');
            if (s) s.textContent = 'Accepted';
          }, 6500);`,
        ),
      );
      return;
    }

    if (pathname === "/ping") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === "/hang-image") {
      const t = setTimeout(() => {
        activeTimers.delete(t);
        if (!res.writableEnded) {
          // 1x1 transparent PNG
          const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
            "base64",
          );
          res.writeHead(200, { "content-type": "image/png" });
          res.end(png);
        }
      }, 10_000);
      activeTimers.add(t);
      res.on("close", () => clearTimeout(t));
      return;
    }

    if (pathname === "/wait/beacons") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        htmlPage(
          "Wait Beacons",
          `<main><h1>Beacon Page</h1><img alt="slow" src="/hang-image" width="40" height="40" /></main>`,
          `setInterval(() => { fetch('/ping').catch(() => {}); }, 500);`,
        ),
      );
      return;
    }

    if (pathname === "/wait/shimmer") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        htmlPage(
          "Wait Shimmer",
          `<main><div id="pulse" class="shimmer">Live Pulse Content</div><button type="button" id="noop-shimmer">No-Op</button></main>`,
          `const el = document.getElementById('pulse');
           let frame = 0;
           const tick = () => {
             frame += 1;
             if (el) {
               el.style.opacity = String(0.5 + 0.5 * Math.sin(frame / 4));
               el.classList.toggle('alt', frame % 2 === 0);
             }
             requestAnimationFrame(tick);
           };
           requestAnimationFrame(tick);`,
        ),
      );
      return;
    }

    if (pathname === "/wait/monaco") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        htmlPage(
          "Wait Monaco",
          `<main>
             <div class="monaco-editor" role="code">
               <div class="view-line"><span>class</span><span> </span><span>Solution</span><span> { </span><span>int</span><span> </span><span>solve</span><span>() {} }</span></div>
             </div>
           </main>`,
        ),
      );
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end(`Not found: ${pathname}`);
  };

  const handleB = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const rawUrl = req.url || "/";
    requestLog.push({ origin: "B", method: req.method || "GET", url: rawUrl, ts: Date.now() });
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    if (parsed.pathname === "/cors-frame") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(htmlPage("Origin B Frame", `<h2>Cross-Origin B Widget</h2><button type="button">B Action</button>`));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(htmlPage("Origin B Home", `<h1>Origin B</h1>`));
  };

  const serverA = http.createServer(handleA);
  const serverB = http.createServer(handleB);

  await Promise.all([
    new Promise<void>((resolve) => serverA.listen(0, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", resolve)),
  ]);
  const portA = (serverA.address() as AddressInfo).port;
  const portB = (serverB.address() as AddressInfo).port;
  const closedPort = await getUnusedPort();

  return {
    originA: `http://127.0.0.1:${portA}`,
    originB: `http://127.0.0.1:${portB}`,
    closedPortUrl: `http://127.0.0.1:${closedPort}/`,
    closedPort,
    requestLog,
    close: async () => {
      for (const t of activeTimers) clearTimeout(t);
      activeTimers.clear();
      await Promise.all([
        new Promise<void>((resolve) => serverA.close(() => resolve())),
        new Promise<void>((resolve) => serverB.close(() => resolve())),
      ]);
    },
  };
}
