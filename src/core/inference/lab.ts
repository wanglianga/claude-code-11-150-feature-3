/**
 * InferenceLab —— 与框架无关的 B/S 反推实验状态机。
 *
 * 核心纪律（对应题目要求）：
 * 1. 样本资产（前代/后代/掩码）、锁、参考 B/S 任一变化都使当前报告过期（stale）：
 *    改前代或边界会重建全部局部约束，旧候选绝不套用到新样本（指纹不符即拒绝展示为现行结论）。
 * 2. 计算可中止：cancelToken 在证据/复算循环代首生效；中止后状态为 cancelled 而非伪造部分候选，
 *    恢复 = 用同一份样本资产重新纯函数复算，结果与一次跑完完全相同。
 * 3. 采用候选只在 Workbench 另开“基础运行”（空初态、候选规则、同尺寸边界），不覆盖原参考运行。
 * 4. 手动试自由位只产生临时试算候选，不写回约束、不改变观测结论与候选总数。
 */
import { Workbench } from '../workbench';
import { ruleCode } from '../rule';
import {
  bitsFromRule,
  buildValidationWorlds,
  candidateTotal,
  canonicalInputText,
  evolveValidationWorld,
  fingerprintOf,
  ruleFromBits,
  validateCandidateAgainstSamples,
} from './candidates';
import { emptyReport, InferenceCancelled, runInference } from './runner';
import { cloneSample, makeBlankSample, makeSampleId } from './samples';
import {
  RULE_BIT_COUNT,
  type AdoptionRecord,
  type InferenceReport,
  type InferenceSample,
  type RecommendStrategy,
  type ValidationEvolution,
  type ValidationWorld,
} from './types';
import type { BoundaryMode, CellGrid, Rule } from '../types';

export type LabStatus = 'idle' | 'running' | 'cancelled' | 'error' | 'stale';

export interface LabProgress {
  done: number;
  total: number;
  phase: string;
}

let adoptionSeq = 0;
function makeAdoptionId(): string {
  adoptionSeq = (adoptionSeq + 1) % 1_000_000;
  return `infer_adopt_${Date.now().toString(36)}_${adoptionSeq.toString(36)}`;
}

export class InferenceLab {
  width: number;
  height: number;
  boundary: BoundaryMode;
  samples: InferenceSample[] = [];
  locks: Array<0 | 1 | null> = new Array<0 | 1 | null>(RULE_BIT_COUNT).fill(null);
  referenceBits: Array<0 | 1>;

  status: LabStatus = 'idle';
  progress: LabProgress = { done: 0, total: 0, phase: '' };
  error: string | null = null;
  /** 最近一次成功计算的报告；指纹与当前输入不一致时不得作为现行结论。 */
  report: InferenceReport | null = null;
  reportFingerprint: string | null = null;
  adoptions: AdoptionRecord[] = [];
  /** 自由位手动试算覆盖（仅允许自由位；不写回约束）。 */
  trialOverrides = new Map<number, 0 | 1>();
  /** 验证世界演化缓存：键 = 位串 + 世界 + 代数。 */
  validationCache = new Map<string, ValidationEvolution>();

  revision = 0;
  /** 输入纪元：任何样本/锁/参考变化 +1，使在途异步结果过期。 */
  epoch = 0;
  private token: { cancelled: boolean } | null = null;
  private listeners = new Set<() => void>();

  constructor(width = 8, height = 8, boundary: BoundaryMode = 'torus', referenceRule: Rule = { birth: [0, 1, 2, 3, 4, 5, 6, 7, 8], survival: [0, 1, 2, 3, 4, 5, 6, 7, 8] }) {
    this.width = width;
    this.height = height;
    this.boundary = boundary;
    this.referenceBits = bitsFromRule(referenceRule);
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit(): void {
    this.revision++;
    for (const fn of this.listeners) fn();
  }

  /** 当前输入指纹（样本/锁/参考/边界/尺寸的逐格敏感哈希）。 */
  currentFingerprint(): string {
    if (this.samples.length === 0) {
      return fingerprintOf(
        canonicalInputText({
          samples: [makeBlankSample(this.width, this.height, this.boundary, '__empty_probe__', 0)],
          locks: this.locks,
          referenceBits: this.referenceBits,
        }),
      );
    }
    return fingerprintOf(canonicalInputText({ samples: this.samples, locks: this.locks, referenceBits: this.referenceBits }));
  }

  /** 报告是否与当前输入一致（不一致即过期，旧候选不能套新样本）。 */
  get isReportCurrent(): boolean {
    return this.report !== null && this.reportFingerprint === this.currentFingerprint();
  }

  get hasSamples(): boolean {
    return this.samples.length > 0;
  }

  get observedCellCount(): number {
    let n = 0;
    for (const s of this.samples) for (const m of s.observed) n += m;
    return n;
  }

  private mutate(): void {
    this.epoch++;
    if (this.status === 'running') this.token!.cancelled = true;
    this.status = 'stale';
    this.error = null;
    this.validationCache.clear(); // 输入变化，旧演化缓存失效
    this.emit();
  }

  // ---------- 样本资产编辑 ----------

  addSample(name?: string): InferenceSample {
    const s = makeBlankSample(this.width, this.height, this.boundary, name ?? `样本 ${this.samples.length + 1}`);
    this.samples.push(s);
    this.mutate();
    return s;
  }

  removeSample(id: string): void {
    const before = this.samples.length;
    this.samples = this.samples.filter((s) => s.id !== id);
    if (this.samples.length !== before) this.mutate();
  }

  /** 整体替换样本（导入/重开）。 */
  replaceSamples(samples: InferenceSample[]): void {
    this.samples = samples.map(cloneSample);
    this.width = this.samples[0]?.width ?? this.width;
    this.height = this.samples[0]?.height ?? this.height;
    this.boundary = this.samples[0]?.boundary ?? this.boundary;
    this.trialOverrides.clear();
    this.mutate();
  }

  /**
   * 编辑前代网格（画笔/橡皮/矩形提交）。前代必须保持完整二值；
   * 改动后八邻计数可能全面变化 → 全部约束重建、报告过期。
   */
  updateParentGrid(sampleId: string, next: CellGrid): void {
    const s = this.requireSample(sampleId);
    if (next.length !== this.width * this.height) throw new Error('前代网格尺寸不符');
    s.parent = next.slice();
    this.mutate();
  }

  /** 切换边界（全部样本同边界）；环面/固定语义不同 → 约束重建。 */
  setBoundary(boundary: BoundaryMode): void {
    if (boundary === this.boundary) return;
    this.boundary = boundary;
    for (const s of this.samples) s.boundary = boundary;
    this.mutate();
  }

  /**
   * 追加一笔实际后代观测：把若干格标记为已观测并写入真实观测值。
   * 只允许把 mask 0→1（新增观测）；已观测格的值可更正但需显式调用。
   * 绝不读取仍被 mask 隐藏的 child 占位值。
   */
  appendObservations(sampleId: string, cells: Array<{ index: number; value: 0 | 1 }>): void {
    const s = this.requireSample(sampleId);
    let changed = 0;
    for (const c of cells) {
      if (c.index < 0 || c.index >= s.child.length) continue;
      if (s.observed[c.index] !== 1 || s.child[c.index] !== c.value) changed++;
      s.observed[c.index] = 1;
      s.child[c.index] = c.value;
    }
    if (changed > 0) this.mutate();
  }

  /** 把某些已观测格撤回为未知（mask 1→0）；child 保留占位但不再参与约束。 */
  retractObservations(sampleId: string, indices: number[]): void {
    const s = this.requireSample(sampleId);
    let changed = 0;
    for (const i of indices) {
      if (i >= 0 && i < s.observed.length && s.observed[i] === 1) {
        s.observed[i] = 0;
        s.child[i] = 0;
        changed++;
      }
    }
    if (changed > 0) this.mutate();
  }

  clearAllObservations(sampleId: string): void {
    const s = this.requireSample(sampleId);
    s.observed.fill(0);
    s.child.fill(0);
    this.mutate();
  }

  // ---------- 锁与参考 ----------

  setLock(bit: number, value: 0 | 1 | null): void {
    if (bit < 0 || bit >= RULE_BIT_COUNT) throw new Error('规则位越界');
    if (this.locks[bit] === value) return;
    this.locks[bit] = value;
    this.mutate();
  }

  setReferenceRule(rule: Rule): void {
    this.referenceBits = bitsFromRule(rule);
    this.mutate(); // 汉明差推荐依赖参考位
  }

  // ---------- 计算（中止 / 恢复 / 重开） ----------

  cancel(): void {
    if (this.status === 'running' && this.token) {
      this.token.cancelled = true;
    }
  }

  /**
   * 运行/恢复反推。恢复时从头纯函数复算（样本资产已在内存/持久层保留），
   * 在途的旧纪元结果完成后会被丢弃，不会覆盖新输入的结论。
   */
  async recompute(onProgress?: (p: LabProgress) => void): Promise<InferenceReport> {
    if (this.samples.length === 0) throw new Error('尚无样本：请先新建或导入两代样本');
    const myEpoch = this.epoch;
    const token = { cancelled: false };
    this.token = token;
    this.status = 'running';
    this.error = null;
    this.progress = { done: 0, total: 0, phase: '开始' };
    this.emit();

    try {
      const report = await runInference(
        {
          samples: this.samples.map(cloneSample),
          locks: [...this.locks],
          referenceBits: [...this.referenceBits],
          boundary: this.boundary,
          width: this.width,
          height: this.height,
        },
        {
          cancelToken: token,
          yieldEvery: 4096,
          onProgress: (done, total, phase) => {
            if (myEpoch !== this.epoch || token.cancelled) return;
            this.progress = { done, total, phase };
            onProgress?.(this.progress);
            this.emit();
          },
        },
      );
      // 纪元不符：计算期间输入已变化，丢弃旧结果（旧候选不套新样本）。
      if (myEpoch !== this.epoch || token.cancelled) {
        this.status = 'stale';
        this.emit();
        return report;
      }
      this.report = report;
      this.reportFingerprint = report.fingerprint;
      this.status = 'idle';
      this.progress = { done: report.observedCellCount, total: report.observedCellCount, phase: '完成' };
      this.trialOverrides.clear();
      this.emit();
      return report;
    } catch (err) {
      if (err instanceof InferenceCancelled || token.cancelled) {
        if (myEpoch === this.epoch) {
          this.status = 'cancelled';
          this.error = `已于 ${err instanceof InferenceCancelled ? `${err.done}/${err.total}` : '中途'} 中止；样本资产保留，可点击恢复重新复算。`;
        }
        this.emit();
        throw err;
      }
      if (myEpoch === this.epoch) {
        this.status = 'error';
        this.error = (err as Error).message;
      }
      this.emit();
      throw err;
    } finally {
      if (this.token === token) this.token = null;
    }
  }

  /** 无样本时的空报告（UI 初始位状态展示用）。 */
  previewEmptyReport(): InferenceReport | null {
    if (this.samples.length === 0) return null;
    return emptyReport({
      samples: this.samples.map(cloneSample),
      locks: [...this.locks],
      referenceBits: [...this.referenceBits],
      boundary: this.boundary,
      width: this.width,
      height: this.height,
    });
  }

  // ---------- 自由位手动试算（不改观测结论） ----------

  /** 设置/清除某个自由位的试算值；非自由位拒绝（钉死位不能试）。 */
  setTrialOverride(bit: number, value: 0 | 1 | null): void {
    const report = this.currentReport();
    if (!report) throw new Error('请先完成一次反推再试算自由位');
    if (!report.freeBits.includes(bit)) throw new Error('该位已被观测/锁钉死，不能手动试算');
    if (value === null) this.trialOverrides.delete(bit);
    else this.trialOverrides.set(bit, value);
    this.emit();
  }

  /** 以稀疏推荐为底 + 试算覆盖构造临时候选；不修改任何约束。 */
  buildTrialBits(): Array<0 | 1> | null {
    const report = this.currentReport();
    if (!report) return null;
    const base = report.recommendations['sparse-first']?.bits;
    if (!base) return null;
    const bits = [...base];
    for (const [bit, v] of this.trialOverrides) bits[bit] = v;
    return bits;
  }

  /** 清除全部自由位试算覆盖（触发修订通知）。 */
  clearTrialOverrides(): void {
    if (this.trialOverrides.size === 0) return;
    this.trialOverrides.clear();
    this.emit();
  }

  /** 试算候选的独立复算结论（应仍满足全部观测；若不满足说明试到了与观测冲突的组合——理论上自由位不会）。 */
  evaluateTrial(): { bits: Array<0 | 1>; ok: boolean; failureCount: number } | null {
    const bits = this.buildTrialBits();
    if (!bits) return null;
    const verdict = validateCandidateAgainstSamples(bits, this.samples);
    return { bits, ok: verdict.ok, failureCount: verdict.failures.length };
  }

  // ---------- 验证世界真实演化 ----------

  validationWorlds(): ValidationWorld[] {
    return buildValidationWorlds(this.width, this.height, this.boundary);
  }

  evolveForValidation(bits: Array<0 | 1>, generations: number): ValidationEvolution[] {
    const rule = ruleFromBits(bits);
    const out: ValidationEvolution[] = [];
    for (const world of this.validationWorlds()) {
      const key = `${bits.join('')}|${world.kind}|${generations}`;
      let evo = this.validationCache.get(key);
      if (!evo) {
        evo = evolveValidationWorld(world, rule, generations);
        this.validationCache.set(key, evo);
      }
      out.push(evo);
    }
    return out;
  }

  // ---------- 采用：另开基础运行，不覆盖原参考 ----------

  adopt(strategy: RecommendStrategy, wb: Workbench): AdoptionRecord {
    const report = this.currentReport();
    const rec = report?.recommendations[strategy];
    if (!report || !rec) throw new Error('当前没有通过全部观测的推荐候选可采用（可能存在冲突或尚未完成计算）');
    // 基础运行：同尺寸/边界、空初态、候选规则；原参考运行保持不动。
    const initial: CellGrid = new Uint8Array(this.width * this.height);
    const run = wb.createRun({
      name: `反推采用 · ${ruleCode(rec.rule)} · ${strategy === 'hamming-first' ? '策略甲(汉明优先)' : '策略乙(稀疏优先)'}`,
      config: { width: this.width, height: this.height, boundary: this.boundary, rule: { birth: [...rec.rule.birth], survival: [...rec.rule.survival] } },
      initial,
      editKind: 'import',
      editLabel: '反推候选采用（基础空世界运行）',
    });
    const record: AdoptionRecord = {
      id: makeAdoptionId(),
      adoptedAt: Date.now(),
      strategy,
      bits: [...rec.bits],
      rule: { birth: [...rec.rule.birth], survival: [...rec.rule.survival] },
      fingerprint: report.fingerprint,
      sampleCount: report.sampleCount,
      candidateCount: report.candidateCount,
      runId: run.id,
      note: '采用只另开空初态基础运行；原参考运行未被覆盖。验证世界演化在反推面板内独立展示。',
    };
    this.adoptions = [record, ...this.adoptions];
    this.emit();
    return record;
  }

  // ---------- 持久化快照（IDB / JSON 桥接） ----------

  snapshot(): {
    width: number;
    height: number;
    boundary: BoundaryMode;
    locks: Array<0 | 1 | null>;
    referenceBits: Array<0 | 1>;
    samples: InferenceSample[];
    adoptions: AdoptionRecord[];
  } {
    return {
      width: this.width,
      height: this.height,
      boundary: this.boundary,
      locks: [...this.locks],
      referenceBits: [...this.referenceBits],
      samples: this.samples.map(cloneSample),
      adoptions: this.adoptions.map((a) => ({ ...a, bits: [...a.bits], rule: { birth: [...a.rule.birth], survival: [...a.rule.survival] } })),
    };
  }

  restore(snap: ReturnType<InferenceLab['snapshot']>): void {
    this.width = snap.width;
    this.height = snap.height;
    this.boundary = snap.boundary;
    this.locks = [...snap.locks];
    this.referenceBits = [...snap.referenceBits];
    this.samples = snap.samples.map(cloneSample);
    this.adoptions = snap.adoptions.map((a) => ({ ...a }));
    this.report = null;
    this.reportFingerprint = null;
    this.status = 'stale';
    this.error = null;
    this.trialOverrides.clear();
    this.validationCache.clear();
    this.epoch++;
    this.emit();
  }

  // ---------- 内部工具 ----------

  private requireSample(id: string): InferenceSample {
    const s = this.samples.find((x) => x.id === id);
    if (!s) throw new Error(`样本不存在：${id}`);
    return s;
  }

  /** 取与当前输入一致的报告；过期/无报告返回 null。 */
  currentReport(): InferenceReport | null {
    return this.isReportCurrent ? this.report : null;
  }

  /** 当前候选数（过期时给出 null，避免把旧空间说成新输入的结论）。 */
  currentCandidateCount(): number | null {
    const r = this.currentReport();
    return r ? r.candidateCount : null;
  }

  /** 自由位数（仅现行报告有效）。 */
  currentFreeBitCount(): number | null {
    const r = this.currentReport();
    return r ? r.freeBits.length : null;
  }

  /** 候选数的 2^n 表达（用于“为什么非唯一”的解释）。 */
  candidateExpression(): string | null {
    const r = this.currentReport();
    if (!r) return null;
    const n = r.freeBits.length;
    return n === 0 ? '2^0 = 1（无自由位，规则被全部钉死）' : `2^${n} = ${candidateTotal(r.freeBits).toLocaleString()}`;
  }

  /** 用新 id 复制样本（重复样本实验用；内容相同但资产独立）。 */
  duplicateSample(id: string): InferenceSample | null {
    const s = this.samples.find((x) => x.id === id);
    if (!s) return null;
    const copy = cloneSample(s);
    copy.id = makeSampleId();
    copy.name = `${s.name}（副本）`;
    copy.createdAt = Date.now();
    this.samples.push(copy);
    this.mutate();
    return copy;
  }
}
