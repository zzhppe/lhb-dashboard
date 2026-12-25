// Local verification driver for the LHB dashboard.
// Launches headless Chromium, loads http://localhost:8765/, drives it via CDP
// and checks: page load, quote refresh, LHB rendering, bidirectional
// seat<->stock navigation, add/remove watchlist, holdings P/L math.
// Usage: node scripts/verify.mjs
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";

const CHROME = "/opt/meta-chromium/chrome";
const PORT = 9223;
const URL = "http://localhost:8765/index.html";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  (" + extra + ")" : ""}`);
  if (!cond) failures++;
}

function get(url) {
  return new Promise((resolve, reject) => {
    fetch(url).then((r) => r.text().then(resolve, reject), reject);
  });
}

async function main() {
  const chrome = spawn(CHROME, [
    "--headless=new", "--disable-gpu", "--no-sandbox",
    `--remote-debugging-port=${PORT}`,
    "--user-data-dir=/tmp/lhb-chrome-profile",
    "about:blank",
  ], { stdio: "ignore" });
  const cleanup = () => { try { chrome.kill("SIGKILL"); } catch {} };
  process.on("exit", cleanup);

  // wait for devtools endpoint
  let targets = null;
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    try { targets = JSON.parse(await get(`http://localhost:${PORT}/json/list`)); break; }
    catch { /* retry */ }
  }
  if (!targets) { console.log("FAIL  chrome devtools did not come up"); cleanup(); process.exit(1); }
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  let msgId = 0;
  const pending = new Map();
  const consoleErrs = [];
  const quoteReqs = [];
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === "Runtime.exceptionThrown")
      consoleErrs.push(m.params.exceptionDetails.text + " " + (m.params.exceptionDetails.exception?.description || ""));
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error")
      consoleErrs.push(m.params.args.map((a) => a.value || a.description || "").join(" "));
    if (m.method === "Network.requestWillBeSent") {
      const u = m.params.request.url;
      if (u.includes("qt.gtimg.cn") || u.includes("hq.sinajs.cn"))
        quoteReqs.push({ url: u, t: Date.now() });
    }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++msgId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaljs = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error("JS error: " + JSON.stringify(r.result.exceptionDetails).slice(0, 500));
    return r.result?.result?.value;
  };

  await send("Runtime.enable");
  await send("Network.enable");
  await send("Page.enable");
  // Freeze the page clock to a trading time (Fri 2026-12-25 10:00) so the
  // 5-second refresh loop arms; real time still flows from that base.
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => { const R = Date; const fixed = new R("2026-12-25T10:00:00+08:00").getTime(); const start = R.now();
      function F(...a){ return a.length === 0 ? new R(fixed + (R.now() - start)) : new R(...a); }
      F.now = () => fixed + (R.now() - start); F.parse = R.parse; F.UTC = R.UTC; F.prototype = R.prototype;
      window.Date = F; })();`,
  });
  await send("Page.navigate", { url: URL });
  await sleep(20000); // let quotes load + 2+ refresh cycles

  // --- 1. page load & dates ---
  check("dates: 5 buttons", (await evaljs(`document.querySelectorAll('#dateBar button').length`)) === 5,
    await evaljs(`[...document.querySelectorAll('#dateBar button')].map(b=>b.textContent).join(',')`));
  check("header updated time", (await evaljs(`document.querySelector('#updatedAt').textContent`)).includes("2026-12-24") ||
    (await evaljs(`document.querySelector('#updatedAt').textContent`)).includes("数据更新于"));

  // --- 2. watchlist & live quotes ---
  check("watchlist: 4 cards", (await evaljs(`document.querySelectorAll('#wlGrid .wl').length`)) === 4);
  const jyPrice = await evaljs(`[...document.querySelectorAll('#wlGrid .wl')].find(e=>e.dataset.code==='002242')?.querySelector('.px')?.textContent`);
  check("九阳 live price = 30.00 (12-25 close)", jyPrice === "30.00", "got " + jyPrice);
  const qs = await evaljs(`document.querySelector('#quoteState').textContent`);
  check("quote state shows 盘中 5s refresh", qs.includes("盘中") && qs.includes("5 秒"), qs);

  // --- 3. LHB rendering ---
  check("key seats rendered (>=8 rows)", (await evaljs(`document.querySelectorAll('#keySeats .row').length`)) >= 8,
    await evaljs(`document.querySelectorAll('#keySeats .row').length + ' rows'`));
  check("top-20 seats = 20 rows", (await evaljs(`document.querySelectorAll('#topSeats .row').length`)) === 20);
  check("stock list = 62 rows (12-24)", (await evaljs(`document.querySelectorAll('#stockList .row').length`)) === 62);
  check("stock count label", (await evaljs(`document.querySelector('#stockCount').textContent`)).includes("62"));

  // --- 4. stock detail (九阳） ---
  await evaljs(`[...document.querySelectorAll('#wlGrid .wl')].find(e=>e.dataset.code==='002242').click()`);
  await sleep(400);
  const detTxt = await evaljs(`document.querySelector('#detailBody').textContent`);
  check("九阳 detail: 净卖 7.70亿", detTxt.includes("7.70亿"), detTxt.slice(0, 120));
  check("九阳 detail: 买入前五 has 国信浙江互联网", detTxt.includes("浙江互联网"));
  check("九阳 detail: 买入 11,216.27", detTxt.includes("11,216.27"));
  check("九阳 detail: 上海分公司 卖出 16,996.65", detTxt.includes("16,996.65"));
  await evaljs(`document.querySelector('#backBtn').click()`);
  await sleep(300);
  check("back returns to main", await evaljs(`!document.querySelector('#mainView').classList.contains('off')`));

  // --- 5. seat detail (彩田路） -> stock detail (东信和平， 2 boards) ---
  await evaljs(`document.querySelector('#keySeats [data-seat*="彩田路"]').click()`);
  await sleep(400);
  const seatTxt = await evaljs(`document.querySelector('#detailBody').textContent`);
  check("彩田路 detail lists 东信和平", seatTxt.includes("东信和平"));
  check("彩田路 detail: 东信和平 买入 10,506.37 (3-day max)", seatTxt.includes("10,506.37"));
  await evaljs(`[...document.querySelectorAll('#detailBody [data-stock]')].find(e=>e.dataset.stock==='002017').click()`);
  await sleep(400);
  const dxTxt = await evaljs(`document.querySelector('#detailBody').textContent`);
  check("东信和平 detail: 2 boards (daily + 三日榜）", dxTxt.includes("三日榜"));
  check("东信和平 detail: 机构专用 8,443.72", dxTxt.includes("8,443.72"));
  await evaljs(`document.querySelector('#backBtn').click()`);
  await sleep(300);

  // --- 6. date switcher ---
  await evaljs(`[...document.querySelectorAll('#dateBar button')].find(b=>b.dataset.date==='2026-12-23').click()`);
  await sleep(1200);
  check("switch to 12-23: 60 stocks", (await evaljs(`document.querySelectorAll('#stockList .row').length`)) === 60,
    await evaljs(`document.querySelectorAll('#stockList .row').length + ' rows'`));
  await evaljs(`[...document.querySelectorAll('#dateBar button')].find(b=>b.dataset.date==='2026-12-24').click()`);
  await sleep(1200);

  // --- 7. add / remove watchlist ---
  await evaljs(`document.querySelector('#addCode').value='600519'; document.querySelector('#addBtn').click()`);
  await sleep(6000);
  check("add 600519 贵州茅台", (await evaljs(`document.querySelectorAll('#wlGrid .wl').length`)) === 5 &&
    (await evaljs(`[...document.querySelectorAll('#wlGrid .wl')].some(e=>e.dataset.code==='600519')`)));
  const mtPrice = await evaljs(`[...document.querySelectorAll('#wlGrid .wl')].find(e=>e.dataset.code==='600519')?.querySelector('.px')?.textContent`);
  check("贵州茅台 price loads (not —)", mtPrice && mtPrice !== "—", "got " + mtPrice);
  await evaljs(`document.querySelector('[data-rm="600519"]').click()`);
  await sleep(300);
  check("remove 600519 -> back to 4", (await evaljs(`document.querySelectorAll('#wlGrid .wl').length`)) === 4);

  // --- 8. holdings P/L math: 九阳 200 shares @ 28.37, price 30.00 -> +326.00, +5.75% ---
  await evaljs(`(() => { const set = (sel, v) => { const el = document.querySelector(sel); const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; setter.call(el, v); el.dispatchEvent(new Event('change', {bubbles: true})); };
    set('[data-h="shares"][data-code="002242"]', '200'); set('[data-h="cost"][data-code="002242"]', '28.37'); })()`);
  await sleep(500);
  const plTxt = await evaljs(`[...document.querySelectorAll('#wlGrid .wl')].find(e=>e.dataset.code==='002242').querySelector('.pl')?.textContent || ''`);
  check("holdings P/L = +326.00", plTxt.includes("326.00"), plTxt);
  check("holdings rel cost = +5.75%", plTxt.includes("5.75%"), plTxt);
  // clear holdings again (leave no pre-filled holdings)
  await evaljs(`(() => { const set = (sel, v) => { const el = document.querySelector(sel); const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; setter.call(el, v); el.dispatchEvent(new Event('change', {bubbles: true})); };
    set('[data-h="shares"][data-code="002242"]', ''); set('[data-h="cost"][data-code="002242"]', ''); })()`);
  await sleep(300);
  check("holdings cleared (no .pl)", await evaljs(`![...document.querySelectorAll('#wlGrid .wl')].find(e=>e.dataset.code==='002242').querySelector('.pl')`));

  // --- 9. quote refresh loop actually fires ---
  check("quote requests >= 3 (initial + intervals)", quoteReqs.length >= 3, quoteReqs.length + " requests: " + quoteReqs.map((r) => r.url.split("/")[2]).join(","));
  check("no console errors", consoleErrs.length === 0, consoleErrs.slice(0, 3).join(" | "));

  // screenshot for visual check
  const shot = await send("Page.captureScreenshot", { format: "png" });
  if (shot.result?.data) fs.writeFileSync("/tmp/lhb-verify.png", Buffer.from(shot.result.data, "base64"));

  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  cleanup();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("DRIVER ERROR", e); process.exit(2); });
