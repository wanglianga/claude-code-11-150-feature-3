/**
 * 候选枚举、双策略推荐与独立复算。
 *
 * 候选空间：18 个规则位中，钉死位（观测或锁）取固定值，自由位任意 → 候选数 = 2^自由位数。
 * 每一条候选都必须能解释全部样本的全部已观测输出（validateCandidate 独立逐格复算）。
 *
 * 两个推荐策略都通过全部观测，应用不替用户代选：
 * - hamming-first（保旧世界优先）：先最小化与用户原参考 B/S 的汉明差，再最少真位；
 * - sparse-first（空白背景优先）：先最少真位，再最小化汉明差；
 * - 平局按 B0..B8、S0..S8 的“0 先 1 后”序裁决（自由位按位序逐位比较，首个分歧位取 0 者胜）。
 */
import { stepDense } from '../engine';
import type { BoundaryMode, Rule } from '../types';
import {
  bitLabel,
  RULE_BIT_COUNT,
  type BitIndex,
  type CandidateRule,
  type CellEvidence,
  type InferenceSample,
  type RecommendStrategy,
  type ValidationEvolution,
  type ValidationWorld,
  type ValidationWorldKind,
} from './types';

/** 自由位超过该数量时不全量物化候选（候选数仍精确显示为 2^n），推荐与采用不受影响。 */
export const ENUMERATION_LIMIT = 1 << 16; // 65536

export function bitsFromRule(rule: Rule): Array<0 | 1> {
  const bits: Array<0 | 1> = new Array<0 | 1>(RULE_BIT_COUNT).fill(0);
  for (const n of rule.birth) bits[n] = 1;
  for (const n of rule.survival) bits[n + 9] = 1;
  return bits;
}

export function ruleFromBits(bits: Array<0 | 1>): Rule {
  if (bits.length !== RULE_BIT_COUNT) throw new Error(`规则位长度必须为 ${RULE_BIT_COUNT}`);
  const birth: number[] = [];
  const survival: number[] = [];
  for (let n = 0; n < 9; n++) {
    if (bits[n] === 1) birth.push(n);
    if (bits[n + 9] === 1) survival.push(n);
  }
  return { birth, survival };
}

export function hammingDistance(a: Array<0 | 1>, b: Array<0 | 1>): number {
  let d = 0;
  for (let i = 0; i < RULE_BIT_COUNT; i++) if (a[i] !== b[i]) d++;
  return d;
}

export function trueBitCount(bits: Array<0 | 1>): number {
  let n = 0;
  for (const b of bits) n += b;
  return n;
}

/** 候选总数 = 2^自由位数（自由位最多 18 → 最大 262144，安全整数）。 */
export function candidateTotal(freeBits: BitIndex[]): number {
  return 2 ** freeBits.length;
}

function describeCandidate(bits: Array<0 | 1>, referenceBits: Array<0 | 1>, recommendedBy: RecommendStrategy[]): CandidateRule {
  return {
    bits: [...bits],
    rule: ruleFromBits(bits),
    trueBitCount: trueBitCount(bits),
    hammingToReference: hammingDistance(bits, referenceBits),
    recommendedBy,
  };
}

/**
 * 全量枚举候选（自由位组合数不超过 ENUMERATION_LIMIT 时）。
 * 自由位按 B0..B8、S0..S8 位序展开，组合计数器的二进制位从低位到高位依次对应位序靠前的自由位，
 * 保证输出顺序确定、可复算。
 */
export function enumerateCandidates(
  fixedBits: Map<BitIndex, 0 | 1>,
  freeBits: BitIndex[],
  referenceBits: Array<0 | 1>,
): { candidates: CandidateRule[]; truncated: boolean } {
  const total = candidateTotal(freeBits);
  const base: Array<0 | 1> = new Array<0 | 1>(RULE_BIT_COUNT).fill(0);
  for (const [bit, v] of fixedBits) base[bit] = v;

  if (total > ENUMERATION_LIMIT) {
    const recs = buildRecommendations(fixedBits, freeBits, referenceBits);
    return {
      candidates: [recs['hamming-first']!, recs['sparse-first']!],
      truncated: true,
    };
  }

  const candidates: CandidateRule[] = [];
  for (let combo = 0; combo < total; combo++) {
    const bits = [...base];
    for (let k = 0; k < freeBits.length; k++) {
      bits[freeBits[k]] = ((combo >> k) & 1) as 0 | 1;
    }
    candidates.push(describeCandidate(bits, referenceBits, []));
  }
  return { candidates, truncated: false };
}

/**
 * 平局裁决：按 B0..B8、S0..S8 位序逐位比较，首个分歧位取 0 的候选胜（0 先 1 后）。
 * 返回负数表示 a 胜。
 */
export function tieBreakOrder(a: Array<0 | 1>, b: Array<0 | 1>): number {
  for (let bit = 0; bit < RULE_BIT_COUNT; bit++) {
    if (a[bit] !== b[bit]) return a[bit] === 0 ? -1 : 1;
  }
  return 0;
}

/** 候选排序键比较：按策略的两级目标 + 平局裁决。 */
export function compareForStrategy(strategy: RecommendStrategy, a: CandidateRule, b: CandidateRule): number {
  if (strategy === 'hamming-first') {
    if (a.hammingToReference !== b.hammingToReference) return a.hammingToReference - b.hammingToReference;
    if (a.trueBitCount !== b.trueBitCount) return a.trueBitCount - b.trueBitCount;
  } else {
    if (a.trueBitCount !== b.trueBitCount) return a.trueBitCount - b.trueBitCount;
    if (a.hammingToReference !== b.hammingToReference) return a.hammingToReference - b.hammingToReference;
  }
  return tieBreakOrder(a.bits, b.bits);
}

/**
 * 直接构造两个策略的最优候选（无需枚举，自由位再多也即时可得）：
 * - 钉死位恒定；自由位之间目标可分解，逐位独立取最优，故最优结构唯一，
 *   平局裁决作为通用比较器仍在全量枚举的核查中被交叉验证。
 */
export function buildRecommendations(
  fixedBits: Map<BitIndex, 0 | 1>,
  freeBits: BitIndex[],
  referenceBits: Array<0 | 1>,
): Record<RecommendStrategy, CandidateRule | null> {
  const hammingBits: Array<0 | 1> = new Array<0 | 1>(RULE_BIT_COUNT).fill(0);
  const sparseBits: Array<0 | 1> = new Array<0 | 1>(RULE_BIT_COUNT).fill(0);
  for (const [bit, v] of fixedBits) {
    hammingBits[bit] = v;
    sparseBits[bit] = v;
  }
  // 策略甲：自由位逐位贴合参考值 → 汉明差最小（每位独立最优）。
  for (const bit of freeBits) hammingBits[bit] = referenceBits[bit];
  // 策略乙：自由位全部取 0 → 真位数最少。
  // sparseBits 自由位保持 0 即可。

  const hamming = describeCandidate(hammingBits, referenceBits, ['hamming-first']);
  const sparse = describeCandidate(sparseBits, referenceBits, ['sparse-first']);
  return { 'hamming-first': hamming, 'sparse-first': sparse };
}

/**
 * 独立逐格复算：一条候选规则是否满足全部样本的全部已观测输出。
 * 重新由前代本格值 + 真实八邻计数定位规则位，再核对观测值；不读取反推报告中的任何中间结论。
 * 掩码外的格一律跳过。
 */
export function validateCandidateAgainstSamples(bits: Array<0 | 1>, samples: InferenceSample[]): { ok: boolean; failures: CellEvidence[] } {
  const failures: CellEvidence[] = [];
  for (const s of samples) {
    const { width, height, boundary } = s;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = y * width + x;
        if (s.observed[index] !== 1) continue;
        const parentSelf = s.parent[index] === 1 ? 1 : 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            let nx = x + dx;
            let ny = y + dy;
            if (boundary === 'torus') {
              nx = ((nx % width) + width) % width;
              ny = ((ny % height) + height) % height;
            } else if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
              continue;
            }
            n += s.parent[ny * width + nx];
          }
        }
        const bit = parentSelf === 1 ? n + 9 : n;
        const predicted = bits[bit];
        const observed = s.child[index] === 1 ? 1 : 0;
        if (predicted !== observed) {
          failures.push({
            sampleId: s.id,
            sampleName: s.name,
            x,
            y,
            index,
            parentSelf: parentSelf as 0 | 1,
            neighborCount: n,
            bit,
            observedChild: observed as 0 | 1,
            requiredBit: observed as 0 | 1,
            localInput: [],
          });
        }
      }
    }
  }
  return { ok: failures.length === 0, failures };
}

/** FNV-1a 32 位指纹：输入变化（前代/后代/掩码/锁/参考/边界）即改变，用于过期判断与持久化对应。 */
export function fingerprintOf(canonical: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    h ^= canonical.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function bytesToBinaryString(bytes: Uint8Array): string {
  // 每字节转 0/1 字符，避免 base64 之外再引依赖；长度即格数，指纹可逐格敏感。
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i] ? '1' : '0';
  return out;
}

/** 构造反推输入的规范化文本（样本资产 + 锁 + 参考位 + 边界尺寸）。 */
export function canonicalInputText(args: {
  samples: InferenceSample[];
  locks: Array<0 | 1 | null>;
  referenceBits: Array<0 | 1>;
}): string {
  const parts: string[] = [];
  const first = args.samples[0];
  parts.push(`dims=${first.width}x${first.height};boundary=${first.boundary};n=${args.samples.length}`);
  for (const s of args.samples) {
    parts.push(
      `sample:${s.id}:p=${bytesToBinaryString(s.parent)};c=${bytesToBinaryString(s.child)};m=${bytesToBinaryString(s.observed)}`,
    );
  }
  parts.push(`locks=${args.locks.map((v) => (v === null ? '.' : String(v))).join('')}`);
  parts.push(`ref=${args.referenceBits.join('')}`);
  return parts.join('|');
}

/** 构造两个独立验证世界（与样本同宽高、同边界）：全空世界 + 仅中心活格世界。 */
export function buildValidationWorlds(width: number, height: number, boundary: BoundaryMode): ValidationWorld[] {
  const empty = new Uint8Array(width * height);
  const center = new Uint8Array(width * height);
  const cx = Math.floor(width / 2);
  const cy = Math.floor(height / 2);
  center[cy * width + cx] = 1;
  const kinds: Array<{ kind: ValidationWorldKind; label: string; grid: Uint8Array }> = [
    { kind: 'empty', label: `验证世界甲 · 全空背景（${width}×${height}）`, grid: empty },
    { kind: 'single-center', label: `验证世界乙 · 仅中心 (${cx},${cy}) 一个活格`, grid: center },
  ];
  return kinds.map((k) => ({
    kind: k.kind,
    label: k.label,
    width,
    height,
    boundary,
    initial: k.grid,
  }));
}

/** 用候选规则在验证世界上真实演化 generations 代（生产引擎 stepDense，同步双缓冲）。 */
export function evolveValidationWorld(world: ValidationWorld, rule: Rule, generations: number): ValidationEvolution {
  const livePerGen: number[] = [];
  let grid = world.initial.slice();
  let live = 0;
  for (const v of grid) live += v;
  livePerGen.push(live);
  for (let g = 0; g < generations; g++) {
    grid = stepDense(grid, world.width, world.height, rule, world.boundary).grid;
    let count = 0;
    for (const v of grid) count += v;
    livePerGen.push(count);
  }
  return { kind: world.kind, rule, generations, livePerGen, finalGrid: grid };
}

/** 人类可读的 18 位摘要，如 B0=1,B1=0,...；用于导出与冲突叙述。 */
export function formatBitsLine(bits: Array<0 | 1 | null>): string {
  return bits.map((v, i) => `${bitLabel(i)}=${v === null ? '?' : v}`).join(' ');
}
