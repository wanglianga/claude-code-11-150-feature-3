/**
 * 反推持久化桥接：InferenceLab 内存状态 ↔ IndexedDB 四类记录。
 * - 样本资产（infer-samples）与证据（infer-evidence）、候选（infer-candidates）、采用（infer-adoptions）分开写；
 * - 证据/候选记录携带输入指纹，重开后若与当前样本指纹不符则不采信（旧候选不套新样本）；
 * - 另有 kv autosave 保存整个 lab 快照（含样本/锁/参考/采用），刷新后可重开并恢复计算。
 */
import { bytesToBase64, base64ToBytes } from '../codec';
import {
  AUTOSAVE_INFER_KEY,
  IdbStore,
  type InferAdoptionRecord,
  type InferCandidateRecord,
  type InferEvidenceRecord,
  type InferSampleRecord,
} from '../../storage/idb';
import { serializeInferenceBundle, parseInferenceBundle } from './codec';
import type { InferenceLab } from './lab';
import type { InferenceReport, InferenceSample } from './types';

/** 当前反推工作台使用的固定 bundleId（单实验工作台；多包扩展时可参数化）。 */
export const INFER_BUNDLE_ID = 'inference-lab-primary';

function sampleToRecord(s: InferenceSample, bundleId: string, savedAt: number): InferSampleRecord {
  return {
    id: s.id,
    bundleId,
    name: s.name,
    width: s.width,
    height: s.height,
    boundary: s.boundary,
    parentB64: bytesToBase64(s.parent),
    childB64: bytesToBase64(s.child),
    observedB64: bytesToBase64(s.observed),
    createdAt: s.createdAt,
    savedAt,
  };
}

function recordToSample(r: InferSampleRecord): InferenceSample {
  return {
    id: r.id,
    name: r.name,
    width: r.width,
    height: r.height,
    boundary: r.boundary,
    parent: base64ToBytes(r.parentB64),
    child: base64ToBytes(r.childB64),
    observed: base64ToBytes(r.observedB64),
    createdAt: r.createdAt,
  };
}

/** 保存 lab 快照到 autosave kv（刷新重开）。 */
export async function saveLabAutosave(store: IdbStore, lab: InferenceLab): Promise<void> {
  const json = serializeInferenceBundle({
    width: lab.width,
    height: lab.height,
    boundary: lab.boundary,
    locks: lab.locks,
    referenceBits: lab.referenceBits,
    samples: lab.samples,
  });
  await store.setKv(AUTOSAVE_INFER_KEY, { json, savedAt: Date.now(), bundleId: INFER_BUNDLE_ID });
}

/** 从 autosave 恢复 lab（不存在返回 false）。 */
export async function loadLabAutosave(store: IdbStore, lab: InferenceLab): Promise<boolean> {
  const saved = await store.getKv<{ json: string }>(AUTOSAVE_INFER_KEY);
  if (!saved?.json) return false;
  const parsed = parseInferenceBundle(saved.json);
  lab.restore({
    width: parsed.width,
    height: parsed.height,
    boundary: parsed.boundary,
    locks: parsed.locks,
    referenceBits: parsed.referenceBits,
    samples: parsed.samples,
    adoptions: [],
  });
  return true;
}

/** 显式持久化：四类存储分别写入。 */
export async function persistInferenceBundle(
  store: IdbStore,
  lab: InferenceLab,
  report: InferenceReport | null,
): Promise<void> {
  const now = Date.now();
  // 1) 样本资产
  await store.saveInferSamples(INFER_BUNDLE_ID, lab.samples.map((s) => sampleToRecord(s, INFER_BUNDLE_ID, now)));

  if (report && report.fingerprint === lab.currentFingerprint()) {
    // 2) 反推证据（逐格证据 + 18 位状态 + 冲突 + 锁/参考位）
    const evidenceRecord: InferEvidenceRecord = {
      id: INFER_BUNDLE_ID,
      fingerprint: report.fingerprint,
      sampleCount: report.sampleCount,
      observedCellCount: report.observedCellCount,
      locks: [...lab.locks],
      referenceBits: [...lab.referenceBits],
      json: JSON.stringify({
        fingerprint: report.fingerprint,
        evidence: report.evidence,
        bitStates: report.bitStates,
        conflicts: report.conflicts,
        freeBits: report.freeBits,
      }),
      savedAt: now,
    };
    await store.saveInferEvidence(evidenceRecord);

    // 3) 候选规则（候选数/自由位/推荐/物化清单）
    const candidateRecord: InferCandidateRecord = {
      id: INFER_BUNDLE_ID,
      fingerprint: report.fingerprint,
      candidateCount: report.candidateCount,
      freeBitCount: report.freeBits.length,
      truncated: report.candidates.length < report.candidateCount && report.candidateCount > 0,
      json: JSON.stringify({
        fingerprint: report.fingerprint,
        candidates: report.candidates,
        recommendations: report.recommendations,
      }),
      savedAt: now,
    };
    await store.saveInferCandidates(candidateRecord);
  }

  // 4) 采用运行（逐条 upsert，历史采用保留）
  for (const a of lab.adoptions) {
    const rec: InferAdoptionRecord = {
      id: a.id,
      bundleId: INFER_BUNDLE_ID,
      fingerprint: a.fingerprint,
      adoptedAt: a.adoptedAt,
      strategy: a.strategy,
      bits: a.bits,
      rule: a.rule,
      sampleCount: a.sampleCount,
      candidateCount: a.candidateCount,
      runId: a.runId,
      note: a.note,
    };
    await store.saveInferAdoption(rec);
  }
}

/** 重开：读回样本资产、锁/参考位与采用记录；证据/候选仅在指纹匹配时可采信（否则需重新复算）。 */
export async function reloadInferenceBundle(store: IdbStore, lab: InferenceLab): Promise<{
  samplesLoaded: number;
  evidenceCurrent: boolean;
  candidatesCurrent: boolean;
  adoptionsLoaded: number;
}> {
  const sampleRecs = await store.listInferSamples(INFER_BUNDLE_ID);
  const adoptionRecs = await store.listInferAdoptions(INFER_BUNDLE_ID);
  if (sampleRecs.length === 0) {
    return { samplesLoaded: 0, evidenceCurrent: false, candidatesCurrent: false, adoptionsLoaded: adoptionRecs.length };
  }
  // 先读证据记录，拿到随它持久化的锁与参考位（旧记录无字段时回退到 lab 当前值）。
  const evidenceRec = await store.loadInferEvidence(INFER_BUNDLE_ID);
  const candidateRec = await store.loadInferCandidates(INFER_BUNDLE_ID);
  const locks = evidenceRec?.locks && evidenceRec.locks.length === 18 ? [...evidenceRec.locks] : [...lab.locks];
  const referenceBits =
    evidenceRec?.referenceBits && evidenceRec.referenceBits.length === 18 ? [...evidenceRec.referenceBits] : [...lab.referenceBits];

  const samples = sampleRecs.map(recordToSample);
  const first = samples[0];
  lab.restore({
    width: first.width,
    height: first.height,
    boundary: first.boundary,
    locks,
    referenceBits,
    samples,
    adoptions: adoptionRecs.map((a) => ({
      id: a.id,
      adoptedAt: a.adoptedAt,
      strategy: a.strategy,
      bits: a.bits,
      rule: a.rule,
      fingerprint: a.fingerprint,
      sampleCount: a.sampleCount,
      candidateCount: a.candidateCount,
      runId: a.runId,
      note: a.note,
    })),
  });

  const fp = lab.currentFingerprint();
  return {
    samplesLoaded: samples.length,
    evidenceCurrent: evidenceRec?.fingerprint === fp,
    candidatesCurrent: candidateRec?.fingerprint === fp,
    adoptionsLoaded: adoptionRecs.length,
  };
}
