import type { Span } from '../wire/framing.js';
import {
  lotKey,
  type IntervalRecord,
  type LotIdentity,
  type MeasurementRecord,
  type OpenRecord,
  type SampleRecord,
  type SealRecord,
  type TapeRecord,
  type Version,
} from '../wire/record.js';
import { gradeCounts, missingRanges, sealDigest, type GradeCounts, type MissingRange } from './policy.js';

export type Evidence = Span & { receipt: string; version: Version };
type Observation = { record: TapeRecord; evidence: Evidence; decision: IntakeDecision };
type Slot = {
  variants: TapeRecord[];
  observations: Observation[];
};

export type IntakeDecision = 'recorded' | 'duplicate' | 'conflict';
export type LotStatus = 'awaiting-open' | 'incomplete' | 'conflict' | 'inconsistent' | 'verified';

export type LotView = LotIdentity & {
  status: LotStatus;
  expected: number | null;
  observedSamples: number;
  missing: MissingRange[];
  conflicts: number[];
  unexpected: number[];
  reason: 'missing-open' | 'missing-records' | 'slot-conflict' | 'unexpected-slots' | 'seal-check' | null;
  digest: string | null;
  grades: GradeCounts | null;
};

/**
 * 一个批次可以保留两份互相独立的已封签交付：旧线点值交付与新区间交付。
 * 两份交付都以同一开批为锚，各自拥有覆盖其测量序列的封签摘要；当前取货
 * 优先采用区间交付，无法独立成立时退回那份可证实的点值交付。
 */
export type VerifiedLot = {
  open: OpenRecord;
  /** 经旧线点值封签证实、能按点值出带的投影；缺少点值或点值封签时为空。 */
  samples: SampleRecord[] | null;
  pointSeal: SealRecord | null;
  /** 当前取货使用的已认证投影：优先带区间的交付，没有时为点值。 */
  measurements: MeasurementRecord[];
  /** 当前投影对应的封签。 */
  seal: SealRecord;
  /** 没有可证实点值的槽位，便于旧线查询取不到的槽位。 */
  missingPoints: number[];
};

type Review = {
  view: LotView;
  verified: VerifiedLot | null;
};

export type SlotView = {
  seq: number;
  variantCount: number;
  totalEvidence: number;
  offset: number;
  nextOffset: number | null;
  observations: Observation[];
};

function uniqueRecord(slots: Map<number, Slot>, seq: number): TapeRecord | undefined {
  const slot = slots.get(seq)?.variants;
  return slot?.length === 1 ? slot[0] : undefined;
}

/** 记录内容相同即视为同一交付；不分配字符串键。 */
function sameRecord(left: TapeRecord, right: TapeRecord): boolean {
  if (left.kind !== right.kind || left.station !== right.station || left.lot !== right.lot ||
      left.seq !== right.seq) {
    return false;
  }
  switch (left.kind) {
    case 'open':
      return right.kind === 'open' && left.plan === right.plan && left.expected === right.expected;
    case 'sample':
      return right.kind === 'sample' && left.massMg === right.massMg &&
        left.sugarMilli === right.sugarMilli && left.color === right.color;
    case 'interval':
      return right.kind === 'interval' && left.massMinMg === right.massMinMg &&
        left.massMaxMg === right.massMaxMg && left.sugarMinMilli === right.sugarMinMilli &&
        left.sugarMaxMilli === right.sugarMaxMilli && left.color === right.color;
    case 'seal':
      return right.kind === 'seal' && left.count === right.count && left.digest === right.digest;
  }
}

function pointInside(point: SampleRecord, interval: IntervalRecord): boolean {
  return point.color === interval.color &&
    point.massMg >= interval.massMinMg && point.massMg <= interval.massMaxMg &&
    point.sugarMilli >= interval.sugarMinMilli && point.sugarMilli <= interval.sugarMaxMilli;
}

/**
 * 同槽位至多一点值，可有多条区间。区间必须与该点值同色级并包含它，
 * 任一维度排除旧点值即为争议。没有点值时各区间必须两两同色级且相交，
 * 两条点值同样构成争议。
 */
function slotAgrees(point: SampleRecord | undefined, intervals: readonly IntervalRecord[]): boolean {
  if (point) {
    return intervals.every(interval => pointInside(point, interval));
  }
  return intervals.every(interval => intervals.every(other => intervalsOverlap(interval, other)));
}

function intervalsOverlap(left: IntervalRecord, right: IntervalRecord): boolean {
  return left.color === right.color &&
    Math.max(left.massMinMg, right.massMinMg) <= Math.min(left.massMaxMg, right.massMaxMg) &&
    Math.max(left.sugarMinMilli, right.sugarMinMilli) <= Math.min(left.sugarMaxMilli, right.sugarMaxMilli);
}

function agree(left: TapeRecord, right: TapeRecord): boolean {
  if (left.kind === 'sample' && right.kind === 'interval') {
    return pointInside(left, right);
  }
  if (left.kind === 'interval' && right.kind === 'sample') {
    return pointInside(right, left);
  }
  if (left.kind === 'interval' && right.kind === 'interval') {
    return intervalsOverlap(left, right);
  }
  return left.kind === 'seal' && right.kind === 'seal';
}

/** 组合预算，避免同一批次内的重复记录造成指数级核对。 */
const MAX_PROJECTIONS = 256;

class Lot {
  readonly #slots = new Map<number, Slot>();

  constructor(readonly identity: LotIdentity) {}

  add(record: TapeRecord, evidence: Evidence): IntakeDecision {
    let slot = this.#slots.get(record.seq);
    if (!slot) {
      slot = { variants: [], observations: [] };
      this.#slots.set(record.seq, slot);
    }
    const existing = slot.variants.find(variant => sameRecord(variant, record));
    let decision: IntakeDecision = 'recorded';
    if (existing) {
      decision = 'duplicate';
    } else {
      for (const variant of slot.variants) {
        if (!agree(variant, record)) {
          decision = 'conflict';
          break;
        }
      }
    }
    if (!existing) {
      slot.variants.push(record);
    }
    slot.observations.push({ record: existing ?? record, evidence, decision });
    return decision;
  }

  review(): Review {
    const open = uniqueRecord(this.#slots, 0);
    const expected = open?.kind === 'open' ? open.expected : null;
    const view: LotView = {
      ...this.identity,
      status: 'awaiting-open',
      expected,
      observedSamples: 0,
      missing: [],
      conflicts: [],
      unexpected: [],
      reason: 'missing-open',
      digest: null,
      grades: null,
    };
    const points = new Map<number, SampleRecord>();
    const intervals = new Map<number, IntervalRecord[]>();
    const seals: SealRecord[] = [];
    // 先按槽位归并，再结合开批规模判断记录位置是否合法。
    for (const [seq, { variants }] of [...this.#slots.entries()].sort(([a], [b]) => a - b)) {
      const records = variants;
      if (seq === 0) {
        if (variants.length > 1 || records.some(record => record.kind !== 'open')) {
          view.conflicts.push(seq);
        }
        continue;
      }
      const foundPoints = records.filter((record): record is SampleRecord => record.kind === 'sample');
      const foundIntervals = records.filter((record): record is IntervalRecord =>
        record.kind === 'interval');
      const foundSeals = records.filter((record): record is SealRecord => record.kind === 'seal');
      if (foundPoints.length + foundIntervals.length !== records.length &&
          foundSeals.length !== records.length) {
        view.unexpected.push(seq);
        continue;
      }
      if (foundSeals.length === records.length) {
        if (expected !== null && seq !== expected + 1) {
          view.unexpected.push(seq);
          continue;
        }
        seals.push(...foundSeals);
        continue;
      }
      if (expected === null) {
        if (variants.length > 1) {
          view.conflicts.push(seq);
        }
        if (foundPoints.length + foundIntervals.length > 0) {
          view.observedSamples++;
        }
        continue;
      }
      if (seq > expected + 1) {
        view.unexpected.push(seq);
        continue;
      }
      if (seq === expected + 1) {
        view.unexpected.push(seq);
        continue;
      }
      const point = foundPoints[0];
      if (foundPoints.length > 1 || !slotAgrees(point, foundIntervals)) {
        view.conflicts.push(seq);
      }
      if (point) {
        points.set(seq, point);
      }
      if (foundIntervals.length) {
        intervals.set(seq, foundIntervals);
      }
      if (point || foundIntervals.length) {
        view.observedSamples++;
      }
    }
    if (expected !== null) {
      const missing = [];
      for (let seq = 1; seq <= expected + 1; seq++) {
        if (!this.#slots.has(seq)) {
          missing.push(seq);
        }
      }
      view.missing = missingRanges(missing);
    }
    if (view.conflicts.length) {
      return this.#unverified(view, 'conflict', 'slot-conflict');
    }
    if (view.unexpected.length) {
      return this.#unverified(view, 'inconsistent', 'unexpected-slots');
    }
    if (open?.kind !== 'open') {
      return { view, verified: null };
    }
    if (view.missing.length) {
      return this.#unverified(view, 'incomplete', 'missing-records');
    }

    const orderedPoints: SampleRecord[] = [];
    const missingPoints: number[] = [];
    for (let seq = 1; seq <= open.expected; seq++) {
      const point = points.get(seq);
      if (point) {
        orderedPoints.push(point);
      } else {
        missingPoints.push(seq);
      }
    }
    const allPoints = missingPoints.length === 0;
    const pointSeal = allPoints
      ? seals.find(seal => seal.digest === sealDigest(open, orderedPoints)) ?? null
      : null;

    // 每份封签都必须在某个合法投影下复核通过。候选按收件中的到达顺序给出，
    // 既覆盖先点值后区间，也覆盖先区间后点值的乱序补传。
    const measurementsAt = (seq: number): TapeRecord[] =>
      (this.#slots.get(seq)?.variants ?? []).filter(record =>
        record.kind === 'sample' || record.kind === 'interval');
    const project = (pick: (records: readonly TapeRecord[]) => TapeRecord | undefined):
      MeasurementRecord[] | null => {
      const ordered: MeasurementRecord[] = [];
      for (let seq = 1; seq <= open.expected; seq++) {
        const record = pick(measurementsAt(seq));
        if (!record) {
          return null;
        }
        ordered.push(record as MeasurementRecord);
      }
      return ordered;
    };
    const earliestInterval = (records: readonly TapeRecord[]): TapeRecord | undefined =>
      records.find(record => record.kind === 'interval') ?? records[0];
    const latestInterval = (records: readonly TapeRecord[]): TapeRecord | undefined => {
      for (let index = records.length - 1; index >= 0; index--) {
        if (records[index]!.kind === 'interval') {
          return records[index];
        }
      }
      return records.at(-1);
    };
    const projections = [
      allPoints ? orderedPoints : undefined,
      project(records => records[0]),
      project(records => records.at(-1)),
      project(earliestInterval),
      project(latestInterval),
    ].filter((ordered): ordered is MeasurementRecord[] => ordered !== undefined);

    const resolved = new Map<string, MeasurementRecord[]>();
    const resolve = (seal: SealRecord): MeasurementRecord[] | null => {
      const cached = resolved.get(seal.digest);
      if (cached) {
        return cached;
      }
      for (const ordered of projections) {
        if (sealDigest(open, ordered) === seal.digest) {
          resolved.set(seal.digest, ordered);
          return ordered;
        }
      }
      const options: TapeRecord[][] = [];
      for (let seq = 1; seq <= open.expected; seq++) {
        options.push(measurementsAt(seq));
      }
      let combinations = 1;
      for (const slot of options) {
        combinations *= slot.length;
      }
      if (combinations > MAX_PROJECTIONS) {
        return null;
      }
      const ordered: MeasurementRecord[] = new Array<MeasurementRecord>(open.expected);
      const search = (index: number): boolean => {
        if (index === options.length) {
          return sealDigest(open, ordered) === seal.digest;
        }
        const slot = options[index]!;
        for (const record of slot) {
          ordered[index] = record as MeasurementRecord;
          if (search(index + 1)) {
            return true;
          }
        }
        return false;
      };
      if (search(0)) {
        const found = ordered.slice();
        resolved.set(seal.digest, found);
        return found;
      }
      return null;
    };

    const deliveries: { measurements: MeasurementRecord[]; seal: SealRecord }[] = [];
    for (const seal of seals) {
      const measurements = resolve(seal);
      if (!measurements) {
        return this.#unverified(view, 'inconsistent', 'seal-check');
      }
      deliveries.push({ measurements, seal });
    }
    // 当前取货优先使用带区间的最近交付；没有区间交付时退回可证实的点值交付。
    const current = [...deliveries].reverse().find(delivery =>
      delivery.measurements.some(measurement => measurement.kind === 'interval')) ??
      deliveries.at(-1);
    if (!current) {
      return this.#unverified(view, 'inconsistent', 'seal-check');
    }
    const delivery = current;
    return {
      view: {
        ...view,
        status: 'verified',
        reason: null,
        digest: delivery.seal.digest,
        grades: gradeCounts(open.plan, delivery.measurements),
      },
      verified: {
        open,
        samples: pointSeal ? orderedPoints : null,
        pointSeal,
        measurements: delivery.measurements,
        seal: delivery.seal,
        // 没有独立点值封签时，整条点值投影都不可放行，列出全部槽位。
        missingPoints: pointSeal ? [] : missingPoints.length ? missingPoints
          : Array.from({ length: open.expected }, (_, index) => index + 1),
      },
    };
  }

  #unverified(view: LotView, status: LotStatus, reason: LotView['reason']): Review {
    return { view: { ...view, status, reason }, verified: null };
  }

  slot(seq: number, offset: number, limit: number): SlotView | undefined {
    const slot = this.#slots.get(seq);
    if (!slot) {
      return undefined;
    }
    return {
      seq,
      variantCount: slot.variants.length,
      totalEvidence: slot.observations.length,
      offset,
      nextOffset: offset + limit < slot.observations.length ? offset + limit : null,
      observations: slot.observations.slice(offset, offset + limit).map(({ record, evidence, decision }) => ({
        record: { ...record },
        evidence: { ...evidence },
        decision,
      })),
    };
  }
}

export class Lots {
  readonly #lots = new Map<string, Lot>();

  add(record: TapeRecord, evidence: Evidence): IntakeDecision {
    const key = lotKey(record);
    let lot = this.#lots.get(key);
    if (!lot) {
      lot = new Lot({ station: record.station, lot: record.lot });
      this.#lots.set(key, lot);
    }
    // 记录与证据从解析/收件处移交所有权，槽位视图仍会复制后再对外返回。
    return lot.add(record, evidence);
  }

  review(identity: LotIdentity): Review | undefined {
    return this.#lots.get(lotKey(identity))?.review();
  }

  slot(identity: LotIdentity, seq: number, offset: number, limit: number): SlotView | undefined {
    return this.#lots.get(lotKey(identity))?.slot(seq, offset, limit);
  }

  keys(station: string | undefined, after: string | undefined, limit: number): LotIdentity[] {
    const keys = [...this.#lots.keys()].filter(key =>
      (station === undefined || key.startsWith(`${station}/`)) &&
      (after === undefined || key > after));
    return keys.sort().slice(0, limit).map(key => ({ ...this.#lots.get(key)!.identity }));
  }
}
