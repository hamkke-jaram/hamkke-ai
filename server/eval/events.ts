// 행동 '구간' 평가의 계산 부분(파일·네트워크 없음). harness.ts 와 vl-eval.ts 가 쓴다.
//
// 사람은 행동이 시작한 한 시각 대신 행동이 이어진 구간 [start, end] 을 적는다. 같은 영상도 사람마다 시작 시각을
// 다르게 적기 때문이다. AI 메모 시각 t 가 그 구간 안에 들면 맞힌 것으로 본다. AI 는 보낸 장면 사진의 시각만
// 적을 수 있으므로(사진 사이에서 시작한 시각은 추정하지 않는다) t 는 사람 시작보다 늦을 수 있고, 그래도 맞다.
//
// 여러 사람이 라벨을 붙이면 시간축에서 '그 시각을 확실하게 적은 라벨러 수'를 센다. 과반이 덮는 시간이 '합의'
// 사건이고, 채점은 합의 사건만 한다. 과반이 안 되는 시간('다툼')과 누군가 '판단 불가'로 적은 시간은 놓침에도
// 헛기록에도 넣지 않는다. 사진만으로는 가릴 수 없는 장면을 오답으로 치지 않기 위해서다.
// 소수만 적은 시간이 합의 사건 둘 사이에 있어도 두 사건을 하나로 잇지 않는다. 판단 불가로만 적은 시간이 합의 사건
// 둘 사이에 끼어 있으면(같은 행동이 이어졌는데 중간 사진만 가려진 것) 한 사건으로 잇는다.
import { isImportantBehavior } from './behaviors.ts';

export interface LabelEvent {
  behavior: string;
  /** 행동이 보이기 시작한 시각(초). */
  start: number;
  /** 행동이 끝난 시각(초). start 보다 뒤여야 한다(라벨 파일 검사에서 거른다). */
  end: number;
  /** 라벨을 붙인 사람(클립의 raters 가운데 하나). 한 사람만 붙였으면 null. */
  rater: string | null;
  /** 사진으로는 이 행동인지 가릴 수 없다고 본 구간. */
  uncertain: boolean;
}

/**
 * - agreed: 라벨러 과반이 확실하게 적은 시간.
 * - disputed: 과반이 안 되는 라벨러만 적은 시간(합의 사건과 이어지지 않은 것).
 * - uncertain: 확실한 과반은 없고 누군가 판단 불가로 적은 시간.
 * - fringe: 합의 사건에 바로 이어진, 소수만 적은 앞뒤 끝(시작·끝 시각을 다르게 본 것). 사건 수에도 채점에도 넣지 않는다.
 */
export type ReferenceStatus = 'agreed' | 'disputed' | 'uncertain' | 'fringe';

export interface ReferenceEvent {
  behavior: string;
  start: number;
  end: number;
  status: ReferenceStatus;
  /** 이 시간에 구간(확실·판단 불가)을 적은 라벨러. 한 사람이 붙인 라벨이면 빈 배열. */
  raters: string[];
}

export type Interval = readonly [number, number];

const SOLO = '_';

/** 겹치거나 맞닿은 구간을 합친다. */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function totalLength(intervals: readonly Interval[]): number {
  return intervals.reduce((sum, [a, b]) => sum + (b - a), 0);
}

function intersectionLength(a: readonly Interval[], b: readonly Interval[]): number {
  let sum = 0;
  for (const [a0, a1] of a) {
    for (const [b0, b1] of b) sum += Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
  }
  return sum;
}

function overlaps(intervals: readonly Interval[], lo: number, hi: number): boolean {
  return intervals.some(([s, e]) => s < hi && e > lo);
}

function clipTo(intervals: readonly Interval[], lo: number, hi: number): Interval[] {
  return intervals.flatMap(([s, e]) => (s < hi && e > lo ? [[Math.max(s, lo), Math.min(e, hi)] as const] : []));
}

type PieceStatus = 'agreed' | 'disputed' | 'uncertain';

/**
 * 한 클립의 사람 라벨을 채점용 사건으로 나눈다. raters 는 이 클립을 본 라벨러 전부다(아무 사건도 적지 않은 사람 포함).
 * 한 사람만 봤으면 빈 배열을 넘긴다.
 *
 * 행동마다 시간축을 라벨 경계로 잘게 나누고, 조각마다 확실하게 적은 라벨러 수로 상태를 정한다.
 * 과반이면 합의, 아니고 누군가 판단 불가로 적었으면 판단 불가, 아니고 누군가 적었으면 다툼.
 * 이어진 조각들(빈 시간 없이 맞닿은 것)에서 합의 조각이 이어진 부분이 합의 사건 하나다. 합의 사건에 붙은
 * 다툼 조각은 가장자리(fringe)이고, 합의 사건이 없는 덩어리는 통째로 다툼·판단 불가 사건 하나다.
 */
export function referenceEvents(events: readonly LabelEvent[], raters: readonly string[]): ReferenceEvent[] {
  const panel = raters.length > 0 ? raters.length : 1;
  const result: ReferenceEvent[] = [];
  for (const behavior of new Set(events.map((e) => e.behavior))) {
    const own = events.filter((e) => e.behavior === behavior && e.end > e.start);
    const sure = new Map<string, Interval[]>();
    const unsure = new Map<string, Interval[]>();
    for (const who of new Set(own.map((e) => e.rater ?? SOLO))) {
      const mine = own.filter((e) => (e.rater ?? SOLO) === who);
      sure.set(who, mergeIntervals(mine.filter((e) => !e.uncertain).map((e) => [e.start, e.end] as const)));
      unsure.set(who, mergeIntervals(mine.filter((e) => e.uncertain).map((e) => [e.start, e.end] as const)));
    }
    const covers = (list: readonly Interval[], lo: number, hi: number) => list.some(([s, e]) => s <= lo && e >= hi);
    const ratersIn = (lo: number, hi: number) =>
      [...sure.keys()].filter((who) => who !== SOLO && (overlaps(sure.get(who)!, lo, hi) || overlaps(unsure.get(who)!, lo, hi)));

    const points = [...new Set(own.flatMap((e) => [e.start, e.end]))].sort((a, b) => a - b);
    let episode: { start: number; end: number; status: PieceStatus }[] = [];
    const flush = () => {
      if (episode.length === 0) return;
      // 합의 조각끼리, 합의 아닌 조각끼리 이어 붙인다.
      type Run = { start: number; end: number; agreed: boolean; anyUncertain: boolean; anyDisputed: boolean };
      const pieces: Run[] = [];
      for (const piece of episode) {
        const agreed = piece.status === 'agreed';
        const last = pieces[pieces.length - 1];
        if (last && last.agreed === agreed) {
          last.end = piece.end;
          last.anyUncertain ||= piece.status === 'uncertain';
          last.anyDisputed ||= piece.status === 'disputed';
        } else {
          pieces.push({ start: piece.start, end: piece.end, agreed, anyUncertain: piece.status === 'uncertain', anyDisputed: piece.status === 'disputed' });
        }
      }
      // 판단 불가 조각만으로 된 시간이 합의 사건 둘 사이에 끼어 있으면(같은 행동이 이어졌는데 그사이만 사진으로
      // 가릴 수 없던 것) 한 사건으로 잇는다. 소수만 적은(다툼) 시간이 섞여 있으면 잇지 않는다.
      const runs: Run[] = [];
      for (const run of pieces) {
        const gap = runs[runs.length - 1];
        const core = runs[runs.length - 2];
        if (run.agreed && gap && !gap.agreed && gap.anyUncertain && !gap.anyDisputed && core?.agreed) {
          runs.pop();
          core.end = run.end;
        } else runs.push(run);
      }
      const hasCore = runs.some((r) => r.agreed);
      for (const run of runs) {
        const status: ReferenceStatus = run.agreed ? 'agreed' : run.anyUncertain ? 'uncertain' : hasCore ? 'fringe' : 'disputed';
        result.push({ behavior, start: run.start, end: run.end, status, raters: ratersIn(run.start, run.end) });
      }
      episode = [];
    };
    for (let i = 0; i + 1 < points.length; i++) {
      const lo = points[i]!;
      const hi = points[i + 1]!;
      let sureCount = 0;
      let unsureCount = 0;
      for (const list of sure.values()) if (covers(list, lo, hi)) sureCount++;
      for (const list of unsure.values()) if (covers(list, lo, hi)) unsureCount++;
      const status: PieceStatus | null = sureCount * 2 > panel
        ? 'agreed'
        : unsureCount > 0 ? 'uncertain' : sureCount > 0 ? 'disputed' : null;
      if (status === null) flush();
      else episode.push({ start: lo, end: hi, status });
    }
    flush();
  }
  return result.sort((a, b) => a.start - b.start || a.behavior.localeCompare(b.behavior));
}

export type MomentVerdict = 'hit' | 'duplicate' | 'ignored' | 'false';

export interface EventOutcome {
  behavior: string;
  start: number;
  end: number;
  status: ReferenceStatus;
  /** 보낸 사진 가운데 이 구간(허용 오차 포함) 안에 든 사진이 있었는지. 없으면 AI 는 볼 수 없었다. */
  observable: boolean;
  /** 이 사건을 처음 맞힌 AI 메모 시각. 못 맞혔으면 null. */
  detectedAt: number | null;
  /** 합의 아닌 시간(다툼·판단 불가·가장자리)에 AI 가 이 행동을 적었는지(합의 사건이면 false). */
  asserted: boolean;
}

export interface MomentOutcome {
  t: number;
  behavior: string;
  verdict: MomentVerdict;
}

export interface ClipEvents {
  /** 이 클립에 행동 구간 라벨(events 칸)이 있는지. 없으면 아래는 모두 비어 있고 행동 채점에서 빠진다. */
  labelled: boolean;
  events: EventOutcome[];
  moments: MomentOutcome[];
  /** 어떤 행동으로도 가르지 못한 AI 메모 수(맞음·틀림을 셀 수 없다). */
  unclassified: number;
  /** 요약에만 적고 시각 메모에는 없는 행동 가운데 사람 구간이 있는 것(시각이 없어 사건과 맞출 수 없다). */
  untimed: string[];
  /** 요약에만 적은 행동 가운데 사람이 그 클립에 그 행동 구간을 하나도 적지 않은 것(요약 헛기록). */
  summaryFalse: string[];
}

/**
 * AI 메모와 사람 사건을 맞춘다. 메모는 시각 순서로 보고, 한 메모가 여러 행동을 적었으면 행동마다 따로 센다.
 * - 합의 사건 구간 안: 아직 안 맞힌 사건이 있으면 hit(가장 이른 사건), 다 맞혔으면 duplicate(같은 사건을 또 적음).
 * - 합의 사건은 없고 다툼·판단 불가·가장자리 시간 안: ignored(채점하지 않음).
 * - 어느 시간에도 안 듦: false(헛기록 — 선생님이 볼 필요 없는 메모).
 */
export function matchEvents(
  reference: readonly ReferenceEvent[],
  frameTimes: readonly number[],
  moments: readonly { t: number; behaviors: readonly string[] }[],
  toleranceSec = 0,
): Pick<ClipEvents, 'events' | 'moments'> {
  const inside = (t: number, e: { start: number; end: number }) => t >= e.start - toleranceSec && t <= e.end + toleranceSec;
  const events: EventOutcome[] = reference.map((e) => ({
    behavior: e.behavior,
    start: e.start,
    end: e.end,
    status: e.status,
    observable: frameTimes.some((t) => inside(t, e)),
    detectedAt: null,
    asserted: false,
  }));
  const outcomes: MomentOutcome[] = [];
  const ordered = [...moments].sort((a, b) => a.t - b.t);
  for (const moment of ordered) {
    for (const behavior of moment.behaviors) {
      const candidates = events.filter((e) => e.behavior === behavior && inside(moment.t, e));
      const agreed = candidates.filter((e) => e.status === 'agreed');
      let verdict: MomentVerdict;
      if (agreed.length > 0) {
        const open = agreed.find((e) => e.detectedAt === null);
        if (open) {
          open.detectedAt = moment.t;
          verdict = 'hit';
        } else verdict = 'duplicate';
      } else if (candidates.length > 0) {
        for (const e of candidates) e.asserted = true;
        verdict = 'ignored';
      } else verdict = 'false';
      outcomes.push({ t: moment.t, behavior, verdict });
    }
  }
  return { events, moments: outcomes };
}

export interface EventTotals {
  /** 행동 구간 라벨이 있는 클립 수. */
  clips: number;
  /** 합의 사건 수. */
  agreed: number;
  /** 맞힌 합의 사건. */
  detected: number;
  /** 사진에는 잡혔는데 못 맞힌 합의 사건. */
  missed: number;
  /** 보낸 사진 가운데 구간 안에 든 사진이 없어 볼 수 없었던 합의 사건(표본 간격 탓). */
  unobservable: number;
  /** 라벨러 과반이 적지 않은 사건. */
  disputed: number;
  /** 확실한 과반 없이 누군가 판단 불가로 적은 사건. */
  uncertain: number;
  /** 다툼·판단 불가 사건 가운데 AI 가 적은 것(채점하지 않지만 따로 본다). */
  assertedUnscored: number;
  hitMoments: number;
  duplicateMoments: number;
  ignoredMoments: number;
  /** 헛기록: 어느 사건 시간에도 들지 않는 행동 메모. */
  falseMoments: number;
  unclassifiedMoments: number;
  /**
   * 요약에만 적고 시각 메모에는 없는 행동 가운데 사람 구간이 있는 것의 수(클립·행동마다 하나).
   * 시각이 없어 사건과 맞출 수 없으므로 합의 사건이면 놓침(또는 사진에없음)으로 남는다.
   */
  untimed: number;
  /** 요약 헛기록: 사람이 그 클립에 구간을 적지 않은 행동을 요약에만 적은 수(클립·행동마다 하나). 시각 메모 헛기록과 따로 센다. */
  summaryFalse: number;
  /** 사진에 잡힌 합의 사건 가운데 맞힌 몫 = detected / (detected + missed). */
  recall: number | null;
  /** 표본 간격까지 포함한 몫 = detected / agreed. */
  recallAll: number | null;
  /** 행동 메모 가운데 사건과 맞은 몫 = hit / (hit + false). 중복·채점 안 함은 뺀다. */
  precision: number | null;
  /** 맞힌 사건에서 AI 시각 − 합의 시작(초)의 중앙값. 사진 간격만큼 늦는 것이 보통이다. */
  medianDelaySec: number | null;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** 여러 클립의 사건 결과를 모은다. 행동 구간 라벨이 없는 클립은 뺀다. behavior 를 주면 그 행동만 센다. */
export function eventTotals(clips: readonly ClipEvents[], behavior?: string): EventTotals {
  const totals: EventTotals = {
    clips: 0, agreed: 0, detected: 0, missed: 0, unobservable: 0, disputed: 0, uncertain: 0, assertedUnscored: 0,
    hitMoments: 0, duplicateMoments: 0, ignoredMoments: 0, falseMoments: 0, unclassifiedMoments: 0, untimed: 0, summaryFalse: 0,
    recall: null, recallAll: null, precision: null, medianDelaySec: null,
  };
  const delays: number[] = [];
  for (const clip of clips) {
    if (!clip.labelled) continue;
    totals.clips++;
    if (behavior === undefined) totals.unclassifiedMoments += clip.unclassified;
    totals.untimed += clip.untimed.filter((b) => behavior === undefined || b === behavior).length;
    totals.summaryFalse += clip.summaryFalse.filter((b) => behavior === undefined || b === behavior).length;
    for (const e of clip.events) {
      if (behavior !== undefined && e.behavior !== behavior) continue;
      if (e.status === 'fringe') continue;
      if (e.status === 'disputed') totals.disputed++;
      if (e.status === 'uncertain') totals.uncertain++;
      if (e.status !== 'agreed') {
        if (e.asserted) totals.assertedUnscored++;
        continue;
      }
      totals.agreed++;
      if (e.detectedAt !== null) {
        totals.detected++;
        delays.push(e.detectedAt - e.start);
      } else if (e.observable) totals.missed++;
      else totals.unobservable++;
    }
    for (const m of clip.moments) {
      if (behavior !== undefined && m.behavior !== behavior) continue;
      if (m.verdict === 'hit') totals.hitMoments++;
      else if (m.verdict === 'duplicate') totals.duplicateMoments++;
      else if (m.verdict === 'ignored') totals.ignoredMoments++;
      else totals.falseMoments++;
    }
  }
  totals.recall = totals.detected + totals.missed === 0 ? null : totals.detected / (totals.detected + totals.missed);
  totals.recallAll = totals.agreed === 0 ? null : totals.detected / totals.agreed;
  totals.precision = totals.hitMoments + totals.falseMoments === 0 ? null : totals.hitMoments / (totals.hitMoments + totals.falseMoments);
  totals.medianDelaySec = median(delays);
  return totals;
}

// ── 라벨러 일치도 ──────────────────────────────────────────────

export interface AgreementTotals {
  behavior: string;
  /** 라벨러가 둘 이상인 클립 수. */
  clips: number;
  /** 사건 수(합의 + 다툼 + 판단 불가. 가장자리는 넣지 않는다). */
  events: number;
  agreed: number;
  disputed: number;
  uncertain: number;
  /**
   * 라벨러 쌍마다, 두 사람 구간을 합친 덩어리 가운데 둘 다 적은 덩어리에서 구간 겹침(교집합 ÷ 합집합 길이)을
   * 구해 평균한 값. 확실하게 적은 구간만 본다.
   */
  meanIoU: number | null;
  /**
   * 시간을 binSec 칸으로 나눠 칸마다 '이 행동 있음'을 비교한 카파. 라벨러 쌍마다(여러 클립을 모아) 코헨 카파를
   * 구하고 쌍들의 평균을 낸다(Light's kappa). 어느 한쪽이라도 판단 불가로 적은 칸은 뺀다.
   */
  kappa: number | null;
  /** 카파를 계산한 칸 수(라벨러 쌍 × 칸). 영상 길이를 모르는 클립은 빠진다. */
  kappaBins: number;
}

export interface AgreementClip {
  raters: readonly string[];
  durationSec: number | null;
  events: readonly LabelEvent[];
}

function cohenKappa([both, aOnly, bOnly, neither]: readonly number[]): number | null {
  const n = both! + aOnly! + bOnly! + neither!;
  if (n === 0) return null;
  const po = (both! + neither!) / n;
  const aYes = (both! + aOnly!) / n;
  const bYes = (both! + bOnly!) / n;
  const pe = aYes * bYes + (1 - aYes) * (1 - bYes);
  return pe === 1 ? null : (po - pe) / (1 - pe);
}

/** 라벨러가 둘 이상인 클립만 본다. 행동별로 하나씩. 결과는 raters 배열의 순서와 상관없다. */
export function raterAgreement(clips: readonly AgreementClip[], behaviors: readonly string[], binSec = 0.5): AgreementTotals[] {
  const multi = clips.filter((c) => c.raters.length >= 2);
  return behaviors.map((behavior) => {
    const totals: AgreementTotals = {
      behavior, clips: 0, events: 0, agreed: 0, disputed: 0, uncertain: 0, meanIoU: null, kappa: null, kappaBins: 0,
    };
    const ious: number[] = [];
    // 라벨러 쌍(이름 순) → 2×2 표 [둘 다 있음, 앞 사람만, 뒤 사람만, 둘 다 없음]
    const tables = new Map<string, number[]>();
    for (const clip of multi) {
      const own = clip.events.filter((e) => e.behavior === behavior && e.end > e.start);
      totals.clips++;
      for (const e of referenceEvents(own, clip.raters)) {
        if (e.status === 'fringe') continue;
        totals.events++;
        totals[e.status]++;
      }
      const names = [...clip.raters].sort();
      const sure = new Map<string, Interval[]>();
      const unsure = new Map<string, Interval[]>();
      for (const rater of names) {
        sure.set(rater, mergeIntervals(own.filter((e) => e.rater === rater && !e.uncertain).map((e) => [e.start, e.end] as const)));
        unsure.set(rater, mergeIntervals(own.filter((e) => e.rater === rater && e.uncertain).map((e) => [e.start, e.end] as const)));
      }
      for (let i = 0; i < names.length; i++) {
        for (let j = i + 1; j < names.length; j++) {
          const a = sure.get(names[i]!)!;
          const b = sure.get(names[j]!)!;
          for (const [lo, hi] of mergeIntervals([...a, ...b])) {
            const aPart = clipTo(a, lo, hi);
            const bPart = clipTo(b, lo, hi);
            if (aPart.length === 0 || bPart.length === 0) continue;
            const inter = intersectionLength(aPart, bPart);
            const union = totalLength(aPart) + totalLength(bPart) - inter;
            if (union > 0) ious.push(inter / union);
          }
          if (clip.durationSec === null) continue;
          const key = `${names[i]}\u0000${names[j]}`;
          const table = tables.get(key) ?? [0, 0, 0, 0];
          const skipA = unsure.get(names[i]!)!;
          const skipB = unsure.get(names[j]!)!;
          const bins = Math.ceil(clip.durationSec / binSec);
          for (let bin = 0; bin < bins; bin++) {
            const lo = bin * binSec;
            const hi = Math.min(clip.durationSec, lo + binSec);
            if (overlaps(skipA, lo, hi) || overlaps(skipB, lo, hi)) continue;
            const x = overlaps(a, lo, hi);
            const y = overlaps(b, lo, hi);
            const cell = x && y ? 0 : x ? 1 : y ? 2 : 3;
            table[cell] = table[cell]! + 1;
          }
          tables.set(key, table);
        }
      }
    }
    const kappas: number[] = [];
    for (const table of tables.values()) {
      // 카파를 구할 수 없는 쌍(칸이 없거나 두 사람 모두 한쪽으로만 적음)의 칸은 세지 않는다.
      const kappa = cohenKappa(table);
      if (kappa === null) continue;
      kappas.push(kappa);
      totals.kappaBins += table.reduce((s, v) => s + v, 0);
    }
    totals.kappa = kappas.length === 0 ? null : kappas.reduce((s, v) => s + v, 0) / kappas.length;
    totals.meanIoU = ious.length === 0 ? null : ious.reduce((s, v) => s + v, 0) / ious.length;
    return totals;
  });
}

// ── 검토 예산 ────────────────────────────────────────────────

export type ReviewPolicy = 'recorded' | 'important-first';

export interface BudgetClip {
  /** 같은 날(같은 선생님이 하루에 보는 묶음). 없으면 모두 한 묶음. */
  day: string | null;
  /** 라벨 파일 순서. 'recorded' 순서는 이것을 따른다. */
  order: number;
  /** 기록을 얻었는지(실패한 클립은 선생님 대기열에 오르지 않는다). */
  ok: boolean;
  /** 기록의 중요도(서버 windowedObservation.ts importance 의 최댓값). */
  importance: number;
  events: readonly EventOutcome[];
  moments: readonly MomentOutcome[];
}

export interface BudgetRow {
  policy: ReviewPolicy;
  /** 하루에 검토하는 기록 수. */
  budget: number;
  /** 검토한 기록에서 맞힌 중요 합의 사건 수. */
  caught: number;
  /** 사진에 잡힌 중요 합의 사건 전부(실패한 클립 것도 포함). */
  total: number;
  recall: number | null;
  /** 검토한 기록 수(그날 기록이 예산보다 적으면 그만큼만). */
  reviewed: number;
  /** 검토한 기록에 든 헛기록 메모 수. */
  falseMoments: number;
}

/**
 * 선생님이 하루에 기록 K건만 검토할 때, 중요 행동(울음·귀 가림·던지기) 사건이 검토 안에 얼마나 남는지.
 * - recorded: 라벨 파일 순서(지금 대기열처럼 기록 순서대로).
 * - important-first: 기록 중요도가 높은 것 먼저, 같으면 기록 순서.
 */
export function budgetRecall(clips: readonly BudgetClip[], budgets: readonly number[]): BudgetRow[] {
  const importantObservable = (c: BudgetClip) =>
    c.events.filter((e) => e.status === 'agreed' && e.observable && isImportantBehavior(e.behavior));
  const total = clips.reduce((sum, c) => sum + importantObservable(c).length, 0);
  const days = new Map<string, BudgetClip[]>();
  for (const clip of clips) {
    const key = clip.day ?? '';
    days.set(key, [...(days.get(key) ?? []), clip]);
  }
  const rows: BudgetRow[] = [];
  for (const policy of ['recorded', 'important-first'] as const) {
    for (const budget of budgets) {
      let caught = 0;
      let reviewed = 0;
      let falseMoments = 0;
      for (const dayClips of days.values()) {
        const queue = dayClips.filter((c) => c.ok).sort((a, b) =>
          policy === 'important-first' ? b.importance - a.importance || a.order - b.order : a.order - b.order);
        for (const clip of queue.slice(0, budget)) {
          reviewed++;
          caught += importantObservable(clip).filter((e) => e.detectedAt !== null).length;
          falseMoments += clip.moments.filter((m) => m.verdict === 'false').length;
        }
      }
      rows.push({ policy, budget, caught, total, recall: total === 0 ? null : caught / total, reviewed, falseMoments });
    }
  }
  return rows;
}
