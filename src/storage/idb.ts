/**
 * IndexedDB 工程存储（浏览器端）。
 *
 * object store：
 * - experiments（v1）：命名保存的实验工程，记录为完整实验 JSON 文本 + 列表元数据；
 * - kv（v1）：键值区，用于实验 autosave 与反推实验 autosave；
 * - infer-samples / infer-evidence / infer-candidates / infer-adoptions（v2 新增）：
 *   反推实验的四类资产分开保存 —— 样本资产、反推证据、候选规则、采用运行互不覆盖。
 *
 * v1 → v2 升级只新增 store，旧 experiments/kv 数据原样保留。
 * factory 可注入（Node 验证时传入 fake-indexeddb）；浏览器使用全局 indexedDB。
 * 所有方法返回 Promise，调用方（React 层）负责错误提示与加载态。
 */

import type { BoundaryMode, Rule } from '../core/types';

export const DB_NAME = 'cell-workbench-db';
export const DB_VERSION = 2;
export const STORE_EXPERIMENTS = 'experiments';
export const STORE_KV = 'kv';
export const AUTOSAVE_KEY = 'autosave-active-run-v1';
/** 反推实验 autosave（InferenceLab 快照 JSON 文本）。 */
export const AUTOSAVE_INFER_KEY = 'autosave-inference-lab-v1';

// ---- 反推四类存储 ----
export const STORE_INFER_SAMPLES = 'infer-samples';
export const STORE_INFER_EVIDENCE = 'infer-evidence';
export const STORE_INFER_CANDIDATES = 'infer-candidates';
export const STORE_INFER_ADOPTIONS = 'infer-adoptions';

/** 反推样本资产记录（网格以 base64 文本持久化，与实验 JSON 同编码）。 */
export interface InferSampleRecord {
  id: string;
  bundleId: string;
  name: string;
  width: number;
  height: number;
  boundary: BoundaryMode;
  parentB64: string;
  childB64: string;
  observedB64: string;
  createdAt: number;
  savedAt: number;
}

/** 反推证据记录：逐格证据/18 位状态/冲突的 JSON 文本，按输入指纹对应。 */
export interface InferEvidenceRecord {
  id: string; // = bundleId
  fingerprint: string;
  sampleCount: number;
  observedCellCount: number;
  /** 18 位锁（null/0/1）与参考位，随证据一并持久化，重开时完整还原。 */
  locks: Array<0 | 1 | null>;
  referenceBits: Array<0 | 1>;
  json: string;
  savedAt: number;
}

/** 候选规则记录：候选空间、自由位、双策略推荐位串与候选清单（截断时仅含推荐）。 */
export interface InferCandidateRecord {
  id: string; // = bundleId
  fingerprint: string;
  candidateCount: number;
  freeBitCount: number;
  truncated: boolean;
  json: string;
  savedAt: number;
}

/** 采用运行记录：采用了哪条候选、对应哪个 Workbench 运行（原参考运行不覆盖）。 */
export interface InferAdoptionRecord {
  id: string;
  bundleId: string;
  fingerprint: string;
  adoptedAt: number;
  strategy: 'hamming-first' | 'sparse-first';
  bits: Array<0 | 1>;
  rule: Rule;
  sampleCount: number;
  candidateCount: number;
  runId: string | null;
  note: string;
}

export interface SavedExperimentMeta {
  id: string;
  name: string;
  savedAt: number;
  width: number;
  height: number;
  boundary: BoundaryMode;
  rule: Rule;
  ruleCode: string;
  generation: number;
  liveCount: number;
  /** 完整实验 JSON 文本（含全部历史快照时可能较大）。 */
  json: string;
}

function openDatabase(factory: IDBFactory, name: string, version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_EXPERIMENTS)) {
        const store = db.createObjectStore(STORE_EXPERIMENTS, { keyPath: 'id' });
        store.createIndex('savedAt', 'savedAt');
      }
      if (!db.objectStoreNames.contains(STORE_KV)) {
        db.createObjectStore(STORE_KV);
      }
      // v2：反推四类存储（旧库升级时新增，不动既有数据）。
      if (!db.objectStoreNames.contains(STORE_INFER_SAMPLES)) {
        const s = db.createObjectStore(STORE_INFER_SAMPLES, { keyPath: 'id' });
        s.createIndex('bundleId', 'bundleId');
        s.createIndex('savedAt', 'savedAt');
      }
      if (!db.objectStoreNames.contains(STORE_INFER_EVIDENCE)) {
        db.createObjectStore(STORE_INFER_EVIDENCE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_INFER_CANDIDATES)) {
        db.createObjectStore(STORE_INFER_CANDIDATES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_INFER_ADOPTIONS)) {
        const a = db.createObjectStore(STORE_INFER_ADOPTIONS, { keyPath: 'id' });
        a.createIndex('bundleId', 'bundleId');
        a.createIndex('adoptedAt', 'adoptedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 打开失败'));
    req.onblocked = () => reject(new Error('IndexedDB 被其它标签页阻塞'));
  });
}

function tx<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const req = run(s);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 请求失败'));
    t.onabort = () => reject(t.error ?? new Error('IndexedDB 事务中止'));
  });
}

export class IdbStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly factory: IDBFactory = globalThis.indexedDB) {}

  private db(): Promise<IDBDatabase> {
    if (!this.dbPromise) this.dbPromise = openDatabase(this.factory, DB_NAME, DB_VERSION);
    return this.dbPromise;
  }

  /** 供验证/测试重置连接。 */
  reset(): void {
    this.dbPromise = null;
  }

  async saveExperiment(record: SavedExperimentMeta): Promise<void> {
    const db = await this.db();
    await tx(db, STORE_EXPERIMENTS, 'readwrite', (s) => s.put(record));
  }

  async listExperiments(): Promise<Omit<SavedExperimentMeta, 'json'>[]> {
    const db = await this.db();
    const all = await tx<SavedExperimentMeta[]>(db, STORE_EXPERIMENTS, 'readonly', (s) => s.getAll() as IDBRequest<SavedExperimentMeta[]>);
    return all
      .map(({ json: _json, ...meta }) => meta)
      .sort((a, b) => b.savedAt - a.savedAt);
  }

  async loadExperiment(id: string): Promise<SavedExperimentMeta | undefined> {
    const db = await this.db();
    return tx<SavedExperimentMeta | undefined>(db, STORE_EXPERIMENTS, 'readonly', (s) => s.get(id) as IDBRequest<SavedExperimentMeta | undefined>);
  }

  async deleteExperiment(id: string): Promise<void> {
    const db = await this.db();
    await tx(db, STORE_EXPERIMENTS, 'readwrite', (s) => s.delete(id));
  }

  async setKv(key: string, value: unknown): Promise<void> {
    const db = await this.db();
    await tx(db, STORE_KV, 'readwrite', (s) => s.put(value, key));
  }

  async getKv<T>(key: string): Promise<T | undefined> {
    const db = await this.db();
    return tx<T | undefined>(db, STORE_KV, 'readonly', (s) => s.get(key) as IDBRequest<T | undefined>);
  }

  async deleteKv(key: string): Promise<void> {
    const db = await this.db();
    await tx(db, STORE_KV, 'readwrite', (s) => s.delete(key));
  }

  // ---------- 反推四类存储（样本/证据/候选/采用分开保存） ----------

  /** 覆盖写入一个反推包的全部样本（先按 bundleId 清旧，再写新，保证与当前资产一致）。 */
  async saveInferSamples(bundleId: string, records: InferSampleRecord[]): Promise<void> {
    const db = await this.db();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE_INFER_SAMPLES, 'readwrite');
      const store = t.objectStore(STORE_INFER_SAMPLES);
      const idx = store.index('bundleId');
      const toDelete = idx.getAllKeys(bundleId);
      toDelete.onsuccess = () => {
        for (const key of toDelete.result as IDBValidKey[]) store.delete(key);
        for (const rec of records) store.put(rec);
      };
      t.oncomplete = () => resolve();
      t.onabort = () => reject(t.error ?? new Error('反推样本事务中止'));
      t.onerror = () => reject(t.error ?? new Error('反推样本事务失败'));
    });
  }

  async listInferSamples(bundleId: string): Promise<InferSampleRecord[]> {
    const db = await this.db();
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE_INFER_SAMPLES, 'readonly');
      const req = t.objectStore(STORE_INFER_SAMPLES).index('bundleId').getAll(bundleId) as IDBRequest<InferSampleRecord[]>;
      req.onsuccess = () => resolve((req.result ?? []).sort((a, b) => a.createdAt - b.createdAt));
      req.onerror = () => reject(req.error);
    });
  }

  async saveInferEvidence(record: InferEvidenceRecord): Promise<void> {
    const db = await this.db();
    await tx(db, STORE_INFER_EVIDENCE, 'readwrite', (s) => s.put(record));
  }

  async loadInferEvidence(bundleId: string): Promise<InferEvidenceRecord | undefined> {
    const db = await this.db();
    return tx<InferEvidenceRecord | undefined>(db, STORE_INFER_EVIDENCE, 'readonly', (s) => s.get(bundleId) as IDBRequest<InferEvidenceRecord | undefined>);
  }

  async saveInferCandidates(record: InferCandidateRecord): Promise<void> {
    const db = await this.db();
    await tx(db, STORE_INFER_CANDIDATES, 'readwrite', (s) => s.put(record));
  }

  async loadInferCandidates(bundleId: string): Promise<InferCandidateRecord | undefined> {
    const db = await this.db();
    return tx<InferCandidateRecord | undefined>(db, STORE_INFER_CANDIDATES, 'readonly', (s) => s.get(bundleId) as IDBRequest<InferCandidateRecord | undefined>);
  }

  async saveInferAdoption(record: InferAdoptionRecord): Promise<void> {
    const db = await this.db();
    await tx(db, STORE_INFER_ADOPTIONS, 'readwrite', (s) => s.put(record));
  }

  async listInferAdoptions(bundleId: string): Promise<InferAdoptionRecord[]> {
    const db = await this.db();
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE_INFER_ADOPTIONS, 'readonly');
      const req = t.objectStore(STORE_INFER_ADOPTIONS).index('bundleId').getAll(bundleId) as IDBRequest<InferAdoptionRecord[]>;
      req.onsuccess = () => resolve((req.result ?? []).sort((a, b) => b.adoptedAt - a.adoptedAt));
      req.onerror = () => reject(req.error);
    });
  }

  /** 删除一个反推包的全部四类数据（样本/证据/候选/采用）。 */
  async deleteInferBundle(bundleId: string): Promise<void> {
    const db = await this.db();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(
        [STORE_INFER_SAMPLES, STORE_INFER_EVIDENCE, STORE_INFER_CANDIDATES, STORE_INFER_ADOPTIONS],
        'readwrite',
      );
      const sampleStore = t.objectStore(STORE_INFER_SAMPLES);
      const delReq = sampleStore.index('bundleId').getAllKeys(bundleId);
      delReq.onsuccess = () => {
        for (const key of delReq.result as IDBValidKey[]) sampleStore.delete(key);
        t.objectStore(STORE_INFER_EVIDENCE).delete(bundleId);
        t.objectStore(STORE_INFER_CANDIDATES).delete(bundleId);
        const adoptStore = t.objectStore(STORE_INFER_ADOPTIONS);
        const adoptKeys = adoptStore.index('bundleId').getAllKeys(bundleId);
        adoptKeys.onsuccess = () => {
          for (const key of adoptKeys.result as IDBValidKey[]) adoptStore.delete(key);
        };
      };
      t.oncomplete = () => resolve();
      t.onabort = () => reject(t.error ?? new Error('反推包删除事务中止'));
      t.onerror = () => reject(t.error ?? new Error('反推包删除事务失败'));
    });
  }
}

/** 浏览器应用使用的单例。 */
export const idbStore = new IdbStore();

/** 构造保存记录元数据（liveCount 取当前显示代）。 */
export function buildSavedMeta(args: {
  id: string;
  name: string;
  savedAt: number;
  width: number;
  height: number;
  boundary: BoundaryMode;
  rule: Rule;
  ruleCode: string;
  generation: number;
  liveCount: number;
  json: string;
}): SavedExperimentMeta {
  return { ...args };
}
