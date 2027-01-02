import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import nodeDataChannel from 'node-datachannel';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// Configuration & Automatic Fly.io / VPS Region Metadata
// ---------------------------------------------------------------------------
const HTTP_PORT = parseInt(process.env.PORT || '8787', 10);
const UDP_MUX_PORT = parseInt(process.env.UDP_PORT || '40000', 10);
const UDP_BIND_ADDR = process.env.UDP_BIND_ADDRESS || '0.0.0.0';
const PUBLIC_IP = (process.env.PUBLIC_IP || '').trim();
const MAX_SESSIONS = parseInt(process.env.MAX_SESSIONS || '250', 10);
const SESSION_TTL_MS = 135_000;
const TICK_RATE_HZ = 64;
const MAX_PHASE_SEQUENCE_COUNT = 0x10000;
const PHASE_COUNT_GRACE_PACKETS = TICK_RATE_HZ;
const MAX_PACKET_BYTES = 256;
const MAX_REPLY_BYTES = 768;
const MAGIC_FCIT = 0x46434954; // "FCIT"

// Pre-generated incompressible CS2 snapshot padding payload
const SNAPSHOT_PAD = Buffer.alloc(MAX_REPLY_BYTES);
for (let i = 0; i < SNAPSHOT_PAD.length; i++) {
  SNAPSHOT_PAD[i] = (i * 73 + 41) & 0xff;
}

const FLY_REGION_MAP = {
  ewr: { id: 'newyork', city: 'New York, NY', label: 'New York (US East)', group: 'NA' },
  ord: { id: 'chicago', city: 'Chicago, IL', label: 'Chicago (US Central)', group: 'NA' },
  atl: { id: 'atlanta', city: 'Atlanta, GA', label: 'Atlanta (US Southeast)', group: 'NA' },
  iad: { id: 'virginia', city: 'Virginia (Ashburn)', label: 'Virginia (US East)', group: 'NA' },
  dfw: { id: 'dallas', city: 'Dallas, TX', label: 'Dallas (US South Central)', group: 'NA' },
  den: { id: 'denver', city: 'Denver, CO', label: 'Denver (US Mountain)', group: 'NA' },
  lax: { id: 'losangeles', city: 'Los Angeles, CA', label: 'Los Angeles (US West)', group: 'NA' },
  sea: { id: 'seattle', city: 'Seattle, WA', label: 'Seattle (US Northwest)', group: 'NA' },
  sjc: { id: 'sanjose', city: 'San Jose, CA', label: 'San Jose (US West)', group: 'NA' },
  mia: { id: 'atlanta', city: 'Miami / Southeast', label: 'Southeast US', group: 'NA' },
};

const detectedFly = process.env.FLY_REGION ? FLY_REGION_MAP[process.env.FLY_REGION.toLowerCase()] : null;
const REGION_INFO = {
  id: process.env.REGION_ID || (detectedFly ? detectedFly.id : 'local'),
  code: process.env.FLY_REGION || process.env.REGION_CODE || 'LOCAL',
  city: process.env.REGION_CITY || (detectedFly ? detectedFly.city : 'Local UDP Node'),
  label: process.env.REGION_LABEL || (detectedFly ? detectedFly.label : 'Localhost 64-Tick UDP Node'),
  group: process.env.REGION_GROUP || (detectedFly ? detectedFly.group : 'LOCAL'),
};

const ICE_SERVERS = (process.env.ICE_SERVERS || 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Quiet libdatachannel logs unless DEBUG_WEBRTC is set
nodeDataChannel.initLogger(process.env.DEBUG_WEBRTC ? 'Info' : 'Error', (level, message) => {
  if (process.env.DEBUG_WEBRTC) {
    console.log(`[RTC:${level}] ${message}`);
  }
});
nodeDataChannel.preload();

// Single-port UDP multiplexer so Docker / Fly.io / VPS firewalls only need 1 UDP port!
let udpMux = null;
try {
  udpMux = new nodeDataChannel.IceUdpMuxListener(UDP_MUX_PORT, UDP_BIND_ADDR);
  console.log(`[UDP] Single-port WebRTC ICE-UDP mux listening on ${UDP_BIND_ADDR}:${UDP_MUX_PORT}/udp`);
} catch (err) {
  console.warn(`[UDP] Could not bind single-port mux on ${UDP_MUX_PORT} (${err.message}); falling back to OS ephemeral UDP ports.`);
}

// ---------------------------------------------------------------------------
// Active WebRTC Diagnostic Sessions
// ---------------------------------------------------------------------------
const sessions = new Map();
let nextSessionNum = 1;

function createPhaseTracker() {
  return {
    startedAtMs: performance.now(),
    rxCount: 0,
    highestSeq: -1,
    outOfOrderUp: 0,
    receivedSeqs: new Set(),
    prevClientTxMs: null,
    prevServerRxMs: null,
    upJitterSamples: [],
    rfcUpJitter: 0,
  };
}

function computeMaxMissingStreak(receivedSet, totalExpected) {
  const receivedInRange = [...receivedSet]
    .filter((seq) => seq >= 0 && seq < totalExpected)
    .sort((a, b) => a - b);
  let maxStreak = 0;
  let previousSeq = -1;
  for (const seq of receivedInRange) {
    maxStreak = Math.max(maxStreak, seq - previousSeq - 1);
    previousSeq = seq;
  }
  return Math.max(maxStreak, totalExpected - previousSeq - 1);
}

function getExpectedSentCount(tracker, clientSentCount) {
  const observedCount = tracker.highestSeq >= 0 ? tracker.highestSeq + 1 : 0;
  if (clientSentCount === undefined) return observedCount;
  if (typeof clientSentCount !== 'number' || !Number.isSafeInteger(clientSentCount)) return null;

  const elapsedMs = Math.max(0, performance.now() - tracker.startedAtMs);
  const elapsedBudget = Math.min(
    MAX_PHASE_SEQUENCE_COUNT,
    Math.ceil((elapsedMs / 1000) * TICK_RATE_HZ) + PHASE_COUNT_GRACE_PACKETS,
  );
  if (clientSentCount < observedCount || clientSentCount > elapsedBudget) return null;
  return clientSentCount;
}

function summarizePhase(tracker, expected) {
  const uniqueRx = tracker.receivedSeqs.size;
  const maxBurstUp = computeMaxMissingStreak(tracker.receivedSeqs, expected);
  let avgUpJitter = 0;
  if (tracker.upJitterSamples.length > 0) {
    avgUpJitter = tracker.upJitterSamples.reduce((a, b) => a + b, 0) / tracker.upJitterSamples.length;
  }
  return {
    expectedSent: expected,
    rxCount: uniqueRx,
    rawDeliveries: tracker.rxCount,
    outOfOrderUp: tracker.outOfOrderUp,
    maxBurstLossUp: maxBurstUp,
    upJitterMs: Number(avgUpJitter.toFixed(3)),
    rfcUpJitterMs: Number(tracker.rfcUpJitter.toFixed(3)),
  };
}

function cleanupSession(sessionId) {
  const sess = sessions.get(sessionId);
  if (!sess) return;
  sessions.delete(sessionId);
  clearTimeout(sess.ttlTimer);
  for (const dc of sess.channels) {
    try { dc.close(); } catch { /* ignore */ }
  }
  try { sess.pc.close(); } catch { /* ignore */ }
}

async function handleWebRtcOffer(offerSdp) {
  if (sessions.size >= MAX_SESSIONS) {
    // Evict oldest session if at capacity
    const oldestKey = sessions.keys().next().value;
    if (oldestKey) cleanupSession(oldestKey);
  }

  const sessionId = `s${nextSessionNum++}_${Math.random().toString(36).slice(2, 8)}`;
  const rtcConfig = {
    iceServers: ICE_SERVERS,
    enableIceUdpMux: Boolean(udpMux),
    maxMessageSize: 1024,
  };
  if (PUBLIC_IP) {
    rtcConfig.bindAddress = PUBLIC_IP;
  }

  const pc = new nodeDataChannel.PeerConnection(sessionId, rtcConfig);
  const phases = new Map([
    [1, createPhaseTracker()],
    [2, createPhaseTracker()],
    [3, createPhaseTracker()],
  ]);

  const session = {
    id: sessionId,
    pc,
    channels: [],
    phases,
    serverTxSeq: 0,
    createdAt: Date.now(),
    ttlTimer: setTimeout(() => cleanupSession(sessionId), SESSION_TTL_MS),
  };
  sessions.set(sessionId, session);

  pc.onStateChange((state) => {
    if (state === 'closed' || state === 'failed' || state === 'disconnected') {
      cleanupSession(sessionId);
    }
  });

  pc.onDataChannel((dc) => {
    session.channels.push(dc);
    const label = dc.getLabel();

    if (label === 'udp-ticks') {
      dc.onMessage((msg) => {
        const serverRxMs = performance.now();
        let buf;
        if (Buffer.isBuffer(msg)) {
          if (msg.byteLength < 20 || msg.byteLength > MAX_PACKET_BYTES) return;
          buf = Buffer.from(msg); // copy before stamping server telemetry
        } else if (msg instanceof ArrayBuffer) {
          if (msg.byteLength < 20 || msg.byteLength > MAX_PACKET_BYTES) return;
          buf = Buffer.from(msg.slice(0));
        } else {
          return;
        }

        if (buf.readUInt32BE(0) !== MAGIC_FCIT) return;

        const clientSendMs = buf.readDoubleBE(8);
        const phaseId = buf.readUInt8(16) || 1;
        const replyBlocks = buf.readUInt8(17); // e.g. 8 => 8*64 = 512B realistic CS2 downstream snapshot
        const phaseSeq = buf.readUInt16BE(18);

        let tracker = phases.get(phaseId);
        if (!tracker) {
          tracker = createPhaseTracker();
          phases.set(phaseId, tracker);
        }

        tracker.rxCount++;
        if (phaseSeq < tracker.highestSeq) {
          tracker.outOfOrderUp++;
        } else {
          tracker.highestSeq = phaseSeq;
        }
        tracker.receivedSeqs.add(phaseSeq);

        // One-way upload delay variation (clock offset cancels between consecutive packets!)
        if (tracker.prevClientTxMs !== null && tracker.prevServerRxMs !== null) {
          const dTransit = Math.abs((serverRxMs - tracker.prevServerRxMs) - (clientSendMs - tracker.prevClientTxMs));
          if (Number.isFinite(dTransit) && dTransit < 5000) {
            tracker.upJitterSamples.push(dTransit);
            tracker.rfcUpJitter += (dTransit - tracker.rfcUpJitter) / 16;
          }
        }
        tracker.prevClientTxMs = clientSendMs;
        tracker.prevServerRxMs = serverRxMs;

        session.serverTxSeq = (session.serverTxSeq + 1) >>> 0;

        // Build asymmetric CS2 snapshot response (default 64B, or replyBlocks * 64B up to 768B)
        const targetLen = replyBlocks > 0
          ? Math.min(MAX_REPLY_BYTES, Math.max(64, replyBlocks * 64))
          : Math.max(64, buf.byteLength);
        const out = Buffer.allocUnsafe(targetLen);
        buf.copy(out, 0, 0, Math.min(buf.byteLength, 44));
        if (targetLen > 44) {
          SNAPSHOT_PAD.copy(out, 44, 44, targetLen);
        }
        out.writeUInt32BE(tracker.receivedSeqs.size >>> 0, 20);
        out.writeUInt32BE(session.serverTxSeq, 24);
        out.writeDoubleBE(serverRxMs, 28);
        out.writeDoubleBE(performance.now(), 36);

        if (dc.isOpen()) {
          try {
            dc.sendMessageBinary(out);
          } catch {
            // Ignore transient send queue full on rapid disconnect
          }
        }
      });
    } else if (label === 'control') {
      dc.onMessage((msg) => {
        try {
          const text = typeof msg === 'string' ? msg : Buffer.from(msg).toString('utf8');
          const req = JSON.parse(text);
          if (req && req.type === 'get_phase_stats') {
            const pId = Number(req.phaseId) || 1;
            const tracker = phases.get(pId) || createPhaseTracker();
            const expectedSentCount = getExpectedSentCount(tracker, req.clientSentCount);
            if (expectedSentCount === null) {
              cleanupSession(sessionId);
              return;
            }
            const stats = summarizePhase(tracker, expectedSentCount);
            if (dc.isOpen()) {
              dc.sendMessage(JSON.stringify({
                type: 'phase_stats',
                phaseId: pId,
                ...stats,
              }));
            }
          } else if (req && req.type === 'reset_phase') {
            const pId = Number(req.phaseId) || 1;
            phases.set(pId, createPhaseTracker());
            if (dc.isOpen()) {
              dc.sendMessage(JSON.stringify({ type: 'phase_reset_ack', phaseId: pId }));
            }
          }
        } catch {
          // Ignore malformed control JSON
        }
      });
    }
  });

  // Wait for ICE gathering to finish so we return a single complete SDP answer (no trickle WS required)
  const answerPromise = new Promise((resolve, reject) => {
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      const desc = pc.localDescription();
      if (desc && desc.sdp) {
        resolved = true;
        clearTimeout(gatherTimeout);
        resolve(desc);
      }
    };

    const gatherTimeout = setTimeout(() => {
      const desc = pc.localDescription();
      if (desc && desc.sdp) {
        finish();
      } else {
        resolved = true;
        reject(new Error('ICE gathering timed out'));
      }
    }, 2500);

    pc.onGatheringStateChange((gState) => {
      if (gState === 'complete') {
        finish();
      }
    });

    pc.setRemoteDescription(offerSdp, 'offer');
    if (pc.gatheringState() === 'complete') {
      finish();
    }
  });

  const answer = await answerPromise;

  return {
    sessionId,
    type: answer.type || 'answer',
    sdp: answer.sdp,
    region: REGION_INFO,
  };
}

// ---------------------------------------------------------------------------
// Optional Local Bulk Saturation Fallback (/__down & /__up) for offline dev
// In production, faceit.html uses your zero-egress Cloudflare Worker (speed.jonnyhwang.com)!
// ---------------------------------------------------------------------------
const RANDOM_CHUNK = Buffer.alloc(262144);
for (let i = 0; i < RANDOM_CHUNK.length; i++) {
  RANDOM_CHUNK[i] = (Math.random() * 256) | 0;
}

// ---------------------------------------------------------------------------
// HTTP Server (CORS + /info + /ping + /signal + convenient local static preview)
// ---------------------------------------------------------------------------
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
  'Timing-Allow-Origin': '*',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function getClientIpInfo(req) {
  const forwarded = (req.headers['fly-client-ip'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim();
  const raw = forwarded || req.socket.remoteAddress || '';
  const isV6 = raw.includes(':') && !raw.startsWith('::ffff:');
  return { ipVersion: isV6 ? 'IPv6' : 'IPv4' };
}

const STATIC_FILES = {
  '/': { file: 'faceit.html', type: 'text/html; charset=utf-8' },
  '/faceit': { file: 'faceit.html', type: 'text/html; charset=utf-8' },
  '/faceit.html': { file: 'faceit.html', type: 'text/html; charset=utf-8' },
  '/bufferbloat': { file: 'bufferbloat.html', type: 'text/html; charset=utf-8' },
  '/bufferbloat.html': { file: 'bufferbloat.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
};

const server = http.createServer(async (req, res) => {
  const t0 = performance.now();
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  // Ultra-low-overhead HTTP RTT probe
  if (url.pathname === '/ping') {
    const procDur = (performance.now() - t0).toFixed(3);
    res.writeHead(200, {
      ...CORS_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Server-Timing': `cfRequestDuration;dur=${procDur}`,
    });
    res.end('ok');
    return;
  }

  // Node metadata & health check
  if (url.pathname === '/info' || url.pathname === '/health') {
    const { ipVersion } = getClientIpInfo(req);
    const procDur = (performance.now() - t0).toFixed(3);
    const payload = JSON.stringify({
      ok: true,
      service: 'faceit-udp-diag',
      region: REGION_INFO,
      udpMuxPort: udpMux ? UDP_MUX_PORT : null,
      tickRate: TICK_RATE_HZ,
      activeSessions: sessions.size,
      clientIpVersion: ipVersion,
      serverTime: Date.now(),
    });
    res.writeHead(200, {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Server-Timing': `cfRequestDuration;dur=${procDur}`,
    });
    res.end(payload);
    return;
  }

  // WebRTC SDP Offer -> Answer signaling
  if (url.pathname === '/signal' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      if (!body || typeof body.sdp !== 'string' || !body.sdp.includes('m=application')) {
        res.writeHead(400, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid WebRTC DataChannel SDP offer' }));
        return;
      }
      const answer = await handleWebRtcOffer(body.sdp);
      res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...answer }));
    } catch (err) {
      res.writeHead(500, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err?.message || 'Signaling error' }));
    }
    return;
  }

  // Optional local fallback for /__down & /__up (handy for offline/LAN testing)
  if (url.pathname === '/__down' && req.method === 'GET') {
    const reqBytes = parseInt(url.searchParams.get('bytes') || '0', 10);
    const bytes = Number.isFinite(reqBytes) ? Math.min(Math.max(reqBytes, 0), 25_000_000) : 0;
    if (bytes === 0) {
      res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(200, {
      ...CORS_HEADERS,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(bytes),
    });
    let remaining = bytes;
    const pump = () => {
      while (remaining > 0) {
        const sz = Math.min(RANDOM_CHUNK.length, remaining);
        const slice = sz === RANDOM_CHUNK.length ? RANDOM_CHUNK : RANDOM_CHUNK.subarray(0, sz);
        remaining -= sz;
        if (!res.write(slice)) {
          res.once('drain', pump);
          return;
        }
      }
      res.end();
    };
    pump();
    return;
  }

  if (url.pathname === '/__up' && req.method === 'POST') {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    return;
  }

  // Convenient local static preview for faceit.html
  const staticEntry = STATIC_FILES[url.pathname];
  if (staticEntry && req.method === 'GET') {
    const fullPath = path.join(ROOT_DIR, staticEntry.file);
    if (fs.existsSync(fullPath)) {
      res.writeHead(200, { 'Content-Type': staticEntry.type, 'Cache-Control': 'no-cache' });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }
  }

  res.writeHead(404, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'Not found' }));
});

server.listen(HTTP_PORT, '0.0.0.0', () => {
  console.log(`[HTTP] FACEIT 64-Tick UDP Diagnostics Server listening on http://localhost:${HTTP_PORT}`);
  console.log(`[INFO] Region: ${REGION_INFO.label} (${REGION_INFO.code})`);
});
