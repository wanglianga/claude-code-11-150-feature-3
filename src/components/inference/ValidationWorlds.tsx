/**
 * 两个独立验证世界的真实演化展示：全空世界 + 仅中心活格世界。
 * 对同一候选规则用生产引擎 stepDense 真实演化（不是口头推断），
 * 并排呈现两个策略推荐的后果差异（如 B0=1 全空首代全活 vs B0=0 保持空）。
 */
import { useMemo, useState } from 'react';
import {
  bitLabel,
  type InferenceLab,
  type RecommendStrategy,
  type ValidationEvolution,
} from '../../core/inference';
import { ruleCode } from '../../core/rule';
import { MiniGrid } from './MiniGrid';

interface Props {
  lab: InferenceLab;
}

const STRATEGIES: RecommendStrategy[] = ['hamming-first', 'sparse-first'];

export function ValidationWorlds({ lab }: Props) {
  const [generations, setGenerations] = useState(2);
  const report = lab.currentReport();

  const evolutions = useMemo(() => {
    if (!report) return null;
    const out: Record<RecommendStrategy, ValidationEvolution[]> = { 'hamming-first': [], 'sparse-first': [] };
    for (const strategy of STRATEGIES) {
      const rec = report.recommendations[strategy];
      if (rec) out[strategy] = lab.evolveForValidation(rec.bits, generations);
    }
    return out;
  }, [report, generations, lab]);

  if (!report) {
    return <p className="muted small">完成反推后，这里用候选规则在两个独立测试世界真实演化，展示不同候选的实际后果。</p>;
  }

  return (
    <div className="inf-worlds">
      <div className="inf-worlds-controls">
        <label className="small muted">
          真实演化代数
          <input
            className="input mono inf-gen-input"
            type="number"
            min={1}
            max={20}
            value={generations}
            onChange={(e) => setGenerations(Math.max(1, Math.min(20, Number.parseInt(e.target.value, 10) || 1)))}
          />
        </label>
        <span className="small muted">两世界均为 {lab.width}×{lab.height} · {lab.boundary === 'torus' ? '环面' : '固定0'}，与样本同尺寸同边界</span>
      </div>
      <div className="inf-world-grid">
        {STRATEGIES.map((strategy) => {
          const rec = report.recommendations[strategy];
          if (!rec) return null;
          return (
            <div key={strategy} className="inf-world-card">
              <div className="inf-world-card-head">
                <strong>{strategy === 'hamming-first' ? '策略甲 · 汉明优先' : '策略乙 · 稀疏优先'}</strong>
                <span className="mono small">{ruleCode(rec.rule)}</span>
                <span className="small muted">真位 {rec.trueBitCount} · 汉明差 {rec.hammingToReference}</span>
              </div>
              <div className="inf-world-bits small mono">{rec.bits.map((v, i) => `${bitLabel(i)}=${v}`).join(' ')}</div>
              <div className="inf-world-rows">
                {evolutions?.[strategy].map((evo) => (
                  <div key={evo.kind} className="inf-world-row">
                    <div className="inf-world-label small">
                      {evo.kind === 'empty' ? '世界甲 · 全空背景' : '世界乙 · 仅中心活格'}
                      <div className="mono muted">逐代活格：{evo.livePerGen.join(' → ')}</div>
                    </div>
                    <MiniGrid grid={evo.finalGrid} width={lab.width} height={lab.height} cellSize={14} />
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <p className="inf-world-note small">
        两条规则都通过全部已观测输出，但在全空世界首代行为可能完全不同 —— 有限样本一致 ≠ 对任意世界都正确，
        后果必须由真实演化展示，应用不宣称其中之一是“唯一规律”。
      </p>
    </div>
  );
}
