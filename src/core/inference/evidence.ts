/**
 * 逐格证据构建：每个已观测后代格由“前代本格值 + 前代真实八邻计数”
 * 对应到 18 个规则位之一，并给出该位必须为 0/1 的要求。
 *
 * 关键纪律：
 * - mask=0 的后代格直接跳过，绝不读 child 里的占位 0、绝不填 0 参与约束；
 * - 八邻计数复用生产引擎的 neighborCountAt（与真实演化同一套环面取模/域外 0 语义）；
 * - 每条证据保留样本 id、格坐标、共同局部输入（前代 3×3），冲突时可逐格追溯；
 * - 不做多数票：同位出现相反要求时两条证据都保留，交给冲突报告。
 */
import { neighborCountAt } from '../engine';
import { MAX_SIZE, MIN_SIZE, type BoundaryMode, type CellGrid } from '../types';
import {
  makeBitIndex,
  type BitConflict,
  type BitState,
  type CellEvidence,
  type InferenceSample,
  RULE_BIT_COUNT,
} from './types';

/** 严格校验一组样本是否可用于同一次反推。 */
export function validateSamples(samples: InferenceSample[]): { ok: true } | { ok: false; error: string } {
  if (samples.length === 0) return { ok: false, error: '至少需要一组两代样本' };
  const first = samples[0];
  const { width, height, boundary } = first;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < MIN_SIZE || width > MAX_SIZE || height < MIN_SIZE || height > MAX_SIZE) {
    return { ok: false, error: `样本宽高必须在 ${MIN_SIZE}..${MAX_SIZE} 之间` };
  }
  if (boundary !== 'fixed0' && boundary !== 'torus') {
    return { ok: false, error: `未知边界模式：${String(boundary)}` };
  }
  const total = width * height;
  const seen = new Set<string>();
  for (const s of samples) {
    if (s.width !== width || s.height !== height) {
      return { ok: false, error: `样本「${s.name}」尺寸 ${s.width}×${s.height} 与首个样本 ${width}×${height} 不一致` };
    }
    if (s.boundary !== boundary) {
      return { ok: false, error: `样本「${s.name}」边界 ${s.boundary} 与首个样本 ${boundary} 不一致` };
    }
    if (s.parent.length !== total) return { ok: false, error: `样本「${s.name}」前代长度应为 ${total}` };
    if (s.child.length !== total) return { ok: false, error: `样本「${s.name}」后代长度应为 ${total}` };
    if (s.observed.length !== total) return { ok: false, error: `样本「${s.name}」掩码长度应为 ${total}` };
    for (let i = 0; i < total; i++) {
      if (s.parent[i] !== 0 && s.parent[i] !== 1) return { ok: false, error: `样本「${s.name}」前代含非二值格 idx=${i}` };
      if (s.child[i] !== 0 && s.child[i] !== 1) return { ok: false, error: `样本「${s.name}」后代含非二值格 idx=${i}` };
      if (s.observed[i] !== 0 && s.observed[i] !== 1) return { ok: false, error: `样本「${s.name}」掩码含非二值格 idx=${i}` };
    }
    if (seen.has(s.id)) return { ok: false, error: `样本 id 重复：${s.id}` };
    seen.add(s.id);
  }
  return { ok: true };
}

/** 取前代 3×3 局部输入（行优先 9 格，中心为本格；fixed0 域外补 0；torus 取模）。 */
export function extractLocalInput(
  parent: CellGrid,
  x: number,
  y: number,
  width: number,
  height: number,
  boundary: BoundaryMode,
): number[] {
  const out: number[] = new Array<number>(9);
  let k = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      let nx = x + dx;
      let ny = y + dy;
      if (boundary === 'torus') {
        nx = ((nx % width) + width) % width;
        ny = ((ny % height) + height) % height;
        out[k++] = parent[ny * width + nx];
      } else if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
        out[k++] = 0; // 固定域外恒为 0
      } else {
        out[k++] = parent[ny * width + nx];
      }
    }
  }
  return out;
}

/**
 * 为全部样本构建逐格证据。mask=0 的格严格跳过（不读 child 占位值）。
 */
export function buildEvidence(samples: InferenceSample[]): CellEvidence[] {
  const check = validateSamples(samples);
  if (!check.ok) throw new Error(check.error);
  const { width, height, boundary } = samples[0];
  const evidence: CellEvidence[] = [];

  for (const s of samples) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = y * width + x;
        if (s.observed[index] !== 1) continue; // 未知格：不填 0、不产生约束
        const parentSelf = (s.parent[index] ? 1 : 0) as 0 | 1;
        const n = neighborCountAt(s.parent, x, y, width, height, boundary);
        const family = parentSelf === 1 ? 'S' : 'B';
        const bit = makeBitIndex(family, n);
        const observedChild = (s.child[index] ? 1 : 0) as 0 | 1;
        evidence.push({
          sampleId: s.id,
          sampleName: s.name,
          x,
          y,
          index,
          parentSelf,
          neighborCount: n,
          bit,
          observedChild,
          requiredBit: observedChild, // 后代观测 1 → 该位必须 1；观测 0 → 该位必须 0
          localInput: extractLocalInput(s.parent, x, y, width, height, boundary),
        });
      }
    }
  }
  return evidence;
}

/**
 * 把逐格证据归并为 18 位状态 + 冲突清单。
 * 同一位的同向要求只更新计数（重复样本全部保留在 evidence 中），反向要求产生冲突，
 * 冲突双方的每一条证据都进入 BitConflict，绝不丢图、绝不按多数票吞掉少数。
 *
 * 两类冲突都显式列出、都阻止候选枚举：
 * - observation：已观测格自身对同一位提出 0 与 1 两种要求（双方证据都保留）；
 * - lock：用户锁值与观测要求相反（保留与锁相反的全部观测格及其共同局部输入）。
 */
export function mergeBitStates(
  evidence: CellEvidence[],
  locks: Array<0 | 1 | null>,
): { bitStates: BitState[]; conflicts: BitConflict[]; fixedBits: Map<number, 0 | 1> } {
  if (locks.length !== RULE_BIT_COUNT) throw new Error(`锁数组长度必须为 ${RULE_BIT_COUNT}`);
  const bitStates: BitState[] = Array.from({ length: RULE_BIT_COUNT }, (_, bit) => ({
    bit,
    observed: null,
    locked: locks[bit] ?? null,
    evidenceCount: 0,
    requireOneCount: 0,
    requireZeroCount: 0,
    lockConflict: false,
  }));
  const conflicts: BitConflict[] = [];
  const fixedBits = new Map<number, 0 | 1>();
  const byBit: Array<{ one: CellEvidence[]; zero: CellEvidence[] }> = Array.from(
    { length: RULE_BIT_COUNT },
    () => ({ one: [], zero: [] }),
  );

  for (const e of evidence) {
    const st = bitStates[e.bit];
    st.evidenceCount++;
    if (e.requiredBit === 1) {
      st.requireOneCount++;
      byBit[e.bit].one.push(e);
    } else {
      st.requireZeroCount++;
      byBit[e.bit].zero.push(e);
    }
  }

  for (let bit = 0; bit < RULE_BIT_COUNT; bit++) {
    const { one, zero } = byBit[bit];
    const st = bitStates[bit];
    if (one.length > 0 && zero.length > 0) {
      // 观测内部矛盾：同位相反要求，双方证据都列出。
      st.observed = null;
      conflicts.push({ bit, kind: 'observation', requireOne: one, requireZero: zero });
      continue;
    }
    if (one.length > 0) st.observed = 1;
    else if (zero.length > 0) st.observed = 0;

    if (st.locked !== null && st.observed !== null && st.locked !== st.observed) {
      // 锁与观测相反：列出与锁冲突的观测格（含共同局部输入），锁值单独标注。
      st.lockConflict = true;
      conflicts.push({
        bit,
        kind: 'lock',
        lockValue: st.locked,
        requireOne: st.locked === 0 ? one : [],
        requireZero: st.locked === 1 ? zero : [],
      });
    }
  }

  // 钉死位：无冲突时，锁优先；否则取观测值；冲突位绝不进入 fixedBits。
  const conflictBits = new Set(conflicts.map((c) => c.bit));
  for (let bit = 0; bit < RULE_BIT_COUNT; bit++) {
    if (conflictBits.has(bit)) continue;
    const st = bitStates[bit];
    if (st.locked !== null) fixedBits.set(bit, st.locked);
    else if (st.observed !== null) fixedBits.set(bit, st.observed);
  }

  return { bitStates, conflicts, fixedBits };
}
