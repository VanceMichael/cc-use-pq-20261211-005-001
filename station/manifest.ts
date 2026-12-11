import { sealDigest } from '../grading/policy.js';
import { encodeFrame } from '../wire/framing.js';
import {
  assertRecord,
  isIdentifier,
  isRepresentable,
  MAX_SAMPLES,
  type IntervalRecord,
  type MeasurementRecord,
  type OpenRecord,
  type SampleRecord,
  type SealRecord,
  type Version,
} from '../wire/record.js';

export const MAX_MANIFEST_BYTES = 384 * 1024;

export class ManifestError extends Error {
  constructor(readonly field: string, message: string) {
    super(`${field}：${message}`);
  }
}

function object(value: unknown, field: string, fields: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ManifestError(field, '须为对象');
  }
  const data = value as Record<string, unknown>;
  const unexpected = Object.keys(data).find(key => !fields.includes(key));
  if (unexpected !== undefined) {
    throw new ManifestError(field, '存在未定义字段');
  }
  return data;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isIdentifier(value)) {
    throw new ManifestError(field, '站点或批次编号格式无效');
  }
  return value;
}

function number(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new ManifestError(field, '须为整数');
  }
  return value;
}

const POINT_FIELDS = ['massMg', 'sugarMilli', 'color'] as const;
const INTERVAL_FIELDS = ['massMinMg', 'massMaxMg', 'sugarMinMilli', 'sugarMaxMilli', 'color'] as const;

function intervalNumber(interval: Record<string, unknown>, name: string, field: string): number {
  return number(interval[name], `${field}.${name}`);
}

export type Manifest = {
  open: OpenRecord;
  measurements: MeasurementRecord[];
};

function measurement(
  entry: unknown,
  field: string,
  station: string,
  lot: string,
  seq: number,
): MeasurementRecord {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new ManifestError(field, '须为对象');
  }
  const data = entry as Record<string, unknown>;
  const keys = Object.keys(data);
  const isPoint = keys.some(key => key === 'massMg' || key === 'sugarMilli');
  const isInterval = keys.some(key => key === 'massMinMg' || key === 'massMaxMg' ||
    key === 'sugarMinMilli' || key === 'sugarMaxMilli');
  if (!isPoint && !isInterval) {
    throw new ManifestError(field, '须为点值或区间测量');
  }
  if (isPoint && !isInterval) {
    const point = object(entry, field, POINT_FIELDS);
    const record: SampleRecord = {
      station,
      lot,
      kind: 'sample',
      seq,
      massMg: number(point.massMg, `${field}.massMg`),
      sugarMilli: number(point.sugarMilli, `${field}.sugarMilli`),
      color: number(point.color, `${field}.color`),
    };
    try {
      assertRecord(record);
    } catch {
      throw new ManifestError(field, '重量、糖度或色级超出协议范围');
    }
    return record;
  }
  if (isPoint) {
    throw new ManifestError(field, '不能同时给出点值和区间字段');
  }
  const interval = object(entry, field, INTERVAL_FIELDS);
  const record: IntervalRecord = {
    station,
    lot,
    kind: 'interval',
    seq,
    massMinMg: intervalNumber(interval, 'massMinMg', field),
    massMaxMg: intervalNumber(interval, 'massMaxMg', field),
    sugarMinMilli: intervalNumber(interval, 'sugarMinMilli', field),
    sugarMaxMilli: intervalNumber(interval, 'sugarMaxMilli', field),
    color: intervalNumber(interval, 'color', field),
  };
  try {
    assertRecord(record);
  } catch {
    throw new ManifestError(field, '重量、糖度、色级或上下界超出协议范围');
  }
  return record;
}

export function readManifest(bytes: Buffer): Manifest {
  if (bytes.length === 0 || bytes.length > MAX_MANIFEST_BYTES) {
    throw new ManifestError('manifest', '清单大小超出允许范围');
  }
  let value: unknown;
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    value = JSON.parse(source) as unknown;
  } catch {
    throw new ManifestError('manifest', '须为有效的 UTF-8 JSON');
  }
  const data = object(value, 'manifest', ['station', 'lot', 'plan', 'samples']);
  const station = identifier(data.station, 'station');
  const lot = identifier(data.lot, 'lot');
  if (data.plan !== 'fresh' && data.plan !== 'processing') {
    throw new ManifestError('plan', '须为 fresh 或 processing');
  }
  if (!Array.isArray(data.samples) || data.samples.length === 0 || data.samples.length > MAX_SAMPLES) {
    throw new ManifestError('samples', '记录数量无效');
  }
  const open: OpenRecord = {
    station,
    lot,
    kind: 'open',
    seq: 0,
    plan: data.plan,
    expected: data.samples.length,
  };
  const measurements = data.samples.map((entry: unknown, index): MeasurementRecord => {
    return measurement(entry, `samples[${index}]`, station, lot, index + 1);
  });
  return { open, measurements };
}

export function packManifest(manifest: Manifest, version: Version): { tape: Buffer; seal: SealRecord } {
  const { open, measurements } = manifest;
  const impossible = measurements.find(measurement => !isRepresentable(measurement, version));
  if (impossible) {
    throw new ManifestError(`samples[${impossible.seq - 1}]`,
      version === 3 ? '协议无法保留该记录' : '旧版无法保留该记录的精度');
  }
  const seal: SealRecord = {
    station: open.station,
    lot: open.lot,
    kind: 'seal',
    seq: open.expected + 1,
    count: open.expected,
    digest: sealDigest(open, measurements),
  };
  const frames = [open as MeasurementRecord | OpenRecord, ...measurements, seal]
    .map(record => encodeFrame(record, version));
  return { tape: Buffer.concat(frames), seal };
}
