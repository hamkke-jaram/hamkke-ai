// VL 평가 도구의 행동 구간·조건·라벨러·검토 예산 계산(server/eval/behaviors.ts, events.ts, harness.ts).
// 가짜 제공자로 확인한다. 네트워크·실제 모델 없음.
import { describe, expect, it } from 'vitest';
import { BEHAVIORS, classifyNote, isImportantBehavior } from '../eval/behaviors.ts';
import { budgetRecall, eventTotals, matchEvents, mergeIntervals, raterAgreement, referenceEvents } from '../eval/events.ts';
import type { BudgetClip, ClipEvents, EventOutcome, LabelEvent, ReferenceEvent } from '../eval/events.ts';
import {
  LabelError, buildRunSummary, compareRuns, failedResult, labelAgreement, parseLabels, reviewBudget, runClip, subgroups, summarise, toCsv,
} from '../eval/harness.ts';
import type { ClipResult, LabelClip, RunMeta } from '../eval/harness.ts';
import { importance } from '../src/windowedObservation.ts';
import type { VisionRequest } from '../src/provider.ts';
import { analyzeRequest, fakeProvider, frame, makeJpeg, parse, sessionToken, testApp } from './helpers.ts';

const ev = (behavior: string, start: number, end: number, rater: string | null = null, uncertain = false): LabelEvent =>
  ({ behavior, start, end, rater, uncertain });

const scoredClip = (result: Pick<ClipEvents, 'events' | 'moments'>, unclassified = 0): ClipEvents =>
  ({ labelled: true, ...result, unclassified, untimed: [], summaryFalse: [] });

const shape = (events: readonly ReferenceEvent[]) => events.map((e) => [e.behavior, e.start, e.end, e.status]);

const META: RunMeta = {
  createdAt: '2026-12-03T00:00:00.000Z', promptVersion: 'p', windowedPromptVersion: 'pw', model: 'fake-vl:1', fallbackModel: null,
  labelsSha256: 'h', toleranceSec: 0, budgets: [1], clipIds: ['w'],
};

describe('메모가 적은 행동 가르기', () => {
  it('서버가 쓰는 문장 모양을 행동으로 가른다', () => {
    expect(classifyNote('아이가 손으로 귀를 가려요.')).toEqual(['EAR_COVER']);
    expect(classifyNote('아이가 양손으로 귀를 막아요.')).toEqual(['EAR_COVER']);
    expect(classifyNote('아이가 손을 들어 올린 채 있어요.')).toEqual(['HANDS_RAISED']);
    expect(classifyNote('아이가 울고 있어요.')).toEqual(['CRYING']);
    expect(classifyNote('손에 들고 있던 물체를 던져요.')).toEqual(['THROWING']);
    expect(classifyNote('아이가 머리카락을 잡아당겨요.')).toEqual(['HAIR_PULL']);
    expect(classifyNote('아이가 블록을 쌓아요.')).toEqual([]);
  });

  it('같은 행동의 다른 말투도 가른다', () => {
    for (const note of ['아이가 두 손으로 귀를 꽉 막아요.', '아이가 양손으로 귀를 감싸요.']) expect(classifyNote(note), note).toEqual(['EAR_COVER']);
    for (const note of ['아이가 울다가 블록을 쌓아요.', '아이가 울어서 얼굴이 빨개요.', '아이가 우는 모습이 보여요.', '아이가 눈물을 흘려요.']) {
      expect(classifyNote(note), note).toEqual(['CRYING']);
    }
    for (const note of ['아이가 머리 위로 두 손을 올려요.', '아이가 두 손을 머리 위로 올려요.', '아이가 손을 번쩍 들어요.', '아이가 손을 높이 들어요.', '아이가 두 팔을 위로 들어요.']) {
      expect(classifyNote(note), note).toEqual(['HANDS_RAISED']);
    }
  });

  it('귀·머리·탁자에 손을 두는 것은 손 들기도 귀 가림도 아니다', () => {
    for (const note of [
      '아이가 귀에 손을 대고 있어요.', '아이가 귀 쪽에 손을 올려요.', '아이가 손을 머리에 올려요.',
      '아이가 블록 위에 손을 올려요.', '아이가 탁자에 손을 올려요.', '아이가 어른의 손 위에 손을 올려요.', '아이가 손을 올려 놓아요.',
    ]) expect(classifyNote(note), note).toEqual([]);
  });

  it('남의 귀를 가리거나 가리키는 것은 아이의 귀 가림이 아니다', () => {
    for (const note of ['아이가 인형의 귀를 손으로 가려요.', '아이가 다른 아이의 귀를 손으로 막아 줘요.', '아이가 어른의 귀를 막아요.', '아이가 귀를 가리켜요.']) {
      expect(classifyNote(note), note).toEqual([]);
    }
  });

  it('어른의 행동, 부정·흉내·짐작·시도, 비슷한 낱말은 넣지 않는다', () => {
    for (const note of [
      '어른이 공을 던져요.', '아이가 귀를 가리지 않아요.', '아이가 울고 있지 않아요.', '두 손이 귀를 덮는 모습은 확인하기 어려워요.',
      '아이가 몸을 기울고 있어요.', '아이가 손에 공을 들고 있어요.', '아이가 울상이에요.',
      '아이가 귀를 막는 척해요.', '아이가 귀를 가리려고 하지만 손이 닿지 않아요.', '아이가 귀를 막는 동작은 보이지 않아요.',
      '아이가 울고 있는지는 분명하지 않아요.', '아이가 우는 척해요.', '아이가 우는지 알 수 없어요.',
    ]) expect(classifyNote(note), note).toEqual([]);
    // '가리듯'은 귀 가림이 아니지만 손을 올린 것은 적었다.
    expect(classifyNote('아이가 귀를 가리듯 손을 올려요.')).toEqual(['HANDS_RAISED']);
  });

  it('주어는 행동 바로 앞의 사람으로 보고, 역할을 밝히지 않은 사람은 넣는다', () => {
    expect(classifyNote('어른이 아이를 안고, 아이가 울어요.')).toEqual(['CRYING']);
    expect(classifyNote('아이가 웃고, 어른이 손을 들어요.')).toEqual([]);
    expect(classifyNote('한 사람이 손을 들어요.')).toEqual(['HANDS_RAISED']);
    expect(classifyNote('아이가 손을 들어요. 이어서 귀를 가려요.')).toEqual(['EAR_COVER', 'HANDS_RAISED']);
    expect(classifyNote('엄마가 울고 아이가 웃어요.')).toEqual([]);
    expect(classifyNote('어른이 혼자 손을 들어요.')).toEqual([]);
  });

  it('행동이 꾸미는 사람(…는 아이)이나, 어른 절이 이음말로 끝난 뒤의 행동은 어른의 행동으로 보지 않는다', () => {
    expect(classifyNote('어른이 울고 있는 아이를 안아요.')).toEqual(['CRYING']);
    expect(classifyNote('어른이 귀를 막고 있는 아이를 바라봐요.')).toEqual(['EAR_COVER']);
    expect(classifyNote('어른이 블록을 치우자 울기 시작해요.')).toEqual(['CRYING']);
    expect(classifyNote('아이는 어른이 손을 들자 따라서 손을 들어요.')).toEqual(['HANDS_RAISED']);
    expect(classifyNote('어른이 손을 들자 아이가 따라서 손을 들어요.')).toEqual(['HANDS_RAISED']);
  });

  it('뒤 절의 부정·비교는 앞의 행동을 지우지 않는다(2차 검토)', () => {
    const cases: [string, string[]][] = [
      ['아이가 귀를 가리고 어른은 움직이지 않아요.', ['EAR_COVER']],
      ['아이가 귀를 막아서 얼굴이 보이지 않아요.', ['EAR_COVER']],
      ['아이가 흐느끼고 어른은 아무 말도 하지 않아요.', ['CRYING']],
      ['아이가 손을 올리고 어른은 박수를 치지 않아요.', ['HANDS_RAISED']],
      ['아이가 두 팔을 들어서 흔들지만 소리는 나지 않아요.', ['HANDS_RAISED']],
      ['아이가 귀를 막은 채 움직이지 않아요.', ['EAR_COVER']],
      ['아이가 우는 동안 어른은 다가오지 않아요.', ['CRYING']],
      ['아이가 두 팔을 들어 새처럼 흔들어요.', ['HANDS_RAISED']],
      // 행동 바로 뒤의 부정·흉내·짐작은 여전히 지운다.
      ['아이가 손을 올리진 않아요.', []],
      ['아이가 우는 것 같아요.', []],
      ['아이가 손을 드는 척해요.', []],
    ];
    for (const [note, expected] of cases) expect(classifyNote(note), note).toEqual(expected);
  });

  it('주어 가리기: 여럿·함께 적은 주어, 안긴 절의 어른 주어, 이름씨로 끝나는 낱말(2차 검토)', () => {
    const cases: [string, string[]][] = [
      // 여럿이거나 수를 센 어른은 어른이다.
      ['어른들이 손을 들어요.', []],
      ['어른 두 명이 손을 들어요.', []],
      ['선생님들이 박수를 치며 손을 들어요.', []],
      ['보호자들이 울어요.', []],
      ['선생님께서 손을 들어요.', []],
      // 아이와 함께 적은 주어는 아이의 행동으로 본다.
      ['아이와 어른이 함께 손을 들어요.', ['HANDS_RAISED']],
      ['어른과 아이가 함께 손을 들어요.', ['HANDS_RAISED']],
      ['아이랑 엄마가 같이 울어요.', ['CRYING']],
      // 안긴 절(…는 동안, …보는 앞에서, …나간 뒤, …할 때)의 어른 주어는 그 절에서 끝난다.
      ['아이가 어른이 블록을 치우는 동안 울어요.', ['CRYING']],
      ['아이가 어른이 보는 앞에서 귀를 막아요.', ['EAR_COVER']],
      ['아이가 어른이 나간 뒤 울어요.', ['CRYING']],
      ['아이가 어른이 말할 때 손을 들어요.', ['HANDS_RAISED']],
      ['어른이 아이가 노는 동안 손을 들어요.', []],
      // '탁자'·'액자'·'문 앞'은 이음말이나 꾸밈말이 아니라 어른 절이 이어진다.
      ['어른이 탁자 앞에서 손을 들어요.', []],
      ['어른이 액자 옆에서 손을 들어요.', []],
      ['어른이 문 앞에서 손을 들어요.', []],
      ['어른은 앞에서 손을 들어요.', []],
      ['어른이 잠깐 동안 손을 들어요.', []],
      // '…면'·'…자'는 뒤 사람을 꾸미지 않는다.
      ['아이가 손을 올리면 어른이 웃어요.', ['HANDS_RAISED']],
      ['아이가 울자 어른이 다가와요.', ['CRYING']],
      ['아이가 울자마자 어른이 안아 줘요.', ['CRYING']],
    ];
    for (const [note, expected] of cases) expect(classifyNote(note), note).toEqual(expected);
  });

  it('손 들기: 때 낱말·두리번·든 채, 나팔은 손이 아니다(2차 검토)', () => {
    const cases: [string, string[]][] = [
      ['아이가 노래가 끝난 뒤에 손을 들어요.', ['HANDS_RAISED']],
      ['아이가 소리를 듣고 동시에 두 손을 들어요.', ['HANDS_RAISED']],
      ['아이가 손을 들고 두리번거려요.', ['HANDS_RAISED']],
      ['아이가 손을 들어 두 번 흔들어요.', ['HANDS_RAISED']],
      ['아이가 손을 든 채 서 있어요.', ['HANDS_RAISED']],
      ['아이가 왼팔을 들어요.', ['HANDS_RAISED']],
      ['아이가 나팔을 들어 불어요.', []],
      ['아이가 손을 올려 두어요.', []],
      ['아이가 손을 올려 둬요.', []],
      ['아이가 머리에 손을 올려요.', []],
    ];
    for (const [note, expected] of cases) expect(classifyNote(note), note).toEqual(expected);
  });

  it('중요 행동은 서버가 기록을 합칠 때 먼저 남기는 문장(importance 2)과 같은 묶음이다', () => {
    const important = ['아이가 울고 있어요.', '아이가 손으로 귀를 가려요.', '아이가 양손으로 귀를 막아요.', '손에 들고 있던 물체를 던져요.'];
    for (const note of important) {
      expect(importance(note), note).toBe(2);
      expect(classifyNote(note).some(isImportantBehavior), note).toBe(true);
    }
    for (const note of ['아이가 손을 들어 올린 채 있어요.', '아이가 블록을 쌓아요.', '아이가 머리카락을 잡아당겨요.']) {
      expect(importance(note), note).toBeLessThan(2);
      expect(classifyNote(note).some(isImportantBehavior), note).toBe(false);
    }
    expect(BEHAVIORS.filter((b) => b.important).map((b) => b.id)).toEqual(['EAR_COVER', 'CRYING', 'THROWING']);
  });
});

describe('사람 라벨을 사건으로 나누기', () => {
  it('두 사람이 함께 적은 시간이 합의 사건이고, 한 사람만 적은 앞뒤 끝은 가장자리', () => {
    const ref = referenceEvents([ev('EAR_COVER', 13, 18.5, 'A'), ev('EAR_COVER', 13.8, 19, 'B')], ['A', 'B']);
    expect(shape(ref)).toEqual([
      ['EAR_COVER', 13, 13.8, 'fringe'], ['EAR_COVER', 13.8, 18.5, 'agreed'], ['EAR_COVER', 18.5, 19, 'fringe'],
    ]);
    expect(ref[1]!.raters).toEqual(['A', 'B']);
    expect(ref[0]!.raters).toEqual(['A']);
  });

  it('한 사람만 적었으면 다툼, 확실한 과반 없이 누군가 판단 불가로 적었으면 판단 불가', () => {
    expect(shape(referenceEvents([ev('CRYING', 1, 3, 'A')], ['A', 'B']))).toEqual([['CRYING', 1, 3, 'disputed']]);
    expect(shape(referenceEvents([ev('CRYING', 1, 3, 'A'), ev('CRYING', 2, 4, 'B', true)], ['A', 'B']))).toEqual([['CRYING', 1, 4, 'uncertain']]);
  });

  it('세 사람이면 과반(두 사람)이 함께 적은 시간만 합의', () => {
    const raters = ['A', 'B', 'C'];
    expect(shape(referenceEvents([ev('THROWING', 1, 2, 'A'), ev('THROWING', 1.5, 2.5, 'C')], raters))).toEqual([
      ['THROWING', 1, 1.5, 'fringe'], ['THROWING', 1.5, 2, 'agreed'], ['THROWING', 2, 2.5, 'fringe'],
    ]);
    expect(shape(referenceEvents([ev('THROWING', 1, 2, 'B')], raters))).toEqual([['THROWING', 1, 2, 'disputed']]);
  });

  it('소수 한 사람의 긴 구간이 과반의 두 사건을 하나로 잇지 않는다', () => {
    const raters = ['A', 'B', 'C'];
    const ref = referenceEvents([
      ev('CRYING', 0, 3, 'A'), ev('CRYING', 0, 3, 'B'), ev('CRYING', 10, 13, 'A'), ev('CRYING', 10, 13, 'B'), ev('CRYING', 2, 11, 'C'),
    ], raters);
    expect(shape(ref)).toEqual([['CRYING', 0, 3, 'agreed'], ['CRYING', 3, 10, 'fringe'], ['CRYING', 10, 13, 'agreed']]);
    // 사진 0,2,…,12. AI 는 2초에 한 번, 6초(과반은 아무것도 보지 못한 때)에 한 번 적었다.
    const frames = Array.from({ length: 7 }, (_, i) => i * 2);
    const result = matchEvents(ref, frames, [{ t: 2, behaviors: ['CRYING'] }, { t: 6, behaviors: ['CRYING'] }]);
    expect(result.moments.map((m) => m.verdict)).toEqual(['hit', 'ignored']);
    expect(eventTotals([scoredClip(result)])).toMatchObject({ agreed: 2, detected: 1, missed: 1, recall: 0.5, falseMoments: 0, disputed: 0 });
  });

  it('한 사람이 넓게 적은 꼬리에 든 메모는 맞힘이 아니고, 늦음은 합의 시작부터 잰다', () => {
    const ref = referenceEvents([ev('CRYING', 0, 60, 'A'), ev('CRYING', 10, 12, 'B')], ['A', 'B']);
    const frames = Array.from({ length: 31 }, (_, i) => i * 2);
    const tail = matchEvents(ref, frames, [{ t: 50, behaviors: ['CRYING'] }]);
    expect(tail.moments[0]!.verdict).toBe('ignored');
    expect(eventTotals([scoredClip(tail)])).toMatchObject({ agreed: 1, detected: 0, missed: 1 });
    const inside = matchEvents(ref, frames, [{ t: 12, behaviors: ['CRYING'] }]);
    expect(eventTotals([scoredClip(inside)]).medianDelaySec).toBe(2);
  });

  it('판단 불가 구간이 맞닿거나 겹쳐도 확실한 과반이 적은 시간은 합의로 채점한다', () => {
    const touching = referenceEvents([ev('EAR_COVER', 0, 10, 'A'), ev('EAR_COVER', 0, 10, 'B'), ev('EAR_COVER', 10, 30, 'A', true)], ['A', 'B']);
    expect(shape(touching)).toEqual([['EAR_COVER', 0, 10, 'agreed'], ['EAR_COVER', 10, 30, 'uncertain']]);
    expect(eventTotals([scoredClip(matchEvents(touching, [5, 20], []))])).toMatchObject({ agreed: 1, missed: 1, uncertain: 1, recall: 0 });
    // 세 사람 가운데 둘이 확실하게, 하나가 같은 시간을 판단 불가로 적었다.
    const third = referenceEvents([ev('EAR_COVER', 5, 10, 'A'), ev('EAR_COVER', 5, 10, 'B'), ev('EAR_COVER', 5, 10, 'C', true)], ['A', 'B', 'C']);
    expect(shape(third)).toEqual([['EAR_COVER', 5, 10, 'agreed']]);
  });

  it('판단 불가로만 적은 시간이 합의 사건 둘 사이에 끼면 한 사건으로 잇는다(다툼이 섞이면 잇지 않는다)', () => {
    const both = (rater: string) => [ev('EAR_COVER', 0, 4, rater), ev('EAR_COVER', 4, 6, rater, true), ev('EAR_COVER', 6, 10, rater)];
    const bridged = referenceEvents([...both('A'), ...both('B')], ['A', 'B']);
    expect(shape(bridged)).toEqual([['EAR_COVER', 0, 10, 'agreed']]);
    // 사진 2초에 한 번 적으면 사건 하나를 맞힌 것(놓침 없음).
    expect(eventTotals([scoredClip(matchEvents(bridged, [2, 8], [{ t: 2, behaviors: ['EAR_COVER'] }]))])).toMatchObject({ agreed: 1, detected: 1, missed: 0 });
    // 한 사람이 쭉 확실하게, 다른 사람이 가운데를 판단 불가로 적은 것도 잇는다.
    const oneUnsure = referenceEvents([ev('EAR_COVER', 0, 10, 'A'), ev('EAR_COVER', 0, 4, 'B'), ev('EAR_COVER', 4, 6, 'B', true), ev('EAR_COVER', 6, 10, 'B')], ['A', 'B']);
    expect(shape(oneUnsure)).toEqual([['EAR_COVER', 0, 10, 'agreed']]);
    // 가운데에 한 사람만 확실하게 적은(다툼) 시간이 섞이면 잇지 않는다.
    const mixed = referenceEvents([ev('EAR_COVER', 0, 10, 'A'), ev('EAR_COVER', 0, 4, 'B'), ev('EAR_COVER', 4, 5, 'B', true), ev('EAR_COVER', 7, 10, 'B')], ['A', 'B']);
    expect(shape(mixed)).toEqual([['EAR_COVER', 0, 4, 'agreed'], ['EAR_COVER', 4, 7, 'uncertain'], ['EAR_COVER', 7, 10, 'agreed']]);
    // 한 사람이 붙인 라벨도 같다.
    expect(shape(referenceEvents([ev('CRYING', 0, 2), ev('CRYING', 2, 3, null, true), ev('CRYING', 3, 5)], []))).toEqual([['CRYING', 0, 5, 'agreed']]);
  });

  it('한 사람이 붙인 라벨은 그대로 합의, 떨어진 구간은 따로, 길이 0 구간은 무시', () => {
    const ref = referenceEvents([ev('HANDS_RAISED', 1, 2), ev('HANDS_RAISED', 5, 6), ev('HANDS_RAISED', 8, 8)], []);
    expect(ref.map((e) => [e.start, e.end, e.status])).toEqual([[1, 2, 'agreed'], [5, 6, 'agreed']]);
  });

  it('구간 합치기', () => {
    expect(mergeIntervals([[5, 6], [1, 3], [2, 4], [4, 4.5]])).toEqual([[1, 4.5], [5, 6]]);
  });
});

describe('AI 메모 시각과 사람 구간 맞추기', () => {
  const frames = Array.from({ length: 12 }, (_, i) => i * 2);
  const reference = referenceEvents([
    ev('EAR_COVER', 13, 18.5, 'A'), ev('EAR_COVER', 13.8, 19, 'B'),
    ev('CRYING', 19, 23.5, 'A'),
    ev('HANDS_RAISED', 5.2, 5.8, 'A'), ev('HANDS_RAISED', 5.3, 5.9, 'B'),
  ], ['A', 'B']);
  const agreedOf = (events: readonly EventOutcome[], behavior: string) => events.find((e) => e.behavior === behavior && e.status === 'agreed')!;

  it('구간 안이면 맞힘, 같은 사건을 또 적으면 중복, 어느 구간에도 없으면 헛기록, 다툼 구간이면 채점 안 함', () => {
    const result = matchEvents(reference, frames, [
      { t: 16, behaviors: ['EAR_COVER'] },
      { t: 14, behaviors: ['EAR_COVER'] },
      { t: 4, behaviors: ['EAR_COVER'] },
      { t: 20, behaviors: ['CRYING'] },
    ]);
    expect(result.moments).toEqual([
      { t: 4, behavior: 'EAR_COVER', verdict: 'false' },
      { t: 14, behavior: 'EAR_COVER', verdict: 'hit' },
      { t: 16, behavior: 'EAR_COVER', verdict: 'duplicate' },
      { t: 20, behavior: 'CRYING', verdict: 'ignored' },
    ]);
    const ear = agreedOf(result.events, 'EAR_COVER');
    expect([ear.detectedAt, ear.observable]).toEqual([14, true]);
    expect(result.events.find((e) => e.behavior === 'CRYING')).toMatchObject({ status: 'disputed', asserted: true });
  });

  it('보낸 사진 가운데 구간에 든 사진이 없으면 놓침이 아니라 사진에 없음', () => {
    const result = matchEvents(reference, frames, []);
    expect(agreedOf(result.events, 'HANDS_RAISED').observable).toBe(false);
    const totals = eventTotals([scoredClip(result)]);
    expect(totals).toMatchObject({ clips: 1, agreed: 2, detected: 0, missed: 1, unobservable: 1, disputed: 1, recall: 0, recallAll: 0 });
    // 허용 오차를 주면 6초 사진이 구간 안에 든다.
    expect(agreedOf(matchEvents(reference, frames, [], 0.3).events, 'HANDS_RAISED').observable).toBe(true);
  });

  it('모아 보기: precision 은 행동 메모 기준(중복·채점 안 함 제외), 늦음은 AI 시각 − 합의 시작', () => {
    const result = matchEvents(reference, frames, [
      { t: 14, behaviors: ['EAR_COVER'] }, { t: 16, behaviors: ['EAR_COVER'] }, { t: 2, behaviors: ['HANDS_RAISED'] },
    ]);
    const totals = eventTotals([scoredClip(result, 3)]);
    expect(totals).toMatchObject({
      hitMoments: 1, duplicateMoments: 1, falseMoments: 1, unclassifiedMoments: 3, precision: 0.5, recall: 1, recallAll: 0.5,
    });
    expect(totals.medianDelaySec).toBeCloseTo(0.2, 6);
    expect(eventTotals([scoredClip(result, 3)], 'EAR_COVER')).toMatchObject({ agreed: 1, detected: 1, falseMoments: 0, unclassifiedMoments: 0 });
  });

  it('행동 구간 라벨이 없는 클립은 모으지 않는다', () => {
    const result = matchEvents(reference, frames, [{ t: 2, behaviors: ['HANDS_RAISED'] }]);
    expect(eventTotals([{ ...scoredClip(result), labelled: false }])).toMatchObject({ clips: 0, agreed: 0, falseMoments: 0 });
  });
});

describe('라벨러 일치도', () => {
  it('구간 겹침(IoU)과 칸 카파를 계산하고, 라벨러가 하나인 클립은 뺀다', () => {
    const agreement = raterAgreement([
      { raters: ['A', 'B'], durationSec: 10, events: [ev('EAR_COVER', 2, 6, 'A'), ev('EAR_COVER', 4, 8, 'B')] },
      { raters: ['A'], durationSec: 10, events: [ev('EAR_COVER', 0, 10, 'A')] },
    ], ['EAR_COVER'], 1);
    expect(agreement).toHaveLength(1);
    const a = agreement[0]!;
    expect([a.clips, a.events, a.agreed, a.disputed, a.kappaBins]).toEqual([1, 1, 1, 0, 10]);
    expect(a.meanIoU).toBeCloseTo(1 / 3, 6);
    // 둘 다 2칸, A만 2칸, B만 2칸, 둘 다 없음 4칸 → po 0.6, pe 0.52.
    expect(a.kappa).toBeCloseTo((0.6 - 0.52) / 0.48, 6);
  });

  it('둘이 똑같이 적으면 IoU 1·카파 1, 한쪽만 적으면 다툼', () => {
    const same = raterAgreement([{ raters: ['A', 'B'], durationSec: 4, events: [ev('CRYING', 1, 2, 'A'), ev('CRYING', 1, 2, 'B')] }], ['CRYING'])[0]!;
    expect([same.meanIoU, same.kappa]).toEqual([1, 1]);
    const one = raterAgreement([{ raters: ['A', 'B'], durationSec: 4, events: [ev('CRYING', 1, 2, 'A')] }], ['CRYING'])[0]!;
    expect([one.agreed, one.disputed, one.meanIoU]).toEqual([0, 1, null]);
  });

  it('raters 배열 순서가 달라도 카파는 같다', () => {
    const clips = (secondOrder: string[]) => [
      { raters: ['A', 'B'], durationSec: 10, events: [ev('CRYING', 0, 6, 'A'), ev('CRYING', 0, 4, 'B')] },
      { raters: secondOrder, durationSec: 10, events: [ev('CRYING', 0, 4, 'A'), ev('CRYING', 0, 6, 'B')] },
    ];
    const kappa = (order: string[]) => raterAgreement(clips(order), ['CRYING'], 1)[0]!.kappa;
    expect(kappa(['B', 'A'])).toBeCloseTo(kappa(['A', 'B'])!, 9);
    const lonely = (order: string[]) =>
      raterAgreement([0, 1].map(() => ({ raters: order, durationSec: 10, events: [ev('CRYING', 0, 5, 'A')] })), ['CRYING'], 1)[0]!.kappa;
    expect(lonely(['B', 'A'])).toBe(lonely(['A', 'B']));
  });

  it('라벨러 쌍마다 카파를 구해 평균하고(Light), 판단 불가 칸은 뺀다', () => {
    const mixed = raterAgreement([
      { raters: ['A', 'B'], durationSec: 4, events: [ev('CRYING', 1, 2, 'A'), ev('CRYING', 1, 2, 'B')] }, // 카파 1
      { raters: ['C', 'D'], durationSec: 10, events: [ev('CRYING', 0, 5, 'C')] }, // 카파 0
    ], ['CRYING'], 1)[0]!;
    expect(mixed.kappa).toBeCloseTo(0.5, 9);
    const skipped = raterAgreement([{
      raters: ['A', 'B'], durationSec: 6, events: [ev('CRYING', 0, 4, 'A'), ev('CRYING', 0, 2, 'B'), ev('CRYING', 2, 4, 'B', true)],
    }], ['CRYING'], 1)[0]!;
    expect([skipped.kappaBins, skipped.kappa]).toEqual([4, 1]);
  });

  it('카파를 구할 수 없는 라벨러 쌍의 칸은 kappaBins 에 넣지 않는다', () => {
    const a = raterAgreement([
      { raters: ['A', 'B'], durationSec: 4, events: [ev('CRYING', 0, 4, 'A'), ev('CRYING', 0, 4, 'B')] }, // 모든 칸이 '둘 다 있음' → 카파 없음
      { raters: ['C', 'D'], durationSec: 4, events: [ev('CRYING', 1, 2, 'C'), ev('CRYING', 1, 2, 'D')] }, // 카파 1
    ], ['CRYING'], 1)[0]!;
    expect([a.kappa, a.kappaBins]).toEqual([1, 4]);
  });

  it('events 칸이 없는 클립은 라벨러 일치도에 넣지 않는다', () => {
    const base = { durationSec: 10, raters: ['A', 'B'] };
    const labelled = clipOf(6, { ...base, id: 'l', events: [ev('CRYING', 0, 5, 'A'), ev('CRYING', 0, 5, 'B')] });
    const unlabelled = clipOf(6, { ...base, id: 'u', eventsLabelled: false });
    const both = labelAgreement([labelled, unlabelled], 1)[0]!;
    const only = labelAgreement([labelled], 1)[0]!;
    expect([both.clips, both.kappaBins, both.kappa]).toEqual([only.clips, only.kappaBins, only.kappa]);
    expect(both.clips).toBe(1);
  });
});

describe('검토 예산', () => {
  const event = (behavior: string, detected: boolean, observable = true): EventOutcome =>
    ({ behavior, start: 1, end: 2, status: 'agreed', observable, detectedAt: detected ? 1.5 : null, asserted: false });
  const clip = (order: number, importanceValue: number, events: EventOutcome[], ok = true, day: string | null = 'd1'): BudgetClip =>
    ({ day, order, ok, importance: importanceValue, events, moments: [] });

  it('기록 순서로 보면 놓치는 중요 사건을 중요 기록 먼저 보면 남긴다', () => {
    const rows = budgetRecall([
      clip(0, 1, []),
      clip(1, 2, [event('EAR_COVER', true)]),
      clip(2, 0, [event('CRYING', false)], false), // 기록을 얻지 못한 클립: 대기열에 오르지 않지만 전체에는 든다
      clip(3, 2, [event('HANDS_RAISED', true), event('THROWING', true, false)], true, 'd2'), // 중요 아님·사진에 없음은 세지 않음
    ], [1, 2]);
    const pick = (policy: string, budget: number) => rows.find((r) => r.policy === policy && r.budget === budget)!;
    expect(pick('recorded', 1)).toMatchObject({ caught: 0, total: 2, reviewed: 2 });
    expect(pick('important-first', 1)).toMatchObject({ caught: 1, total: 2, recall: 0.5, reviewed: 2 });
    expect(pick('recorded', 2)).toMatchObject({ caught: 1, reviewed: 3 });
  });
});

describe('라벨 파일의 새 칸', () => {
  const base = (overrides: Record<string, unknown> = {}) => ({
    clips: [{ id: 'c', durationSec: 20, frames: [{ t: 0, file: 'a.jpg' }], expected: {}, ...overrides }],
  });

  it('옛 형식(새 칸 없음)도 그대로 읽고, events 칸이 없으면 행동 채점에서 뺄 클립으로 둔다', () => {
    expect(parseLabels(base())[0]).toMatchObject({
      uncertain: { childStates: [], adultResponses: [] }, conditions: {}, day: null, raters: [], events: [], eventsLabelled: false,
    });
    expect(parseLabels(base({ events: [] }))[0]!.eventsLabelled).toBe(true);
    expect(parseLabels(base({ durationSec: null }))[0]!.durationSec).toBeNull();
  });

  it('잘못된 사건·라벨러·조건·영상 길이는 거절한다', () => {
    const bad: Record<string, unknown>[] = [
      { events: [{ behavior: 'FLYING', start: 0, end: 1 }] },
      { events: [{ behavior: 'CRYING', start: 3, end: 1 }] },
      { events: [{ behavior: 'CRYING', start: 3, end: 3 }] },
      { events: [{ behavior: 'CRYING', start: 3, end: 25 }] },
      { events: [{ behavior: 'CRYING', start: -1, end: 1 }] },
      { events: [{ behavior: 'CRYING', start: 0, end: 1, uncertain: 'yes' }] },
      { raters: ['A', 'B'], events: [{ behavior: 'CRYING', start: 0, end: 1 }] },
      { raters: ['A', 'B'], events: [{ behavior: 'CRYING', start: 0, end: 1, rater: 'C' }] },
      { events: [{ behavior: 'CRYING', start: 0, end: 1, rater: 'A' }, { behavior: 'CRYING', start: 0, end: 1, rater: 'B' }] },
      { raters: ['A', 'A'] },
      { conditions: { angle: 'side view!' } },
      { conditions: { '1angle': 'side' } },
      { conditions: 'side' },
      { day: 'two words' },
      { uncertain: ['TALKING'] },
      { expected: { adultResponses: ['TALKING'] }, uncertain: { adultResponses: ['TALKING'] } },
      { frames: Array.from({ length: 25 }, (_, i) => ({ t: i, file: `${i}.jpg` })) },
      { durationSec: '30' },
      { durationSec: 0 },
      { durationSec: -5 },
      { durationSec: 100_000 },
    ];
    for (const overrides of bad) expect(() => parseLabels(base(overrides)), JSON.stringify(overrides)).toThrowError(LabelError);
  });

  it('라벨러가 한 사람이면 rater 를 채우고, 24장까지 받는다', () => {
    const [clip] = parseLabels(base({
      raters: ['A'],
      events: [{ behavior: 'EAR_COVER', start: 1, end: 2 }],
      frames: Array.from({ length: 24 }, (_, i) => ({ t: i, file: `${i}.jpg` })),
      conditions: { angle: 'side', 조도: '어두움' },
      day: '2026-12-01',
    }));
    expect(clip!.events[0]).toEqual({ behavior: 'EAR_COVER', start: 1, end: 2, rater: 'A', uncertain: false });
    expect(clip!.frames).toHaveLength(24);
    expect(clip!.conditions).toEqual({ angle: 'side', 조도: '어두움' });
  });
});

/** 요청한 사진 시각을 읽어, 창마다 다른 메모를 적는 가짜 모델(호출 순서가 아니라 요청 내용으로 답한다). */
function windowAnswer(request: VisionRequest): Promise<string> {
  const times = [...request.user.matchAll(/- 사진 \d+: t=([\d.]+)/g)].map((m) => Number(m[1]));
  const late = times[0]! >= 12;
  return Promise.resolve(JSON.stringify({
    summary: late ? '아이가 블록을 옮겨요.' : '아이가 블록을 쌓아요.',
    childStates: ['PLAYING_ALONE'],
    adultResponses: [],
    moments: [{ t: times[1] ?? times[0], note: late ? '아이가 블록을 옮겨요.' : '아이가 블록을 쌓아요.' }],
    peopleCount: 1,
  }));
}

function clipOf(frames: number, extra: Partial<LabelClip> = {}): LabelClip {
  return {
    id: 'w', durationSec: frames * 2, frames: Array.from({ length: frames }, (_, i) => ({ t: i * 2, file: `${i}.jpg` })),
    expected: { childStates: ['PLAYING_ALONE'], adultResponses: [] }, uncertain: { childStates: [], adultResponses: [] },
    conditions: {}, day: null, raters: [], events: [], eventsLabelled: true, ...extra,
  };
}

const jpegsOf = (clip: LabelClip) => clip.frames.map((f) => ({ t: f.t, jpeg: makeJpeg() }));

/** 요약과 메모 하나를 정해서 답하는 가짜 모델. */
const answerWith = (summary: string, note: string, t = 4) => () => Promise.resolve(JSON.stringify({
  summary, childStates: ['PLAYING_ALONE'], adultResponses: [], peopleCount: 1, moments: [{ t, note }],
}));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('6장보다 많은 사진: 서버처럼 창으로 나눠 합친다', () => {
  it('같은 가짜 모델이면 서버(app.ts)와 평가 도구의 최종 기록이 같다', async () => {
    const times = Array.from({ length: 12 }, (_, i) => i * 2);
    const server = testApp({ provider: fakeProvider([windowAnswer]) });
    const response = await server.app.handle(analyzeRequest({
      token: sessionToken({ mf: 24 }), body: { frames: times.map((t) => frame(t)), durationSec: 24 },
    }));
    expect(response.status).toBe(200);
    const observation = parse(response).observation as { moments: { t: number; note: string }[]; childStates: string[] };

    const provider = fakeProvider([windowAnswer]);
    const result = await runClip(provider, clipOf(12), times.map((t) => ({ t, jpeg: makeJpeg() })), 5_000);
    expect(result).toMatchObject({ outcome: 'ok', windows: 2, attempts: 2, model: 'fake-vl:1' });
    expect(result.moments).toEqual(observation.moments);
    expect(result.childStates.matched).toEqual(observation.childStates);
    expect(provider.calls.map((call) => call.images.length)).toEqual([6, 6]);
  });

  it('한 창이라도 기록을 얻지 못하면 클립 전체가 실패한다(서버도 502)', async () => {
    let calls = 0;
    const provider = fakeProvider([async (request) => (++calls > 1 ? '글' : windowAnswer(request))]);
    const result = await runClip(provider, clipOf(12), Array.from({ length: 12 }, (_, i) => ({ t: i * 2, jpeg: makeJpeg() })), 5_000);
    expect(result).toMatchObject({ outcome: 'bad_output', windows: 2, attempts: 3 });
    expect(summarise([result]).retried).toBe(1);
  });

  it('최종 메모를 사람 구간과 맞추고, 문장은 CSV·요약 JSON 에 넣지 않는다', async () => {
    const clip = clipOf(12, {
      raters: ['A', 'B'],
      events: [ev('EAR_COVER', 1, 3, 'A'), ev('EAR_COVER', 1.5, 3.5, 'B')],
      conditions: { light: 'dim' },
      day: 'd1',
    });
    const answer = (request: VisionRequest) => {
      const times = [...request.user.matchAll(/- 사진 \d+: t=([\d.]+)/g)].map((m) => Number(m[1]));
      return Promise.resolve(JSON.stringify({
        summary: '아이가 블록을 쌓아요.', childStates: ['PLAYING_ALONE'], adultResponses: [], peopleCount: 1,
        moments: [{ t: times[0]! >= 12 ? times[2] : times[1], note: '아이가 블록을 쌓아요.' }],
      }));
    };
    const result = await runClip(fakeProvider([answer]), clip, jpegsOf(clip), 5_000);
    expect(result.events.events.filter((e) => e.status === 'agreed')).toEqual([
      { behavior: 'EAR_COVER', start: 1.5, end: 3, status: 'agreed', observable: true, detectedAt: null, asserted: false },
    ]);
    expect(result.events.unclassified).toBeGreaterThan(0);

    const missing = failedResult(clipOf(6, { id: 'x', conditions: { light: 'bright' } }), 'missing_files');
    const results: ClipResult[] = [result, missing];
    const csv = toCsv(results);
    expect(csv.split('\n')[1]).toContain('EAR_COVER@1.5-3');
    expect(csv).toContain('light=dim');
    expect(csv).not.toContain('블록');

    const run = buildRunSummary(results, [clip], META);
    expect(JSON.stringify(run)).not.toContain('블록');
    expect(run.totals.events).toMatchObject({ agreed: 1, missed: 1 });
    expect(run.subgroups.map((s) => `${s.key}=${s.value}:${s.ok}/${s.clips}`)).toEqual(['light=bright:0/1', 'light=dim:1/1']);
    expect(run.agreement).toHaveLength(1);
    expect(subgroups(results)).toHaveLength(2);
    expect(reviewBudget(results, [1])).toHaveLength(2);
    expect(labelAgreement([clip])[0]).toMatchObject({ behavior: 'EAR_COVER', agreed: 1 });

    const lines = compareRuns([{ name: 'a.json', run }, { name: 'b.json', run: { ...run, labelsSha256: 'other' } }]);
    expect(lines[0]).toContain('K=1');
    expect(lines.at(-1)).toContain('라벨 파일이 서로 달라요');
    const subset = compareRuns([{ name: 'a.json', run }, { name: 'only.json', run: { ...run, clipIds: ['x'] } }]);
    expect(subset.at(-1)).toContain('평가한 클립이 서로 달라요');
  });

  it('1시간당 헛기록은 행동 채점에 든 클립의 영상 길이로 나눈다', async () => {
    const clip = clipOf(6, { events: [ev('CRYING', 0, 1)] });
    const note = '아이가 손을 들어 올린 채 있어요.';
    const result = await runClip(fakeProvider([answerWith(note, note)]), clip, jpegsOf(clip), 5_000);
    const totals = summarise([result]);
    expect(totals.events.falseMoments).toBe(1);
    expect(totals.scoredDurationSec).toBe(12);
    expect(totals.falsePerHour).toBeCloseTo(1 / (12 / 3600), 6);
    expect(totals.falsePerRecord).toBe(1);
    expect(totals.byBehavior.map((b) => b.behavior)).toEqual(['CRYING', 'HANDS_RAISED']);
  });

  it('events 칸이 없는 클립의 행동 메모는 헛기록으로 세지 않는다', async () => {
    const note = '아이가 손을 들어 올린 채 있어요.';
    const old = await runClip(fakeProvider([answerWith(note, note)]), clipOf(6, { eventsLabelled: false }), jpegsOf(clipOf(6)), 5_000);
    expect(old.outcome).toBe('ok');
    expect(old.events.labelled).toBe(false);
    const totals = summarise([old]);
    expect(totals.events).toMatchObject({ clips: 0, falseMoments: 0 });
    expect([totals.falsePerHour, totals.falsePerRecord, totals.scoredDurationSec]).toEqual([null, null, null]);
    expect(totals.byBehavior).toEqual([]);
    expect(reviewBudget([old], [1])[0]).toMatchObject({ reviewed: 0, falseMoments: 0 });
    // CSV 의 행동 채점 칸은 비워 둔다(0 이 아니라).
    const row = toCsv([old]).trim().split('\n')[1]!.split(',');
    expect(row[21]).toBe('');
  });

  it('요약에만 적고 시각 메모는 없는 행동을 따로 센다', async () => {
    const clip = clipOf(6, { events: [ev('HANDS_RAISED', 3, 5)] });
    const result = await runClip(
      fakeProvider([answerWith('아이가 손을 들어 올린 채 있어요.', '아이가 블록을 쌓아요.')]), clip, jpegsOf(clip), 5_000,
    );
    expect(result.outcome).toBe('ok');
    expect(result.events.untimed).toEqual(['HANDS_RAISED']);
    expect(result.events.summaryFalse).toEqual([]);
    expect(summarise([result]).events).toMatchObject({ untimed: 1, summaryFalse: 0, missed: 1 });
    expect(toCsv([result])).toContain(',HANDS_RAISED,');
  });

  it('사람이 적지 않은 행동을 요약에만 적으면 요약 헛기록으로 센다', async () => {
    const clip = clipOf(6, { events: [] });
    const result = await runClip(
      fakeProvider([answerWith('아이가 손을 들어 올린 채 있어요.', '아이가 블록을 쌓아요.')]), clip, jpegsOf(clip), 5_000,
    );
    expect([result.events.untimed, result.events.summaryFalse]).toEqual([[], ['HANDS_RAISED']]);
    const totals = summarise([result]);
    expect(totals.events).toMatchObject({ untimed: 0, summaryFalse: 1, missed: 0, falseMoments: 0 });
    expect(totals.byBehavior.map((b) => [b.behavior, b.totals.summaryFalse])).toEqual([['HANDS_RAISED', 1]]);
    // CSV 의 summary_false_behaviors 칸과 실행 비교 표의 '요약 헛기록' 칸.
    const [head, row] = toCsv([result]).trim().split('\n');
    const column = head!.split(',').indexOf('summary_false_behaviors');
    expect(row!.split(',')[column]).toBe('HANDS_RAISED');
    const run = buildRunSummary([result], [clip], { ...META, clipIds: [clip.id] });
    const table = compareRuns([{ name: 'a', run }]);
    const at = table[0]!.split(' | ').indexOf('요약 헛기록');
    expect(table[1]!.split(' | ')[at]).toBe('1');
  });
});

describe('서버와 같은 한계', () => {
  it('본문이 2 MiB 를 넘으면 모델을 부르지 않고 too_large:body (서버는 413)', async () => {
    const provider = fakeProvider();
    const clip = clipOf(24, { durationSec: 120 });
    const big = clip.frames.map((f) => ({ t: f.t * 2.5, jpeg: makeJpeg({ size: 100_000 }) }));
    const result = await runClip(provider, clip, big, 5_000);
    expect(result.outcome).toBe('too_large:body');
    expect(provider.calls).toHaveLength(0);
  });

  it('남은 시간이 앞선 호출에 걸린 시간보다 짧으면 다시 부르지 않는다(서버 describe 와 같이)', async () => {
    const slowBad = async () => {
      await sleep(150);
      return '글';
    };
    const clip = clipOf(3);
    const tight = await runClip(fakeProvider([slowBad, answerWith('아이가 블록을 쌓아요.', '아이가 블록을 쌓아요.')]), clip, jpegsOf(clip), 250);
    expect([tight.outcome, tight.attempts]).toEqual(['bad_output', 1]);
    const roomy = await runClip(fakeProvider([slowBad, answerWith('아이가 블록을 쌓아요.', '아이가 블록을 쌓아요.')]), clip, jpegsOf(clip), 5_000);
    expect([roomy.outcome, roomy.attempts]).toEqual(['ok', 2]);
  });
});

describe('실행 요약', () => {
  it('기록을 얻지 못한 클립의 모델은 modelsUsed 에 넣지 않는다', async () => {
    const clip = clipOf(6);
    const ok = await runClip(fakeProvider(), clip, jpegsOf(clip), 5_000);
    const failed: ClipResult = { ...failedResult({ ...clip, id: 'f' }, 'bad_output'), model: 'small-vl:1' };
    expect(buildRunSummary([ok, failed], [clip], META).modelsUsed).toEqual(['fake-vl:1']);
  });

  it('조건 이름이 Object 의 속성 이름과 같아도 조건별 표가 맞다', () => {
    const a: ClipResult = { ...failedResult(clipOf(6, { id: 'a' }), 'ok'), conditions: { toString: 'x' } };
    const b: ClipResult = { ...failedResult(clipOf(6, { id: 'b' }), 'ok'), conditions: {} };
    expect(subgroups([a, b]).map((s) => `${s.key}=${s.value}:${s.clips}`)).toEqual(['toString=(없음):1', 'toString=x:1']);
  });
});
