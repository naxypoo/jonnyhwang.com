# jonnyhwang.com — Portfolio, Network Diagnostics & Ops Tools

Source code for **[jonnyhwang.com](https://jonnyhwang.com)**, including browser-based network diagnostic, telemetry, and commerce ops tools and a lightweight Node.js 64-tick WebRTC UDP backend:

- **Portfolio & Resume:** [jonnyhwang.com](https://jonnyhwang.com) (`index.html`)
- **Bufferbloat & Latency Test:** [jonnyhwang.com/bufferbloat](https://jonnyhwang.com/bufferbloat) (`bufferbloat.html`)
- **FACEIT NA Connection Doctor (Demo / Concept):** [jonnyhwang.com/faceit](https://jonnyhwang.com/faceit) (`faceit.html`)
- **CS2 Death Receipts (Concept Demo):** [jonnyhwang.com/receipts](https://jonnyhwang.com/receipts) (`receipts.html` · CLI parser in [naxypoo/cs2-death-receipts](https://github.com/naxypoo/cs2-death-receipts))
- **Shopify Catalog Intake (Ops Tool):** [jonnyhwang.com/catalog](https://jonnyhwang.com/catalog) (`catalog.html` · client-side 14-column supplier CSV to 61-column Shopify draft importer, synthetic demo dataset)
- **64-Tick WebRTC UDP Echo Backend:** [`server/`](./server) (`server/server.js`)

---

## Why the `/faceit` Prototype Exists (The 5-Minute Live-Match Triage Gap)

When a solo CS2 player lags on FACEIT today, existing tools leave a gap right inside the live match window:

1. **FACEIT's Season 10 Server Map** solves pre-queue *idle* ping, jitter, and packet loss per hub—but a Wi-Fi or cable line can look completely green while idle and still collapse the moment household traffic hits.
2. **Basic speed tests (`speedtest.net`)** run over TCP against a nearby ISP-hosted server. They don't measure unordered 64-tick UDP packet loss, consecutive burst drops, or upload-vs-download loss asymmetry—and saturating bandwidth mid-match actively lags CS2 further.
3. **Carrier route diagnostics (`Hiperz` `.bat`)** take ~20 minutes and route players to a third-party vendor, while FACEIT's own lag guide (`KB 9935324381084`) warns that disconnecting for **more than 5 minutes triggers a leaver ban**.

`/faceit` prototypes the missing **30–60 second Tier-0 self-triage layer**:
- **60-Second Safe Mid-Match Check:** Zero bandwidth saturation (safe during a tactical timeout under the 5-minute leaver clock) to catch intermittent Windows Wi-Fi roaming spikes and live UDP packet loss while the lag is actually happening.
- **30-Second Full Loaded Check:** Measures Quiet Internet → While Downloading → While Uploading to isolate router bufferbloat, asymmetric coax upload loss, and local Wi-Fi jitter.
- **Structured Support Escalation (`KB 15644877597596`):** Only escalates clean home connections, generating a one-click copyable ticket summary (ISP/ASN, idle vs. loaded 64-tick UDP metrics, support category, and fill-in Match ID / Wired vs. Wi-Fi fields) plus a targeted ~25-second `AS60068` route trace helper.
- **Built-in Reviewer Presets:** Click **Wi-Fi Spike**, **Upload Bloat**, **Upload Loss**, or **ISP Detour** right under the hero to preview every diagnostic verdict even from a clean office fiber connection.

---

## Technical Architecture

| Component | Implementation |
|---|---|
| **64-Tick UDP Stream** | Unordered, zero-retransmit WebRTC DataChannel (`ordered: false, maxRetransmits: 0`) at 64 Hz with asymmetric CS2 packet sizing (**64B ↑ `usercmd` → 512B ↓ `world snapshot`**) via [`node-datachannel`](https://github.com/murat-dogan/node-datachannel). |
| **Directional Loss Tracking** | Authoritative per-phase sequence tracking over a companion reliable control channel separates **Upload % vs. Download %** packet loss and longest consecutive dropped-tick streaks. |
| **Split-Plane Bandwidth ($0 Egress)** | Each 64-tick UDP check transfers **< 1 MB** on the UDP node (single-port ICE-UDP mux on `40000/udp`), while multi-hundred-Mbps download/upload stress runs in a background **Web Worker** against a Cloudflare Edge Worker (`speed.jonnyhwang.com`, with automatic failover to `speed.cloudflare.com`). |
| **Live Demo Scope** | One live UDP measurement node currently runs in **Chicago (`udp-ord.jonnyhwang.com`)**; in production, co-locating lightweight nodes inside regional server clusters (e.g., DataPacket `AS60068`) validates both local lines and regional peering at minimal cost. |

---

## Why `/catalog` Exists (Supplier CSV → Shopify Draft Intake)

B2B trading card distributor sheets use messy 14-column exports that break if uploaded directly to Shopify. `catalog.html` runs 100% client-side with a synthetic 20-row dataset (or any dropped supplier CSV) to:

- **Prevent pack-vs-box pricing mistakes:** Multiplies per-pack wholesale cost by `Order Unit` (10–24 packs/box) so booster boxes aren't listed at single-pack cost.
- **Map cleanly to Shopify's 61-column 2026 schema:** Generates cleaned titles, deduplicated URL handles, `ean:` barcodes, tags, HTML descriptions, and SEO fields while preserving unused columns blank.
- **Enforce pre-publish guardrails:** Filters expired pre-order cutoffs, strips internal vendor URLs/carton notes, and locks every row to `Status: Draft` and `Published: FALSE` until images and weights are added.

---

## Death Receipts

Open `receipts.html` offline or visit `/receipts`. The original Anubis match has three featured links, `#r09` (shot while moving), `#borderline` (only one reading exceeded the review line) and `#quick-switch` (AWP to knife). Loading local JSON hides these examples until you reset the sample. Pick a player and a round to inspect the opening shot. Compare lobby shows movement flags out of eligible deaths. Only the checked opening uses verdict colors. Blue-gray bars show context and the amber band marks the 15 u/s buffer. Technical details shows the full burst. For a likely sniper quick-switch with known timings, the timeline comes first and the chart moves to Technical details. Load local parser v3 JSON for opening range and adjacent-tick verification. A movement flag requires both speeds above the review line. Borderline openings are eligible but unflagged for movement. Incomplete readings are excluded. The loader explains the limitations of legacy v1 and v2 files when opened. Keep the standalone parser mockup in sync.

## Offline demo tests

Run `node --test tests/demos.test.cjs` from the repository root with Node.js 22 or later. The tests exercise the inline page scripts with synthetic data and mocked transfers. They require no packages, network access or store connection.

The Bufferbloat test requires received data in at least four of five equal download intervals before it can grade a live run. This checks for sustained activity while allowing a brief interruption. The gaming indicator describes added delay under load. Baseline ping is shown separately.

In Bufferbloat Lab, Auto measures time to first byte on the site’s Cloudflare `/cdn-cgi/trace` when the transfer host is different. A data center change prevents grading. If the trace is unavailable or the hosts match, Auto uses elapsed time to 1.1.1.1 for the whole run. That cross-origin measurement cannot verify HTTP status. The public speed.cloudflare.com probe is available manually. This choice is independent of the bulk transfer backend and its failover.

## Run Locally

```bash
cd server
npm install
npm start
```

Open **http://localhost:8787/faceit.html** (or `/bufferbloat.html`, `/receipts.html`, `/catalog.html`, `/index.html`).

To run the automated 64B-up / 512B-down WebRTC UDP verification suite:

```bash
cd server
npm test
```

See [`server/README.md`](./server/README.md) and [`server/setup-vultr.sh`](./server/setup-vultr.sh) for Linux VPS / Fly.io deployment details.

---

## Disclaimer

`/faceit` is an independent community prototype / portfolio showcase and is **not** affiliated with, endorsed by, or sponsored by ESL FACEIT Group, FACEIT Ltd., or Valve Corporation. All live measurements target independent test endpoints and never contact live FACEIT game servers or user accounts.
