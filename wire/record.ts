export const MAX_SAMPLES = 2048;
export const MAX_ID_BYTES = 24;
export const MAX_MASS = 2_000_000;
export const MAX_SUGAR = 40_000;
export const MAX_COLOR = 4;

export type Version = 1 | 2 | 3;
export type LotIdentity = { station: string; lot: string };
export type Plan = 'fresh' | 'processing';

export type OpenRecord = LotIdentity & {
  kind: 'open';
  seq: 0;
  plan: Plan;
  expected: number;
};

export type SampleRecord = LotIdentity & {
  kind: 'sample';
  seq: number;
  massMg: number;
  sugarMilli: number;
  color: number;
};

/**
 * 区间测量：重量与糖度各给出闭区间，色级仍是单值。
 * 端点都计入可能值，单位与物理范围与点值测量一致。
 */
export type IntervalRecord = LotIdentity & {
  kind: 'interval';
  seq: number;
  massMinMg: number;
  massMaxMg: number;
  sugarMinMilli: number;
  sugarMaxMilli: number;
  color: number;
};

export type MeasurementRecord = SampleRecord | IntervalRecord;

export type SealRecord = LotIdentity & {
  kind: 'seal';
  seq: number;
  count: number;
  digest: string;
};

export type TapeRecord = OpenRecord | SampleRecord | IntervalRecord | SealRecord;

export class RecordError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const IDENTIFIERS = new Map<string, string>();
const MAX_INTERNED = 4096;

/** 收件中反复出现的站点与批次名共用同一字符串，避免逐帧复制。 */
export function internIdentifier(value: string): string {
  const existing = IDENTIFIERS.get(value);
  if (existing !== undefined) {
    return existing;
  }
  if (IDENTIFIERS.size < MAX_INTERNED) {
    IDENTIFIERS.set(value, value);
  }
  return value;
}

export function isIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= MAX_ID_BYTES &&
    /^[A-Z0-9]/.test(value) && !/[^A-Z0-9_-]/.test(value);
}

export function isVersion(value: number): value is Version {
  return value === 1 || value === 2 || value === 3;
}

export function isUInt(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function isDigest(value: string): boolean {
  return value.length === 64 && !/[^a-f0-9]/.test(value);
}

export function assertIdentity(identity: LotIdentity): void {
  if (!isIdentifier(identity.station) || !isIdentifier(identity.lot)) {
    throw new RecordError('identifier');
  }
}

export function assertRecord(record: TapeRecord): void {
  assertIdentity(record);
  switch (record.kind) {
    case 'open':
      if (record.seq !== 0 || !isUInt(record.expected, 1, MAX_SAMPLES)) {
        throw new RecordError('open-count');
      }
      if (record.plan !== 'fresh' && record.plan !== 'processing') {
        throw new RecordError('plan');
      }
      break;
    case 'sample':
      if (!isUInt(record.seq, 1, MAX_SAMPLES)) {
        throw new RecordError('sample-sequence');
      }
      if (!isUInt(record.massMg, 1, MAX_MASS) ||
          !isUInt(record.sugarMilli, 0, MAX_SUGAR) ||
          !isUInt(record.color, 0, MAX_COLOR)) {
        throw new RecordError('sample-range');
      }
      break;
    case 'interval':
      if (!isUInt(record.seq, 1, MAX_SAMPLES)) {
        throw new RecordError('sample-sequence');
      }
      if (!isUInt(record.massMinMg, 1, MAX_MASS) ||
          !isUInt(record.massMaxMg, 1, MAX_MASS) ||
          !isUInt(record.sugarMinMilli, 0, MAX_SUGAR) ||
          !isUInt(record.sugarMaxMilli, 0, MAX_SUGAR) ||
          !isUInt(record.color, 0, MAX_COLOR)) {
        throw new RecordError('sample-range');
      }
      if (record.massMinMg > record.massMaxMg ||
          record.sugarMinMilli > record.sugarMaxMilli) {
        throw new RecordError('interval-range');
      }
      break;
    case 'seal':
      if (!isUInt(record.count, 1, MAX_SAMPLES) || record.seq !== record.count + 1) {
        throw new RecordError('seal-count');
      }
      if (!isDigest(record.digest)) {
        throw new RecordError('seal-digest');
      }
      break;
    default:
      throw new RecordError('record-kind');
  }
}

export function isRepresentable(record: TapeRecord, version: Version): boolean {
  switch (record.kind) {
    case 'sample':
      return version !== 1 || (record.massMg % 1000 === 0 && record.sugarMilli % 100 === 0);
    case 'interval':
      return version === 3;
    default:
      return true;
  }
}

export function lotKey(identity: LotIdentity): string {
  return `${identity.station}/${identity.lot}`;
}
