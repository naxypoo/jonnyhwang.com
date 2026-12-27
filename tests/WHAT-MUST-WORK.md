# jonnyhwang.com — What Must Always Work

Plain-English checklist of core site guarantees. Every item below is checked automatically by `node --test tests/demos.test.cjs` and `node tests/verify-site.mjs`. Whenever a new feature is added, add a line here and a matching automated check.

## 1. Publishing Safety & Privacy (Every Page)
- Only the 6 intended HTML pages (`index.html`, `404.html`, `bufferbloat.html`, `catalog.html`, `faceit.html`, `receipts.html`) are allowlisted for Cloudflare publishing (`.assetsignore`); `server/`, `tests/`, and private notes stay blocked (HTTP 404).
- Every shipped page keeps `noindex, nofollow` (unless explicitly approved to index) and has zero JavaScript syntax errors or uncaught browser console errors.
- Missing URLs return HTTP 404 with the custom `Misprint.` recovery page (`404.html`, `wrangler.jsonc`).
- No page fires surprise bulk bandwidth tests or external tracking calls just by loading.

## 2. Homepage (`/` — `index.html`)
- Fits cleanly with zero horizontal overflow or overlapping header buttons on desktop (`1440px`), tablet (`768px`), and phones (`390px`, `320px`).
- Collector card flips cleanly between front and back (hidden side stays inaccessible to stray clicks/focus).
- CS 1.6 console opens and responds to `help`, `nax`, and `startdemo <route>`.
- Clean Resume modal opens cleanly on desktop and mobile (`390px`) with zero horizontal overflow and preserves owner-approved titles (`Owner | N4YTCG LLC`, no `sole paid` wording).

## 3. CS2 Death Receipts (`/receipts` — `receipts.html`)
- Contains zero real SteamID64 identifiers.
- Loads all 10 lobby players (206 deaths, 41 flagged), featured examples (`#r09`, `#borderline`, `#quick-switch`), and truthful movement/adjacent-tick verdicts.
- Keeps the working `Upload demo` link to `https://receipts.jonnyhwang.com`.
- Renders cleanly on desktop and phone (`320px`/`390px`) with mobile player picker fallback.

## 4. Shopify Catalog Intake (`/catalog` — `catalog.html`)
- Uses synthetic demo data only (never real wholesale sheets or customer records).
- Every exported row is strictly locked to `Status: draft`, `Published on online store: FALSE`, `Inventory quantity: 0`, and `Continue selling when out of stock: deny`.
- Rejects malformed CSVs/prices/dates and filters expired pre-order cutoffs at export/copy time.

## 5. Bufferbloat & FACEIT Diagnostics (`/bufferbloat`, `/faceit`)
- `/faceit` defaults to the safe 60-second mid-match stability check (never saturates bandwidth automatically).
- Neither tool invents fake grades, fake `~0%` packet loss when loss isn't measured, or stale `#isp-pill` / distance claims when probes are blocked or incomplete.
- Upload chunk ladder scales safely up to 16 MB, caps on HTTP 413, and keeps latency probes separate from load traffic.

## 6. 64-Tick WebRTC UDP Backend (`server/` — separate release)
- Verified separately via `cd server && npm test` (`test-webrtc.js`) whenever `server/` files change.
