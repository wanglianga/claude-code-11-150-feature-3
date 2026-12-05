/** 验证世界结果的小型只读网格（div 渲染，8×8 量级足够轻）。 */
interface MiniGridProps {
  grid: Uint8Array;
  width: number;
  height: number;
  /** 未知/特殊高亮格索引集合（可选）。 */
  highlight?: Set<number>;
  cellSize?: number;
}

export function MiniGrid({ grid, width, height, highlight, cellSize = 16 }: MiniGridProps) {
  const cells: React.ReactNode[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const on = grid[i] === 1;
      cells.push(
        <div
          key={i}
          className={`mini-grid-cell ${on ? 'mini-live' : 'mini-dead'}${highlight?.has(i) ? ' mini-hl' : ''}`}
          style={{ width: cellSize, height: cellSize }}
          title={`(${x},${y})=${grid[i]}`}
        />,
      );
    }
  }
  return (
    <div
      className="mini-grid"
      style={{ gridTemplateColumns: `repeat(${width}, ${cellSize}px)` }}
      role="img"
      aria-label={`${width}×${height} 二值网格`}
    >
      {cells}
    </div>
  );
}
