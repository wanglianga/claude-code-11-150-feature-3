export type Tool = 'inspect' | 'brush' | 'eraser' | 'rect';

export type RightTab = 'inspect' | 'telemetry' | 'bench' | 'verify' | 'library' | 'inference';

export interface ToastMsg {
  id: number;
  kind: 'success' | 'error' | 'info';
  text: string;
}

/** 反推样本编辑器的指针工具。 */
export type InferenceEditTool = 'parent-1' | 'parent-0' | 'obs-1' | 'obs-0' | 'obs-unknown';
