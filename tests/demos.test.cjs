// Run with node --test tests/demos.test.cjs. No browser, network, or dependencies.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

// Load each page's actual inline script in a fresh context. Skip only browser startup.
function page(name, globals = {}) {
  const html = readFileSync(join(__dirname, '..', name + '.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const context = vm.createContext({
    window: { addEventListener() {} },
    TextEncoder, AbortController, setTimeout, clearTimeout, ...globals,
  });
  if (name === 'faceit') context.document = { addEventListener() {}, querySelectorAll: () => [] };
  const source = name === 'receipts' ? script.split('(function init()')[0] : script;
  vm.runInContext(source, context, { filename: name + '.html' });
  return context;
}

const samples = ms => Array(30).fill(ms);

test('Bufferbloat withholds the grade and export after a short burst then 429s', async () => {
  const result = await download([0]);
  assert.equal(result.dlBytes, 125000);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.grade, null);
  assert.equal(result.diagnosis.hasNumericCap, false);
  assert.equal(result.reportText, '');
  assert.ok(result.suitability.every(item => item.tier === 'ungraded'));
});

test('Bufferbloat accepts a recovered download with traffic in four intervals', async () => {
  const result = await download([2, 4, 6, 8]);
  assert.equal(result.grade.letter, 'A+');
  assert.equal(result.phases.download.valid, true);
});

// Mock one stream and ten seconds. Real fetch, timing probes and sharing are never used.
async function download(successSeconds) {
  let now = 0;
  const ctx = page('bufferbloat', {
    performance: { now: () => now },
    fetch: async () => {
      const second = now / 1000;
      now += 100;
      if (!successSeconds.includes(second)) return { status: 429, ok: false };
      return { ok: true, arrayBuffer: async () => ({ byteLength: 125000 }) };
    },
  });
  const state = vm.runInContext('config.streams = 1; state', ctx);
  ctx.sleep = async () => { now = Math.ceil(now / 1000) * 1000; };
  ctx.runProbeLoop = async () => {};
  await ctx.runDownloadSaturation(10000, new AbortController().signal, 0);
  assert.equal(state.dlRateLimited, true);
  Object.assign(state, {
    idleRtts: samples(20), dlRtts: samples(20), ulRtts: samples(20),
    ulConfirmedCount: 10, ulBytes: 12500000, ulMbps: 10,
  });
  let result;
  ctx.applyRunResultToUi = record => { result = record; };
  ctx.saveHistory = record => assert.equal(record.status, 'finished');
  ctx.finalizeTest(ctx.getModeMetadata('live'), 0);
  return result;
}

test('Bufferbloat distinguishes added gaming delay from baseline ping', () => {
  const ctx = page('bufferbloat');
  const input = {
    mode: 'live', idleRtts: samples(300), dlRtts: samples(301), ulRtts: samples(301),
    dlActiveWindows: 5, dlBytes: 10000000, ulBytes: 10000000, dlMbps: 8, ulMbps: 8, ulConfirmedCount: 10,
  };
  const result = ctx.evaluateRun(input);
  assert.equal(result.grade.letter, 'A+');
  assert.match(result.suitability[0].name, /added delay/i);
  for (const gap of [{ dlActiveWindows: 3 }, { ulConfirmedCount: 0 }, { idleRtts: [] }, { dlRtts: [] }, { ulRtts: [] }]) {
    assert.equal(ctx.evaluateRun({ ...input, ...gap }).grade, null);
  }
});

test('Bufferbloat upload ladder scales to 16 MB, caps on 413, and fits tail chunks', () => {
  const ctx = page('bufferbloat');
  const ladder = vm.runInContext('UPLOAD_CHUNK_LADDER', ctx);
  const startIdx = vm.runInContext('UPLOAD_START_IDX', ctx);
  assert.equal(ladder[startIdx], 1048576);
  assert.equal(ladder[ladder.length - 1], 16777216);

  let idx = startIdx;
  for (let i = 0; i < 6; i++) idx = ctx.selectNextUploadChunkIdx(idx, 200, true);
  assert.equal(idx, ladder.length - 1);

  // Slow link steps down cleanly
  assert.equal(ctx.selectNextUploadChunkIdx(startIdx, 2600, true), startIdx - 1);
  // HTTP 413 max cap prevents climbing past 8 MB
  assert.equal(ctx.selectNextUploadChunkIdx(5, 150, true, ladder, 5), 5);
  // Tail-fit avoids launching a 16 MB chunk when only 900 ms remain at 10 MB/s
  const tailIdx = ctx.fitUploadChunkToRemaining(6, 900, 10000, ladder, 6);
  assert.ok(ladder[tailIdx] <= 4194304);
});

test('Bufferbloat Auto keeps the latency host separate from the transfer host', async () => {
  const urls = [];
  const badge = { setAttribute() {} };
  const ctx = page('bufferbloat', {
    URL, document: { getElementById: () => badge },
    performance: { now: () => 100, getEntriesByName: () => [{ requestStart: 20, responseStart: 32 }] },
    fetch: async url => {
      urls.push(url);
      const host = new URL(url).host;
      return { ok: !host.match(/^speed[1-4]/), text: async () => host === 'jonnyhwang.com' ? 'colo=MIA\n' : 'ok' };
    },
  });
  ctx.window.location = new URL('https://jonnyhwang.com/bufferbloat');
  const signal = new AbortController().signal;
  assert.equal(await ctx.resolveBackend(signal, 0), 'https://speed.jonnyhwang.com');
  assert.match(badge.textContent, /Probe: jonnyhwang.com · MIA/);
  assert.equal(await ctx.measureSingleRtt(signal, 0), 12);
  assert.match(urls.at(-1), /^https:\/\/jonnyhwang\.com\/cdn-cgi\/trace\?r=/);
  assert(!urls.some(url => url.includes('speed.cloudflare.com')));
  ctx.setAdvisory = () => {};
  assert(ctx.triggerWorkerFailoverIfNeeded('https://speed.jonnyhwang.com', 'stalled', 0, signal));
  assert.equal(ctx.getStreamBaseUrl(0), 'https://speed.cloudflare.com');
  assert.equal(await ctx.measureSingleRtt(signal, 0), 12);
  assert.equal(new URL(urls.at(-1)).hostname, 'jonnyhwang.com');
  assert.equal(ctx.selectProbeMode('https://jonnyhwang.com:8443/load'), 'isolated-cf');
  vm.runInContext('detectedColo = ""', ctx);
  assert.equal(ctx.selectProbeMode('https://speed.jonnyhwang.com'), 'isolated-cf');
});

test('Bufferbloat checks the actual load backend before choosing a fallback probe', async () => {
  let sameOriginWorker = true;
  const ctx = page('bufferbloat', {
    URL, document: { getElementById: () => null },
    fetch: async url => {
      const { hostname, pathname } = new URL(url);
      const trace = pathname === '/cdn-cgi/trace';
      return {
        ok: trace || (hostname === 'jonnyhwang.com' && sameOriginWorker),
        text: async () => trace ? 'colo=MIA\n' : 'ok',
      };
    },
  });
  ctx.window.location = new URL('https://jonnyhwang.com/bufferbloat');
  const signal = new AbortController().signal;
  assert.equal(await ctx.resolveBackend(signal, 0), 'https://jonnyhwang.com');
  assert.match(ctx.probeLabel(), /1\.1\.1\.1 · elapsed/);
  sameOriginWorker = false;
  assert.equal(await ctx.resolveBackend(signal, 0), 'https://speed.cloudflare.com');
  assert.match(ctx.probeLabel(), /jonnyhwang.com · MIA/);
  vm.runInContext('config.backend = "custom"; config.customUrl = "https://test.example/path/"', ctx);
  assert.equal(await ctx.resolveBackend(signal, 0), 'https://test.example/path');
  assert.match(ctx.probeLabel(), /jonnyhwang.com · MIA/);
  vm.runInContext('config.probeTarget = "1111"', ctx);
  assert.equal(await ctx.resolveBackend(signal, 0), 'https://test.example/path');
  assert.match(ctx.probeLabel(), /1\.1\.1\.1 · elapsed/);
});

test('Bufferbloat rejects errors, delayed timing gaps and location changes without swapping probes', async () => {
  let response = { ok: true, text: async () => 'colo=MIA\r\n' };
  let calls = 0;
  const timing = { requestStart: 30, responseStart: 486 };
  const ctx = page('bufferbloat', {
    performance: { now: () => 3000, getEntriesByName: () => ++calls === 2 ? [timing] : [] },
    fetch: async () => response,
  });
  ctx.window.location = new URL('https://jonnyhwang.com/');
  const state = vm.runInContext('resolvedProbeMode = "same-origin-trace"; detectedColo = "MIA"; state', ctx);
  const measure = () => ctx.measureSingleRtt(new AbortController().signal, 0);
  assert.equal(await measure(), 456); // Keep real spikes even when the timing arrives one tick late.
  await assert.rejects(measure(), /first-byte/);
  response = { ok: true, text: async () => '<html>not a trace</html>' };
  await assert.rejects(measure(), /Invalid trace/);
  response = { ok: true, text: async () => 'colo=ATL\n' };
  await assert.rejects(measure(), /location changed/);
  assert.equal(state.probeChangedColo, true);
  const result = ctx.evaluateRun({
    mode: 'live', probeChangedColo: state.probeChangedColo, idleRtts: samples(12),
    dlRtts: samples(12), ulRtts: samples(12), dlActiveWindows: 5, dlBytes: 10000000,
    ulBytes: 10000000, dlMbps: 8, ulMbps: 8, ulConfirmedCount: 10,
  });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.grade, null);
  assert.equal(result.dlDelta, null);
  assert.equal(result.ulDelta, null);
  assert.match(result.peakSpike.summaryText, /changed data centers/);
  vm.runInContext('config.probeTarget = "cf-zero"; resolvedProbeMode = selectProbeMode(DEDICATED_WORKER_URL)', ctx);
  for (const status of [429, 503]) {
    response = { ok: false, status };
    await assert.rejects(measure(), /Probe failed/);
    assert.equal(vm.runInContext('resolvedProbeMode', ctx), 'cf-zero-probe');
  }
});

test('Bufferbloat keeps dedicated stream sharding independent of the selected probe', () => {
  const ctx = page('bufferbloat');
  vm.runInContext('resolvedBaseUrl = DEDICATED_WORKER_URL; resolvedWorkerShards = [];', ctx);
  assert.equal(ctx.getStreamBaseUrl(0), 'https://speed.jonnyhwang.com');
  assert.equal(ctx.getStreamBaseUrl(3), 'https://speed.jonnyhwang.com');

  vm.runInContext('resolvedWorkerShards = DEDICATED_WORKER_SHARDS.slice();', ctx);
  assert.equal(ctx.getStreamBaseUrl(0), 'https://speed1.jonnyhwang.com');
  assert.equal(ctx.getStreamBaseUrl(1), 'https://speed2.jonnyhwang.com');
  assert.equal(ctx.getStreamBaseUrl(2), 'https://speed3.jonnyhwang.com');
  assert.equal(ctx.getStreamBaseUrl(3), 'https://speed4.jonnyhwang.com');
});

function measurement(ctx) {
  const b = ctx.createEmptyPhaseBucket();
  Object.assign(b, { sentCount: 100, recvCount: 100, rtts: Array(100).fill(20) });
  const idle = ctx.summarizePhaseBucket(b, null);
  return {
    mode: 'live', profile: 'stability60', ts: 0, symptom: 'testing',
    idle, hasUdpLoss: true, actualTransport: 'udp-64tick', actualEndpoint: 'Test', hubName: 'Test', worstDelta: 0,
  };
}

test('FACEIT keeps round-trip loss but withholds direction when server stats are missing', () => {
  const ctx = page('faceit');
  const s = measurement(ctx);
  const b = ctx.createEmptyPhaseBucket();
  Object.assign(b, { sentCount: 100, recvCount: 98, rtts: Array(98).fill(20), directionUnknown: true });
  ctx.recomputePhaseLoss(b, 98);
  s.idle = ctx.summarizePhaseBucket(b, null);
  const diag = ctx.evaluateSinglePlayerDiagnosis(s);
  const grade = ctx.computeConnectionGrade(s, diag);
  assert.equal(diag.shortLabel, 'QUIET PACKET LOSS');
  const table = {};
  ctx.document.getElementById = () => table;
  ctx.renderPhaseTable(s.idle, null, null, true, true);
  assert.match(table.innerHTML, /Unmeasured/);
  for (const text of [ctx.buildShortSummary(s, diag, grade), ctx.buildSupportTicketReport(s, diag, grade),
    ctx.buildTimelineSummaryText(s)]) {
    assert.match(text, /2\.0%/);
    assert.match(text, /direction unavailable/i);
    assert.doesNotMatch(text, /[↑↓]\s*\d+\.\d+%/);
  }
  s.idle.directionUnknown = false;
  assert.equal(ctx.evaluateSinglePlayerDiagnosis(s).shortLabel, 'UPLOAD PACKET LOSS');
});

test('FACEIT names the phase with packet loss independently of the latency increase', () => {
  const ctx = page('faceit');
  const s = measurement(ctx);
  for (const [down, up, name] of [[2, 0, 'Downloading'], [0, 2, 'Uploading'], [2, 3, 'Downloading & Uploading']]) {
    const dlDelta = up ? 5 : 1;
    const ulDelta = up ? 1 : 5;
    const diag = ctx.evaluateSinglePlayerDiagnosis({
      ...s, profile: 'full', dlMbps: 40, ulMbps: 15, dlDelta, ulDelta, worstDelta: 5,
      dl: { ...s.idle, median: 20 + dlDelta, totalLossPct: down },
      ul: { ...s.idle, median: 20 + ulDelta, totalLossPct: up },
    });
    assert.equal(diag.shortLabel, 'LOADED PACKET LOSS (' + name.toUpperCase() + ')');
    assert.doesNotMatch(diag.explanations, /bufferbloat/i);
  }
});

test('FACEIT updates the ticket symptom while retaining the original measurements', () => {
  const ctx = page('faceit');
  ctx.original = Object.freeze(measurement(ctx));
  vm.runInContext('finishedRun = original', ctx);
  let ticket;
  ctx.renderVerdictAndTicket = s => {
    assert.equal(s.idle, ctx.original.idle);
    assert.ok(Object.isFrozen(s));
    const d = ctx.evaluateSinglePlayerDiagnosis(s);
    ticket = ctx.buildSupportTicketReport(s, d, ctx.computeConnectionGrade(s, d));
  };
  ctx.selectSymptom('highping');
  assert.match(ticket, /Reported Symptom: High Steady Ping/);
  assert.equal(ctx.original.symptom, 'testing');
});

const header = 'Product Name,Wholesale Price,Order Unit,Product Code,Manufacturers,Pre-order Deadline';

test('Catalog rejects ambiguous columns and preserves quoted commas, quotes and newlines', () => {
  const ctx = page('catalog');
  for (const text of [
    header + ',Wholesale Price\nBox,12,1,A,Maker,,2',
    header + '\nBox,12,1,A,Maker,,2020-01-01',
    header + '\nBox,12,1,A,Maker',
    header + '\nBox,12,1,A,Maker,"',
  ]) {
    assert.ok(ctx.parseCsv(text).error);
  }
  const csv = header + '\r\n"Box, ""Trial""\nSet",12,1,A,Maker,';
  assert.equal(ctx.parseCsv(csv).rows[0]['Product Name'], 'Box, "Trial"\nSet');
});

function catalog() {
  const ctx = page('catalog');
  ctx.document = { getElementById: () => null };
  for (const fn of ['renderControls', 'renderUnitBridge', 'renderKpis', 'renderWarnings', 'renderTableOnly']) {
    ctx[fn] = () => {};
  }
  return ctx;
}

for (const action of ['exportShopifyCsv', 'copyShopifyCsv']) {
  test('Catalog checks the local cutoff at ' + action, () => {
    const ctx = catalog();
    let now = new Date(2028, 1, 29, 23, 59, 59);
    ctx.Date = class extends Date {
      constructor(...args) { super(...(args.length ? args : [now.getTime()])); }
      static now() { return now.getTime(); }
    };
    const csv = header + '\nBox,12,1,DUE,Maker,2028-02-29\nDeck,7,1,KEEP,Maker,';
    assert.ok(ctx.loadCsvText(csv, 'synthetic.csv', true));
    const state = vm.runInContext('state', ctx);
    assert.equal(state.exportable.length, 2);
    let output;
    ctx.triggerDownload = (_, text) => { output = text; };
    ctx.copyTextToClipboard = text => { output = text; };
    now = new Date(2028, 2, 1);
    ctx[action]();
    assert.match(output, /KEEP/);
    assert.doesNotMatch(output, /DUE/);
    assert.equal(state.exportable.length, 1);
    ctx.toggleOpt('hideExpired');
    assert.equal(state.exportable.length, 1);
    ctx.toggleRowSelected('row-1', true);
    assert.equal(state.exportable.length, 2);
  });
}

test('Catalog sample retains draft safeguards on every eligible row', () => {
  const ctx = catalog();
  ctx.loadSampleData();
  const rows = vm.runInContext('state.exportable', ctx);
  assert.equal(rows.length, 16);
  for (const { shopify: row } of rows) {
    assert.equal(row.Status, 'draft');
    assert.equal(row['Published on online store'], 'FALSE');
    assert.equal(row['Inventory quantity'], '0');
    assert.equal(row['Continue selling when out of stock'], 'deny');
  }
});

test('Receipts counts each death once per filter even with stale totals or repeated flags', () => {
  const ctx = page('receipts');
  const json = JSON.stringify({ schema_version: 1, players: [{
    name: 'Test', flag_counts: { FAILED_COUNTER_STRAFE: 0, MID_AIR_SHOT: 1 },
    deaths: [{ round: 1, tick: 300, flags: ['FAILED_COUNTER_STRAFE', 'FAILED_COUNTER_STRAFE'], shots: [] }],
  }] });
  const result = ctx.parseAndValidateReceiptsJson(json);
  assert.ok(result.ok);
  const p = result.data.players[0];
  assert.equal(p.flag_counts.MID_AIR_SHOT, 0);
  assert.equal(p.flag_counts.FAILED_COUNTER_STRAFE, 1);
  const match = vm.runInContext("normalizeMatchData(RECEIPTS_DATA, 'p', true)", ctx);
  assert.equal(match.players.flatMap(player => player.deaths).length, 206);
  assert.equal(match.players.reduce((n, player) => n + ctx.flaggedDeathCount(player), 0), 41);
  for (const player of match.players) {
    for (const [flag, count] of Object.entries(player.flag_counts)) {
      assert.equal(count, player.deaths.filter(d => d.flags.includes(flag)).length);
    }
  }
});

test('Receipts v3 keeps the opening, flags only eligible deaths and explains the chart', () => {
  const ctx = page('receipts');
  const input = vm.runInContext('JSON.stringify(RECEIPTS_DATA)',ctx);
  const result = ctx.parseAndValidateReceiptsJson(input);
  assert.ok(result.ok, result.error);
  const rows = result.data.players.flatMap(p=>p.deaths);
  assert.equal(rows.filter(d=>d.shots.length>6).length,30);
  assert.equal(rows.filter(d=>['over','borderline','within'].includes(d.movement_check)).length,93);
  assert.equal(rows.filter(d=>d.movement_check==='over').length,28);
  assert.equal(rows.filter(d=>d.movement_check==='borderline').length,9);
  assert.equal(rows.filter(d=>d.equipment?.switch_status==='likely').length,2);
  assert.ok(rows.filter(d=>d.after_round_end).every(d=>!ctx.hasMechanicalFlag(d)));
  const r24 = rows.find(d=>d.round===24 && d.shots.length===10 && d.shots[0].speed_u===165);
  assert.equal(r24.movement_check,'over');
  vm.runInContext('activeData = RECEIPTS_DATA',ctx);
  const featured = rows.find(d=>d.round===9 && d.shots[0]?.speed_u===212);
  assert.equal(featured.adjacent_speed_u,205);
  assert.equal(featured.engage_dist_u,491);
  const graph = ctx.chart(featured);
  assert.match(graph,/27<small> u\/s/);
  assert.match(graph,/27&nbsp;dmg/);
  assert.match(graph,/Base 73 u\/s/);
  assert.match(graph,/Flag above 88 u\/s/);
  assert.equal((ctx.chart(r24).match(/class="column /g)||[]).length,3);
  assert.match(ctx.details(r24),/10 shots/);
});

test('Receipts v2 rejects conflicting evidence and keeps unknown velocity distinct from zero', () => {
  const ctx = page('receipts');
  const d = {round:1,tick:20,flags:[],movement_check:'unknown_motion',engage_dist_u:600,
    shots:[{weapon:'ak47',speed_u:null,threshold_u:73,posture:'STAND'}]};
  const parse = () => ctx.parseAndValidateReceiptsJson(JSON.stringify({schema_version:2,players:[{name:'Test',deaths:[d]}]}));
  assert.equal(parse().data.players[0].deaths[0].shots[0].speed_u,null);
  d.movement_check='over';
  assert.equal(parse().ok,false);
  d.flags.push('FAILED_COUNTER_STRAFE');
  d.shots[0].speed_u=80;
  assert.equal(parse().ok,false);
  d.shots[0].speed_u=95;
  assert.equal(parse().ok,true);
  d.after_round_end=true;
  assert.equal(parse().ok,false);
});

test('Receipts v3 validates the adjacent reading, including crossing and unavailable cases', () => {
  const ctx = page('receipts');
  const d = {round:10,tick:300,engage_dist_u:883,adjacent_speed_u:87,
    flags:[],movement_check:'borderline',shots:[{tick:286,ms_before:-219,
      weapon:'ak47',speed_u:115,threshold_u:73,posture:'STAND'}]};
  const parse = () => ctx.parseAndValidateReceiptsJson(JSON.stringify({schema_version:3,players:[{name:'Test',deaths:[d]}]}));
  assert.equal(parse().ok,true);
  vm.runInContext('activeData = RECEIPTS_DATA',ctx);
  assert.match(ctx.evidence(d),/Only one reading/);
  assert.match(ctx.verification(d),/87 u\/s/);
  assert.match(ctx.verification(d),/883 u/);
  assert.match(ctx.chart(d),/column borderline/);
  d.flags=['FAILED_COUNTER_STRAFE'];
  assert.equal(parse().ok,false);
  d.movement_check='over';
  assert.equal(parse().ok,false);
  d.adjacent_speed_u=89;
  assert.equal(parse().ok,true);
  d.engage_dist_u=350;
  assert.equal(parse().ok,false);
  d.engage_dist_u=351;
  d.adjacent_speed_u=null;
  assert.equal(parse().ok,false);
  d.flags=[];
  d.movement_check='unverified_motion';
  assert.equal(parse().ok,true);
  d.adjacent_speed_u='89';
  assert.equal(parse().ok,false);
});

test('Featured Anubis links pair a confirmed movement flag with a borderline opening and an exempt switch', () => {
  const ctx = page('receipts');
  const match = vm.runInContext("activeData = normalizeMatchData(RECEIPTS_DATA, 'p', true)", ctx);
  const items = ctx.featuredReceipts(match);
  assert.deepEqual(Array.from(items, item => [item.hash, item.death.round, item.mode]), [
    ['#r09', 9, 'flags'], ['#borderline', 5, 'borderline'], ['#quick-switch', 27, 'all']
  ]);
  const [moving, borderline, quick] = items.map(item => item.death);
  assert.equal(moving.place, borderline.place);
  assert.deepEqual(Array.from([moving, borderline], d => [
    d.shots[0].weapon, d.shots[0].speed_u, d.adjacent_speed_u, d.movement_check,
    d.flags.includes('FAILED_COUNTER_STRAFE')
  ]), [['ak47', 212, 205, 'over', true], ['ak47', 90, 65, 'borderline', false]]);
  assert.match(ctx.evidence(borderline), /Opening speed was 90 u\/s.*adjacent tick measured 65 u\/s.*Only one reading exceeded 88 u\/s/);
  assert.equal(ctx.switchSequence(moving), '');
  assert.equal(ctx.hasMechanicalFlag(quick), false);
  assert.match(ctx.evidence(quick), /No knife flag/);
  assert.match(ctx.switchSequence(quick), /203 ms.*AWP fired.*141 ms.*Knife equipped.*0 ms.*Death/);
  assert.equal(ctx.switchSequence({...quick, equipment:{...quick.equipment, equipped_ms:250}}), '');
  assert.equal(ctx.switchSequence({...quick, shots:[{...quick.shots[0], ms_before:-1001}]}), '');
});

test('Only a checked opening uses verdict colors, even when a later shot crosses the line', () => {
  const ctx = page('receipts');
  const match = vm.runInContext("activeData = normalizeMatchData(RECEIPTS_DATA, 'p', true)", ctx);
  for (const d of match.players.flatMap(player => player.deaths)) {
    const bars = Array.from(ctx.chart(d).matchAll(/class="column (\w+)"/g), m => m[1]);
    assert.equal(bars.length, Math.min(3, d.shots.length));
    bars.forEach((tone, i) => assert.equal(tone, i === 0 && ['within', 'over', 'borderline'].includes(d.movement_check) ? d.movement_check : 'neutral'));
    if (d.movement_check === 'borderline') {
      const evidence = ctx.evidence(d);
      assert.ok(evidence.includes(d.shots[0].speed_u + ' u/s'));
      assert.ok(evidence.includes(d.adjacent_speed_u + ' u/s'));
      assert.match(evidence, /No movement flag/);
    }
  }
});

test('Receipts chart marks the adjacent tick on eligible v3 openings and omits it for v2/context charts', () => {
  const ctx = page('receipts');
  const match = vm.runInContext("activeData = normalizeMatchData(RECEIPTS_DATA, 'p', true)", ctx);
  const items = ctx.featuredReceipts(match);
  const borderline = items.find(ex => ex.hash === '#borderline').death;
  const borderlineChart = ctx.chart(borderline);
  assert.match(borderlineChart, /class="adj-marker"/);
  assert.doesNotMatch(borderlineChart, /class="adj-stem"/);
  assert.match(borderlineChart, /Flag above 88 u\/s \(both\)/);
  assert.match(borderlineChart, /Prev tick 65 u\/s/);
  assert.match(borderlineChart, /previous tick 65 u\/s/);

  const risingAdj = match.players.flatMap(p => p.deaths).find(d => d.round === 29 && d.shots[0]?.speed_u === 73 && d.adjacent_speed_u === 85);
  assert.ok(risingAdj);
  const risingChart = ctx.chart(risingAdj);
  assert.match(risingChart, /class="adj-stem"/);
  assert.match(risingChart, /class="adj-marker"/);
  assert.match(risingChart, /Prev tick 85 u\/s/);
  assert.match(risingChart, /bottom:calc\([^)]+\+ 7px\)/);

  const closeFight = match.players.flatMap(p => p.deaths).find(d => d.movement_check === 'close' && d.shots.length > 0);
  assert.doesNotMatch(ctx.chart(closeFight), /adj-marker|Prev tick/);

  vm.runInContext('activeData = { schema_version: 2 }', ctx);
  const v2Chart = ctx.chart({ ...borderline, adjacent_speed_u: null });
  assert.match(v2Chart, /Flag above 88 u\/s<\/span>/);
  assert.doesNotMatch(v2Chart, /\(both\)|adj-marker|Prev tick/);
});

test('Receipts eyebrow tone, list heading scope, live status, and mobile focus fallback stay truthful', () => {
  const ctx = page('receipts');
  const match = vm.runInContext("activeData = normalizeMatchData(RECEIPTS_DATA, 'p', true)", ctx);
  const items = ctx.featuredReceipts(match);
  const [moving, borderline, quick] = items.map(item => item.death);
  const within = match.players.flatMap(p => p.deaths).find(d => d.movement_check === 'within' && !ctx.hasMechanicalFlag(d));
  const neutral = match.players.flatMap(p => p.deaths).find(d => d.movement_check === 'close' && !ctx.hasMechanicalFlag(d));

  assert.equal(ctx.receiptTone(moving), 'over');
  assert.equal(ctx.receiptTone(borderline), 'borderline');
  assert.equal(ctx.receiptTone(quick), 'clear');
  assert.equal(ctx.receiptTone(within), 'clear');
  assert.equal(ctx.receiptTone(neutral), 'neutral');

  vm.runInContext("viewMode = 'flags'", ctx);
  assert.equal(ctx.listHeading(4), 'Flagged · 4');
  vm.runInContext("viewMode = 'borderline'", ctx);
  assert.equal(ctx.listHeading(2), 'Borderline · 2');
  vm.runInContext("viewMode = 'all'", ctx);
  assert.equal(ctx.listHeading(18), 'All deaths · 18');

  const status = ctx.receiptStatusText(items[0].player, moving);
  assert.doesNotMatch(status, /<[^>]+>/);
  assert.match(status, /R09.*Moving too fast on shot one\./);

  const focused = [];
  const sidebarBtn = { getClientRects: () => [{}], focus: () => focused.push('sidebar') };
  const hiddenSidebarBtn = { getClientRects: () => [], focus: () => focused.push('hidden-sidebar') };
  const mobilePicker = { getClientRects: () => [{}], focus: () => focused.push('mobile-picker') };

  ctx.document = {
    querySelector: () => sidebarBtn,
    getElementById: id => id === 'mobile-picker' ? mobilePicker : null,
  };
  ctx.focusSelectedPlayer('p04');
  ctx.document.querySelector = () => hiddenSidebarBtn;
  ctx.focusSelectedPlayer('p04');
  assert.deepEqual(focused, ['sidebar', 'mobile-picker']);

  const html = readFileSync(join(__dirname, '..', 'receipts.html'), 'utf8');
  assert.match(html, /<section id="receipt" aria-label="Selected death receipt"><\/section>/);
  assert.match(html, /<div id="receipt-status" class="sr-only" role="status" aria-live="polite" aria-atomic="true"><\/div>/);
  assert.equal((html.match(/:root\s*\{/g) || []).length, 1);
  assert.doesNotMatch(html, /--m-(move|slight|util|xfire|air)-/);
  assert.match(html, /\.tool-btn\.copied\s*\{/);
  assert.match(html, /\.tool-btn\.copy-error\s*\{/);
  assert.match(html, /href="https:\/\/receipts\.jonnyhwang\.com"[^>]*rel="noopener noreferrer"[^>]*class="nav-link nav-link-primary"/);
  assert.match(html, /#compare-table th:first-child,\s*#compare-table td:first-child\s*\{[^}]*position:\s*sticky/);
});
