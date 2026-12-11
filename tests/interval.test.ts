import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { LotView } from '../grading/lots.js';
import { gradeInterval, gradeMeasurement, sealDigest } from '../grading/policy.js';
import { Intake, type UploadResult } from '../receiving/intake.js';
import { createTapeServer } from '../service/http.js';
import { packManifest, readManifest } from '../station/manifest.js';
import { verifyTape } from '../station/verify.js';
import { decodeSegment, encodeFrame } from '../wire/framing.js';
import type { IntervalRecord } from '../wire/record.js';
import { makeIntervalLot, makeLot, scan, tape } from './fixtures.js';
import { call, close, listen, upload } from './http-client.js';

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'orchard-interval-'));
  const server = createTapeServer(await Intake.open(dir), error => t.diagnostic(String(error)));
  const port = await listen(server);
  t.after(async () => {
    await close(server);
    await rm(dir, { recursive: true, force: true });
  });
  return port;
}

const interval = (seq: number, massMinMg: number, massMaxMg: number,
  sugarMinMilli: number, sugarMaxMilli: number, color: number): IntervalRecord => ({
  station: 'LINE-04', lot: 'INTERVAL-01', kind: 'interval', seq,
  massMinMg, massMaxMg, sugarMinMilli, sugarMaxMilli, color,
});

test('区间帧逐字节往返，端点计入且非法上下界可定位', () => {
  const record = interval(1, 90_000, 92_000, 12_000, 12_400, 3);
  const encoded = encodeFrame(record, 3);
  assert.deepEqual(decodeSegment(encoded.subarray(0, -1)), { version: 3, record });
  assert.equal(encoded.readUInt8(2), 4);
  assert.equal(encoded.readUInt8(1), 3);
  assert.throws(() => encodeFrame({ ...record, massMinMg: 92_001 }, 3), { code: 'interval-range' });
  assert.throws(() => encodeFrame({ ...record, sugarMinMilli: 12_401 }, 3), { code: 'interval-range' });
  assert.throws(() => encodeFrame({ ...record, massMinMg: 0 }, 3), { code: 'sample-range' });
  assert.throws(() => encodeFrame(record, 1), { code: 'precision-loss' });
  assert.throws(() => encodeFrame(record, 2), { code: 'precision-loss' });
  assert.throws(() => encodeFrame({ ...record, massMaxMg: 2_000_001 }, 3), { code: 'sample-range' });
  const equal = { ...record, massMinMg: 90_000, massMaxMg: 90_000,
    sugarMinMilli: 12_000, sugarMaxMilli: 12_000 };
  assert.equal(decodeSegment(encodeFrame(equal, 3).subarray(0, -1)).record.kind, 'interval');
});

test('区间只在整段可能值同档时计档，跨档单列待定', () => {
  const open = makeIntervalLot().open;
  assert.equal(gradeInterval('fresh', interval(1, 90_000, 92_000, 12_000, 12_400, 3)), 'fresh-premium');
  assert.equal(gradeInterval('fresh', interval(1, 89_000, 92_000, 12_000, 12_400, 3)), 'pending');
  assert.equal(gradeInterval('fresh', interval(1, 60_000, 70_000, 9_500, 10_500, 2)), 'pending');
  assert.equal(gradeInterval('fresh', interval(1, 65_000, 70_000, 10_000, 10_500, 2)), 'fresh-standard');
  assert.equal(gradeInterval('processing', interval(1, 80_000, 100_000, 9_000, 11_000, 2)), 'processing');
  assert.equal(gradeInterval('fresh', interval(1, 40_000, 50_000, 7_000, 7_999, 1)), 'reject');
  assert.equal(gradeInterval('fresh', interval(1, 40_000, 44_999, 8_000, 9_000, 2)), 'reject');
  assert.equal(gradeInterval('fresh', interval(1, 45_000, 50_000, 8_000, 9_000, 2)), 'processing');
  assert.equal(gradeMeasurement('fresh', interval(1, 90_000, 90_000, 12_000, 12_000, 3)),
    'fresh-premium');
  assert.ok(open);
});

test('区间封签覆盖原区间与确切点值，纯点值摘要与旧版一致', () => {
  const { open, measurements, seal } = makeIntervalLot();
  const lines = [
    'orchard-tape/1',
    'LINE-04/INTERVAL-01',
    'fresh:3',
    '1:90000:92000:12000:12400:3',
    '2:60000:70000:9500:10500:2',
    '3:40000:50000:7000:8000:1',
    '',
  ].join('\n');
  assert.equal(sealDigest(open, measurements),
    createHash('sha256').update(lines, 'ascii').digest('hex'));
  assert.equal(seal.digest, sealDigest(open, measurements));
  const points = makeLot();
  assert.equal(sealDigest(points.open, points.samples), points.seal.digest);
  assert.notEqual(sealDigest(open, measurements), sealDigest(open,
    measurements.map((record, index) => ({ ...record, massMinMg: record.massMinMg + index }))));
});

test('新区间批次可核验、出带并离线复核，跨档计入待定', () => {
  const { open, seal, records } = makeIntervalLot();
  const lotsTape = tape(records, 3);
  const outcomes = scan(lotsTape);
  assert.equal(outcomes.length, 5);
  assert.ok(outcomes.every(frame => frame.status === 'valid' && frame.version === 3));
  assert.deepEqual(verifyTape(lotsTape).lot.grades,
    { 'fresh-premium': 1, 'fresh-standard': 0, processing: 0, reject: 0, pending: 2 });
  assert.equal(verifyTape(lotsTape).lot.digest, seal.digest);
  assert.equal(open.expected, 3);
});

test('旧线请求区间批次的点值缺失可查，区间代表值不能放行', async t => {
  const port = await setup(t);
  const { open, records } = makeIntervalLot();
  const base = `/lots/${open.station}/${open.lot}`;
  const uploaded = await upload(port, tape(records, 3));
  assert.equal(uploaded.status, 201);
  const view = (await call(port, base)).json<LotView>();
  assert.equal(view.status, 'verified');
  assert.equal(view.grades?.pending, 2);
  for (const version of [1, 2]) {
    const legacy = await call(port, `${base}/tape?version=${version}`);
    assert.equal(legacy.status, 422);
    assert.deepEqual(legacy.json(), {
      error: 'points-unavailable', details: { sequences: [1, 2, 3], version },
    });
  }
  const v3 = await call(port, `${base}/tape?version=3`);
  assert.equal(v3.status, 200);
  assert.equal(v3.headers['x-tape-version'], '3');
  assert.equal(v3.headers.etag, `"${createHash('sha256').update(v3.body).digest('hex')}"`);
  assert.deepEqual(v3.body, tape(records, 3));
  assert.equal((await call(port, `${base}/tape?version=4`)).status, 400);
});

test('站点清单可打包区间批，旧版拒绝且新版离线核验一致', () => {
  const manifest = readManifest(Buffer.from(JSON.stringify({
    station: 'LINE-04', lot: 'MIX-01', plan: 'fresh',
    samples: [
      { massMg: 90_000, sugarMilli: 12_000, color: 3 },
      { massMinMg: 60_000, massMaxMg: 70_000, sugarMinMilli: 9_500,
        sugarMaxMilli: 10_500, color: 2 },
    ],
  })));
  assert.equal(manifest.measurements[1]?.kind, 'interval');
  assert.throws(() => packManifest(manifest, 1), { field: 'samples[1]' });
  assert.throws(() => packManifest(manifest, 2), { field: 'samples[1]' });
  const packed = packManifest(manifest, 3);
  const verified = verifyTape(packed.tape);
  assert.equal(verified.version, 3);
  assert.equal(verified.frameCount, 4);
  assert.equal(verified.lot.digest, packed.seal.digest);
  assert.equal(verified.lot.grades?.pending, 1);
  for (const bad of [
    { massMinMg: 70_000, massMaxMg: 60_000, sugarMinMilli: 9_500, sugarMaxMilli: 10_500, color: 2 },
    { massMinMg: 60_000, massMaxMg: 70_000, sugarMinMilli: 10_500, sugarMaxMilli: 9_500, color: 2 },
    { massMg: 90_000, massMinMg: 60_000, massMaxMg: 70_000, sugarMinMilli: 9_500,
      sugarMaxMilli: 10_500, color: 2 },
  ]) {
    assert.throws(() => readManifest(Buffer.from(JSON.stringify({
      station: 'LINE-04', lot: 'MIX-01', plan: 'fresh', samples: [bad],
    }))), { field: 'samples[0]' });
  }
});

test('点值旧交付先成立，相容区间共存，任一维度排除即争议', async t => {
  const port = await setup(t);
  const lot = makeLot('DUAL', 'LINE-08');
  const base = `/lots/${lot.open.station}/DUAL`;
  const pointTape = tape(lot.records, 2);
  assert.equal((await upload(port, pointTape)).status, 201);
  const pointExport = await call(port, `${base}/tape?version=2`);
  assert.equal(pointExport.status, 200);

  const within = [
    interval(1, 89_000, 91_000, 11_500, 12_500, 3),
    interval(2, 64_000, 66_000, 9_500, 10_500, 2),
    interval(3, 43_000, 45_000, 7_500, 8_500, 3),
  ].map(record => ({ ...record, station: lot.open.station, lot: lot.open.lot }));
  // 同槽位随后收到的第二条区间只要仍含原点值、与已有区间相交且同色级，
  // 就只是对同一颗果子的重复测量，不构成争议。
  const secondIntervals = within.map(record => ({ ...record, massMinMg: record.massMinMg + 1,
    massMaxMg: record.massMaxMg - 1 }));
  const intervalSeal = { ...lot.seal, digest: sealDigest(lot.open, within) };
  const later = await upload(port, tape([...within, intervalSeal], 3));
  assert.equal(later.status, 201);
  assert.deepEqual(later.json<UploadResult>().receipt.counts,
    { recorded: 4, duplicate: 0, conflict: 0, invalid: 0 });
  const view = (await call(port, base)).json<LotView>();
  assert.equal(view.status, 'verified');
  assert.equal(view.digest, intervalSeal.digest);
  assert.equal(view.grades?.pending, 3);
  for (const version of [1, 2]) {
    const legacy = await call(port, `${base}/tape?version=${version}`);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers['x-seal-digest'], lot.seal.digest);
  }
  assert.equal((await call(port, `${base}/tape?version=3`)).status, 200);

  const secondBatch = await upload(port, tape(secondIntervals, 3));
  assert.equal(secondBatch.json<UploadResult>().receipt.counts.conflict, 0);
  assert.equal((await call(port, base)).json<LotView>().status, 'verified');

  const excluding = { ...within[1]!, massMinMg: 70_000, massMaxMg: 71_000, seq: 2 };
  const disputed = await upload(port, tape([excluding], 3));
  assert.equal(disputed.json<UploadResult>().receipt.counts.conflict, 1);
  assert.deepEqual((await call(port, base)).json<LotView>().conflicts, [2]);
  assert.equal((await call(port, `${base}/tape?version=1`)).status, 409);
  assert.equal((await call(port, `${base}/tape?version=3`)).status, 409);
  const colorClash = { ...within[0]!, color: 2 };
  const clashReceipt = await upload(port, tape([colorClash], 3));
  assert.equal(clashReceipt.json<UploadResult>().receipt.counts.conflict, 1);
  assert.deepEqual((await call(port, base)).json<LotView>().conflicts, [1, 2]);
});

test('无原点值的新批仍可向新设备出带，并保留坏帧原始字节', async t => {
  const port = await setup(t);
  const dir = await mkdtemp(join(tmpdir(), 'orchard-badframe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const intake = await Intake.open(dir);
  const { open, records, seal } = makeIntervalLot('NO-POINT', 'LINE-07');
  const bad = Buffer.from([255, 33, 0]);
  const first = encodeFrame(open, 3);
  const receipt = await intake.submit(Buffer.concat([first, bad, tape(records.slice(1), 3)]));
  assert.equal(receipt.receipt.counts.invalid, 1);
  const frame = receipt.receipt.frames[1];
  assert.deepEqual(frame, { start: first.length, end: first.length + bad.length,
    status: 'invalid', code: 'escape' });
  assert.deepEqual(await intake.evidence(receipt.receipt.id, first.length, first.length + bad.length), bad);
  const exported = await intake.outbound(open, 3);
  assert.equal(exported.sealDigest, seal.digest);
  assert.deepEqual(verifyTape(exported.tape).lot.digest, seal.digest);
  await assert.rejects(intake.outbound(open, 2), { code: 'points-unavailable' });
  assert.equal(scan(Buffer.concat([first, bad, tape(records.slice(1), 3)])).length, 6);
  assert.ok(port);
});

test('旧点值封签原样可验，两个后续区间都含该点时取货沿用旧记录', async t => {
  const port = await setup(t);
  const lot = makeLot('OLD-SEAL', 'LINE-10');
  const base = `/lots/${lot.open.station}/OLD-SEAL`;
  const original = tape(lot.records, 2);
  assert.equal((await upload(port, original)).status, 201);
  const originalExport = await call(port, `${base}/tape?version=2`);
  assert.deepEqual(originalExport.body, original);
  assert.equal(originalExport.headers['x-seal-digest'], lot.seal.digest);

  // 同槽位随后收到两个区间，均包含原点和同色级；没有新的封签。
  const pairs = [
    [interval(1, 89_000, 91_000, 11_800, 12_300, 3), interval(1, 89_500, 90_500, 11_900, 12_100, 3)],
    [interval(2, 64_000, 66_000, 9_800, 10_200, 2), interval(2, 64_500, 65_500, 9_900, 10_100, 2)],
    [interval(3, 43_000, 45_000, 7_800, 8_200, 3), interval(3, 43_500, 44_500, 7_900, 8_100, 3)],
  ].flat().map(record => ({ ...record, station: lot.open.station, lot: lot.open.lot }));
  const received = await upload(port, tape(pairs, 3));
  assert.equal(received.status, 201);
  assert.equal(received.json<UploadResult>().receipt.counts.conflict, 0);
  const view = (await call(port, base)).json<LotView>();
  assert.equal(view.status, 'verified');
  assert.equal(view.digest, lot.seal.digest);
  const replay = await call(port, `${base}/tape?version=1`);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers['x-seal-digest'], lot.seal.digest);
  assert.deepEqual(replay.body, tape(lot.records, 1));
  const current = await call(port, `${base}/tape?version=3`);
  assert.equal(current.status, 200);
  assert.equal(current.headers['x-seal-digest'], lot.seal.digest);
  assert.equal(verifyTape(current.body).lot.digest, lot.seal.digest);

  // 第二个区间只要有一个维度排除原点值，整批转为争议且不再出带。
  const excludingSecond = { ...pairs[3]!, massMaxMg: 64_999 };
  const clash = await upload(port, tape([excludingSecond], 3));
  assert.equal(clash.json<UploadResult>().receipt.counts.conflict, 1);
  const disputed = (await call(port, base)).json<LotView>();
  assert.equal(disputed.status, 'conflict');
  assert.deepEqual(disputed.conflicts, [2]);
  for (const version of [1, 2, 3]) {
    assert.equal((await call(port, `${base}/tape?version=${version}`)).status, 409);
  }
  // 争议后即使再收到相容证据，批次也不会自动回到可放行状态。
  const compliant = await upload(port, tape([pairs[2]!, pairs[1]!], 3));
  assert.equal(compliant.status, 201);
  assert.equal((await call(port, base)).json<LotView>().status, 'conflict');
});

test('同槽位两份不同点值在任何版本都判争议，旧封签不可换', async t => {
  const port = await setup(t);
  const lot = makeLot('TWO-POINTS', 'LINE-12');
  const base = `/lots/${lot.open.station}/TWO-POINTS`;
  assert.equal((await upload(port, tape(lot.records, 2))).status, 201);
  const altered = { ...lot.samples[1]!, sugarMilli: 10_500 };
  const receipt = await upload(port, tape([altered], 2));
  assert.deepEqual(receipt.json<UploadResult>().receipt.counts,
    { recorded: 0, duplicate: 0, conflict: 1, invalid: 0 });
  const view = (await call(port, base)).json<LotView>();
  assert.equal(view.status, 'conflict');
  assert.deepEqual(view.conflicts, [2]);
  assert.equal(view.digest, null);
  assert.equal((await call(port, `${base}/tape?version=2`)).status, 409);
});

test('精确点值投影按旧线请求版本核对，无法精确表达的点值单独列出', async t => {
  const port = await setup(t);
  const lot = makeLot('BOTH', 'LINE-11', true);
  const base = `/lots/${lot.open.station}/BOTH`;
  assert.equal((await upload(port, tape(lot.records, 2))).status, 201);
  const lossy = await call(port, `${base}/tape?version=1`);
  assert.equal(lossy.status, 422);
  assert.deepEqual(lossy.json(), { error: 'precision-loss', details: { sequences: [1], version: 1 } });
  assert.equal((await call(port, `${base}/tape?version=2`)).status, 200);
  // 新区间交付可以覆盖同一批，但旧线仍只取经过点值封签证实的确切点值。
  const covering = lot.samples.map(sample => interval(sample.seq, sample.massMg, sample.massMg + 100,
    sample.sugarMilli, sample.sugarMilli + 50, sample.color))
    .map(record => ({ ...record, station: lot.open.station, lot: lot.open.lot }));
  const coverTape = tape(covering, 3);
  assert.equal((await upload(port, coverTape)).status, 201);
  assert.equal((await call(port, `${base}/tape?version=2`)).status, 200);
  assert.equal((await call(port, `${base}/tape?version=1`)).status, 422);
  assert.equal((await call(port, `${base}/tape?version=3`)).status, 200);
});
