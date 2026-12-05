/**
 * DOM 冒烟：真实挂载 <App/> 到 jsdom + React 18 createRoot，
 * 模拟播放/暂停/单步/回零、检视工具点格、B0 改规则分支、浏览器内验证套件、
 * IndexedDB 保存与 JSON 导出。任一断言失败以非零码退出。
 * 运行：node --import tsx scripts/dom-smoke.tsx
 */
import './dom-setup';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App';
import { smokeErrors } from './dom-setup';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const results: Array<{ name: string; ok: boolean; detail: string }> = [];

function check(name: string, cond: unknown, detail = ''): asserts cond {
  results.push({ name, ok: !!cond, detail });
  if (!cond) throw new Error(`断言失败：${name} ${detail}`);
}

function buttonByText(substr: string): HTMLButtonElement {
  const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(substr));
  if (!btn) throw new Error(`找不到文本含「${substr}」的按钮`);
  return btn;
}

function buttonByTitle(substr: string): HTMLButtonElement {
  const btn = [...document.querySelectorAll('button')].find((b) => (b.title ?? '').includes(substr));
  if (!btn) throw new Error(`找不到 title 含「${substr}」的按钮`);
  return btn;
}

function click(btn: HTMLElement): void {
  act(() => {
    btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

async function main(): Promise<number> {
  const container = document.getElementById('root')!;
  const root = createRoot(container);
  await act(async () => {
    root.render(<App />);
    await sleep(80);
  });

  // 1) 初始渲染
  const bodyText = document.body.textContent ?? '';
  check('顶栏标题渲染', bodyText.includes('元胞工作台'));
  check('六个右侧标签页', document.querySelectorAll('.tab-btn').length === 6, `实际 ${document.querySelectorAll('.tab-btn').length}`);
  check('规则代号初始 B3/S23', (document.querySelector('.rule-code-display')?.textContent ?? '').includes('B3/S23'), document.querySelector('.rule-code-display')?.textContent);
  check('Canvas 元素已挂载', !!document.querySelector('canvas.pixel-canvas'));
  check('版本向量芯片', bodyText.includes('初态 v') && bodyText.includes('epoch'));
  check('默认运行分支列表 1 项', document.querySelectorAll('.run-item').length === 1, `实际 ${document.querySelectorAll('.run-item').length}`);

  // 2) 播放 → 暂停 → 游标推进且暂停后不偷跑
  click(buttonByTitle('播放（空格）'));
  await act(async () => { await sleep(320); });
  click(buttonByTitle('暂停（空格）'));
  const labelAfterPlay = document.querySelector('.scrubber-label')?.textContent ?? '';
  const m1 = /第\s*(\d+)\s*\/\s*(\d+)/.exec(labelAfterPlay);
  check('播放后游标前进', !!m1 && Number(m1[1]) >= 2, labelAfterPlay);
  const cursorAtPause = Number(m1![1]);
  await act(async () => { await sleep(180); });
  const labelAfterWait = document.querySelector('.scrubber-label')?.textContent ?? '';
  const m2 = /第\s*(\d+)\s*\//.exec(labelAfterWait);
  check('暂停后等待不偷跑', Number(m2?.[1]) === cursorAtPause, `pause=${cursorAtPause} wait=${m2?.[1]}`);

  // 3) 单步恰好 +1
  click(buttonByTitle('逐代前进一代'));
  const m3 = /第\s*(\d+)\s*\//.exec(document.querySelector('.scrubber-label')?.textContent ?? '');
  check('单步后游标 +1', Number(m3?.[1]) === cursorAtPause + 1, `expected ${cursorAtPause + 1}, got ${m3?.[1]}`);

  // 4) 回到初态
  click(buttonByTitle('回到初态'));
  const m4 = /第\s*(\d+)\s*\//.exec(document.querySelector('.scrubber-label')?.textContent ?? '');
  check('回到初态 cursor=0', Number(m4?.[1]) === 0, m4?.[0]);

  // 5) 检视工具点格 → 初态判定来源
  click(buttonByTitle('点格看判定来源'));
  const canvas = document.querySelector('canvas.pixel-canvas') as HTMLCanvasElement;
  const pointerOpts = { bubbles: true, cancelable: true, clientX: 32, clientY: 32, button: 0, pointerId: 1, pointerType: 'mouse' };
  await act(async () => {
    canvas.dispatchEvent(new window.MouseEvent('pointerdown', pointerOpts as MouseEventInit));
    canvas.dispatchEvent(new window.MouseEvent('pointerup', pointerOpts as MouseEventInit));
    await sleep(30);
  });
  check('检视面板出现坐标', (document.querySelector('.inspector')?.textContent ?? '').includes('格 (32, 32)'));
  check('初态解释', (document.querySelector('.decision-explanation')?.textContent ?? '').includes('初态'));

  // 再步进一代后点同一格 → 前代邻居判定
  click(buttonByTitle('逐代前进一代'));
  await act(async () => { await sleep(30); });
  const expl = document.querySelector('.decision-explanation')?.textContent ?? '';
  check('非初态判定含活邻居数', expl.includes('活邻居数='), expl.slice(0, 120));
  check('3×3 邻域图渲染 9 格', document.querySelectorAll('.neighbor-cell').length === 9);

  // 6) 点击 B0 计数 → 立即建立新规则运行
  const bRow = document.querySelectorAll('.count-toggle-row')[0];
  const bButtons = bRow.querySelectorAll('.count-btn');
  act(() => { bButtons[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await act(async () => { await sleep(60); });
  check('B0 切换后代号 B03/S23', (document.querySelector('.rule-code-display')?.textContent ?? '').includes('B03/S23'), document.querySelector('.rule-code-display')?.textContent);
  check('改规则产生新运行（列表 2 项）', document.querySelectorAll('.run-item').length === 2, `实际 ${document.querySelectorAll('.run-item').length}`);

  // 7) 浏览器内运行完整验证套件
  click(buttonByText('验证核查'));
  await act(async () => { await sleep(60); });
  click(buttonByText('运行全部核心核查'));
  let checkItems = 0;
  let failItems = 0;
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    checkItems = document.querySelectorAll('.check-item').length;
    failItems = document.querySelectorAll('.check-fail').length;
    if (checkItems >= 28) break;
  }
  check('验证面板渲染 28 项核查（13 基础 + 15 反推）', checkItems === 28, `items=${checkItems}`);
  check('浏览器内核查全部通过', failItems === 0, `fail=${failItems}; ${[...document.querySelectorAll('.check-fail .check-name')].map((e) => e.textContent).join('; ')}`);

  // 7.5) B/S 反推实验：载入示例 → 运行 → 2^17 候选 → 双推荐 → 自由位试算 → 采用另开运行 → 导出 → autosave
  click(buttonByText('B/S 反推'));
  await act(async () => { await sleep(60); });
  const infPanel = document.querySelector('.inference-panel') as HTMLElement;
  check('反推面板已挂载', !!infPanel);
  const infButton = (substr: string): HTMLButtonElement => {
    const btn = [...infPanel.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(substr));
    if (!btn) throw new Error(`反推面板找不到按钮「${substr}」`);
    return btn as HTMLButtonElement;
  };
  click(infButton('载入 8×8 环面示例'));
  await act(async () => { await sleep(60); });
  check('示例样本 mini canvas 渲染', !!infPanel.querySelector('canvas.inf-mini-canvas'));
  check('示例样本标签出现', (infPanel.querySelector('.inf-sample-tab')?.textContent ?? '').includes('8×8'));
  click(infButton('运行/恢复反推'));
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    if ((infPanel.querySelector('.inf-candidate-count')?.textContent ?? '').includes('2^17')) break;
  }
  const candText = infPanel.querySelector('.inf-candidate-count')?.textContent ?? '';
  check('反推候选数显示 2^17', candText.includes('2^17'), candText);
  check('只钉死 S0 的说明', (infPanel.textContent ?? '').includes('S0=1'));
  const recoCards = infPanel.querySelectorAll('.inf-reco-card');
  check('双策略推荐卡片各一张', recoCards.length === 2, `实际 ${recoCards.length}`);
  check('稀疏推荐代号 B∅/S0', (infPanel.textContent ?? '').includes('B∅/S0'));
  check('验证世界真实演化（全空 64 与保持空 0）', (infPanel.textContent ?? '').includes('64'));
  const trialBtns = infPanel.querySelectorAll('.inf-trial-btn');
  check('17 个自由位试算按钮', trialBtns.length === 17, `实际 ${trialBtns.length}`);
  click(trialBtns[0] as HTMLButtonElement);
  await act(async () => { await sleep(60); });
  check('自由位试算后观测结论仍满足', !!infPanel.querySelector('.inf-ok'), infPanel.querySelector('.inf-trial-box')?.textContent?.slice(0, 120));
  const runItemsBeforeAdopt = document.querySelectorAll('.run-item').length;
  const adoptButtons = [...infPanel.querySelectorAll('button')].filter((b) => (b.textContent ?? '').includes('采用并另开基础运行'));
  check('两个采用按钮', adoptButtons.length === 2);
  click(adoptButtons[1] as HTMLButtonElement); // 策略乙（稀疏）
  await act(async () => { await sleep(80); });
  check('采用后运行列表 +1（另开基础运行，不覆盖参考）', document.querySelectorAll('.run-item').length === runItemsBeforeAdopt + 1);
  check('采用运行代号 B∅/S0', (document.querySelector('.rule-code-display')?.textContent ?? '').includes('B∅/S0'));
  click(infButton('导出 JSON'));
  await act(async () => { await sleep(100); });
  check('反推 JSON 导出提示', (document.body.textContent ?? '').includes('已导出反推 JSON'));
  // autosave：防抖 1 秒后 kv 中应有反推快照
  const { idbStore, AUTOSAVE_INFER_KEY } = await import('../src/storage/idb');
  await act(async () => { await sleep(1200); });
  const autoInf = await idbStore.getKv<{ json: string }>(AUTOSAVE_INFER_KEY);
  check('反推 autosave 写入 IndexedDB kv', !!autoInf?.json && autoInf.json.includes('cell-workbench-inference'));
  click(infButton('存入 IDB'));
  await act(async () => { await sleep(300); });
  const infSampleRecs = await idbStore.listInferSamples('inference-lab-primary');
  check('四类存储之 infer-samples 落库 1 条', infSampleRecs.length === 1, `实际 ${infSampleRecs.length}`);
  // 切回采用前的 B03/S23 运行，保证后续实验库/撤销链路基于原参考运行（采用运行独立保留在列表）。
  const targetRun = [...document.querySelectorAll('.run-item')].find((el) => (el.textContent ?? '').includes('B03/S23')) as HTMLButtonElement | undefined;
  check('能找到采用前的 B03/S23 运行', !!targetRun);
  if (targetRun) click(targetRun);
  await act(async () => { await sleep(60); });
  check('已切回 B03/S23 原参考运行', (document.querySelector('.rule-code-display')?.textContent ?? '').includes('B03/S23'));

  // 8) 保存到 IndexedDB → 实验库出现记录
  click(buttonByText('保存工程'));
  await act(async () => { await sleep(700); });
  click(buttonByText('实验库'));
  await act(async () => { await sleep(400); });
  check('IndexedDB 实验库出现 1 条记录', document.querySelectorAll('.library-item').length >= 1, `items=${document.querySelectorAll('.library-item').length}`);
  check('库记录含规则代号', (document.querySelector('.library-meta')?.textContent ?? '').includes('B03/S23'));

  // 9) 导出 JSON → toast 成功
  click(buttonByText('导出 JSON'));
  await act(async () => { await sleep(100); });
  const toastText = document.body.textContent ?? '';
  check('导出 JSON 成功提示', toastText.includes('已导出 JSON'));

  // 10) 撤销分支回到父运行（B3/S23）
  click(buttonByText('撤销编辑'));
  await act(async () => { await sleep(60); });
  check('撤销后回到 B3/S23 父运行', (document.querySelector('.rule-code-display')?.textContent ?? '').includes('B3/S23'), document.querySelector('.rule-code-display')?.textContent);

  // 控制台不应有 React 渲染崩溃类错误（允许 act/Not implemented 噪声）。
  const fatal = smokeErrors.filter((e) => /React will try to recreate|Uncaught|Cannot read|is not a function|TypeError|Error:/.test(e) && !e.includes('Not implemented'));
  check('无致命控制台错误', fatal.length === 0, fatal.slice(0, 3).join(' || '));

  await act(async () => { root.unmount(); });

  console.log('\n===== DOM 冒烟结果 =====');
  for (const r of results) console.log(`  [${r.ok ? 'PASS' : 'FAIL'}] ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (smokeErrors.length) {
    console.log('--- console.error 记录（前 8 条）---');
    smokeErrors.slice(0, 8).forEach((e) => console.log('  •', e.slice(0, 300).replace(/\n/g, ' ')));
  }
  return failed.length === 0 ? 0 : 1;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error('DOM 冒烟脚本异常:', err);
  process.exit(1);
});
