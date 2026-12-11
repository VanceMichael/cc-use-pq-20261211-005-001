import { createHash } from 'node:crypto';
import { encodeFrame } from '../wire/framing.js';
import {
  isRepresentable,
  isVersion,
  RecordError,
  type MeasurementRecord,
  type OpenRecord,
  type SealRecord,
  type TapeRecord,
  type Version,
} from '../wire/record.js';

export type ExportProjection = {
  open: OpenRecord;
  measurements: readonly MeasurementRecord[];
  seal: SealRecord;
};

export type VerifiedExport = {
  tape: Buffer;
  version: Version;
  sealDigest: string;
  tapeDigest: string;
};

export type ExportResult =
  | { ok: true; export: VerifiedExport }
  | { ok: false; sequences: number[] };

/**
 * 只导出调用方给出的已认证投影：旧线只给点值投影，区间不会折算成代表值；
 * 新版给区间与确切点值。换版本且测量可精确表达时封签保持一致。
 */
export function buildExport(projection: ExportProjection, version: Version): ExportResult {
  if (!isVersion(version)) {
    throw new RecordError('version');
  }
  const incompatible = projection.measurements.filter(measurement => !isRepresentable(measurement, version));
  if (incompatible.length > 0) {
    return { ok: false, sequences: incompatible.map(item => item.seq) };
  }
  const records: TapeRecord[] = [projection.open, ...projection.measurements
    .map(measurement => measurement as TapeRecord), projection.seal];
  const tape = Buffer.concat(records.map(record => encodeFrame(record, version)));
  return {
    ok: true,
    export: {
      version,
      sealDigest: projection.seal.digest,
      tapeDigest: createHash('sha256').update(tape).digest('hex'),
      tape,
    },
  };
}
