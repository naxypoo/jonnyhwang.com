import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nodeDataChannel from 'node-datachannel';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TEST_HTTP_PORT = 18787;
const TEST_UDP_PORT = 41887;
const MAGIC_FCIT = 0x46434954;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      PORT: String(TEST_HTTP_PORT),
      UDP_PORT: String(TEST_UDP_PORT),
      REGION_CITY: 'Chicago, IL',
      REGION_LABEL: 'Chicago (NA Central)',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  srv.stdout.on('data', (d) => { stdoutBuf += d.toString(); });
  srv.stderr.on('data', (d) => { stdoutBuf += d.toString(); });

  try {
    // Wait for HTTP listener
    for (let i = 0; i < 30; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${TEST_HTTP_PORT}/info`);
        if (res.ok) {
          const info = await res.json();
          console.log('[TEST] /info OK:', info.region.label, 'udpMuxPort:', info.udpMuxPort);
          break;
        }
      } catch {
        await sleep(100);
      }
    }

    nodeDataChannel.initLogger('Error', () => {});
    const pc = new nodeDataChannel.PeerConnection('test-client', {
      iceServers: [],
    });

    const offerReady = new Promise((resolve) => {
      pc.onGatheringStateChange((st) => {
        if (st === 'complete') resolve(pc.localDescription());
      });
    });

    const udpDc = pc.createDataChannel('udp-ticks', {
      unordered: true,
      maxRetransmits: 0,
    });
    const ctrlDc = pc.createDataChannel('control', {
      unordered: false,
    });

    if (pc.gatheringState() === 'complete') {
      // Already gathered synchronously
    }

    const udpOpened = new Promise((resolve) => udpDc.onOpen(resolve));
    const ctrlOpened = new Promise((resolve) => ctrlDc.onOpen(resolve));

    const echoedRtts = [];
    const echoedSeqs = [];
    const echoedSizes = [];

    udpDc.onMessage((msg) => {
      const rxMs = performance.now();
      const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
      if (buf.readUInt32BE(0) !== MAGIC_FCIT) return;
      echoedSizes.push(buf.byteLength);
      const clientSendMs = buf.readDoubleBE(8);
      const phaseSeq = buf.readUInt16BE(18);
      const serverRxMs = buf.readDoubleBE(28);
      const serverTxMs = buf.readDoubleBE(36);
      const serverHold = Math.max(0, serverTxMs - serverRxMs);
      echoedRtts.push(Math.max(0, rxMs - clientSendMs - serverHold));
      echoedSeqs.push(phaseSeq);
    });

    let phaseStatsReply = null;
    ctrlDc.onMessage((msg) => {
      const txt = typeof msg === 'string' ? msg : Buffer.from(msg).toString('utf8');
      const parsed = JSON.parse(txt);
      if (parsed.type === 'phase_stats') phaseStatsReply = parsed;
    });

    const offer = await offerReady;
    const sigRes = await fetch(`http://127.0.0.1:${TEST_HTTP_PORT}/signal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'offer', sdp: offer.sdp }),
    });
    const sigJson = await sigRes.json();
    if (!sigJson.ok) {
      throw new Error(`Signaling failed: ${sigJson.error}`);
    }

    pc.setRemoteDescription(sigJson.sdp, 'answer');
    await Promise.race([
      Promise.all([udpOpened, ctrlOpened]),
      sleep(4000).then(() => { throw new Error('DataChannel open timed out'); }),
    ]);
    console.log('[TEST] Both DataChannels opened over UDP!');

    // Send 40 packets at 64Hz (skipping seq 12, 13, 14 intentionally to test upload burst-loss accounting!)
    const skipped = new Set([12, 13, 14]);
    const totalPlanned = 40;
    for (let s = 0; s < totalPlanned; s++) {
      if (!skipped.has(s)) {
        const pkt = Buffer.alloc(64);
        pkt.writeUInt32BE(MAGIC_FCIT, 0);
        pkt.writeUInt32BE(s, 4);
        pkt.writeDoubleBE(performance.now(), 8);
        pkt.writeUInt8(1, 16); // phase 1
        pkt.writeUInt8(8, 17); // request 8 * 64 = 512B realistic CS2 downstream snapshot!
        pkt.writeUInt16BE(s, 18);
        udpDc.sendMessageBinary(pkt);
      }
      await sleep(15);
    }

    await sleep(150);
    ctrlDc.sendMessage(JSON.stringify({ type: 'get_phase_stats', phaseId: 1, clientSentCount: totalPlanned }));
    await sleep(120);

    console.log('[TEST] Echoed packets received:', echoedSeqs.length, 'of', totalPlanned - skipped.size, '| replyBytes:', echoedSizes[0]);
    if (echoedSizes[0] !== 512) {
      throw new Error(`Expected 512B asymmetric CS2 snapshot reply, got ${echoedSizes[0]}`);
    }
    console.log('[TEST] Sample RTT (ms):', echoedRtts.slice(0, 5).map((v) => v.toFixed(2)).join(', '));
    console.log('[TEST] Control phase_stats:', phaseStatsReply);

    if (echoedSeqs.length < 35) {
      throw new Error(`Too few echoed packets: ${echoedSeqs.length}`);
    }
    if (!phaseStatsReply || phaseStatsReply.rxCount !== 37 || phaseStatsReply.maxBurstLossUp !== 3) {
      throw new Error(`Unexpected phase_stats accounting: ${JSON.stringify(phaseStatsReply)}`);
    }

    ctrlDc.sendMessage(JSON.stringify({
      type: 'get_phase_stats',
      phaseId: 1,
      clientSentCount: 1_000_000_000_000,
    }));
    await sleep(50);
    const healthRes = await Promise.race([
      fetch(`http://127.0.0.1:${TEST_HTTP_PORT}/health`),
      sleep(1000).then(() => { throw new Error('Health check blocked by oversized phase statistics request'); }),
    ]);
    const health = await healthRes.json();
    if (!healthRes.ok || !health.ok || health.activeSessions !== 0) {
      throw new Error(`Oversized phase statistics request was not rejected: ${JSON.stringify(health)}`);
    }

    udpDc.close();
    ctrlDc.close();
    pc.close();
    console.log('[TEST] ALL WEBRTC 64-TICK UDP CHECKS PASSED!');
  } finally {
    srv.kill();
    nodeDataChannel.cleanup();
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('[TEST FAILED]', err);
  process.exit(1);
});
