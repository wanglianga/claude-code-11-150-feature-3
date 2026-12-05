/**
 * 18 位约束来源表：逐位显示观测钉死值/自由位、锁、证据条数与冲突。
 * 锁循环：未锁 → 锁 0 → 锁 1 → 未锁；锁与观测冲突时整行标红并在冲突区列出证据。
 */
import { BIT_LABELS, RULE_BIT_COUNT, type InferenceReport, type InferenceLab } from '../../core/inference';

interface Props {
  lab: InferenceLab;
  report: InferenceReport | null;
}

export function ConstraintTable({ lab, report }: Props) {
  const rows = [];
  for (let bit = 0; bit < RULE_BIT_COUNT; bit++) {
    const st = report?.bitStates[bit];
    const conflict = report?.conflicts.find((c) => c.bit === bit);
    const isFree = report ? report.freeBits.includes(bit) : lab.locks[bit] === null;
    const lock = lab.locks[bit];
    rows.push(
      <div
        key={bit}
        className={`inf-bit-row ${conflict ? 'inf-bit-conflict' : ''} ${isFree ? 'inf-bit-free' : ''}`}
      >
        <span className={`inf-bit-name mono ${bit < 9 ? 'inf-b-name' : 'inf-s-name'}`}>{BIT_LABELS[bit]}</span>
        <span className="inf-bit-obs" title={st ? `要求 1 证据 ${st.requireOneCount} 条 / 要求 0 证据 ${st.requireZeroCount} 条` : ''}>
          {conflict
            ? '冲突 0/1'
            : st?.observed === 1
              ? '观测=1'
              : st?.observed === 0
                ? '观测=0'
                : '自由'}
        </span>
        <span className="inf-bit-count mono small muted">{st?.evidenceCount ?? 0} 证</span>
        <div className="inf-lock-group" role="group" aria-label={`${BIT_LABELS[bit]} 锁`}>
          {([null, 0, 1] as const).map((v) => (
            <button
              key={String(v)}
              className={`inf-lock-btn ${lock === v ? 'inf-lock-on' : ''} ${v === 1 ? 'inf-lock-one' : v === 0 ? 'inf-lock-zero' : ''}`}
              title={v === null ? '不锁定' : `锁定为 ${v}`}
              onClick={() => lab.setLock(bit, v)}
            >
              {v === null ? '未锁' : v}
            </button>
          ))}
        </div>
      </div>,
    );
  }
  return (
    <div className="inf-bit-table">
      <div className="inf-bit-head small muted">
        <span>规则位</span><span>观测约束</span><span>证据</span><span>手动锁（未锁/0/1）</span>
      </div>
      {rows}
    </div>
  );
}
