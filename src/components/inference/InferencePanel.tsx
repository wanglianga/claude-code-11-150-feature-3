/**
 * B/S 规则反推实验主面板。
 * 串联：样本资产（mini canvas + mask）→ 18 位约束来源/锁 → 冲突清单 →
 * 候选数 2^自由位与非唯一解释 → 双策略推荐与采用 → 两个独立验证世界真实演化 →
 * 自由位手动试算 → JSON 导入导出与 IndexedDB 四类持久化。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Workbench } from '../../core/workbench';
import {
  BIT_LABELS,
  InferenceCancelled,
  RECOMMEND_STRATEGY_LABELS,
  bitLabel,
  formatBitsLine,
  loadLabAutosave,
  makeTorusCenterExample,
  parseInferenceBundle,
  persistInferenceBundle,
  reloadInferenceBundle,
  saveLabAutosave,
  serializeInferenceBundle,
  type InferenceLab,
  type RecommendStrategy,
} from '../../core/inference';
import { ruleCode } from '../../core/rule';
import { idbStore } from '../../storage/idb';
import { downloadTextFile } from '../../core/codec';
import type { InferenceEditTool, ToastMsg } from '../../ui/types';
import { SampleEditor } from './SampleEditor';
import { ConstraintTable } from './ConstraintTable';
import { ConflictList } from './ConflictList';
import { ValidationWorlds } from './ValidationWorlds';
import { MiniGrid } from './MiniGrid';
import {
  IconAlert, IconCopy, IconDownload, IconInference, IconLock, IconPlus, IconRefresh,
  IconStop, IconTrash, IconUpload, IconWand,
} from '../icons';

interface Props {
  lab: InferenceLab;
  wb: Workbench;
  notify: (kind: ToastMsg['kind'], text: string) => void;
}

const EDIT_TOOLS: Array<{ id: InferenceEditTool; label: string; hint: string }> = [
  { id: 'parent-1', label: '前代画活', hint: '编辑完整前代（改后重建全部约束）' },
  { id: 'parent-0', label: '前代擦死', hint: '编辑完整前代' },
  { id: 'obs-1', label: '后代观测=1', hint: '追加已观测活格（mask 0→1）' },
  { id: 'obs-0', label: '后代观测=0', hint: '追加已观测死格（mask 0→1，明确不是未知）' },
  { id: 'obs-unknown', label: '撤回未知', hint: '把格撤回 mask=0 未知' },
];

export function InferencePanel({ lab, wb, notify }: Props) {
  useSyncExternalStore(lab.subscribe, () => lab.revision);
  const [tool, setTool] = useState<InferenceEditTool>('parent-1');
  const [selectedSample, setSelectedSample] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progressText, setProgressText] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);
  const bootedRef = useRef(false);

  const report = lab.currentReport();
  const sample = lab.samples.find((s) => s.id === selectedSample) ?? lab.samples[0] ?? null;

  // 首次挂载：尝试从 autosave 重开（重开后报告为 stale，需手动恢复计算）。
  useEffect(() => {
    if (bootedRef.current) return;
    bootedRef.current = true;
    void (async () => {
      try {
        const ok = await loadLabAutosave(idbStore, lab);
        if (ok) notify('info', '已从本地自动保存重开反推实验；样本资产已恢复，请点击“运行/恢复反推”重建约束与候选');
      } catch (err) {
        console.warn('反推 autosave 恢复失败：', err);
      }
    })();
  }, [lab, notify]);

  // 防抖 autosave：任何 lab 修订后 1 秒写入 kv。
  const revision = lab.revision;
  useEffect(() => {
    if (lab.samples.length === 0) return;
    const id = window.setTimeout(() => {
      saveLabAutosave(idbStore, lab).catch(() => undefined);
    }, 1000);
    return () => window.clearTimeout(id);
  }, [revision, lab]);

  const run = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setProgressText('启动…');
    try {
      const r = await lab.recompute((p) => setProgressText(`${p.phase} ${p.done}/${p.total}`));
      notify('success', `反推完成：${r.observedCellCount} 条逐格约束，候选 ${r.candidateCount.toLocaleString()} 条（2^${r.freeBits.length} 自由位）`);
    } catch (err) {
      if (err instanceof InferenceCancelled) notify('info', '反推已中止；样本资产保留，可再次点击“运行/恢复反推”从头复算');
      else notify('error', `反推失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
      setProgressText('');
    }
  }, [busy, lab, notify]);

  const loadExample = () => {
    const ex = makeTorusCenterExample();
    lab.restore({
      width: ex.width,
      height: ex.height,
      boundary: ex.boundary,
      locks: ex.locks,
      referenceBits: ex.referenceBits,
      samples: [ex.sample],
      adoptions: [],
    });
    setSelectedSample(ex.sample.id);
    notify('info', '已载入 8×8 环面示例：仅中心活格、后代只观测中心仍活 → 只强制 S0=1，候选 2^17');
  };

  const exportJson = () => {
    if (lab.samples.length === 0) {
      notify('error', '没有可导出的样本');
      return;
    }
    const recommendations = report
      ? {
          'hamming-first': report.recommendations['hamming-first']?.bits,
          'sparse-first': report.recommendations['sparse-first']?.bits,
        }
      : undefined;
    const json = serializeInferenceBundle({
      width: lab.width,
      height: lab.height,
      boundary: lab.boundary,
      locks: lab.locks,
      referenceBits: lab.referenceBits,
      samples: lab.samples,
      recommendations,
    });
    downloadTextFile(`cell-workbench-inference_${lab.width}x${lab.height}_${lab.boundary}.json`, json);
    notify('success', '已导出反推 JSON：样本（前代/后代/掩码）、锁、参考 B/S 与推荐位串');
  };

  const importJson = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = parseInferenceBundle(text);
      lab.restore({
        width: parsed.width,
        height: parsed.height,
        boundary: parsed.boundary,
        locks: parsed.locks,
        referenceBits: parsed.referenceBits,
        samples: parsed.samples,
        adoptions: [],
      });
      setSelectedSample(parsed.samples[0].id);
      notify('success', `反推 JSON 导入成功：${parsed.samples.length} 组样本，${lab.width}×${lab.height}，请运行反推重建约束`);
    } catch (err) {
      notify('error', `反推 JSON 导入失败：${(err as Error).message}`);
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const persist = async () => {
    try {
      await persistInferenceBundle(idbStore, lab, report);
      notify('success', '已分四类写入 IndexedDB：样本资产 / 反推证据 / 候选规则 / 采用运行');
    } catch (err) {
      notify('error', `持久化失败：${(err as Error).message}`);
    }
  };

  const reload = async () => {
    try {
      const r = await reloadInferenceBundle(idbStore, lab);
      if (r.samplesLoaded === 0) {
        notify('info', 'IndexedDB 中没有已显式保存的反推包（自动保存不计入显式库）');
        return;
      }
      notify(
        'info',
        `重开 ${r.samplesLoaded} 组样本、${r.adoptionsLoaded} 条采用记录；证据${r.evidenceCurrent ? '指纹匹配可采信' : '已过期需复算'}、候选${r.candidatesCurrent ? '指纹匹配' : '需复算'}`,
      );
    } catch (err) {
      notify('error', `重开失败：${(err as Error).message}`);
    }
  };

  const adopt = async (strategy: RecommendStrategy) => {
    try {
      const rec = lab.adopt(strategy, wb);
      notify('success', `已采用${strategy === 'hamming-first' ? '策略甲' : '策略乙'} ${ruleCode(rec.rule)}：只另开空初态基础运行，原参考运行未覆盖`);
    } catch (err) {
      notify('error', `采用失败：${(err as Error).message}`);
    }
  };

  const trial = lab.evaluateTrial();

  return (
    <div className="inference-panel">
      {/* ---- 总控 ---- */}
      <div className="inf-toolbar">
        <button className="btn btn-mini btn-primary" onClick={() => void run()} disabled={busy || lab.samples.length === 0}>
          <IconRefresh width={13} height={13} /> {lab.status === 'cancelled' ? '恢复反推（从头复算）' : '运行/恢复反推'}
        </button>
        <button className="btn btn-mini btn-danger" onClick={() => lab.cancel()} disabled={!busy}>
          <IconStop width={13} height={13} /> 中止
        </button>
        <button className="btn btn-mini" onClick={loadExample}><IconWand width={13} height={13} /> 载入 8×8 环面示例</button>
        <button className="btn btn-mini" onClick={() => { lab.addSample(); setSelectedSample(lab.samples[lab.samples.length - 1].id); }}>
          <IconPlus width={13} height={13} /> 新样本
        </button>
        <button className="btn btn-mini" onClick={exportJson}><IconDownload width={13} height={13} /> 导出 JSON</button>
        <button className="btn btn-mini" onClick={() => fileRef.current?.click()}><IconUpload width={13} height={13} /> 导入 JSON</button>
        <button className="btn btn-mini" onClick={() => void persist()}><IconInference width={13} height={13} /> 存入 IDB</button>
        <button className="btn btn-mini" onClick={() => void reload()}><IconRefresh width={13} height={13} /> 从 IDB 重开</button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void importJson(f);
          }}
        />
      </div>

      <div className="inf-status-line small mono">
        状态：{statusLabel(lab.status)}
        {busy && progressText ? ` · ${progressText}` : ''}
        {' '}· 样本 {lab.samples.length} 组 · 已观测 {lab.observedCellCount} 格 · 边界 {lab.boundary === 'torus' ? '环面' : '固定0'}
        {!lab.isReportCurrent && lab.samples.length > 0 && <span className="inf-stale"> · 报告已过期：输入变化后旧候选不套新样本，请重新运行</span>}
      </div>
      {lab.error && <div className="inf-error-line small"><IconAlert width={13} height={13} /> {lab.error}</div>}

      {lab.samples.length === 0 ? (
        <div className="panel-empty">
          <IconInference width={28} height={28} />
          <p>尚无反推样本</p>
          <p className="muted">载入内置 8×8 环面示例，或新建/导入“宽高一致、边界相同”的连续两代二值样本；前代必须完整，后代用掩码标记已观测格，掩码外未知不会被填 0。</p>
        </div>
      ) : (
        <>
          {/* ---- 样本列表与编辑器 ---- */}
          <div className="inf-sample-tabs">
            {lab.samples.map((s) => (
              <button
                key={s.id}
                className={`inf-sample-tab ${sample?.id === s.id ? 'inf-sample-active' : ''}`}
                onClick={() => setSelectedSample(s.id)}
                title={s.name}
              >
                {s.name}
                <span className="mono muted">（{s.observed.reduce((a, b) => a + b, 0)}/{s.width * s.height} 观测）</span>
              </button>
            ))}
          </div>
          {sample && (
            <div className="inf-editor-block">
              <div className="inf-edit-tools">
                {EDIT_TOOLS.map((t) => (
                  <button
                    key={t.id}
                    className={`btn btn-mini ${tool === t.id ? 'btn-primary' : ''}`}
                    title={t.hint}
                    onClick={() => setTool(t.id)}
                  >
                    {t.label}
                  </button>
                ))}
                <button className="btn btn-mini" onClick={() => { const c = lab.duplicateSample(sample.id); if (c) setSelectedSample(c.id); }}>
                  <IconCopy width={12} height={12} /> 复制样本
                </button>
                <button
                  className="btn btn-mini btn-danger-icon"
                  onClick={() => { lab.removeSample(sample.id); setSelectedSample(null); }}
                  title="删除该样本（所有样本共同参与约束，不可只丢一张图凑可行）"
                >
                  <IconTrash width={13} height={13} />
                </button>
              </div>
              <SampleEditor lab={lab} sample={sample} tool={tool} notify={notify} />
              <div className="inf-boundary-row">
                {(['fixed0', 'torus'] as const).map((b) => (
                  <button
                    key={b}
                    className={`boundary-btn ${lab.boundary === b ? 'boundary-active' : ''}`}
                    onClick={() => lab.setBoundary(b)}
                  >
                    {b === 'torus' ? '环面模宽高' : '固定域外 0'}
                  </button>
                ))}
                <button
                  className="btn btn-mini"
                  title="把当前工作台活动运行的 B/S 设为用户原参考（汉明差比较基准）"
                  onClick={() => { lab.setReferenceRule(wb.activeRun.config.rule); notify('info', `参考 B/S 已设为当前工作台规则 ${ruleCode(wb.activeRun.config.rule)}`); }}
                >
                  用工作台规则作参考
                </button>
                <span className="small muted">参考位：{formatBitsLine(lab.referenceBits)}</span>
              </div>
            </div>
          )}

          {/* ---- 约束与冲突 ---- */}
          <h4 className="inf-section-title">18 位约束来源与锁</h4>
          <ConstraintTable lab={lab} report={report} />
          {report && <ConflictList conflicts={report.conflicts} />}

          {/* ---- 候选空间 ---- */}
          <h4 className="inf-section-title">候选空间与非唯一性</h4>
          {report && report.conflicts.length === 0 ? (
            <div className="inf-candidate-box">
              <div className="inf-candidate-count mono">
                候选数 = {lab.candidateExpression()}
              </div>
              <p className="small muted">
                {report.freeBits.length === 0
                  ? '18 位全部被观测/锁钉死，候选唯一。'
                  : `自由位 ${report.freeBits.map((b) => bitLabel(b)).join('、')} 没有任何已观测格命中，每位可取 0 或 1 且不改变对已观测输出的解释，因此候选数为 2 的 ${report.freeBits.length} 次幂；这说明有限样本不能确定唯一规律，不能把任意一条补齐方案说成唯一答案。`}
              </p>
              <p className="small muted">
                钉死位 {report.fixedBits.size} 个：{[...report.fixedBits.entries()].map(([b, v]) => `${bitLabel(b)}=${v}`).join('、') || '无'}
              </p>

              {/* 双策略推荐 */}
              <div className="inf-reco-grid">
                {(['hamming-first', 'sparse-first'] as const).map((strategy) => {
                  const rec = report.recommendations[strategy];
                  if (!rec) return null;
                  return (
                    <div key={strategy} className="inf-reco-card">
                      <div className="inf-reco-head">
                        <strong>{RECOMMEND_STRATEGY_LABELS[strategy]}</strong>
                        <span className="mono">{ruleCode(rec.rule)}</span>
                      </div>
                      <div className="small muted">真位 {rec.trueBitCount} · 与参考汉明差 {rec.hammingToReference}</div>
                      <div className="small mono inf-reco-bits">{rec.bits.map((v, i) => `${BIT_LABELS[i]}=${v}`).join(' ')}</div>
                      <button className="btn btn-mini btn-primary" onClick={() => void adopt(strategy)}>
                        <IconLock width={12} height={12} /> 采用并另开基础运行
                      </button>
                    </div>
                  );
                })}
              </div>
              <p className="small muted">两策略都通过全部观测，应用不替用户代选；平局按 B0..B8、S0..S8 的 0 先 1 后序裁决。采用只新建空初态运行，原参考运行保留在左侧分支列表。</p>

              {/* 自由位手动试算 */}
              <div className="inf-trial-box">
                <div className="small strong">手动试自由位（不改观测结论、不写回约束）</div>
                <div className="inf-trial-bits">
                  {report.freeBits.map((bit) => (
                    <button
                      key={bit}
                      className={`inf-trial-btn ${lab.trialOverrides.has(bit) ? 'inf-trial-on' : ''}`}
                      onClick={() => {
                        const cur = lab.trialOverrides.get(bit) ?? null;
                        lab.setTrialOverride(bit, cur === null ? 0 : cur === 0 ? 1 : null);
                      }}
                      title="循环：未覆盖 → 0 → 1 → 未覆盖"
                    >
                      {bitLabel(bit)}={lab.trialOverrides.get(bit) ?? '?'}
                    </button>
                  ))}
                  <button className="btn btn-mini" onClick={() => lab.clearTrialOverrides()}>清除试算</button>
                </div>
                {trial && (
                  <div className="small">
                    试算候选独立复算：
                    <span className={trial.ok ? 'inf-ok' : 'inf-bad'}>
                      {trial.ok ? `全部 ${lab.observedCellCount} 个已观测格仍满足（观测结论不变）` : `${trial.failureCount} 格失败`}
                    </span>
                    <span className="mono muted"> {formatBitsLine(trial.bits)}</span>
                  </div>
                )}
                {trial && (
                  <div className="inf-trial-worlds">
                    {lab.evolveForValidation(trial.bits, 2).map((evo) => (
                      <div key={evo.kind} className="inf-trial-world">
                        <span className="small muted">{evo.kind === 'empty' ? '全空世界演化 2 代' : '中心单活世界演化 2 代'} · 活格 {evo.livePerGen.join('→')}</span>
                        <MiniGrid grid={evo.finalGrid} width={lab.width} height={lab.height} cellSize={12} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : report ? (
            <div className="inf-conflict-hint small">存在冲突，候选数 = 0；请在上方冲突清单中解除相反要求后重新运行。</div>
          ) : (
            <p className="muted small">运行反推后展示候选空间、自由位解释与双策略推荐。</p>
          )}

          {/* ---- 验证世界 ---- */}
          <h4 className="inf-section-title">两个独立验证世界（真实演化）</h4>
          <ValidationWorlds lab={lab} />

          {/* ---- 采用记录 ---- */}
          {lab.adoptions.length > 0 && (
            <>
              <h4 className="inf-section-title">采用运行记录（与原参考分开保存）</h4>
              <ul className="inf-adopt-list">
                {lab.adoptions.map((a) => (
                  <li key={a.id} className="small">
                    <span className="mono">{new Date(a.adoptedAt).toLocaleTimeString()}</span>
                    <span>{a.strategy === 'hamming-first' ? '策略甲' : '策略乙'} {ruleCode(a.rule)}</span>
                    <span className="muted">候选 {a.candidateCount.toLocaleString()} 取 1 · 运行 {a.runId ?? '未关联'}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}

function statusLabel(s: InferenceLab['status']): string {
  switch (s) {
    case 'idle': return '空闲';
    case 'running': return '计算中';
    case 'cancelled': return '已中止（可恢复）';
    case 'error': return '错误';
    case 'stale': return '待重算（输入已变化）';
  }
}
