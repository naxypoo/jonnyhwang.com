# FACEIT NA 64-Tick WebRTC UDP Diagnostics Server

Lightweight Node.js + `node-datachannel` (`libdatachannel`) backend powering real-time 64-tick unordered UDP (`maxRetransmits: 0`) diagnostics for `faceit.html`:
- **Realistic Asymmetric CS2 Packet Sizing:** 64-byte client upload (`usercmd`) → 512-byte server download echo (`world snapshot`) at 64 Hz.
- **Exact Upload vs. Download Packet Loss:** Authoritative per-phase sequence tracking over a companion reliable control DataChannel.
- **Split-Plane Bandwidth Design:** Transfers < 1 MB per test on the UDP node (~1,050 full tests per 1 GB), while heavy download/upload bufferbloat saturation runs inside a **background Web Worker** against zero-egress Cloudflare edge workers (`speed.jonnyhwang.com`).

## Run Locally

```bash
cd server
npm install
npm start
```

Open **http://localhost:8787/faceit.html** in your browser.

Run the automated 64B-up / 512B-down WebRTC UDP test:

```bash
npm test
```

## Deploy NA Regional Nodes (Fly.io or VPS)

All WebRTC peers multiplex onto **one single UDP port (`40000/udp`)** + HTTP signaling (`8787/tcp`).

### Fly.io (Covers 6 of FACEIT's 9 NA Hubs: `ord`, `ewr`, `iad`, `dfw`, `lax`, `sjc`)

```bash
cd server
fly launch --no-deploy
fly ips allocate-v4
fly deploy
```

*(Note: Even 1 to 3 core nodes—e.g., `ord` Chicago + `iad` Virginia + `lax` Los Angeles—diagnose ~90% of single-player Wi-Fi, bufferbloat, and upstream coax issues across NA, while `faceit.html` also generates targeted 15-second route checks against DataPacket's official public `AS60068` test IPs for all 9 FACEIT NA hubs: New York, Chicago, Atlanta, Virginia, Dallas, Denver, Los Angeles, Seattle, and San Jose.)*
