import { createHash } from 'node:crypto';
import {
  lotKey,
  type IntervalRecord,
  type MeasurementRecord,
  type OpenRecord,
  type Plan,
  type SampleRecord,
} from '../wire/record.js';

export type Grade = 'fresh-premium' | 'fresh-standard' | 'processing' | 'reject';
export type MeasurementGrade = Grade | 'pending';
/** 点值批次保持原有四个分档计数；出现区间时才增加 pending（待定）一项。 */
export type GradeCounts = Record<Grade, number> & { pending?: number };

export function gradeSample(plan: Plan, sample: SampleRecord): Grade {
  if (sample.color === 0 || sample.massMg < 45_000 || sample.sugarMilli < 8_000) {
    return 'reject';
  }
  if (plan === 'processing') {
    return 'processing';
  }
  if (sample.massMg >= 90_000 && sample.sugarMilli >= 12_000 && sample.color >= 3) {
    return 'fresh-premium';
  }
  if (sample.massMg >= 65_000 && sample.sugarMilli >= 10_000 && sample.color >= 2) {
    return 'fresh-standard';
  }
  return 'processing';
}

/**
 * 区间端点都计入可能值。只有区间内所有可能测量落到同一档次时才计入该档；
 * 否则返回 pending（待定），不把代表值当作结论。
 */
export function gradeInterval(plan: Plan, interval: IntervalRecord): MeasurementGrade {
  const corners = [
    gradeSample(plan, { ...interval, kind: 'sample', massMg: interval.massMinMg,
      sugarMilli: interval.sugarMinMilli }),
    gradeSample(plan, { ...interval, kind: 'sample', massMg: interval.massMinMg,
      sugarMilli: interval.sugarMaxMilli }),
    gradeSample(plan, { ...interval, kind: 'sample', massMg: interval.massMaxMg,
      sugarMilli: interval.sugarMinMilli }),
    gradeSample(plan, { ...interval, kind: 'sample', massMg: interval.massMaxMg,
      sugarMilli: interval.sugarMaxMilli }),
  ];
  const first = corners[0]!;
  return corners.every(grade => grade === first) ? first : 'pending';
}

export function gradeMeasurement(plan: Plan, measurement: MeasurementRecord): MeasurementGrade {
  return measurement.kind === 'sample'
    ? gradeSample(plan, measurement)
    : gradeInterval(plan, measurement);
}

export function gradeCounts(plan: Plan, measurements: readonly MeasurementRecord[]): GradeCounts {
  const counts: GradeCounts = {
    'fresh-premium': 0,
    'fresh-standard': 0,
    processing: 0,
    reject: 0,
  };
  let pending = 0;
  for (const measurement of measurements) {
    const grade = gradeMeasurement(plan, measurement);
    if (grade === 'pending') {
      pending++;
    } else {
      counts[grade]++;
    }
  }
  if (measurements.some(measurement => measurement.kind === 'interval')) {
    counts.pending = pending;
  }
  return counts;
}

/**
 * 封签摘要覆盖槽位顺序上的确切值：点值沿用旧行格式，区间行列出两个维度的
 * 闭区间端点。仅含点值时摘要与旧版完全一致，换版本不改变可精确表达的测量。
 */
export function sealDigest(open: OpenRecord, ordered: readonly MeasurementRecord[]): string {
  const hash = createHash('sha256');
  hash.update(`orchard-tape/1\n${lotKey(open)}\n${open.plan}:${open.expected}\n`, 'ascii');
  for (const measurement of ordered) {
    if (measurement.kind === 'sample') {
      hash.update(`${measurement.seq}:${measurement.massMg}:${measurement.sugarMilli}:${measurement.color}\n`,
        'ascii');
    } else {
      hash.update(`${measurement.seq}:${measurement.massMinMg}:${measurement.massMaxMg}:` +
        `${measurement.sugarMinMilli}:${measurement.sugarMaxMilli}:${measurement.color}\n`, 'ascii');
    }
  }
  return hash.digest('hex');
}

export type MissingRange = { first: number; last: number };

export function missingRanges(missing: readonly number[]): MissingRange[] {
  const ranges: MissingRange[] = [];
  for (const seq of missing) {
    const last = ranges.at(-1);
    if (last && last.last + 1 === seq) {
      last.last = seq;
    } else {
      ranges.push({ first: seq, last: seq });
    }
  }
  return ranges;
}
