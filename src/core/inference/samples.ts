/**
 * 内置反推示例：8×8 环面，仅中心一个活格；后代只观测“中心仍活”，其余 63 格全部未知。
 *
 * 因此唯一被钉死的约束是 S0=1（前代中心本格=活、八邻计数=0、后代仍活）；
 * 其余 17 位都是自由位 → 候选数 2^17 = 131072。
 * - 用户原参考 B/S 全真（18 真位）：汉明优先推荐保旧 18 真位（改 0），放进全空测试世界，
 *   因 B0=1 首代全域 64 格全活；
 * - 稀疏优先推荐仅 S0 真（17 位改 0、真位 1），全空世界 B0=0 永远保持空。
 * 两条规则都解释同一观测，后果差异必须由验证世界真实演化展示，不能宣称唯一规律。
 */
import type { BoundaryMode } from '../types';
import { RULE_BIT_COUNT, type InferenceSample } from './types';

let sampleSeq = 0;
export function makeSampleId(): string {
  sampleSeq = (sampleSeq + 1) % 1_000_000;
  const rand = (Math.floor(Math.random() * 0xffffff) >>> 0).toString(36);
  return `inf_sample_${Date.now().toString(36)}_${sampleSeq.toString(36)}_${rand}`;
}

export interface ExampleBundle {
  width: number;
  height: number;
  boundary: BoundaryMode;
  sample: InferenceSample;
  /** 全真参考位（B0..B8、S0..S8 全 1）。 */
  referenceBits: Array<0 | 1>;
  /** 默认空锁。 */
  locks: Array<0 | 1 | null>;
}

export function makeTorusCenterExample(now = Date.now()): ExampleBundle {
  const width = 8;
  const height = 8;
  const boundary: BoundaryMode = 'torus';
  const parent = new Uint8Array(width * height);
  const child = new Uint8Array(width * height);
  const observed = new Uint8Array(width * height);
  const cx = Math.floor(width / 2); // 4
  const cy = Math.floor(height / 2); // 4
  const center = cy * width + cx;
  parent[center] = 1;
  child[center] = 1; // 已观测：中心仍活
  observed[center] = 1; // 仅中心一格已观测，其余 63 格 mask=0 未知（child 保持占位 0 但绝不参与约束）

  const sample: InferenceSample = {
    id: makeSampleId(),
    name: '示例 · 8×8 环面单活格（仅观测中心存活）',
    width,
    height,
    boundary,
    parent,
    child,
    observed,
    createdAt: now,
  };
  return {
    width,
    height,
    boundary,
    sample,
    referenceBits: new Array<0 | 1>(RULE_BIT_COUNT).fill(1),
    locks: new Array<0 | 1 | null>(RULE_BIT_COUNT).fill(null),
  };
}

/** 新建空白样本（前代完整可编辑、后代默认全未知）。 */
export function makeBlankSample(width: number, height: number, boundary: BoundaryMode, name: string, now = Date.now()): InferenceSample {
  return {
    id: makeSampleId(),
    name,
    width,
    height,
    boundary,
    parent: new Uint8Array(width * height),
    child: new Uint8Array(width * height),
    observed: new Uint8Array(width * height),
    createdAt: now,
  };
}

/** 深拷贝样本（追加观测/编辑前隔离，保证撤销与持久化不共享缓冲）。 */
export function cloneSample(s: InferenceSample): InferenceSample {
  return {
    ...s,
    parent: s.parent.slice(),
    child: s.child.slice(),
    observed: s.observed.slice(),
  };
}
