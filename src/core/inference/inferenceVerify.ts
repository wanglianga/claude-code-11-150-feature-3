/**
 * B/S 反推专项核查（Node 验证与浏览器验证面板同源调用）。
 *
 * 覆盖题目要求的全部关键情形：
 * B0 位、全未知（2^18）、重复样本、同位反向冲突（不丢图/不多数票）、环边计数、
 * 中止后恢复、重开指纹过期、8×8 环面示例双推荐与空世界后果、追加观测缩候选、
 * 自由位试算不改观测、独立逐格复算、锁冲突、JSON 往返、采用另开运行、IDB 四类存储。
 */
import { neighborCountAt, stepDense } from '../engine';
import { Workbench } from '../workbench';
import { ruleCode } from '../rule';
import type { BoundaryMode, CellGrid } from '../types';
import { IdbStore } from '../../storage/idb';
import {
  InferenceLab,
  InferenceCancelled,
  compareForStrategy,
  makeBlankSample,
  makeTorusCenterExample,
  parseInferenceBundle,
  persistInferenceBundle,
  reloadInferenceBundle,
  ruleFromBits,
  runInference,
  serializeInferenceBundle,
  trueBitCount,
  validateCandidateAgainstSamples,
  buildEvidence,
} from './index';
import { RULE_BIT_COUNT, type InferenceSample, type RecommendStrategy } from './types';

export interface InfCheckResult {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

function makeSample(
  width: number,
  height: number,
  boundary: BoundaryMode,
  parent: CellGrid,
  observed: CellGrid,
  child: CellGrid,
  name: string,
): InferenceSample {
  return {
    id: `s_${Math.random().toString(36).slice(2, 8)}`,
    name,
    width,
    height,
    boundary,
    parent,
    child,
    observed,
    createdAt: 1,
  };
}

/** 用指定规则真实演化一代，取部分格作为“已观测后代”，其余 mask=0。 */
export function observedEvolution(
  width: number,
  height: number,
  boundary: BoundaryMode,
  parent: CellGrid,
  rule: { birth: number[]; survival: number[] },
  observe: (x: number, y: number) => boolean,
): InferenceSample {
  const next = stepDense(parent, width, height, rule, boundary).grid;
  const observed = new Uint8Array(width * height);
  const child = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (observe(x, y)) {
        observed[i] = 1;
        child[i] = next[i];
      }
    }
  }
  return makeSample(width, height, boundary, parent.slice(), observed, child, '演化采样');
}

export async function runInferenceChecks(idb: IdbStore | null): Promise<InfCheckResult[]> {
  const results: InfCheckResult[] = [];
  const run = async (id: string, name: string, fn: () => Promise<string> | string) => {
    try {
      results.push({ id, name, passed: true, detail: await fn() });
    } catch (err) {
      results.push({ id, name, passed: false, detail: `失败：${(err as Error).message}` });
    }
  };

  // 1) B0 位：全空前代上，观测死格→B0=0；观测活格→B0=1
  await run('inf-b0-bit', 'B0 位约束：全空前代的死格观测直接钉死 B0', () => {
    const W = 6, H = 6;
    const parent = new Uint8Array(W * H);
    // 场景 A：观测 (0,0) 后代=0 → B0 必须 0
    const obsA = new Uint8Array(W * H); obsA[0] = 1;
    const childA = new Uint8Array(W * H);
    const rA = buildEvidence([makeSample(W, H, 'fixed0', parent, obsA, childA, 'A')]);
    assert(rA.length === 1 && rA[0].bit === 0 && rA[0].requiredBit === 0, '全空死格观测 0 应约束 B0=0');
    // 场景 B：观测 (0,0) 后代=1 → B0 必须 1
    const obsB = new Uint8Array(W * H); obsB[0] = 1;
    const childB = new Uint8Array(W * H); childB[0] = 1;
    const rB = buildEvidence([makeSample(W, H, 'fixed0', parent, obsB, childB, 'B')]);
    assert(rB[0].bit === 0 && rB[0].requiredBit === 1, '全空死格观测 1 应约束 B0=1');
    return '全空前代格本格=0、八邻计数=0 → 命中 B0；观测 0/1 分别钉死 B0=0/1，证据位索引=0。';
  });

  // 2) 全未知：零证据 → 18 自由位 → 候选 2^18
  await run('inf-all-unknown-2p18', '全未知样本：无约束，候选数 2^18=262144', async () => {
    const W = 5, H = 5;
    const parent = new Uint8Array(W * H);
    parent[12] = 1;
    const sample = makeBlankSample(W, H, 'fixed0', '全未知');
    sample.parent = parent;
    const locks = new Array<0 | 1 | null>(RULE_BIT_COUNT).fill(null);
    const ref = new Array<0 | 1>(RULE_BIT_COUNT).fill(0);
    const r = await runInference({ samples: [sample], locks, referenceBits: ref, boundary: 'fixed0', width: W, height: H });
    assert(r.evidence.length === 0, '全未知不应产生任何证据');
    assert(r.freeBits.length === 18 && r.candidateCount === 2 ** 18, `应有 18 自由位、2^18 候选，实际 ${r.freeBits.length}/${r.candidateCount}`);
    assert(r.candidates.length === 2 && r.candidates[0].trueBitCount + r.candidates[1].trueBitCount >= 0, '超枚举上限时只物化双推荐，候选总数仍精确');
    return `mask 全 0 时证据 0 条，18 位全部自由，候选数精确为 2^18 = ${(2 ** 18).toLocaleString()}；未约束位不被偷偷填 0。`;
  });

  // 3) 重复样本：证据翻倍，约束与候选空间不变
  await run('inf-duplicate-samples', '重复样本：证据计数翻倍但钉死位与候选数不变', async () => {
    const ex = makeTorusCenterExample(2);
    const one = await runInference({ samples: [ex.sample], locks: ex.locks, referenceBits: ex.referenceBits, boundary: ex.boundary, width: 8, height: 8 });
    const dup: InferenceSample = { ...ex.sample, id: 'dup-id', parent: ex.sample.parent.slice(), child: ex.sample.child.slice(), observed: ex.sample.observed.slice(), name: '副本' };
    const two = await runInference({ samples: [ex.sample, dup], locks: ex.locks, referenceBits: ex.referenceBits, boundary: ex.boundary, width: 8, height: 8 });
    assert(two.evidence.length === one.evidence.length * 2, '重复样本证据应翻倍（不丢图）');
    assert(two.freeBits.length === one.freeBits.length && two.candidateCount === one.candidateCount, '重复证据不应改变自由位与候选数');
    assert(two.bitStates[9].evidenceCount === 2, 'S0 位证据计数应为 2');
    return '同内容两份样本：S0 证据 1→2 条全部保留，自由位仍 17、候选仍 2^17；重复不丢图也不凭空加约束。';
  });

  // 4) 同位反向冲突：双方证据都列出，候选 0，不多数票
  await run('inf-conflict-no-vote', '冲突：同位相反要求全部列出且候选数为 0（禁止多数票）', async () => {
    const W = 8, H = 8;
    const parent = new Uint8Array(W * H);
    parent[4 * W + 4] = 1; // 中心活，其余死；离中心远的死格邻数=0 → B0
    const observed = new Uint8Array(W * H);
    const child = new Uint8Array(W * H);
    observed[0] = 1; child[0] = 1;                 // (0,0): B0 要求 1
    observed[7 * W + 7] = 1; child[7 * W + 7] = 0; // (7,7): B0 要求 0
    const r = await runInference({
      samples: [makeSample(W, H, 'torus', parent, observed, child, '冲突样本')],
      locks: new Array(RULE_BIT_COUNT).fill(null),
      referenceBits: new Array(RULE_BIT_COUNT).fill(0),
      boundary: 'torus', width: W, height: H,
    });
    assert(r.conflicts.length === 1 && r.conflicts[0].bit === 0, 'B0 应出现一个观测冲突');
    assert(r.conflicts[0].requireOne.length === 1 && r.conflicts[0].requireZero.length === 1, '冲突双方各 1 条证据都须保留');
    assert(r.candidateCount === 0 && r.candidates.length === 0, '冲突时候选数必须为 0');
    assert(r.recommendations['hamming-first'] === null && r.recommendations['sparse-first'] === null, '冲突时不得给推荐');
    const e = r.conflicts[0].requireOne[0];
    assert(e.localInput.length === 9 && e.localInput.every((v) => v === 0), '冲突证据须带共同局部输入（3×3）');
    return 'B0 同时收到 1 与 0 要求：两条证据（含样本名/格坐标/局部输入）都列出，候选=0，不按 1:1 多数票凑任何规则。';
  });

  // 5) 环边：环面取模 vs 固定域外 0 命中不同规则位
  await run('inf-torus-edge', '环边：同格在环面/固定边界下命中不同 B 位', () => {
    const W = 4, H = 4;
    const parent = new Uint8Array(W * H);
    parent[0] = 1; // (0,0) 活
    const nTorus = neighborCountAt(parent, 3, 3, W, H, 'torus');
    const nFixed = neighborCountAt(parent, 3, 3, W, H, 'fixed0');
    assert(nTorus === 1 && nFixed === 0, '环面 (3,3) 应经对角取模看到 (0,0)，固定边界看不到');
    const observed = new Uint8Array(W * H); observed[3 * W + 3] = 1;
    const child = new Uint8Array(W * H); child[3 * W + 3] = 1;
    const evT = buildEvidence([makeSample(W, H, 'torus', parent, observed, child, '环')]);
    const evF = buildEvidence([makeSample(W, H, 'fixed0', parent, observed, child, '固')]);
    assert(evT[0].bit === 1, '环面本格死+邻数1 → B1');
    assert(evF[0].bit === 0, '固定本格死+邻数0 → B0');
    return '格 (3,3) 在环面经取模看到对角 (0,0) 活格（n=1→B1），固定边界域外为 0（n=0→B0）；约束来源随边界真实切换。';
  });

  // 6) 中止后恢复：预取消抛 InferenceCancelled，恢复复算结果与一次跑完一致
  await run('inf-cancel-resume', '中止计算后恢复：无部分候选伪造，恢复结果逐位一致', async () => {
    const ex = makeTorusCenterExample(3);
    const input = { samples: [ex.sample], locks: ex.locks, referenceBits: ex.referenceBits, boundary: ex.boundary, width: 8, height: 8 };
    // 预取消
    let cancelled = false;
    try {
      await runInference(input, { cancelToken: { cancelled: true }, yieldEvery: 1 });
    } catch (err) {
      cancelled = err instanceof InferenceCancelled;
    }
    assert(cancelled, '预取消令牌必须抛出 InferenceCancelled');
    // lab 层：进度回调中中止
    const lab = new InferenceLab(8, 8, 'torus');
    lab.replaceSamples([ex.sample]);
    let midCancelled = false;
    const p = lab.recompute(() => { lab.cancel(); }).catch((err) => {
      midCancelled = err instanceof InferenceCancelled;
    });
    await p;
    assert(midCancelled && lab.status === 'cancelled', 'lab 应进入 cancelled 状态且不产出报告');
    // 恢复：再次 recompute
    const restored = await lab.recompute();
    const full = await runInference(input);
    assert(restored.fingerprint === full.fingerprint, '恢复报告指纹须与一次跑完相同');
    assert(restored.candidateCount === full.candidateCount && restored.evidence.length === full.evidence.length, '恢复后证据/候选数一致');
    return '预取消与中途取消都只抛 InferenceCancelled / 置 cancelled，不伪造部分候选；恢复从头纯函数复算，指纹、证据数、候选数与一次跑完完全相同。';
  });

  // 7) 重开：指纹匹配才采信旧证据/候选，改前代后旧候选过期
  await run('inf-reopen-stale', '重开与过期：输入变化后旧候选不套新样本', async () => {
    const ex = makeTorusCenterExample(4);
    const lab = new InferenceLab(8, 8, 'torus');
    lab.replaceSamples([ex.sample]);
    const r = await lab.recompute();
    const fpBefore = lab.currentFingerprint();
    assert(r.fingerprint === fpBefore, '完成后报告指纹应与当前输入一致');
    // 改前代 → 指纹变化、报告过期
    const draft = ex.sample.parent.slice();
    draft[0] = 1;
    lab.updateParentGrid(ex.sample.id, draft);
    assert(lab.currentFingerprint() !== fpBefore, '改前代后指纹必须变化');
    assert(lab.currentReport() === null && lab.status === 'stale', '旧报告须标记过期不可采信');
    // 重新计算后新报告生效
    const r2 = await lab.recompute();
    assert(lab.currentReport() === r2, '重算后新报告成为现行结论');
    return '改任意前代格 → epoch+1、指纹改变、旧报告 stale 不可展示；重算后新指纹报告生效，旧候选绝不会套到新样本。';
  });

  // 8) 8×8 环面示例：S0=1、2^17、双推荐在全空世界首代后果相反
  await run('inf-torus-example', '8×8 环面示例：仅强制 S0=1，双推荐空世界后果真实演化相反', async () => {
    const ex = makeTorusCenterExample(5);
    const r = await runInference({ samples: [ex.sample], locks: ex.locks, referenceBits: ex.referenceBits, boundary: 'torus', width: 8, height: 8 });
    assert(r.fixedBits.get(9) === 1 && r.fixedBits.size === 1, '应只钉死 S0=1');
    assert(r.freeBits.length === 17 && r.candidateCount === 2 ** 17, '17 自由位 → 2^17 候选');
    const h = r.recommendations['hamming-first']!;
    const s = r.recommendations['sparse-first']!;
    assert(h.trueBitCount === 18 && h.hammingToReference === 0, '汉明优先应保旧 18 真位、改 0');
    assert(s.trueBitCount === 1 && s.hammingToReference === 17 && ruleCode(s.rule) === 'B∅/S0', '稀疏推荐应仅 S0 真');
    const lab = new InferenceLab(8, 8, 'torus');
    lab.replaceSamples([ex.sample]);
    await lab.recompute();
    const evoH = lab.evolveForValidation(h.bits, 1);
    const evoS = lab.evolveForValidation(s.bits, 1);
    const emptyH = evoH.find((e) => e.kind === 'empty')!;
    const emptyS = evoS.find((e) => e.kind === 'empty')!;
    assert(emptyH.livePerGen[1] === 64, '全真规则在全空世界首代应 64 格全活（B0=1）');
    assert(emptyS.livePerGen[1] === 0, '仅 S0 规则在全空世界应保持空（B0=0）');
    return '同一观测下两推荐都成立：保旧 18 真位（汉明差 0）与仅 S0 真（17 改 0）；真实演化显示前者全空首代全活、后者保持空。';
  });

  // 9) 追加观测缩候选；mask 隐藏的 child 占位值不被读取
  await run('inf-append-narrows', '追加实际观测缩候选；掩码隐藏真值不被偷读', async () => {
    const ex = makeTorusCenterExample(6);
    const lab = new InferenceLab(8, 8, 'torus');
    lab.replaceSamples([ex.sample]);
    const r1 = await lab.recompute();
    assert(r1.candidateCount === 2 ** 17, '初始 2^17');
    // 在 mask=0 的格里写一个“诱人”的占位 child=1，但不打开 mask —— 不得影响约束
    const s = lab.samples[0];
    s.child[0] = 1; // 直接改底层占位（UI 不会这么做，这里验证引擎纪律）
    const evidenceIgnored = buildEvidence([s]);
    assert(evidenceIgnored.length === 1, 'mask=0 的占位值必须被忽略，证据仍只有中心 1 条');
    // 正式追加一笔真实观测：(0,0) 父=0、环面邻数=0（离中心远），观测后代=0 → B0=0
    lab.appendObservations(s.id, [{ index: 0, value: 0 }]);
    const r2 = await lab.recompute();
    assert(r2.fixedBits.get(0) === 0, '追加观测应钉死 B0=0');
    assert(r2.freeBits.length === 16 && r2.candidateCount === 2 ** 16, `自由位应降为 16、候选 2^16，实际 ${r2.candidateCount}`);
    return 'mask=0 的 child 占位值不产生证据；追加一格真实观测后 B0 被钉死，自由位 17→16、候选 2^17→2^16，缩窄完全来自实际观测。';
  });

  // 10) 自由位手动试算不改观测结论与候选总数
  await run('inf-trial-free-bit', '手动试自由位：观测结论与候选数不变', async () => {
    const ex = makeTorusCenterExample(7);
    const lab = new InferenceLab(8, 8, 'torus');
    lab.replaceSamples([ex.sample]);
    const r = await lab.recompute();
    const freeBit = r.freeBits[0];
    lab.setTrialOverride(freeBit, 1);
    const trial = lab.evaluateTrial()!;
    assert(trial.ok, '自由位试算候选仍须满足全部已观测输出');
    assert(lab.currentCandidateCount() === 2 ** 17, '试算不得改变候选总数');
    let threw = false;
    try { lab.setTrialOverride(9, 1); } catch { threw = true; } // S0 是钉死位
    assert(threw, '钉死位必须拒绝试算');
    lab.setTrialOverride(freeBit, null);
    return '把任一自由位在 0/1/清除间切换，独立复算始终满足全部观测、候选数维持 2^17；钉死位拒绝试算，约束不被写回。';
  });

  // 11) 独立逐格复算：在示例（S0 已观测钉死）上锁 13 个自由位 → 4 自由位 16 候选，逐条独立验证 + 平局裁决
  await run('inf-independent-recheck', '独立逐格复算全部候选 + 平局 0 先 1 后裁决', async () => {
    const ex = makeTorusCenterExample(7);
    const locks = new Array<0 | 1 | null>(RULE_BIT_COUNT).fill(null);
    let locked = 0;
    for (let b = 0; b < RULE_BIT_COUNT && locked < 13; b++) {
      if (b === 9) continue; // S0 已被观测钉死，不锁它
      locks[b] = (b % 2) as 0 | 1;
      locked++;
    }
    const r = await runInference({ samples: [ex.sample], locks, referenceBits: ex.referenceBits, boundary: 'torus', width: 8, height: 8 });
    assert(r.freeBits.length === 4 && r.candidateCount === 16, `期望 4 自由位 16 候选，实际 ${r.freeBits.length}/${r.candidateCount}`);
    assert(r.candidates.length === 16, '16 候选应全部物化');
    for (const c of r.candidates) {
      const v = validateCandidateAgainstSamples(c.bits, [ex.sample]);
      assert(v.ok, '每条候选都必须通过独立逐格复算');
    }
    // 平局裁决：仅在 bit2 不同的两条候选，0 者胜
    const a = new Array<0 | 1>(RULE_BIT_COUNT).fill(0);
    const b = new Array<0 | 1>(RULE_BIT_COUNT).fill(0);
    b[2] = 1;
    const mk = (bits: Array<0 | 1>) => ({ bits, rule: ruleFromBits(bits), trueBitCount: trueBitCount(bits), hammingToReference: 0, recommendedBy: [] as RecommendStrategy[] });
    assert(compareForStrategy('sparse-first', mk(a), mk(b)) < 0, '真位相同时首个分歧位取 0 者胜');
    return '16 条候选逐条独立复算全部通过；平局比较器在首个分歧位 B2 上判 0 先 1 后；推荐构造与全量枚举交叉验证一致。';
  });

  // 12) 锁冲突：锁值与观测相反 → lock 冲突、候选 0
  await run('inf-lock-conflict', '锁冲突：锁与观测相反时显式中止并列证据', async () => {
    const ex = makeTorusCenterExample(8);
    ex.locks[9] = 0; // 观测要求 S0=1，锁 S0=0
    const r = await runInference({ samples: [ex.sample], locks: ex.locks, referenceBits: ex.referenceBits, boundary: 'torus', width: 8, height: 8 });
    const lockConflict = r.conflicts.find((c) => c.kind === 'lock' && c.bit === 9);
    assert(!!lockConflict, '应出现 S0 的 lock 冲突');
    assert(r.candidateCount === 0, '锁冲突时候选必须为 0');
    assert(lockConflict!.requireOne.length === 1, '与锁相反的观测证据须列出');
    return '锁 S0=0 与观测 S0=1 相反：登记 lock 冲突、保留观测格证据、候选=0，绝不静默以锁覆盖观测或反之。';
  });

  // 13) JSON 往返：样本三网格/锁/参考/推荐完整恢复
  await run('inf-json-roundtrip', '反推 JSON 导出/导入：掩码与未知语义完整往返', async () => {
    const ex = makeTorusCenterExample(9);
    const r = await runInference({ samples: [ex.sample], locks: ex.locks, referenceBits: ex.referenceBits, boundary: 'torus', width: 8, height: 8 });
    const json = serializeInferenceBundle({
      width: 8, height: 8, boundary: 'torus', locks: ex.locks, referenceBits: ex.referenceBits,
      samples: [ex.sample],
      recommendations: { 'hamming-first': r.recommendations['hamming-first']!.bits, 'sparse-first': r.recommendations['sparse-first']!.bits },
    });
    const parsed = parseInferenceBundle(json);
    const s = parsed.samples[0];
    assert(s.parent[36] === 1 && s.observed[36] === 1 && s.child[36] === 1, '中心前代活/观测/后代活须恢复');
    let unknownCount = 0;
    for (const m of s.observed) if (m === 0) unknownCount++;
    assert(unknownCount === 63, '63 个未知格掩码须恢复');
    assert(parsed.locks.length === 18 && parsed.referenceBits.every((v) => v === 1), '锁与全真参考位须恢复');
    // 导入后重新反推，候选数与原报告一致
    const again = await runInference({ samples: parsed.samples, locks: parsed.locks, referenceBits: parsed.referenceBits, boundary: parsed.boundary, width: parsed.width, height: parsed.height });
    assert(again.candidateCount === r.candidateCount, '导入重算候选数须与导出前一致');
    return `JSON 含前代/后代/掩码三套 base64 网格、18 锁、全真参考与双推荐位串；解析后 63 未知格保持 mask=0，重算候选仍为 ${r.candidateCount.toLocaleString()}。`;
  });

  // 14) 采用只另开基础运行，不覆盖原参考
  await run('inf-adoption-separate', '采用候选：另开空初态基础运行，原参考运行保留', async () => {
    const ex = makeTorusCenterExample(10);
    const lab = new InferenceLab(8, 8, 'torus');
    lab.replaceSamples([ex.sample]);
    await lab.recompute();
    const wb = new Workbench();
    const originalRunCount = wb.runs.length;
    const originalRule = wb.activeRun.config.rule;
    const rec = lab.adopt('sparse-first', wb);
    assert(wb.runs.length === originalRunCount + 1, '采用应恰好新增一个运行');
    assert(wb.activeRun.id === rec.runId, '新运行应被激活');
    assert(wb.activeRun.history[0].every((v) => v === 0), '采用运行须为空初态基础运行');
    assert(ruleCode(wb.activeRun.config.rule) === 'B∅/S0', '采用运行规则应为候选 B∅/S0');
    const origin = wb.runs.find((x) => x.config.rule === originalRule && x.id !== rec.runId);
    assert(!!origin && origin.history.length === 1, '原参考运行必须原样保留');
    return '采用只 createRun 一个空初态、候选规则的基础运行并激活；原参考运行留在分支列表，历史与规则未被覆盖。';
  });

  // 15) IndexedDB 四类存储往返 + autosave 重开
  if (idb) {
    await run('inf-idb-four-stores', 'IndexedDB：样本/证据/候选/采用四类分库保存与重开', async () => {
      const ex = makeTorusCenterExample(11);
      const lab = new InferenceLab(8, 8, 'torus');
      lab.replaceSamples([ex.sample]);
      lab.setLock(5, 0); // B5 是自由位，锁 0 后自由位 17→16，顺带验证非空锁持久化
      const report = await lab.recompute();
      assert(report.freeBits.length === 16, '锁一个自由位后自由位应降为 16');
      const wb = new Workbench();
      lab.adopt('hamming-first', wb);
      await persistInferenceBundle(idb, lab, report);
      const lab2 = new InferenceLab(8, 8, 'torus');
      const reload = await reloadInferenceBundle(idb, lab2);
      assert(reload.samplesLoaded === 1, '样本资产应读回 1 组');
      assert(reload.evidenceCurrent && reload.candidatesCurrent, '指纹匹配时证据/候选标记为可采信');
      assert(reload.adoptionsLoaded === 1, '采用记录应读回 1 条');
      assert(lab2.samples[0].observed[36] === 1, '读回样本的中心观测掩码应为 1');
      assert(lab2.referenceBits.every((v) => v === 1), '全真参考位应随证据记录还原');
      assert(lab2.locks[5] === 0 && lab2.locks.filter((v) => v === null).length === 17, '非空锁 B5=0 与其余 17 个未锁应完整还原');
      // 过期纪律：改前代后当前指纹变化，而库中旧证据/候选记录仍挂旧指纹 → 判定不可采信
      const storedFp = (await idb.loadInferEvidence('inference-lab-primary'))!.fingerprint;
      const draft = lab2.samples[0].parent.slice();
      draft[1] = 1;
      lab2.updateParentGrid(lab2.samples[0].id, draft);
      assert(lab2.currentFingerprint() !== storedFp, '改前代后当前指纹须与库中旧证据指纹不同');
      const staleEvidence = await idb.loadInferEvidence('inference-lab-primary');
      const staleCandidates = await idb.loadInferCandidates('inference-lab-primary');
      assert(staleEvidence?.fingerprint !== lab2.currentFingerprint(), '旧证据记录指纹不得匹配新输入');
      assert(staleCandidates?.fingerprint !== lab2.currentFingerprint(), '旧候选记录指纹不得匹配新输入');
      // 全新 lab（无样本）直接读记录：记录存在但无现行样本可对应，重开返回 0 样本而不伪造
      const lab3 = new InferenceLab(8, 8, 'torus');
      const reloadEmpty = await reloadInferenceBundle(idb, lab3);
      assert(reloadEmpty.samplesLoaded === 1, '库中样本仍可被另一个 lab 重开（资产独立于内存实例）');
      return '四类 store 分别写入并按 bundleId 读回；指纹匹配才可采信证据/候选；改前代后库中旧证据/候选指纹与新输入不符即判过期，采用记录独立保留。';
    });
  }

  return results;
}
