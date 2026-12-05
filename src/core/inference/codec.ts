/**
 * 反推实验 JSON 编解码：导出样本（前代/后代/掩码三套二值网格）、锁、参考 B/S 与推荐。
 * 与实验工程 JSON 分开，格式标识独立；导入时严格校验，掩码外后代值不参与任何逻辑。
 */
import { base64ToBytes, bytesToBase64 } from '../codec';
import { MAX_SIZE, MIN_SIZE, type BoundaryMode } from '../types';
import { RULE_BIT_COUNT, type InferenceSample, type RecommendStrategy } from './types';
import { ruleFromBits } from './candidates';

export const INFERENCE_FORMAT = 'cell-workbench-inference';
export const INFERENCE_FORMAT_VERSION = 1;

interface SerializedGrid {
  encoding: 'base64-u8';
  width: number;
  height: number;
  data: string;
}

export interface InferenceSampleJSON {
  id: string;
  name: string;
  width: number;
  height: number;
  boundary: BoundaryMode;
  parent: SerializedGrid;
  child: SerializedGrid;
  observed: SerializedGrid;
  createdAt: number;
}

export interface InferenceBundleJSON {
  format: typeof INFERENCE_FORMAT;
  formatVersion: number;
  app: 'cell-workbench';
  exportedAt: string;
  width: number;
  height: number;
  boundary: BoundaryMode;
  /** 18 位锁：'0' | '1' | null。 */
  locks: Array<'0' | '1' | null>;
  /** 用户原参考 B/S 的 18 位。 */
  referenceBits: Array<0 | 1>;
  samples: InferenceSampleJSON[];
  recommendations?: Partial<Record<RecommendStrategy, Array<0 | 1>>>;
}

function encodeGrid(bytes: Uint8Array, width: number, height: number): SerializedGrid {
  return { encoding: 'base64-u8', width, height, data: bytesToBase64(bytes) };
}

function decodeGrid(payload: SerializedGrid, expectedW: number, expectedH: number, label: string): Uint8Array {
  if (payload.encoding !== 'base64-u8') throw new Error(`${label}：不支持的网格编码 ${payload.encoding}`);
  if (payload.width !== expectedW || payload.height !== expectedH) {
    throw new Error(`${label}：网格尺寸 ${payload.width}×${payload.height} 与样本 ${expectedW}×${expectedH} 不符`);
  }
  const bytes = base64ToBytes(payload.data);
  if (bytes.length !== expectedW * expectedH) throw new Error(`${label}：base64 解码长度不符`);
  for (const b of bytes) {
    if (b !== 0 && b !== 1) throw new Error(`${label}：载荷含非二值格`);
  }
  return bytes;
}

export function serializeInferenceBundle(args: {
  width: number;
  height: number;
  boundary: BoundaryMode;
  locks: Array<0 | 1 | null>;
  referenceBits: Array<0 | 1>;
  samples: InferenceSample[];
  recommendations?: Partial<Record<RecommendStrategy, Array<0 | 1>>>;
  exportedAt?: string;
}): string {
  if (args.locks.length !== RULE_BIT_COUNT || args.referenceBits.length !== RULE_BIT_COUNT) {
    throw new Error(`锁与参考位长度必须为 ${RULE_BIT_COUNT}`);
  }
  const doc: InferenceBundleJSON = {
    format: INFERENCE_FORMAT,
    formatVersion: INFERENCE_FORMAT_VERSION,
    app: 'cell-workbench',
    exportedAt: args.exportedAt ?? new Date().toISOString(),
    width: args.width,
    height: args.height,
    boundary: args.boundary,
    locks: args.locks.map((v) => (v === null ? null : v === 1 ? '1' : '0')),
    referenceBits: [...args.referenceBits],
    samples: args.samples.map((s) => ({
      id: s.id,
      name: s.name,
      width: s.width,
      height: s.height,
      boundary: s.boundary,
      parent: encodeGrid(s.parent, s.width, s.height),
      child: encodeGrid(s.child, s.width, s.height),
      observed: encodeGrid(s.observed, s.width, s.height),
      createdAt: s.createdAt,
    })),
    recommendations: args.recommendations,
  };
  return JSON.stringify(doc);
}

export function parseInferenceBundle(jsonText: string): {
  width: number;
  height: number;
  boundary: BoundaryMode;
  locks: Array<0 | 1 | null>;
  referenceBits: Array<0 | 1>;
  samples: InferenceSample[];
  doc: InferenceBundleJSON;
} {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`反推 JSON 解析失败：${(err as Error).message}`);
  }
  const doc = raw as InferenceBundleJSON;
  if (!doc || typeof doc !== 'object') throw new Error('不是有效的反推 JSON');
  if (doc.format !== INFERENCE_FORMAT) throw new Error(`格式标识不符：${String(doc.format)}`);
  if (doc.formatVersion !== INFERENCE_FORMAT_VERSION) {
    throw new Error(`不支持的反推格式版本：${String(doc.formatVersion)}`);
  }
  if (!Number.isInteger(doc.width) || !Number.isInteger(doc.height) || doc.width < MIN_SIZE || doc.width > MAX_SIZE || doc.height < MIN_SIZE || doc.height > MAX_SIZE) {
    throw new Error(`宽高必须在 ${MIN_SIZE}..${MAX_SIZE} 之间`);
  }
  if (doc.boundary !== 'fixed0' && doc.boundary !== 'torus') throw new Error('未知边界模式');
  if (!Array.isArray(doc.locks) || doc.locks.length !== RULE_BIT_COUNT) throw new Error(`锁数组长度必须为 ${RULE_BIT_COUNT}`);
  if (!Array.isArray(doc.referenceBits) || doc.referenceBits.length !== RULE_BIT_COUNT) throw new Error(`参考位长度必须为 ${RULE_BIT_COUNT}`);
  if (!Array.isArray(doc.samples) || doc.samples.length === 0) throw new Error('至少需要一组样本');

  const locks: Array<0 | 1 | null> = doc.locks.map((v) => (v === null ? null : v === '1' ? 1 : v === '0' ? 0 : (() => { throw new Error('锁值只能是 0/1/null'); })()));
  const referenceBits: Array<0 | 1> = doc.referenceBits.map((v) => (v === 1 ? 1 : 0));
  // 参考位本身做一次规则合法性往返（18 位始终合法，这里主要确认数组内容）。
  ruleFromBits(referenceBits);

  const samples: InferenceSample[] = doc.samples.map((sj, idx) => {
    if (sj.width !== doc.width || sj.height !== doc.height || sj.boundary !== doc.boundary) {
      throw new Error(`样本 #${idx + 1} 尺寸/边界与包头不一致（多组样本必须宽高一致、边界相同）`);
    }
    const parent = decodeGrid(sj.parent, sj.width, sj.height, `样本「${sj.name}」前代`);
    const child = decodeGrid(sj.child, sj.width, sj.height, `样本「${sj.name}」后代`);
    const observed = decodeGrid(sj.observed, sj.width, sj.height, `样本「${sj.name}」掩码`);
    return {
      id: sj.id,
      name: sj.name,
      width: sj.width,
      height: sj.height,
      boundary: sj.boundary,
      parent,
      child,
      observed,
      createdAt: sj.createdAt,
    };
  });

  return { width: doc.width, height: doc.height, boundary: doc.boundary, locks, referenceBits, samples, doc };
}
