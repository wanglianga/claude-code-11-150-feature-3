/**
 * 反推样本编辑器：mini canvas 同时呈现“前代（背景色）”与“后代观测（边框/角标）”。
 *
 * 视觉编码：
 * - 背景：前代活格绿、死格深蓝；
 * - 后代已观测=1：亮青边框 + 中心 1；已观测=0：琥珀边框 + 中心 0；
 * - 后代未知（mask=0）：斜线阴影 + 问号，明确“不是 0，只是没观测”，绝不暗示填 0。
 *
 * 指针工具分两层：
 * - 前代画笔/橡皮：拖拽期改草稿，抬起一次性 updateParentGrid（触发全部约束重建）；
 * - 观测 1/0/未知：拖拽收集格，抬起一次性 appendObservations / retractObservations。
 */
import { useEffect, useReducer, useRef, useState } from 'react';
import type { InferenceLab } from '../../core/inference/lab';
import type { InferenceSample } from '../../core/inference/types';
import { paintBrush, paintLine } from '../../core/edit';
import type { InferenceEditTool } from '../../ui/types';

interface DragInfo {
  tool: InferenceEditTool;
  last: { x: number; y: number };
  parentDraft: Uint8Array | null;
  obsCells: Map<number, 0 | 1>;
  retractCells: Set<number>;
}

interface Props {
  lab: InferenceLab;
  sample: InferenceSample;
  tool: InferenceEditTool;
  notify: (kind: 'success' | 'error' | 'info', text: string) => void;
}

const CELL = 26;

export function SampleEditor({ lab, sample, tool, notify }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragInfo | null>(null);
  const toolRef = useRef(tool);
  toolRef.current = tool;
  const [, force] = useReducer((x: number) => x + 1, 0);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const W = sample.width;
  const H = sample.height;

  // 尺寸变化时重置画布 backing。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = W * CELL;
    canvas.height = H * CELL;
  }, [W, H]);

  // 每次 lab 修订（提交/撤销/重开）或拖拽中都重绘。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const parent = dragRef.current?.parentDraft ?? sample.parent;
    drawSample(ctx, sample, parent, W, H, hover);
  });

  const cellFromEvent = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * W);
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * H);
    return { x: Math.max(0, Math.min(W - 1, x)), y: Math.max(0, Math.min(H - 1, y)) };
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const cell = cellFromEvent(e);
    canvasRef.current?.setPointerCapture(e.pointerId);
    const t = toolRef.current;
    if (t === 'parent-1' || t === 'parent-0') {
      const draft = sample.parent.slice();
      paintBrush(draft, W, H, cell.x, cell.y, t === 'parent-1' ? 1 : 0);
      dragRef.current = { tool: t, last: cell, parentDraft: draft, obsCells: new Map(), retractCells: new Set() };
    } else {
      const drag: DragInfo = { tool: t, last: cell, parentDraft: null, obsCells: new Map(), retractCells: new Set() };
      if (t === 'obs-unknown') drag.retractCells.add(cell.y * W + cell.x);
      else drag.obsCells.set(cell.y * W + cell.x, t === 'obs-1' ? 1 : 0);
      dragRef.current = drag;
    }
    force();
  };

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const cell = cellFromEvent(e);
    setHover((prev) => (prev && prev.x === cell.x && prev.y === cell.y ? prev : cell));
    const d = dragRef.current;
    if (!d) return;
    if (d.tool === 'parent-1' || d.tool === 'parent-0') {
      paintLine(d.parentDraft!, W, H, d.last.x, d.last.y, cell.x, cell.y, d.tool === 'parent-1' ? 1 : 0);
    } else if (d.tool === 'obs-unknown') {
      d.retractCells.add(cell.y * W + cell.x);
    } else {
      d.obsCells.set(cell.y * W + cell.x, d.tool === 'obs-1' ? 1 : 0);
    }
    d.last = cell;
    force();
  };

  const onUp = () => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;
    try {
      if (d.parentDraft) {
        lab.updateParentGrid(sample.id, d.parentDraft);
        notify('info', '前代已更新：八邻计数与全部 18 位约束已重建，旧候选标记为过期');
      } else if (d.obsCells.size > 0) {
        lab.appendObservations(
          sample.id,
          [...d.obsCells.entries()].map(([index, value]) => ({ index, value })),
        );
        notify('success', `已追加 ${d.obsCells.size} 格实际后代观测（候选空间已按新证据收窄）`);
      } else if (d.retractCells.size > 0) {
        lab.retractObservations(sample.id, [...d.retractCells]);
        notify('info', `已把 ${d.retractCells.size} 格撤回为未知（mask=0，不参与约束）`);
      }
    } catch (err) {
      notify('error', `编辑失败：${(err as Error).message}`);
    }
    force();
  };

  const observedCount = sample.observed.reduce((a, b) => a + b, 0);

  return (
    <div className="inf-editor" ref={stageRef}>
      <canvas
        ref={canvasRef}
        className="inf-mini-canvas"
        style={{ width: W * CELL, height: H * CELL, maxWidth: '100%', touchAction: 'none' }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onPointerLeave={() => setHover(null)}
        onContextMenu={(e) => e.preventDefault()}
        aria-label={`反推样本画布 ${W}x${H}`}
      />
      <div className="inf-editor-legend small muted">
        <span><i className="inf-swatch inf-live" />前代活</span>
        <span><i className="inf-swatch inf-dead" />前代死</span>
        <span><i className="inf-swatch inf-obs1" />后代观测 1</span>
        <span><i className="inf-swatch inf-obs0" />后代观测 0</span>
        <span><i className="inf-swatch inf-unknown" />未知（非 0）</span>
      </div>
      <div className="small muted mono">
        样本 {W}×{H} · {lab.boundary === 'torus' ? '环面' : '固定0'} · 已观测 {observedCount}/{W * H} 格 ·
        {hover ? ` 悬停 (${hover.x},${hover.y})` : ''}
      </div>
    </div>
  );
}

/** 绘制样本：前代底色 + 后代观测标记 + 未知阴影。 */
function drawSample(
  ctx: CanvasRenderingContext2D,
  sample: InferenceSample,
  parent: Uint8Array,
  W: number,
  H: number,
  hover: { x: number; y: number } | null,
): void {
  ctx.clearRect(0, 0, W * CELL, H * CELL);
  ctx.fillStyle = '#070b16';
  ctx.fillRect(0, 0, W * CELL, H * CELL);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const px = x * CELL;
      const py = y * CELL;
      // 前代底色
      ctx.fillStyle = parent[i] === 1 ? '#12805c' : '#0b1224';
      ctx.fillRect(px, py, CELL, CELL);
      // 网格线
      ctx.strokeStyle = 'rgba(148,163,184,0.14)';
      ctx.lineWidth = 1;
      ctx.strokeRect(px + 0.5, py + 0.5, CELL, CELL);

      if (sample.observed[i] === 1) {
        const v = sample.child[i];
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = v === 1 ? '#38bdf8' : '#fbbf24';
        ctx.strokeRect(px + 2, py + 2, CELL - 4, CELL - 4);
        ctx.fillStyle = v === 1 ? '#e0f2fe' : '#fef3c7';
        ctx.font = `bold ${Math.round(CELL * 0.55)}px ui-monospace, monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(v), px + CELL / 2, py + CELL / 2 + 1);
      } else {
        // 未知：斜线阴影 + 问号，明确不是 0
        ctx.save();
        ctx.beginPath();
        ctx.rect(px, py, CELL, CELL);
        ctx.clip();
        ctx.strokeStyle = 'rgba(148,163,184,0.35)';
        ctx.lineWidth = 1.5;
        for (let k = -CELL; k < CELL * 2; k += 7) {
          ctx.beginPath();
          ctx.moveTo(px + k, py + CELL);
          ctx.lineTo(px + k + CELL, py);
          ctx.stroke();
        }
        ctx.restore();
        ctx.fillStyle = 'rgba(148,163,184,0.85)';
        ctx.font = `bold ${Math.round(CELL * 0.5)}px ui-monospace, monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('?', px + CELL / 2, py + CELL / 2 + 1);
      }
    }
  }
  if (hover) {
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.lineWidth = 2;
    ctx.strokeRect(hover.x * CELL + 1, hover.y * CELL + 1, CELL - 2, CELL - 2);
  }
}
