#!/usr/bin/env node
// Permanent zero-dependency verification script for jonnyhwang.com.
// Usage:
//   node tests/verify-site.mjs                     # static guardrails + offline headless Chrome checks
//   node tests/verify-site.mjs --static-only       # static guardrails & HTML JS syntax only (for CI)
//   node tests/verify-site.mjs --screenshots <dir> # also save desktop/mobile PNG screenshots

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = { staticOnly: false, screenshotsDir: '' };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--static-only') opts.staticOnly = true;
    else if (argv[i] === '--screenshots') opts.screenshotsDir = argv[++i] || '';
  }
  return opts;
}

const OPTS = parseArgs(process.argv);

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS: ${name}`);
  } else {
    failed++;
    const msg = `${name}${detail ? ' — ' + detail : ''}`;
    failures.push(msg);
    console.error(`  FAIL: ${msg}`);
  }
}

function extractInlineScripts(html) {
  const scripts = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) scripts.push(m[1]);
  return scripts;
}

function stripJsonComments(text) {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function findBrowserExecutable() {
  const envBin = process.env.CHROME_PATH || process.env.CHROMIUM_PATH;
  if (envBin && fs.existsSync(envBin)) return envBin;
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ]
    : [
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
      ];
  return candidates.find(p => fs.existsSync(p)) || '';
}

console.log('\n=== 1. STATIC GUARDRAILS, CONFIG & INLINE JS SYNTAX ===');
const PAGES = ['index.html', '404.html', 'bufferbloat.html', 'catalog.html', 'faceit.html', 'receipts.html'];
const contents = {};

for (const page of PAGES) {
  const fullPath = path.join(ROOT, page);
  const exists = fs.existsSync(fullPath);
  check(`${page} exists`, exists);
  if (!exists) continue;
  const txt = fs.readFileSync(fullPath, 'utf8');
  contents[page] = txt;

  check(`${page} preserves noindex, nofollow`, /<meta[^>]+name=["']robots["'][^>]+noindex,\s*nofollow/i.test(txt));

  const scripts = extractInlineScripts(txt);
  let syntaxOk = true;
  let errMsg = '';
  for (let i = 0; i < scripts.length; i++) {
    try {
      new vm.Script(scripts[i], { filename: `${page}#script-${i + 1}` });
    } catch (e) {
      syntaxOk = false;
      errMsg = e.message;
      break;
    }
  }
  check(`${page} inline <script> syntax valid (${scripts.length} block(s))`, syntaxOk, errMsg);
}

// .assetsignore check
{
  const ignorePath = path.join(ROOT, '.assetsignore');
  const raw = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, 'utf8') : '';
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  const allows = lines.filter(l => l.startsWith('!'));
  const expectedAllows = PAGES.map(p => `!/${p}`);
  check('.assetsignore denies by default and allowlists only the 6 HTML pages',
    lines[0] === '*' &&
    allows.length === expectedAllows.length &&
    expectedAllows.every(e => allows.includes(e)),
    `allows=${JSON.stringify(allows)}`
  );
}

// wrangler.jsonc check
{
  let ok = false;
  let detail = '';
  try {
    const cfg = JSON.parse(stripJsonComments(fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8')));
    ok =
      cfg?.assets?.not_found_handling === '404-page' &&
      cfg?.assets?.html_handling === 'auto-trailing-slash' &&
      cfg?.preview_urls === false;
    if (!ok) detail = JSON.stringify(cfg);
  } catch (err) {
    detail = err.message;
  }
  check('wrangler.jsonc valid with 404-page, auto-trailing-slash, preview_urls=false', ok, detail);
}

// Cross-page privacy & truth checks
if (contents['receipts.html']) {
  check('receipts.html has 0 SteamID64 literals', !/7656119\d{10}/.test(contents['receipts.html']));
  check('receipts.html links to https://receipts.jonnyhwang.com', contents['receipts.html'].includes('https://receipts.jonnyhwang.com'));
}
if (contents['faceit.html']) {
  check('faceit.html omits #isp-pill, Distance to Chicago, ~0% fallback, and 32KB load probe',
    !/isp-pill/.test(contents['faceit.html']) &&
    !/Distance to Chicago/i.test(contents['faceit.html']) &&
    !/~0%/.test(contents['faceit.html']) &&
    !/bytes=32768/.test(contents['faceit.html'])
  );
}
if (contents['bufferbloat.html']) {
  check('bufferbloat.html omits #isp-pill and 64KB page-load __down probe',
    !/isp-pill/.test(contents['bufferbloat.html']) &&
    !/__down\?bytes=65536/.test(contents['bufferbloat.html'])
  );
}
if (contents['index.html']) {
  check('index.html preserves nax line, Owner title, startdemo command, and zero "sole paid"',
    contents['index.html'].includes('nax — CS 1.6 ESEA-Invite veteran.') &&
    contents['index.html'].includes('Owner | N4YTCG LLC') &&
    contents['index.html'].includes("case 'startdemo':") &&
    PAGES.every(p => !/sole paid/i.test(contents[p] || ''))
  );
}
if (contents['404.html']) {
  check('404.html renders Misprint recovery heading', contents['404.html'].includes('Misprint.'));
}

if (OPTS.staticOnly) {
  console.log(`\n=== SUMMARY (static-only): ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

console.log('\n=== 2. ALLOWLIST SERVER & OFFLINE HEADLESS CHROME CHECKS ===');
const browserBin = findBrowserExecutable();
if (!browserBin) {
  check('Headless Chrome/Edge binary available', false, 'No Chrome/Edge found. Set CHROME_PATH or run with --static-only.');
  console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
  process.exit(1);
}

if (OPTS.screenshotsDir) {
  fs.mkdirSync(OPTS.screenshotsDir, { recursive: true });
}

const ALLOWLIST_ROUTES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/catalog': 'catalog.html',
  '/catalog.html': 'catalog.html',
  '/receipts': 'receipts.html',
  '/receipts.html': 'receipts.html',
  '/faceit': 'faceit.html',
  '/faceit.html': 'faceit.html',
  '/bufferbloat': 'bufferbloat.html',
  '/bufferbloat.html': 'bufferbloat.html',
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
  const file = ALLOWLIST_ROUTES[urlPath];
  if (file) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(ROOT, file)));
  } else {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(ROOT, '404.html')));
  }
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

// Verify blocked & missing routes return HTTP 404 with custom 404.html
for (const probePath of ['/nonexistent-card-page', '/server/server.js', '/README.md', '/tests/demos.test.cjs']) {
  const r = await fetch(baseUrl + probePath);
  const body = await r.text();
  check(`Blocked/missing path ${probePath} returns HTTP 404 Misprint page`, r.status === 404 && body.includes('Misprint.'), `status=${r.status}`);
}

const cdpPort = 9300 + Math.floor(Math.random() * 400);
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jhwang-verify-'));
const chromeProc = spawn(browserBin, [
  '--headless=new',
  '--disable-gpu',
  '--no-sandbox',
  '--disable-background-networking',
  '--disable-sync',
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${userDataDir}`,
  'about:blank',
], { stdio: 'ignore' });

async function waitForCdp() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      const list = await r.json();
      const target = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) return target.webSocketDebuggerUrl;
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for headless Chrome CDP.');
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message));
          else p.resolve(msg.result);
        }
      } else if (msg.method) {
        for (const cb of (this.listeners.get(msg.method) || [])) cb(msg.params);
      }
    });
  }
  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails));
    return res.result.value;
  }
  async setViewport(width, height, mobile = false) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: mobile ? 2 : 1, mobile,
    });
    await new Promise(r => setTimeout(r, 100));
  }
  async goto(url) {
    let resolved = false;
    const loadP = new Promise(resolve => {
      const onLoad = () => { if (!resolved) { resolved = true; resolve(); } };
      this.on('Page.loadEventFired', onLoad);
      setTimeout(() => { if (!resolved) { resolved = true; resolve(); } }, 4000);
    });
    await this.send('Page.navigate', { url });
    await loadP;
    await new Promise(r => setTimeout(r, 220));
  }
  async maybeShot(filename) {
    if (!OPTS.screenshotsDir) return;
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OPTS.screenshotsDir, filename), Buffer.from(data, 'base64'));
  }
  close() { this.ws.close(); }
}

let cdp;
try {
  const wsUrl = await waitForCdp();
  cdp = new CDP(wsUrl);
  await cdp.ready;
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');

  const pageErrors = [];
  const unexpectedRequests = [];
  cdp.on('Runtime.exceptionThrown', (p) => {
    pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'JS exception');
  });
  cdp.on('Network.requestWillBeSent', (p) => {
    const u = p.request.url;
    if (!u.startsWith(baseUrl) && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('https://fonts.')) {
      unexpectedRequests.push(u);
    }
  });
  await cdp.send('Network.setBlockedURLs', {
    urls: ['*://speed.*', '*://udp-ord.*', '*://1.1.1.1/*', '*://cloudflare*', '*://fonts.*'],
  });

  // --- Homepage checks (1440px, 768px, 390px, 320px + interactive controls) ---
  await cdp.setViewport(1440, 900, false);
  await cdp.goto(baseUrl + '/');
  check('/ loads cleanly at 1440px with no horizontal overflow',
    await cdp.eval('document.title.length > 0 && document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1')
  );
  await cdp.maybeShot('home-1440.png');

  const flipOk = await cdp.eval(`(() => {
    const f = document.querySelector('.slab-front'), b = document.querySelector('.slab-back');
    const before = f && b && f.inert === false && b.inert === true;
    selectSlab(0); toggleSlabFlip(false);
    const after = f.inert === true && b.inert === false;
    toggleSlabFlip(false);
    return before && after;
  })()`);
  check('/ collector card toggles front/back inert isolation cleanly', flipOk);

  const consoleOk = await cdp.eval(`(() => {
    openConsole();
    runConsoleCommand('help');
    runConsoleCommand('nax');
    const log = document.getElementById('cs-console-log')?.innerText || '';
    if (typeof closeConsole === 'function') closeConsole();
    return log.includes('startdemo') && log.includes('ESEA-Invite');
  })()`);
  check('/ CS 1.6 console responds to help and nax', consoleOk);

  await cdp.setViewport(390, 844, true);
  const resumeMobOk = await cdp.eval(`(() => {
    openResumeModal();
    const ok = document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1;
    closeResumeModal();
    return ok;
  })()`);
  check('/ Clean Resume modal has no horizontal overflow at 390px', resumeMobOk);
  await cdp.maybeShot('home-390.png');

  for (const [w, h, mob] of [[768, 1024, false], [390, 844, true], [320, 568, true]]) {
    await cdp.setViewport(w, h, mob);
    const layout = await cdp.eval(`(() => {
      const ov = document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1;
      const b = document.querySelector('.brand-link')?.getBoundingClientRect();
      const a = document.querySelector('.header-actions')?.getBoundingClientRect();
      const hdr = (!b || !a) ? true : (b.right <= a.left + 1 && a.right <= window.innerWidth + 1);
      return { ov, hdr };
    })()`);
    check(`/ layout clean at ${w}px (no overflow or header collision)`, layout.ov && layout.hdr, JSON.stringify(layout));
  }

  // --- Demo routes (1440px, 390px, 320px) ---
  for (const route of ['/receipts', '/catalog', '/faceit', '/bufferbloat']) {
    await cdp.setViewport(1440, 900, false);
    await cdp.goto(baseUrl + route);
    const deskOk = await cdp.eval('document.title.length > 0 && document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1');
    check(`${route} loads cleanly at 1440px (no overflow)`, deskOk);
    await cdp.maybeShot(`${route.slice(1)}-1440.png`);

    if (route === '/receipts') {
      const recCheck = await cdp.eval(`(() => {
        const players = document.querySelectorAll('#players button').length;
        const uploadLink = document.querySelector('a[href="https://receipts.jonnyhwang.com"]');
        return { players, hasUploadLink: Boolean(uploadLink), hasReceipt: Boolean(document.getElementById('receipt')?.innerText?.trim()) };
      })()`);
      check('/receipts renders 10 lobby players, active receipt, and Upload demo link',
        recCheck.players === 10 && recCheck.hasUploadLink && recCheck.hasReceipt,
        JSON.stringify(recCheck)
      );
    }
    if (route === '/catalog') {
      const catCheck = await cdp.eval(`document.body.innerText.includes('draft')`);
      check('/catalog displays synthetic draft-locked rows', catCheck);
    }
    if (route === '/faceit') {
      const facCheck = await cdp.eval(`!document.getElementById('isp-pill') && /60s|Safe Mid-Match/i.test(document.body.innerText)`);
      check('/faceit defaults to safe mid-match stability mode with no #isp-pill', facCheck);
    }
    if (route === '/bufferbloat') {
      const bbCheck = await cdp.eval(`!document.getElementById('isp-pill') && document.body.innerText.includes('Clear history')`);
      check('/bufferbloat shows Clear history disclosure with no #isp-pill', bbCheck);
    }

    for (const [w, h] of [[390, 844], [320, 568]]) {
      await cdp.setViewport(w, h, true);
      const mobOk = await cdp.eval('document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1');
      check(`${route} has no horizontal overflow at ${w}px`, mobOk);
    }
  }

  check('Zero uncaught JS exceptions across all routes', pageErrors.length === 0, JSON.stringify(pageErrors));
  check('Zero unexpected external network requests on page load', unexpectedRequests.length === 0, JSON.stringify(unexpectedRequests));
} finally {
  if (cdp) { try { cdp.close(); } catch {} }
  try { chromeProc.kill(); } catch {}
  server.close();
  setTimeout(() => { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {} }, 300);
}

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  console.error('Failures:\n - ' + failures.join('\n - '));
  process.exit(1);
}
process.exit(0);
