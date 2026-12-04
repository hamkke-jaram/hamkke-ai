// VL 관찰 기록 품질 평가의 계산 부분(파일·네트워크 없음). CLI 는 vl-eval.ts.
// 사람이 붙인 태그(라벨)와 모델이 붙인 태그를 비교해 일치·놓침·더함 수를 세고,
// 사람이 적은 행동 구간(events)과 AI 메모 시각을 맞춰 맞힘·놓침·헛기록을 센다(events.ts).
// 결과는 내부 개선용이다. 앱·발표 자료에 퍼센트 수치로 쓰지 않는다.
import { FrameError, MAX_BODY_BYTES, MAX_FRAMES, MAX_SECONDS, MAX_UPLOAD_FRAMES, parseAnalyzeBody } from '../src/frames.ts';
import type { AnalyzeInput } from '../src/frames.ts';
import { ADULT_RESPONSES, CHILD_STATES } from '../src/observation.ts';
import type { Observation } from '../src/observation.ts';
import { buildPrompt } from '../src/prompt.ts';
import { ProviderTimeoutError, ProviderUnavailableError } from '../src/provider.ts';
import { reviewedObservation } from '../src/visualReview.ts';
import type { VisionProvider } from '../src/provider.ts';
import { importance, mergeWindowObservations } from '../src/windowedObservation.ts';
import { passesWordingCheck } from '../src/wording.ts';
import { BEHAVIORS, BEHAVIOR_IDS, classifyNote } from './behaviors.ts';
import { budgetRecall, eventTotals, matchEvents, raterAgreement, referenceEvents } from './events.ts';
import type { AgreementTotals, BudgetRow, ClipEvents, EventTotals, LabelEvent } from './events.ts';

/** 서버와 같은 횟수만큼 불러 본다(app.ts MODEL_ATTEMPTS). */
export const EVAL_ATTEMPTS = 2;

export interface LabelFrame {
  t: number;
  /** 라벨 파일이 있는 폴더 기준 상대 경로. */
  file: string;
}

export interface ExpectedTags {
  childStates: string[];
  adultResponses: string[];
  peopleCount?: number;
}

export interface UncertainTags {
  childStates: string[];
  adultResponses: string[];
}

export interface LabelClip {
  id: string;
  durationSec: number | null;
  /** 1~24장. 6장보다 많으면 서버처럼 6장씩 나눠 분석하고 합친다. */
  frames: LabelFrame[];
  expected: ExpectedTags;
  /** 사진만으로는 있는지 없는지 가릴 수 없다고 본 태그. 놓침에도 더함에도 넣지 않는다. */
  uncertain: UncertainTags;
  /** 촬영 조건(예: angle=side, light=dim). 조건별 표에 쓴다. */
  conditions: Record<string, string>;
  /** 선생님이 하루에 보는 묶음 이름. 검토 예산 계산에 쓴다. 없으면 모든 클립이 한 묶음. */
  day: string | null;
  /** 이 클립에 라벨을 붙인 사람 전부(사건을 하나도 적지 않은 사람 포함). 한 사람이면 빈 배열이어도 된다. */
  raters: string[];
  /** 사람이 적은 행동 구간. */
  events: LabelEvent[];
  /**
   * events 칸을 적었는지(빈 배열 포함). 적지 않은 클립(옛 형식)은 행동 채점·헛기록·검토 예산에서 뺀다:
   * 사람이 행동 구간을 보지 않았으니 AI 메모를 헛기록으로 셀 수 없다. 행동이 없었으면 events: [] 로 적는다.
   */
  eventsLabelled: boolean;
}

export class LabelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LabelError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tagList(value: unknown, allowed: readonly string[], where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new LabelError(`${where}: 태그는 배열로 적어 주세요.`);
  const tags: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !allowed.includes(item)) {
      throw new LabelError(`${where}: 목록에 없는 태그예요 → ${String(item)}`);
    }
    if (!tags.includes(item)) tags.push(item);
  }
  return tags;
}

const NAME = /^[\p{L}\p{N}._-]{1,32}$/u;
const CONDITION_KEY = /^\p{L}[\p{L}\p{N}_-]{0,31}$/u;
const MAX_CONDITIONS = 8;
const MAX_EVENTS = 200;
const MAX_RATERS = 8;

function isSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SECONDS;
}

function parseConditions(value: unknown, id: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw new LabelError(`${id}: conditions 는 {"이름": "값"} 객체로 적어 주세요.`);
  const entries = Object.entries(value);
  if (entries.length > MAX_CONDITIONS) throw new LabelError(`${id}: conditions 는 ${MAX_CONDITIONS}개까지예요.`);
  const conditions: Record<string, string> = {};
  for (const [key, item] of entries) {
    if (!CONDITION_KEY.test(key)) throw new LabelError(`${id}: conditions 이름은 글자로 시작하는 32자 이하여야 해요 → ${key}`);
    if (typeof item !== 'string' || !NAME.test(item)) {
      throw new LabelError(`${id}: conditions.${key} 값은 글자·숫자·.-_ 로 된 32자 이하여야 해요.`);
    }
    conditions[key] = item;
  }
  return conditions;
}

function parseRaters(value: unknown, id: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_RATERS) throw new LabelError(`${id}: raters 는 ${MAX_RATERS}명까지의 배열이어야 해요.`);
  const raters: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !NAME.test(item)) throw new LabelError(`${id}: raters 이름은 글자·숫자·.-_ 로 된 32자 이하여야 해요.`);
    if (raters.includes(item)) throw new LabelError(`${id}: raters 에 같은 이름이 두 번 있어요 → ${item}`);
    raters.push(item);
  }
  return raters;
}

function parseEvents(
  value: unknown, id: string, durationSec: number | null, declared: string[],
): { events: LabelEvent[]; raters: string[]; labelled: boolean } {
  if (value === undefined) return { events: [], raters: declared, labelled: false };
  if (!Array.isArray(value) || value.length > MAX_EVENTS) throw new LabelError(`${id}: events 는 ${MAX_EVENTS}개까지의 배열이어야 해요.`);
  const events = value.map((event, i): LabelEvent => {
    const where = `${id}.events[${i}]`;
    if (!isPlainObject(event)) throw new LabelError(`${where}: 객체가 아니에요.`);
    if (typeof event.behavior !== 'string' || !BEHAVIOR_IDS.includes(event.behavior)) {
      throw new LabelError(`${where}: 목록에 없는 행동이에요 → ${String(event.behavior)} (쓸 수 있는 값: ${BEHAVIOR_IDS.join(', ')})`);
    }
    if (!isSeconds(event.start) || !isSeconds(event.end)) throw new LabelError(`${where}: start·end 는 0 이상의 초여야 해요.`);
    if (!(event.end > event.start)) {
      throw new LabelError(`${where}: end 는 start 보다 뒤여야 해요(한순간이면 앞뒤로 0.5초쯤 넓혀 행동이 보인 동안을 적어 주세요).`);
    }
    if (durationSec !== null && event.end > durationSec) throw new LabelError(`${where}: end 가 영상 길이(${durationSec}초)를 넘어요.`);
    if (event.rater !== undefined && (typeof event.rater !== 'string' || !NAME.test(event.rater))) {
      throw new LabelError(`${where}: rater 이름은 글자·숫자·.-_ 로 된 32자 이하여야 해요.`);
    }
    if (event.uncertain !== undefined && typeof event.uncertain !== 'boolean') throw new LabelError(`${where}: uncertain 은 true/false 예요.`);
    return {
      behavior: event.behavior,
      start: event.start,
      end: event.end,
      rater: typeof event.rater === 'string' ? event.rater : null,
      uncertain: event.uncertain === true,
    };
  });
  const named = [...new Set(events.flatMap((e) => (e.rater === null ? [] : [e.rater])))];
  if (declared.length === 0) {
    // raters 를 적지 않았으면 한 사람이 붙인 라벨이어야 한다(아무것도 적지 않은 다른 사람을 알 수 없다).
    if (named.length > 1) throw new LabelError(`${id}: 라벨러가 여럿이면 raters 에 이 클립을 본 사람을 모두 적어 주세요.`);
    return { events, raters: named, labelled: true };
  }
  for (const [i, e] of events.entries()) {
    if (e.rater === null) {
      if (declared.length > 1) throw new LabelError(`${id}.events[${i}]: 라벨러가 여럿이면 rater 를 적어 주세요.`);
      e.rater = declared[0]!;
    } else if (!declared.includes(e.rater)) {
      throw new LabelError(`${id}.events[${i}]: rater ${e.rater} 가 raters 에 없어요.`);
    }
  }
  return { events, raters: declared, labelled: true };
}

/** 라벨 JSON 을 읽어 검사한다. 형식은 server/eval/README.md 와 vl-labels.example.json. */
export function parseLabels(data: unknown): LabelClip[] {
  if (!isPlainObject(data) || !Array.isArray(data.clips)) throw new LabelError('라벨 파일에 clips 배열이 필요해요.');
  const ids = new Set<string>();
  return data.clips.map((clip, index) => {
    const where = `clips[${index}]`;
    if (!isPlainObject(clip)) throw new LabelError(`${where}: 객체가 아니에요.`);
    if (typeof clip.id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(clip.id)) {
      throw new LabelError(`${where}: id 는 영문·숫자·.-_ 로 된 64자 이하 이름이어야 해요.`);
    }
    if (ids.has(clip.id)) throw new LabelError(`${where}: id 가 겹쳐요 → ${clip.id}`);
    ids.add(clip.id);
    if (!Array.isArray(clip.frames) || clip.frames.length < 1 || clip.frames.length > MAX_UPLOAD_FRAMES) {
      throw new LabelError(`${clip.id}: frames 는 1~${MAX_UPLOAD_FRAMES}장이어야 해요.`);
    }
    const frames = clip.frames.map((frame, i) => {
      if (!isPlainObject(frame) || typeof frame.t !== 'number' || !(frame.t >= 0) || typeof frame.file !== 'string') {
        throw new LabelError(`${clip.id}: frames[${i}] 에 t(초)와 file 이 필요해요.`);
      }
      return { t: frame.t, file: frame.file };
    });
    let durationSec: number | null = null;
    if (clip.durationSec !== undefined && clip.durationSec !== null) {
      if (!isSeconds(clip.durationSec) || clip.durationSec <= 0) {
        throw new LabelError(`${clip.id}: durationSec 는 0보다 크고 ${MAX_SECONDS} 이하인 초(숫자)여야 해요.`);
      }
      durationSec = clip.durationSec;
    }
    const expected = isPlainObject(clip.expected) ? clip.expected : {};
    const peopleCount = expected.peopleCount;
    if (peopleCount !== undefined && (typeof peopleCount !== 'number' || ![0, 1, 2, 3].includes(peopleCount))) {
      throw new LabelError(`${clip.id}: expected.peopleCount 는 0~3 이어야 해요.`);
    }
    const childStates = tagList(expected.childStates, CHILD_STATES, `${clip.id}.childStates`);
    const adultResponses = tagList(expected.adultResponses, ADULT_RESPONSES, `${clip.id}.adultResponses`);
    if (clip.uncertain !== undefined && !isPlainObject(clip.uncertain)) {
      throw new LabelError(`${clip.id}: uncertain 은 {"childStates": [], "adultResponses": []} 객체로 적어 주세요.`);
    }
    const unsure = isPlainObject(clip.uncertain) ? clip.uncertain : {};
    const uncertain = {
      childStates: tagList(unsure.childStates, CHILD_STATES, `${clip.id}.uncertain.childStates`),
      adultResponses: tagList(unsure.adultResponses, ADULT_RESPONSES, `${clip.id}.uncertain.adultResponses`),
    };
    const both = [...uncertain.childStates.filter((t) => childStates.includes(t)), ...uncertain.adultResponses.filter((t) => adultResponses.includes(t))];
    if (both.length > 0) throw new LabelError(`${clip.id}: 같은 태그를 expected 와 uncertain 에 함께 적었어요 → ${both.join(', ')}`);
    if (clip.day !== undefined && clip.day !== null && (typeof clip.day !== 'string' || !NAME.test(clip.day))) {
      throw new LabelError(`${clip.id}: day 는 글자·숫자·.-_ 로 된 32자 이하여야 해요.`);
    }
    const { events, raters, labelled } = parseEvents(clip.events, clip.id, durationSec, parseRaters(clip.raters, clip.id));
    return {
      id: clip.id,
      durationSec,
      frames,
      expected: { childStates, adultResponses, ...(peopleCount === undefined ? {} : { peopleCount }) },
      uncertain,
      conditions: parseConditions(clip.conditions, clip.id),
      day: typeof clip.day === 'string' ? clip.day : null,
      raters,
      events,
      eventsLabelled: labelled,
    };
  });
}

export interface TagComparison {
  matched: string[];
  missed: string[];
  extra: string[];
  /** 판단 불가로 둔 태그 가운데 모델이 붙인 것(채점하지 않는다). */
  uncertain: string[];
}

export function compareTags(expected: readonly string[], got: readonly string[], uncertain: readonly string[] = []): TagComparison {
  return {
    matched: expected.filter((tag) => got.includes(tag)),
    missed: expected.filter((tag) => !got.includes(tag)),
    extra: got.filter((tag) => !expected.includes(tag) && !uncertain.includes(tag)),
    uncertain: got.filter((tag) => uncertain.includes(tag)),
  };
}

/** 모델이 쓴 날것의 출력에서 문장 검사에 걸린 글 수와, 다듬기에서 버려진 글 수를 센다. */
export interface TextStats {
  /** 모델이 쓴 글(summary + note) 수. */
  written: number;
  /** 문장 검사(금지·평가·조언·추측·나이·생김새 표현)에 걸린 글 수. */
  wordingRejected: number;
  /** 최종 기록에 남지 못한 글 수(문장 검사 + 해요체 아님 + 한국어 아님 등). */
  dropped: number;
  /** 목록에 없는 태그 수. */
  invalidTags: number;
}

export function textStats(raw: unknown, observation: Observation | null): TextStats {
  const stats: TextStats = { written: 0, wordingRejected: 0, dropped: 0, invalidTags: 0 };
  if (!isPlainObject(raw)) return stats;
  const texts: string[] = [];
  if (typeof raw.summary === 'string' && raw.summary.trim() !== '') texts.push(raw.summary);
  let notes = 0;
  if (Array.isArray(raw.moments)) {
    for (const moment of raw.moments) {
      if (isPlainObject(moment) && typeof moment.note === 'string' && moment.note.trim() !== '') {
        texts.push(moment.note);
        notes++;
      }
    }
  }
  stats.written = texts.length;
  stats.wordingRejected = texts.filter((text) => !passesWordingCheck(text.replace(/\s+/g, ' '))).length;
  const keptSummary = observation?.summary ? 1 : 0;
  const hadSummary = typeof raw.summary === 'string' && raw.summary.trim() !== '' ? 1 : 0;
  const keptNotes = observation?.moments.length ?? 0;
  stats.dropped = hadSummary - keptSummary + Math.max(0, notes - keptNotes);
  const invalid = (value: unknown, allowed: readonly string[]): number =>
    Array.isArray(value) ? value.filter((tag) => typeof tag !== 'string' || !allowed.includes(tag)).length : 0;
  stats.invalidTags = invalid(raw.childStates, CHILD_STATES) + invalid(raw.adultResponses, ADULT_RESPONSES);
  return stats;
}

export interface ClipResult {
  id: string;
  /** ok | bad_output | timeout | unavailable:<짧은 코드> | invalid_frames:<짧은 코드> | too_large:body | missing_files */
  outcome: string;
  /** 모델을 부른 횟수(창마다 다시 부른 것까지). */
  attempts: number;
  /** 부른 창 수(6장씩 한 창). 실패하면 실패한 창까지. */
  windows: number;
  ms: number;
  model: string | null;
  childStates: TagComparison;
  adultResponses: TagComparison;
  peopleExpected: number | null;
  peopleGot: number | null;
  text: TextStats;
  /** 사람 행동 구간과 AI 메모를 맞춘 결과(행동 이름·시각·숫자만). */
  events: ClipEvents;
  /** 기록의 중요도(서버 importance 의 최댓값: 2 = 울음·귀 가림·던지기). 기록이 없으면 0. */
  importance: number;
  durationSec: number | null;
  conditions: Record<string, string>;
  day: string | null;
  /** 사람이 비교해 볼 수 있게 남기는 최종 요약 문장. CLI 가 --show-text 일 때만 보여 준다(CSV·JSON 에는 넣지 않는다). */
  summary: string | null;
  /** 최종 메모(--show-text 전용, CSV·JSON 에는 넣지 않는다). */
  moments: { t: number; note: string }[];
}

const EMPTY_TEXT: TextStats = { written: 0, wordingRejected: 0, dropped: 0, invalidTags: 0 };

export interface RunOptions {
  /** AI 메모 시각이 사람 구간 앞뒤로 이만큼(초) 벗어나도 맞은 것으로 본다. 기본 0. */
  toleranceSec?: number;
}

function clipEvents(
  clip: LabelClip,
  frameTimes: readonly number[],
  observation: Pick<Observation, 'summary' | 'moments'> | null,
  toleranceSec: number,
): ClipEvents {
  if (!clip.eventsLabelled) return { labelled: false, events: [], moments: [], unclassified: 0, untimed: [], summaryFalse: [] };
  const classified = (observation?.moments ?? []).map((m) => ({ t: m.t, behaviors: classifyNote(m.note) }));
  const matched = matchEvents(referenceEvents(clip.events, clip.raters), frameTimes, classified, toleranceSec);
  // 서버는 메모가 꽉 차면 중요한 문장을 요약에만 남기기도 한다. 시각이 없어 사건과 맞추지 못하므로 따로 센다.
  // 사람이 그 행동 구간을 하나도 적지 않았으면 요약이 없는 행동을 주장한 것이다(요약 헛기록).
  const timed = new Set(classified.flatMap((m) => m.behaviors));
  const summaryOnly = observation?.summary ? classifyNote(observation.summary).filter((b) => !timed.has(b)) : [];
  const labelledBehaviors = new Set(matched.events.map((e) => e.behavior));
  return {
    labelled: true,
    ...matched,
    unclassified: classified.filter((m) => m.behaviors.length === 0).length,
    untimed: summaryOnly.filter((b) => labelledBehaviors.has(b)),
    summaryFalse: summaryOnly.filter((b) => !labelledBehaviors.has(b)),
  };
}

/** 기록을 얻지 못한 클립의 결과(사람 라벨은 모두 놓침으로 남는다). */
export function failedResult(clip: LabelClip, outcome: string, options: RunOptions = {}): ClipResult {
  return {
    id: clip.id,
    outcome,
    attempts: 0,
    windows: 0,
    ms: 0,
    model: null,
    childStates: compareTags(clip.expected.childStates, [], clip.uncertain.childStates),
    adultResponses: compareTags(clip.expected.adultResponses, [], clip.uncertain.adultResponses),
    peopleExpected: clip.expected.peopleCount ?? null,
    peopleGot: null,
    text: { ...EMPTY_TEXT },
    events: clipEvents(clip, clip.frames.map((f) => f.t), null, options.toleranceSec ?? 0),
    importance: 0,
    durationSec: clip.durationSec,
    conditions: clip.conditions,
    day: clip.day,
    summary: null,
    moments: [],
  };
}

function recordImportance(observation: Observation): number {
  const sentences = (observation.summary ?? '').split(/(?<=[.!?…])\s+/).filter((s) => s.trim() !== '');
  return Math.max(0, ...observation.moments.map((m) => importance(m.note)), ...sentences.map((s) => importance(s)));
}

/**
 * 한 클립을 서버(app.ts analyze)와 같은 순서로 처리한다: 본문 크기·사진 검사 → 6장씩 창으로 나눔 →
 * 창마다 프롬프트 → 모델(최대 2번) → 해석·다듬기 → 창이 여럿이면 mergeWindowObservations 로 합침 → 비교.
 * 한 창이라도 기록을 얻지 못하면 서버처럼 클립 전체가 실패한다. 다시 부르기도 서버(describe)와 같이,
 * 남은 시간이 앞선 호출에 걸린 시간보다 짧으면 하지 않는다.
 * frames 는 JPEG 바이트. 이 함수는 사진을 저장하거나 출력하지 않는다.
 */
export async function runClip(
  provider: VisionProvider,
  clip: LabelClip,
  frames: readonly { t: number; jpeg: Buffer }[],
  timeoutMs: number,
  now: () => number = Date.now,
  options: RunOptions = {},
): Promise<ClipResult> {
  const started = now();
  const toleranceSec = options.toleranceSec ?? 0;
  const base = failedResult(clip, 'ok', options);

  let input: AnalyzeInput;
  try {
    const body = Buffer.from(
      JSON.stringify({ frames: frames.map((f) => ({ t: f.t, jpeg: f.jpeg.toString('base64') })), durationSec: clip.durationSec }),
      'utf8',
    );
    // 서버는 본문이 2 MiB 를 넘으면 사진을 보기 전에 413 으로 거절한다.
    if (body.length > MAX_BODY_BYTES) return { ...base, outcome: 'too_large:body', ms: now() - started };
    input = parseAnalyzeBody(body, MAX_UPLOAD_FRAMES);
  } catch (err) {
    return { ...base, outcome: `invalid_frames:${err instanceof FrameError ? err.reason : 'unknown'}`, ms: now() - started };
  }

  const frameTimes = input.frames.map((f) => f.t);
  const deadline = AbortSignal.timeout(timeoutMs);
  const endsAt = performance.now() + timeoutMs;
  const groups: AnalyzeInput['frames'][] = [];
  for (let offset = 0; offset < input.frames.length; offset += MAX_FRAMES) groups.push(input.frames.slice(offset, offset + MAX_FRAMES));
  const text = { ...EMPTY_TEXT };
  const observed: Observation[] = [];
  let attempts = 0;
  // 서버와 같이: 창이 하나면 그 창을 쓴 모델, 여럿이면 기본 모델이고 대신 쓴 모델이 있으면 그 이름.
  let model: string | null = groups.length > 1 ? provider.modelVersion : null;
  // 기록을 얻지 못하고 끝나면 마지막으로 답한 모델을 보여 준다.
  let lastUsed: string | null = null;
  try {
    for (const group of groups) {
      const times = group.map((f) => f.t);
      const images = group.map((f) => f.jpeg);
      const prompt = buildPrompt(times, input.durationSec);
      let outcome = 'bad_output';
      let windowText: TextStats | null = null;
      let observation: Observation | null = null;
      let lastAttemptMs = 0;
      try {
        for (let attempt = 1; attempt <= EVAL_ATTEMPTS; attempt++) {
          if (attempt > 1 && endsAt - performance.now() < lastAttemptMs) break;
          const attemptStarted = performance.now();
          attempts++;
          let raw: unknown;
          let got: Observation | null;
          let used: string;
          try {
            ({ raw, observation: got, modelVersion: used } = await reviewedObservation(provider, { ...prompt, images, signal: deadline }, times));
          } catch (err) {
            if (deadline.aborted || err instanceof ProviderTimeoutError) {
              outcome = 'timeout';
              break;
            }
            outcome = `unavailable:${err instanceof ProviderUnavailableError ? err.detail : 'provider_error'}`;
            lastAttemptMs = performance.now() - attemptStarted;
            continue;
          }
          windowText = textStats(raw, got);
          lastUsed = used;
          if (got === null) {
            outcome = 'bad_output';
            lastAttemptMs = performance.now() - attemptStarted;
            continue;
          }
          if (groups.length === 1) model = used;
          else if (used !== provider.modelVersion) model = used;
          observation = got;
          break;
        }
      } finally {
        images.length = 0;
      }
      if (windowText) {
        text.written += windowText.written;
        text.wordingRejected += windowText.wordingRejected;
        text.dropped += windowText.dropped;
        text.invalidTags += windowText.invalidTags;
      }
      if (observation === null) {
        return { ...base, outcome, attempts, windows: observed.length + 1, ms: now() - started, model: lastUsed ?? (observed.length > 0 ? model : null), text };
      }
      observed.push(observation);
    }
  } finally {
    input.frames.length = 0;
  }

  const observation = observed.length === 1 ? observed[0]! : mergeWindowObservations(observed);
  return {
    ...base,
    outcome: 'ok',
    attempts,
    windows: observed.length,
    ms: now() - started,
    model,
    childStates: compareTags(clip.expected.childStates, observation.childStates, clip.uncertain.childStates),
    adultResponses: compareTags(clip.expected.adultResponses, observation.adultResponses, clip.uncertain.adultResponses),
    peopleGot: observation.peopleCount,
    text,
    events: clipEvents(clip, frameTimes, observation, toleranceSec),
    importance: recordImportance(observation),
    summary: observation.summary,
    moments: observation.moments.map((m) => ({ t: m.t, note: m.note })),
  };
}

export interface GroupTotals {
  matched: number;
  missed: number;
  extra: number;
  /** 모델이 붙인 태그 가운데 사람 라벨과 같은 비율(precision). 붙인 태그가 없으면 null. */
  precision: number | null;
  /** 사람 라벨 가운데 모델도 붙인 비율(recall). 라벨이 없으면 null. */
  recall: number | null;
}

export interface BehaviorTotals {
  behavior: string;
  name: string;
  important: boolean;
  totals: EventTotals;
}

export interface Totals {
  clips: number;
  ok: number;
  childStates: GroupTotals;
  adultResponses: GroupTotals;
  allTags: GroupTotals;
  /** 판단 불가로 둔 태그 가운데 모델이 붙인 수(채점하지 않음). */
  uncertainTagsAsserted: number;
  peopleMatched: number;
  peopleLabelled: number;
  text: TextStats;
  retried: number;
  msTotal: number;
  /** 행동 구간 채점(ok 이고 events 칸이 있는 클립만. events.clips 가 그 수). */
  events: EventTotals;
  /** 행동별 채점. 사람 라벨이나 AI 메모에 한 번이라도 나온 행동만. */
  byBehavior: BehaviorTotals[];
  /** 행동 채점에 든 클립(ok 이고 events 칸이 있음) 영상 길이의 합(초). 길이를 모르는 클립이 있으면 null. */
  scoredDurationSec: number | null;
  /** 영상 1시간당 헛기록 메모 수. 길이를 모르면 null. */
  falsePerHour: number | null;
  /** 기록 1건당 헛기록 메모 수(행동 채점에 든 기록 기준). */
  falsePerRecord: number | null;
}

function group(results: readonly ClipResult[], pick: (r: ClipResult) => TagComparison[]): GroupTotals {
  let matched = 0;
  let missed = 0;
  let extra = 0;
  for (const result of results) {
    for (const comparison of pick(result)) {
      matched += comparison.matched.length;
      missed += comparison.missed.length;
      extra += comparison.extra.length;
    }
  }
  return {
    matched,
    missed,
    extra,
    precision: matched + extra === 0 ? null : matched / (matched + extra),
    recall: matched + missed === 0 ? null : matched / (matched + missed),
  };
}

/** 모델 출력을 얻은 클립(ok)만 태그·사건 비교에 넣는다. 실패한 클립은 outcome 으로 따로 센다. */
export function summarise(results: readonly ClipResult[]): Totals {
  const ok = results.filter((r) => r.outcome === 'ok');
  const labelled = ok.filter((r) => r.peopleExpected !== null);
  const text = { ...EMPTY_TEXT };
  for (const result of results) {
    text.written += result.text.written;
    text.wordingRejected += result.text.wordingRejected;
    text.dropped += result.text.dropped;
    text.invalidTags += result.text.invalidTags;
  }
  // 행동 채점은 events 칸을 적은 클립만(eventTotals 도 그렇게 센다).
  const scored = ok.filter((r) => r.events.labelled);
  const clipEventsOk = scored.map((r) => r.events);
  const events = eventTotals(clipEventsOk);
  const seen = new Set(scored.flatMap((r) => [
    ...r.events.events.filter((e) => e.status !== 'fringe').map((e) => e.behavior),
    ...r.events.moments.map((m) => m.behavior),
    ...r.events.untimed,
    ...r.events.summaryFalse,
  ]));
  const scoredDurationSec = scored.length > 0 && scored.every((r) => r.durationSec !== null)
    ? scored.reduce((sum, r) => sum + (r.durationSec ?? 0), 0)
    : null;
  return {
    clips: results.length,
    ok: ok.length,
    childStates: group(ok, (r) => [r.childStates]),
    adultResponses: group(ok, (r) => [r.adultResponses]),
    allTags: group(ok, (r) => [r.childStates, r.adultResponses]),
    uncertainTagsAsserted: ok.reduce((sum, r) => sum + r.childStates.uncertain.length + r.adultResponses.uncertain.length, 0),
    peopleMatched: labelled.filter((r) => r.peopleGot === r.peopleExpected).length,
    peopleLabelled: labelled.length,
    text,
    retried: results.filter((r) => r.attempts > r.windows).length,
    msTotal: results.reduce((sum, r) => sum + r.ms, 0),
    events,
    byBehavior: BEHAVIORS.filter((b) => seen.has(b.id)).map((b) => ({
      behavior: b.id,
      name: b.name,
      important: b.important,
      totals: eventTotals(clipEventsOk, b.id),
    })),
    scoredDurationSec,
    falsePerHour: scoredDurationSec ? events.falseMoments / (scoredDurationSec / 3600) : null,
    falsePerRecord: scored.length === 0 ? null : events.falseMoments / scored.length,
  };
}

export interface SubgroupTotals {
  key: string;
  value: string;
  clips: number;
  ok: number;
  allTags: GroupTotals;
  events: EventTotals;
  falsePerHour: number | null;
}

/** 촬영 조건별로 나눠 센다. 조건을 적지 않은 클립은 그 조건에서 '(없음)' 으로 묶는다. */
export function subgroups(results: readonly ClipResult[]): SubgroupTotals[] {
  const keys = [...new Set(results.flatMap((r) => Object.keys(r.conditions)))].sort();
  const valueOf = (r: ClipResult, key: string) => (Object.hasOwn(r.conditions, key) ? r.conditions[key]! : '(없음)');
  const rows: SubgroupTotals[] = [];
  for (const key of keys) {
    const values = [...new Set(results.map((r) => valueOf(r, key)))].sort();
    for (const value of values) {
      const members = results.filter((r) => valueOf(r, key) === value);
      const totals = summarise(members);
      rows.push({ key, value, clips: totals.clips, ok: totals.ok, allTags: totals.allTags, events: totals.events, falsePerHour: totals.falsePerHour });
    }
  }
  return rows;
}

/** 검토 예산 표. results 는 라벨 파일 순서여야 한다('recorded' 순서). events 칸이 없는 클립은 뺀다. */
export function reviewBudget(results: readonly ClipResult[], budgets: readonly number[]): BudgetRow[] {
  return budgetRecall(
    results.flatMap((r, order) => (r.events.labelled
      ? [{ day: r.day, order, ok: r.outcome === 'ok', importance: r.importance, events: r.events.events, moments: r.events.moments }]
      : [])),
    budgets,
  );
}

/**
 * 라벨러 일치도(라벨러가 둘 이상이고 events 칸이 있는 클립만). 사람 라벨에 나온 행동만.
 * events 칸이 없는 클립은 '아무도 행동을 적지 않음'이 아니라 '행동 구간을 아직 안 봄'이라 넣지 않는다
 * (넣으면 둘 다 없음 칸만 늘어 카파가 부풀려진다).
 */
export function labelAgreement(clips: readonly LabelClip[], binSec = 0.5): AgreementTotals[] {
  const labelled = clips.filter((c) => c.eventsLabelled);
  const seen = new Set(labelled.flatMap((c) => c.events.map((e) => e.behavior)));
  return raterAgreement(
    labelled.map((c) => ({ raters: c.raters, durationSec: c.durationSec, events: c.events })),
    BEHAVIOR_IDS.filter((id) => seen.has(id)),
    binSec,
  );
}

function csvCell(value: string | number | null): string {
  if (value === null) return '';
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const CSV_HEADER = [
  'clip', 'outcome', 'attempts', 'ms', 'model',
  'child_matched', 'child_missed', 'child_extra', 'adult_matched', 'adult_missed', 'adult_extra',
  'missed_tags', 'extra_tags', 'people_expected', 'people_got',
  'texts_written', 'texts_wording_rejected', 'texts_dropped', 'invalid_tags',
  // 아래는 구간·조건 평가(뒤에 붙여 앞 열의 위치는 그대로다).
  'windows', 'uncertain_tags_asserted',
  'events_agreed', 'events_detected', 'events_missed', 'events_unobservable', 'events_disputed', 'events_uncertain',
  'moments_hit', 'moments_false', 'moments_duplicate', 'moments_ignored', 'moments_unclassified',
  'missed_behaviors', 'false_behaviors', 'untimed_behaviors', 'summary_false_behaviors', 'importance', 'day', 'conditions',
] as const;

/**
 * 클립별 한 줄. 관찰 문장과 사진은 넣지 않는다(태그·행동 이름과 숫자, 라벨에 적은 조건만).
 * events 칸이 없는 클립은 행동 채점 칸을 비워 둔다.
 */
export function toCsv(results: readonly ClipResult[]): string {
  const rows = results.map((r) => {
    const e = eventTotals([r.events]);
    const agreed = r.events.events.filter((x) => x.status === 'agreed');
    const scored = (value: number): number | null => (r.events.labelled ? value : null);
    return [
      r.id, r.outcome, r.attempts, r.ms, r.model,
      r.childStates.matched.length, r.childStates.missed.length, r.childStates.extra.length,
      r.adultResponses.matched.length, r.adultResponses.missed.length, r.adultResponses.extra.length,
      [...r.childStates.missed, ...r.adultResponses.missed].join(' '),
      [...r.childStates.extra, ...r.adultResponses.extra].join(' '),
      r.peopleExpected, r.peopleGot,
      r.text.written, r.text.wordingRejected, r.text.dropped, r.text.invalidTags,
      r.windows, r.childStates.uncertain.length + r.adultResponses.uncertain.length,
      ...[
        e.agreed, e.detected, e.missed, e.unobservable, e.disputed, e.uncertain,
        e.hitMoments, e.falseMoments, e.duplicateMoments, e.ignoredMoments, e.unclassifiedMoments,
      ].map(scored),
      agreed.filter((x) => x.detectedAt === null && x.observable).map((x) => `${x.behavior}@${x.start}-${x.end}`).join(' '),
      r.events.moments.filter((m) => m.verdict === 'false').map((m) => `${m.behavior}@${m.t}`).join(' '),
      r.events.untimed.join(' '),
      r.events.summaryFalse.join(' '),
      r.importance, r.day,
      Object.entries(r.conditions).map(([k, v]) => `${k}=${v}`).join(';'),
    ]
      .map(csvCell)
      .join(',');
  });
  return `${[CSV_HEADER.join(','), ...rows].join('\n')}\n`;
}

// ── 실행 요약(JSON)과 실행끼리 비교 ─────────────────────────────

export interface RunMeta {
  createdAt: string;
  promptVersion: string;
  windowedPromptVersion: string;
  model: string;
  fallbackModel: string | null;
  /** 라벨 파일 내용의 SHA-256. 같은 라벨로 돌린 실행끼리만 비교한다. */
  labelsSha256: string;
  toleranceSec: number;
  budgets: number[];
  /** 평가한 클립 id(--only 로 고른 것). 같은 클립으로 돌린 실행끼리만 비교한다. */
  clipIds: string[];
}

export const RUN_SUMMARY_KIND = 'hamkke-vl-eval-run';

export interface RunSummary extends RunMeta {
  kind: typeof RUN_SUMMARY_KIND;
  version: 1;
  /** 기록을 쓴 모델들(대신 쓴 모델 포함). 기록을 얻지 못한 클립의 모델은 넣지 않는다. */
  modelsUsed: string[];
  totals: Totals;
  subgroups: SubgroupTotals[];
  budget: BudgetRow[];
  agreement: AgreementTotals[];
}

/** 실행 한 번의 숫자 요약. 관찰 문장·사진·클립별 시각은 넣지 않는다(태그·행동 이름, 조건 값, 숫자만). */
export function buildRunSummary(results: readonly ClipResult[], clips: readonly LabelClip[], meta: RunMeta): RunSummary {
  return {
    kind: RUN_SUMMARY_KIND,
    version: 1,
    ...meta,
    modelsUsed: [...new Set(results.flatMap((r) => (r.outcome === 'ok' && r.model !== null ? [r.model] : [])))].sort(),
    totals: summarise(results),
    subgroups: subgroups(results),
    budget: reviewBudget(results, meta.budgets),
    agreement: labelAgreement(clips),
  };
}

/** --compare 로 읽은 JSON 이 실행 요약인지 확인한다. */
export function isRunSummary(value: unknown): value is RunSummary {
  return isPlainObject(value) && value.kind === RUN_SUMMARY_KIND && value.version === 1 && isPlainObject(value.totals);
}

function fixed(value: number | null | undefined, digits = 2): string {
  return value === null || value === undefined ? '–' : value.toFixed(digits);
}

/**
 * 여러 실행(프롬프트·모델 버전)을 한 표로 본다. 각 줄이 한 '작동점'이다:
 * 사건 recall(놓치지 않음)과 1시간당 헛기록(선생님이 볼 필요 없는 메모)을 함께 본다.
 */
export function compareRuns(runs: readonly { name: string; run: RunSummary }[]): string[] {
  const lines: string[] = [];
  const budgets = [...new Set(runs.flatMap(({ run }) => run.budgets))].sort((a, b) => a - b);
  const head = ['실행', '프롬프트', '모델', '기록/클립', '태그 P/R', '사건 recall', '행동 메모 precision', '헛기록/시간', '요약 헛기록',
    ...budgets.map((k) => `K=${k} 순서/중요먼저`)];
  lines.push(head.join(' | '));
  for (const { name, run } of runs) {
    const t = run.totals;
    const budgetCells = budgets.map((k) => {
      const recorded = run.budget.find((b) => b.policy === 'recorded' && b.budget === k);
      const first = run.budget.find((b) => b.policy === 'important-first' && b.budget === k);
      return `${fixed(recorded?.recall)}/${fixed(first?.recall)}`;
    });
    lines.push([
      name,
      `${run.promptVersion}${run.windowedPromptVersion ? `·${run.windowedPromptVersion}` : ''}`,
      run.modelsUsed.join('+') || run.model,
      `${t.ok}/${t.clips}`,
      `${fixed(t.allTags.precision)}/${fixed(t.allTags.recall)}`,
      fixed(t.events.recall),
      fixed(t.events.precision),
      fixed(t.falsePerHour, 1),
      // 예전 요약 JSON 에는 이 칸이 없다.
      typeof t.events.summaryFalse === 'number' ? String(t.events.summaryFalse) : '–',
      ...budgetCells,
    ].join(' | '));
  }
  const hashes = new Set(runs.map(({ run }) => run.labelsSha256));
  if (hashes.size > 1) lines.push('주의: 라벨 파일이 서로 달라요. 같은 라벨로 돌린 실행끼리만 숫자를 견줄 수 있어요.');
  const tolerances = new Set(runs.map(({ run }) => run.toleranceSec));
  if (tolerances.size > 1) lines.push('주의: 허용 오차(--tolerance)가 서로 달라요.');
  const clipSets = new Set(runs.map(({ run }) => JSON.stringify([...(Array.isArray(run.clipIds) ? run.clipIds : [])].sort())));
  if (clipSets.size > 1) lines.push('주의: 평가한 클립이 서로 달라요(--only 등). 같은 클립으로 돌린 실행끼리만 숫자를 견줄 수 있어요.');
  return lines;
}
