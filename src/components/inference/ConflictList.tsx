/** 冲突清单：同位相反要求时列出全部冲突样本/格及共同局部输入（不丢任何一张图、不多数票）。 */
import { bitLabel, type BitConflict, type CellEvidence } from '../../core/inference';

function EvidenceLine({ e, required }: { e: CellEvidence; required: 0 | 1 }): React.ReactNode {
  return (
    <div className="inf-evidence-line small">
      <span className="mono">样本「{e.sampleName}」格 ({e.x},{e.y})</span>
      <span className="muted">前代本格={e.parentSelf}（{e.parentSelf === 1 ? 'S' : 'B'} 家族）· 真实八邻计数={e.neighborCount}</span>
      <span className="muted">→ 命中 {bitLabel(e.bit)}，观测后代={e.observedChild}，要求该位=<strong>{required}</strong></span>
      <span className="inf-local-input mono" title="前代 3×3 共同局部输入（行优先，中心为本格）">
        局部输入 [{e.localInput.join(' ')}]
      </span>
    </div>
  );
}

export function ConflictList({ conflicts }: { conflicts: BitConflict[] }) {
  if (conflicts.length === 0) return null;
  return (
    <div className="inf-conflict-box">
      <div className="inf-conflict-title">
        检测到 {conflicts.length} 个规则位存在相反要求 —— 已中止候选枚举（不丢图、不按多数票凑可行，请先解除冲突）
      </div>
      {conflicts.map((c, idx) => (
        <div key={`${c.bit}-${idx}`} className="inf-conflict-item">
          <div className="inf-conflict-head">
            <strong>{bitLabel(c.bit)}</strong>
            <span className="badge badge-die">{c.kind === 'lock' ? `锁冲突（锁=${c.lockValue}）` : '观测冲突'}</span>
          </div>
          {c.requireOne.length > 0 && (
            <div className="inf-conflict-side inf-req-one">
              <div className="small strong">要求该位 = 1（{c.requireOne.length} 条证据）</div>
              {c.requireOne.map((e, i) => <EvidenceLine key={`1-${i}`} e={e} required={1} />)}
            </div>
          )}
          {c.requireZero.length > 0 && (
            <div className="inf-conflict-side inf-req-zero">
              <div className="small strong">要求该位 = 0（{c.requireZero.length} 条证据）</div>
              {c.requireZero.map((e, i) => <EvidenceLine key={`0-${i}`} e={e} required={0} />)}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
