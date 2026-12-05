/**
 * B/S 规则反推实验核心类型。
 *
 * 反推问题定义（与 UI/存储无关，可在 Node 验证中直接复用）：
 * - 使用者上传多组“连续两代”二值样本：前代必须完整（每格 0/1 已知），
 *   后代附带已观测格掩码 mask；mask=0 的格为未知，绝不按 0 处理、不参与任何约束。
 * - 对每个已观测后代格，依据“前代本格值 + 前代真实八邻计数”定位到 18 个规则位之一：
 *   前代本格=0 → B（出生）位 Bn；前代本格=1 → S（存活）位 Sn，n 为活邻居数 0..8。
 *   后代观测值=1 要求该位为 1，观测值=0 要求该位为 0。
 * - 所有样本宽高一致、边界规则相同；任一条候选规则必须在“全部样本的全部已观测格”上成立，
 *   不允许只在部分样本可用，也不允许按多数票凑可行。
 */
import type { BoundaryMode, Rule } from '../types';

/** 规则位家族：B = 出生（前代死格），S = 存活（前代活格）。 */
export type BitFamily = 'B' | 'S';

/**
 * 18 个规则位的固定位序索引 0..17：
 * 0..8 = B0..B8，9..17 = S0..S8。平局裁决、序列化、显示排序均以此序为准。
 */
export type BitIndex = number;

export const BIT_FAMILIES: readonly BitFamily[] = ['B', 'S'];
export const BIT_LABELS: readonly string[] = [
  'B0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8',
  'S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8',
];
export const RULE_BIT_COUNT = 18;

/** 位索引 → 家族与计数。 */
export function bitFamily(index: BitIndex): BitFamily {
  return index < 9 ? 'B' : 'S';
}

export function bitCount(index: BitIndex): number {
  return index < 9 ? index : index - 9;
}

export function bitLabel(index: BitIndex): string {
  return BIT_LABELS[index];
}

export function makeBitIndex(family: BitFamily, count: number): BitIndex {
  if (!Number.isInteger(count) || count < 0 || count > 8) throw new Error(`非法邻数 ${count}`);
  return family === 'B' ? count : count + 9;
}

/** 一组连续两代样本。 */
export interface InferenceSample {
  id: string;
  name: string;
  width: number;
  height: number;
  boundary: BoundaryMode;
  /** 前代：必须完整，长度 width*height，取值 0/1。 */
  parent: Uint8Array;
  /** 后代：仅在 observed=1 的格上有意义；未知格的值必须为 0 占位且绝不参与约束。 */
  child: Uint8Array;
  /** 已观测格掩码：1 = 该后代格已观测（child 值可信）；0 = 未知。 */
  observed: Uint8Array;
  createdAt: number;
}

/** 单个已观测格产生的一条 18 位约束证据（逐格可追溯，不做聚合丢弃）。 */
export interface CellEvidence {
  sampleId: string;
  sampleName: string;
  /** 后代格坐标与线性索引。 */
  x: number;
  y: number;
  index: number;
  /** 前代本格值（决定 B/S 家族）。 */
  parentSelf: 0 | 1;
  /** 前代真实八邻活计数（0..8，按样本边界真实取模/域外 0 计算）。 */
  neighborCount: number;
  /** 命中的规则位 0..17。 */
  bit: BitIndex;
  /** 观测到的后代值 → 对该位的要求。 */
  observedChild: 0 | 1;
  requiredBit: 0 | 1;
  /** 共同局部输入：前代 3×3 邻域（行优先 9 格，中心为本格；fixed0 域外补 0）。 */
  localInput: number[];
}

/** 同位收到相反要求时的冲突记录（保留全部冲突格，不丢任何一张图）。 */
export interface BitConflict {
  bit: BitIndex;
  /**
   * observation = 已观测格自身对该位提出 0/1 两种要求；
   * lock = 用户锁值与观测要求相反。
   */
  kind: 'observation' | 'lock';
  /** lock 冲突时用户锁定的值；observation 冲突为 null。 */
  lockValue?: 0 | 1 | null;
  /** 要求该位为 1 的全部证据（lock 冲突且锁 0 时可能为空）。 */
  requireOne: CellEvidence[];
  /** 要求该位为 0 的全部证据（lock 冲突且锁 1 时可能为空）。 */
  requireZero: CellEvidence[];
}

/** 单个规则位的归并状态。 */
export interface BitState {
  bit: BitIndex;
  /** 观测约束：null = 没有任何已观测格命中该位（自由位候选）；0/1 = 被观测钉死。 */
  observed: 0 | 1 | null;
  /** 用户手动锁定：null = 未锁；0/1 = 锁定位值。 */
  locked: 0 | 1 | null;
  /** 命中该位的证据条数（含同向重复，重复样本不丢弃、只计数）。 */
  evidenceCount: number;
  /** 要求 1 / 要求 0 的证据条数。 */
  requireOneCount: number;
  requireZeroCount: number;
  /** 锁与观测要求是否矛盾。 */
  lockConflict: boolean;
}

/** 反推输入包：样本集合 + 锁 + 用户原参考规则（用于汉明差推荐）。 */
export interface InferenceInput {
  samples: InferenceSample[];
  /** 18 位锁数组，null 表示未锁。 */
  locks: Array<0 | 1 | null>;
  /** 用户原参考 B/S（旧世界规则），18 位向量；推荐时最小化与它的汉明差。 */
  referenceBits: Array<0 | 1>;
  boundary: BoundaryMode;
  width: number;
  height: number;
}

/** 两种并列的补全推荐策略；二者都通过全部观测，应用不替用户代选。 */
export type RecommendStrategy = 'hamming-first' | 'sparse-first';

export const RECOMMEND_STRATEGY_LABELS: Record<RecommendStrategy, string> = {
  'hamming-first': '策略甲：先最小汉明差，再最少真位',
  'sparse-first': '策略乙：先最少真位，再最小汉明差',
};

/** 一条候选规则的完整描述。 */
export interface CandidateRule {
  /** 18 位完整取值。 */
  bits: Array<0 | 1>;
  rule: Rule;
  /** 真位（=1）数量。 */
  trueBitCount: number;
  /** 与用户原参考 B/S 的汉明差。 */
  hammingToReference: number;
  /** 是否为某策略的推荐结果。 */
  recommendedBy: RecommendStrategy[];
}

export interface InferenceReport {
  /** 逐格证据（每个已观测后代格一条）。 */
  evidence: CellEvidence[];
  /** 18 位归并状态。 */
  bitStates: BitState[];
  /** 冲突列表（为空才可枚举候选）。 */
  conflicts: BitConflict[];
  /** 被观测/锁钉死的位（位索引 → 值）。 */
  fixedBits: Map<BitIndex, 0 | 1>;
  /** 未约束位索引列表（按 B0..B8、S0..S8 序）。 */
  freeBits: BitIndex[];
  /** 候选总数 = 2^自由位数（冲突时为 0）。 */
  candidateCount: number;
  candidates: CandidateRule[];
  /** 两个策略各自的推荐（冲突或无样本时为 null）。 */
  recommendations: Record<RecommendStrategy, CandidateRule | null>;
  /** 参与约束的样本数 / 已观测格总数。 */
  sampleCount: number;
  observedCellCount: number;
  /** 报告对应的输入指纹（样本/锁/边界变化即变），用于过期判断。 */
  fingerprint: string;
}

/** 采用一条候选规则产生的记录（与原参考运行分开保存，只另开基础运行，不覆盖）。 */
export interface AdoptionRecord {
  id: string;
  adoptedAt: number;
  strategy: RecommendStrategy;
  bits: Array<0 | 1>;
  rule: Rule;
  fingerprint: string;
  sampleCount: number;
  candidateCount: number;
  /** 采用时打开的新 Workbench 运行 id（基础运行，原参考运行保留）。 */
  runId: string | null;
  note: string;
}

/** 两个独立验证世界的标识。 */
export type ValidationWorldKind = 'empty' | 'single-center';

export interface ValidationWorld {
  kind: ValidationWorldKind;
  label: string;
  width: number;
  height: number;
  boundary: BoundaryMode;
  initial: Uint8Array;
}

/** 某候选规则在一个验证世界中真实演化若干代的结果（真实 stepDense 演化，非口头推断）。 */
export interface ValidationEvolution {
  kind: ValidationWorldKind;
  rule: Rule;
  generations: number;
  /** 每代活格数（含第 0 代）。 */
  livePerGen: number[];
  /** 最后一代网格。 */
  finalGrid: Uint8Array;
}
