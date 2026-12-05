/**
 * 反推报告总装：证据 → 18 位状态 → 冲突 → 候选 → 双策略推荐。
 * 支持分块运行与中止/恢复（cancelToken + yieldEvery），中止后再次调用从头复算，
 * 已持久化的样本资产不会丢失，恢复时得到完全相同的报告（纯函数，无隐藏状态）。
 */
import {
  buildEvidence,
  mergeBitStates,
  validateSamples,
} from './evidence';
import {
  buildRecommendations,
  candidateTotal,
  canonicalInputText,
  compareForStrategy,
  enumerateCandidates,
  fingerprintOf,
  validateCandidateAgainstSamples,
} from './candidates';
import {
  RULE_BIT_COUNT,
  type InferenceInput,
  type InferenceReport,
} from './types';

export interface InferenceRunOptions {
  cancelToken?: { cancelled: boolean };
  /** 每处理多少条证据让出一次事件循环（浏览器保持可中止/不卡死）。 */
  yieldEvery?: number;
  onProgress?: (done: number, total: number, phase: string) => void;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 空输入（尚无样本）时的报告骨架。 */
export function emptyReport(input: InferenceInput): InferenceReport {
  const bitStates = Array.from({ length: RULE_BIT_COUNT }, (_, bit) => ({
    bit,
    observed: null,
    locked: input.locks[bit] ?? null,
    evidenceCount: 0,
    requireOneCount: 0,
    requireZeroCount: 0,
    lockConflict: false,
  }));
  const freeBits = bitStates.filter((s) => s.locked === null).map((s) => s.bit);
  const fixedBits = new Map<number, 0 | 1>();
  for (const s of bitStates) if (s.locked !== null) fixedBits.set(s.bit, s.locked);
  const recs = buildRecommendations(fixedBits, freeBits, input.referenceBits);
  return {
    evidence: [],
    bitStates,
    conflicts: [],
    fixedBits,
    freeBits,
    candidateCount: candidateTotal(freeBits),
    candidates: [],
    recommendations: recs,
    sampleCount: 0,
    observedCellCount: 0,
    fingerprint: fingerprintOf(canonicalInputText(input)),
  };
}

export async function runInference(input: InferenceInput, options: InferenceRunOptions = {}): Promise<InferenceReport> {
  const check = validateSamples(input.samples);
  if (!check.ok) throw new Error(check.error);
  if (input.locks.length !== RULE_BIT_COUNT) throw new Error(`锁数组长度必须为 ${RULE_BIT_COUNT}`);
  if (input.referenceBits.length !== RULE_BIT_COUNT) throw new Error(`参考规则位长度必须为 ${RULE_BIT_COUNT}`);

  const yieldEvery = options.yieldEvery ?? 2000;
  const token = options.cancelToken;

  // 阶段 1：逐格证据（可中止；恢复时整段重算，结果确定）。
  const evidence = buildEvidence(input.samples);
  for (let i = 0; i < evidence.length; i++) {
    if (token?.cancelled) throw new InferenceCancelled('证据构建阶段中止', i, evidence.length);
    if (yieldEvery > 0 && i > 0 && i % yieldEvery === 0) {
      options.onProgress?.(i, evidence.length, '构建逐格约束');
      await sleep(0);
    }
  }
  options.onProgress?.(evidence.length, evidence.length, '归并 18 位约束');

  // 阶段 2：归并位状态与冲突。
  const { bitStates, conflicts, fixedBits } = mergeBitStates(evidence, input.locks);
  const freeBits = bitStates
    .filter((s) => !fixedBits.has(s.bit))
    .map((s) => s.bit)
    .sort((a, b) => a - b);
  const fingerprint = fingerprintOf(canonicalInputText(input));

  if (token?.cancelled) throw new InferenceCancelled('约束归并后中止', evidence.length, evidence.length);

  // 阶段 3：冲突 → 不枚举任何候选（不能丢图、不能多数票凑可行）。
  if (conflicts.length > 0) {
    return {
      evidence,
      bitStates,
      conflicts,
      fixedBits,
      freeBits,
      candidateCount: 0,
      candidates: [],
      recommendations: { 'hamming-first': null, 'sparse-first': null },
      sampleCount: input.samples.length,
      observedCellCount: evidence.length,
      fingerprint,
    };
  }

  // 阶段 4：枚举候选并对每一条做独立逐格复算（全量物化时逐条验证）。
  const { candidates, truncated } = enumerateCandidates(fixedBits, freeBits, input.referenceBits);
  for (let i = 0; i < candidates.length; i++) {
    if (token?.cancelled) throw new InferenceCancelled('候选枚举阶段中止', i, candidates.length);
    const verdict = validateCandidateAgainstSamples(candidates[i].bits, input.samples);
    if (!verdict.ok) {
      throw new Error(
        `内部一致性错误：候选 #${i} 未通过独立复算，首个失败格 ${verdict.failures[0].sampleName}(${verdict.failures[0].x},${verdict.failures[0].y})`,
      );
    }
    if (yieldEvery > 0 && i > 0 && i % yieldEvery === 0) {
      options.onProgress?.(i, candidates.length, '独立复算候选');
      await sleep(0);
    }
  }

  const recommendations = buildRecommendations(fixedBits, freeBits, input.referenceBits);
  // 在全量枚举结果上用策略比较器交叉验证直接构造的推荐确为最优（truncated 时无全集可比，跳过）。
  if (!truncated && candidates.length > 0) {
    for (const strategy of ['hamming-first', 'sparse-first'] as const) {
      const best = recommendations[strategy]!;
      for (const c of candidates) {
        // best 必须不劣于任意候选：compareForStrategy(best, c) <= 0
        if (compareForStrategy(strategy, best, c) > 0) {
          throw new Error(`内部一致性错误：${strategy} 推荐不是枚举空间中的最优候选`);
        }
      }
    }
  }
  // 标注推荐（物化候选里标记 recommendedBy）。
  for (const c of candidates) {
    for (const strategy of ['hamming-first', 'sparse-first'] as const) {
      const rec = recommendations[strategy];
      if (rec && rec.bits.every((v, i) => v === c.bits[i])) c.recommendedBy.push(strategy);
    }
  }

  options.onProgress?.(candidates.length, candidates.length, '完成');
  return {
    evidence,
    bitStates,
    conflicts,
    fixedBits,
    freeBits,
    candidateCount: candidateTotal(freeBits),
    candidates,
    recommendations,
    sampleCount: input.samples.length,
    observedCellCount: evidence.length,
    fingerprint,
  };
}

/** 中止错误：携带进度，UI 据此显示“已中止，可恢复”，而非伪造部分候选。 */
export class InferenceCancelled extends Error {
  constructor(
    message: string,
    readonly done: number,
    readonly total: number,
  ) {
    super(message);
    this.name = 'InferenceCancelled';
  }
}
