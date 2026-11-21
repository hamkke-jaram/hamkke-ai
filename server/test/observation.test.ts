import { describe, expect, it } from 'vitest';
import {
  MAX_MOMENTS,
  MAX_NOTE_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_TAGS,
  NO_CHILD_SUMMARY,
  endsInHaeyo,
  limitText,
  keepLinesIfUnchanged,
  normaliseObservation,
  parseModelJson,
  snapToFrameTime,
  withoutLines,
  fillLinesFromTags,
} from '../src/observation.ts';
import { screenLines } from '../src/visualReview.ts';
import { buildPrompt } from '../src/prompt.ts';
import { EVALUATIVE_TERMS, passesWordingCheck } from '../src/wording.ts';
import { GOOD_OUTPUT } from './helpers.ts';

const TIMES = [0, 10, 20, 30];

function normalise(overrides: Record<string, unknown> = {}) {
  return normaliseObservation({ ...GOOD_OUTPUT, ...overrides }, TIMES);
}

describe('parseModelJson', () => {
  it('JSON 그대로를 읽는다', () => {
    expect(parseModelJson(' {"a":1} ')).toEqual({ a: 1 });
  });
  it('앞뒤에 붙은 글은 건너뛰고 가장 바깥 중괄호만 읽는다', () => {
    expect(parseModelJson('결과예요:\n```json\n{"a":{"b":2}}\n```')).toEqual({ a: { b: 2 } });
  });
  it('JSON 이 없으면 undefined', () => {
    expect(parseModelJson('아무것도 없어요')).toBeUndefined();
    expect(parseModelJson('{ 깨진')).toBeUndefined();
  });
});

describe('normaliseObservation', () => {
  it('한 시점이나 중복 시각의 프레임은 시간적 근거가 필요한 태그만 제외한다', () => {
    const raw = { ...GOOD_OUTPUT, childStates: ['MOVING_AROUND', 'PLAYING_TOGETHER'],
      adultResponses: ['TALKING', 'JOINING_PLAY', 'WAITING'] };
    for (const times of [[10], [10, 10]]) {
      const obs = normaliseObservation(raw, times)!;
      expect(obs.childStates).toEqual(['PLAYING_TOGETHER']);
      expect(obs.adultResponses).toEqual(['JOINING_PLAY']);
      expect(obs.summary).toBe(raw.summary);
      expect(obs.moments[0]?.note).toBe(raw.moments[0]?.note);
    }
    const multiple = normaliseObservation(raw, [0, 10])!;
    expect(multiple.childStates).toEqual(raw.childStates);
    expect(multiple.adultResponses).toEqual(raw.adultResponses);
  });

  it('한 시점에서 근거 없는 태그만 남을 경우 기록을 만들어내지 않는다', () => {
    const raw = { peopleCount: 2, summary: null, childStates: ['MOVING_AROUND'],
      adultResponses: ['WAITING'], moments: [] };
    expect(normaliseObservation(raw, [0])).toBeNull();
    expect(normaliseObservation(raw, [0, 1])).not.toBeNull();
  });
  it('쓸 수 있는 출력은 그대로 남긴다', () => {
    const obs = normalise();
    expect(obs).not.toBeNull();
    expect(obs!.summary).toBe(GOOD_OUTPUT.summary);
    expect(obs!.childStates).toEqual(['PLAYING_TOGETHER', 'REFUSING']);
    expect(obs!.adultResponses).toEqual(['WAITING', 'TALKING']);
    expect(obs!.moments).toEqual([{ t: 10, note: '아이가 블록을 밀어내요.' }]);
    expect(obs!.peopleCount).toBe(2);
  });

  it('객체가 아니거나 사람 수가 없으면 null', () => {
    expect(normaliseObservation('글', TIMES)).toBeNull();
    expect(normaliseObservation([GOOD_OUTPUT], TIMES)).toBeNull();
    expect(normalise({ peopleCount: undefined })).toBeNull();
    expect(normalise({ peopleCount: Number.NaN })).toBeNull();
  });

  it('사람 수는 0~3 정수로 맞춘다', () => {
    expect(normalise({ peopleCount: 7 })!.peopleCount).toBe(3);
    expect(normalise({ peopleCount: 1.6 })!.peopleCount).toBe(2);
  });

  it('사람이 없으면 태그와 순간 메모를 비운다', () => {
    const obs = normalise({ peopleCount: 0, summary: '방에 블록과 공이 놓여 있어요.' });
    expect(obs).toEqual({
      summary: '방에 블록과 공이 놓여 있어요.',
      childStates: [],
      adultResponses: [],
      moments: [],
      peopleCount: 0,
    });
  });

  it('사람이 없고 요약이 검사에 걸리면 프롬프트 규칙 8 의 문장을 쓴다(사진 속 글자를 옮겨 적은 경우)', () => {
    const reading = { peopleCount: 0, summary: '벽에 11월 시간표라고 적혀 있어요.', moments: [{ t: 0, note: '숫자 3이 보여요.' }] };
    expect(normalise(reading)).toEqual({ summary: NO_CHILD_SUMMARY, childStates: [], adultResponses: [], moments: [], peopleCount: 0 });
    expect(normalise({ peopleCount: 0, summary: null })!.summary).toBe(NO_CHILD_SUMMARY);
    expect(normalise({ peopleCount: 0, summary: 'The screen is empty.' })!.summary).toBe(NO_CHILD_SUMMARY);
  });

  it('규칙 8 의 문장은 문장 검사와 해요체 검사를 지나간다', () => {
    expect(passesWordingCheck(NO_CHILD_SUMMARY)).toBe(true);
    expect(endsInHaeyo(NO_CHILD_SUMMARY)).toBe(true);
    expect(buildPrompt([0], 10).system).toContain(`"${NO_CHILD_SUMMARY}"`);
  });

  it('사람이 있는데 남은 것이 없으면 그대로 null(지어낸 요약을 넣지 않는다)', () => {
    expect(normalise({ peopleCount: 2, summary: '벽에 11월 시간표라고 적혀 있어요.', childStates: [], adultResponses: [], moments: [] })).toBeNull();
  });

  it('목록에 없는 태그와 겹친 태그는 빼고 3개까지만 둔다', () => {
    const obs = normalise({
      childStates: ['CALM', 'UNKNOWN', 'CALM', 'FOCUSED', 'SEEKING_ADULT', 'PLAYING_ALONE', 7],
      adultResponses: 'TALKING',
    });
    expect(obs!.childStates).toEqual(['CALM', 'FOCUSED', 'SEEKING_ADULT']);
    expect(obs!.childStates.length).toBeLessThanOrEqual(MAX_TAGS);
    expect(obs!.adultResponses).toEqual([]);
  });

  it('검사 뒤에 남은 것이 하나도 없으면 null', () => {
    expect(normalise({ summary: null, childStates: [], adultResponses: [], moments: [] })).toBeNull();
  });
});

describe('요약 글 검사', () => {
  it('평가하는 낱말이 있으면 요약을 통째로 버린다', () => {
    for (const term of EVALUATIVE_TERMS) {
      expect(normalise({ summary: `아이가 블록을 쌓아요. ${term} 같은 모습이에요.` })!.summary).toBeNull();
    }
  });

  it('조언하거나 까닭을 짐작하는 말투는 버린다', () => {
    expect(normalise({ summary: '아이가 울어요. 아이를 안아 주세요.' })!.summary).toBeNull();
    expect(normalise({ summary: '아이가 졸려서 우는 것 같아요.' })!.summary).toBeNull();
  });

  it('한글이 없거나 한자·가나가 섞이면 버린다', () => {
    expect(normalise({ summary: 'The child is playing.' })!.summary).toBeNull();
    expect(normalise({ summary: '아이가 積木를 쌓아요.' })!.summary).toBeNull();
  });

  it('해요체가 아닌 문장은 그 문장만 뺀다', () => {
    expect(normalise({ summary: '아이가 블록을 쌓는다. 어른이 옆에서 기다려요.' })!.summary).toBe('어른이 옆에서 기다려요.');
  });

  it('공백 없이 붙여 쓴 문장도 나눈다(소수점은 나누지 않는다)', () => {
    expect(normalise({ summary: '아이가 논다.어른이 1.5초 기다려요.' })!.summary).toBe('어른이 1.5초 기다려요.');
  });

  it('줄바꿈·제어 문자를 공백으로 바꾸고, 짝 없는 대리 문자는 지운다', () => {
    const obs = normalise({ summary: `아이가\n블록을\t쌓아요.\uD800 어른이 웃어요.` });
    expect(obs!.summary).toBe('아이가 블록을 쌓아요. 어른이 웃어요.');
    expect(obs!.summary).not.toMatch(/\p{Cs}/u);
  });

  it('지나치게 긴 글은 받지 않는다', () => {
    expect(normalise({ summary: '아이가 웃어요. '.repeat(400) })!.summary).toBeNull();
  });
});

describe('순간 메모', () => {
  it('보낸 사진 시각으로 맞추고, 시각 순으로 4개까지만 둔다', () => {
    const notes = ['아이가 공을 굴려요.', '어른이 공을 받아요.', '아이가 웃어요.', '어른이 손뼉을 쳐요.', '아이가 앉아요.'];
    const obs = normalise({ moments: notes.map((note, i) => ({ t: 31 - i * 7, note })) });
    expect(obs!.moments).toHaveLength(MAX_MOMENTS);
    expect(obs!.moments.map((m) => m.t)).toEqual([10, 20, 20, 30]);
    for (const m of obs!.moments) expect(TIMES).toContain(m.t);
  });

  it('시각이 숫자가 아니거나 글이 검사에 걸린 항목, 같은 말은 뺀다', () => {
    const obs = normalise({
      moments: [
        { t: '10', note: '아이가 웃어요.' },
        { t: 10, note: '아이를 안아 주세요.' },
        { t: 20, note: '아이가 웃어요.' },
        { t: 30, note: '아이가 웃어요.' },
        null,
      ],
    });
    expect(obs!.moments).toEqual([{ t: 20, note: '아이가 웃어요.' }]);
  });

  it('메모는 120자를 넘지 않는다', () => {
    const long = `아이가 ${'블록을 하나씩 '.repeat(30)}쌓아요.`;
    const obs = normalise({ moments: [{ t: 0, note: long }] });
    expect(obs!.moments[0]!.note.length).toBeLessThanOrEqual(MAX_NOTE_LENGTH);
    expect(obs!.moments[0]!.note.endsWith('…')).toBe(true);
  });
});

describe('도우미', () => {
  it('endsInHaeyo', () => {
    expect(endsInHaeyo('아이가 웃어요.')).toBe(true);
    expect(endsInHaeyo('아이가 웃어요!"')).toBe(true);
    expect(endsInHaeyo('아이가 웃는다.')).toBe(false);
  });

  it('limitText 는 문장 수와 길이를 맞춘다', () => {
    expect(limitText('하나예요. 둘이에요. 셋이에요. 넷이에요.', 3, MAX_SUMMARY_LENGTH)).toBe('하나예요. 둘이에요. 셋이에요.');
    expect(limitText('하나예요. 둘이에요.', 3, 8)).toBe('하나예요.');
    const cut = limitText('가'.repeat(20), 1, 10);
    expect(cut).toHaveLength(10);
    expect(cut.endsWith('…')).toBe(true);
  });

  it('limitText 는 자를 때 반쪽 글자를 남기지 않는다', () => {
    const cut = limitText(`${'가'.repeat(8)}😀😀`, 1, 10);
    expect(cut).not.toMatch(/\p{Cs}/u);
  });

  it('snapToFrameTime 은 가장 가까운 사진 시각을 고른다', () => {
    expect(snapToFrameTime(14, TIMES)).toBe(10);
    expect(snapToFrameTime(16, TIMES)).toBe(20);
    expect(snapToFrameTime(-5, TIMES)).toBe(0);
    expect(snapToFrameTime(99, TIMES)).toBe(30);
  });
});

describe('선생님용 두 줄(childLine·parentLine)', () => {
  const LINES = {
    childLine: '아이가 블록을 밀어내요.',
    parentLine: '어른이 곁에서 기다린 뒤 말을 걸어요.',
  };

  it('검사를 지나간 두 줄을 그대로 붙인다', () => {
    const obs = normalise(LINES)!;
    expect(obs.childLine).toBe(LINES.childLine);
    expect(obs.parentLine).toBe(LINES.parentLine);
  });

  it('줄이 없거나 빈 문자열이면 키 자체를 두지 않는다(예전 영수증과 같은 모양)', () => {
    expect('childLine' in normalise()!).toBe(false);
    const obs = normalise({ childLine: '', parentLine: '' })!;
    expect('childLine' in obs).toBe(false);
    expect('parentLine' in obs).toBe(false);
  });

  it.each([
    ['40자를 넘으면 자르지 않고 버린다', '아이가 블록을 하나씩 들어 올려 바구니에 넣고 다시 꺼내 바닥에 줄지어 놓아요.'],
    ['숫자가 있으면 버린다', '아이가 블록을 3개 쌓아요.'],
    ['두 문장이면 버린다', '아이가 블록을 쌓아요. 아이가 웃어요.'],
    ['해요체가 아니면 버린다', '아이가 블록을 쌓는다.'],
    ['주인공(아이)이 없으면 버린다', '블록이 바닥에 흩어져 있어요.'],
    ['속마음을 짐작하면 버린다', '아이가 화가 나서 블록을 밀어내요.'],
    ['평가하면 버린다', '아이가 블록을 잘 쌓아요.'],
  ])('아이 줄: %s', (_, line) => {
    expect(normalise({ childLine: line })!.childLine).toBeUndefined();
  });

  it.each([
    ['보호자를 평가하면 버린다', '어른이 침착하게 잘 대응해요.'],
    ['식구를 가리키는 말이 있으면 버린다', '엄마가 아이를 안아 줘요.'],
    ['주인공(어른)이 없으면 버린다', '아이가 어른 곁으로 가요.'],
  ])('어른 줄: %s', (_, line) => {
    expect(normalise({ ...LINES, parentLine: line })!.parentLine).toBeUndefined();
  });

  it('한 줄이 걸려도 다른 줄과 태그는 그대로 넘긴다', () => {
    const obs = normalise({ ...LINES, parentLine: '어른이 침착하게 잘 대응해요.' })!;
    expect(obs.childLine).toBe(LINES.childLine);
    expect(obs.parentLine).toBeUndefined();
    expect(obs.adultResponses).toEqual(['WAITING', 'TALKING']);
  });

  it('사람이 한 명뿐이면 어른 줄이 없고, 아무도 없으면 두 줄 모두 없다', () => {
    const one = normalise({ ...LINES, peopleCount: 1 })!;
    expect(one.childLine).toBe(LINES.childLine);
    expect(one.parentLine).toBeUndefined();
    const none = normalise({ ...LINES, peopleCount: 0 })!;
    expect(none.childLine).toBeUndefined();
    expect(none.parentLine).toBeUndefined();
  });

  it('한 시점 사진이면(시간에 걸친 행동을 확인할 수 없어 태그를 빼는 경우) 두 줄을 붙이지 않는다', () => {
    const obs = normaliseObservation({ ...GOOD_OUTPUT, ...LINES }, [5, 5, 5])!;
    expect(obs.childLine).toBeUndefined();
    expect(obs.parentLine).toBeUndefined();
  });

  it('다시 확인하는 단계가 요약이나 태그를 바꾸면 두 줄을 뺀다', () => {
    const draft = normalise(LINES)!;
    expect(keepLinesIfUnchanged(draft, draft)).toEqual(draft);
    const changed = { ...draft, adultResponses: ['WAITING' as const] };
    const kept = keepLinesIfUnchanged(changed, draft)!;
    expect(kept.childLine).toBeUndefined();
    expect(kept.parentLine).toBeUndefined();
    expect(kept.adultResponses).toEqual(['WAITING']);
    expect(keepLinesIfUnchanged(null, draft)).toBeNull();
  });

  it('지시문과 스키마에 두 줄이 있다', () => {
    const { system, schema } = buildPrompt(TIMES, 30);
    expect(system).toContain('childLine');
    expect(system).toContain('parentLine');
    expect(JSON.stringify(schema)).toContain('"childLine"');
  });
});

describe('선생님용 두 줄 — 재확인을 지나지 않은 주장 거르기(screenLines)', () => {
  const base = normalise({ childLine: '아이가 블록을 밀어내요.', parentLine: '어른이 곁에서 기다려요.' })!;

  it('말소리·대화를 담은 줄은 늘 뺀다(사진으로 확인할 수 없다)', () => {
    const obs = screenLines({ ...base, parentLine: '어른이 아이에게 말을 걸어요.' })!;
    expect(obs.parentLine).toBeUndefined();
    expect(obs.childLine).toBe('아이가 블록을 밀어내요.');
  });

  it('재확인을 지난 요약·메모에 없는 던지기·함께 놀기 주장은 그 줄만 뺀다', () => {
    const plain = { ...base, summary: '아이가 블록 옆에 앉아 있어요.', moments: [] };
    expect(screenLines({ ...plain, childLine: '아이가 블록을 던져요.' })!.childLine).toBeUndefined();
    expect(screenLines({ ...plain, childLine: '아이가 어른과 함께 놀아요.' })!.childLine).toBeUndefined();
  });

  it('같은 종류의 주장이 재확인을 지난 글에 있으면 줄을 남긴다', () => {
    const obs = { ...base, summary: '아이가 블록을 가지고 놀아요.', childLine: '아이가 블록을 쌓으며 놀아요.' };
    expect(screenLines(obs)!.childLine).toBe('아이가 블록을 쌓으며 놀아요.');
  });

  it('주장이 없는 줄은 그대로 둔다', () => {
    expect(screenLines(base)).toEqual(base);
  });

  it('시각이 없는 역할별 머리카락 주장에는 다른 사람이 한 접촉을 근거로 쓰지 않는다', () => {
    const obs = {
      ...base,
      moments: [{ t: 10, note: '어른이 아이의 머리카락에 손을 대고 있어요.' }],
      childLine: '아이가 어른의 머리카락을 잡아요.',
    };
    expect(screenLines(obs)?.childLine).toBeUndefined();
    expect(screenLines(obs)?.parentLine).toBe(base.parentLine);
  });

  it('순간 메모가 바뀌어도 두 줄을 뺀다', () => {
    const changed = { ...base, moments: [] };
    const kept = keepLinesIfUnchanged(changed, base)!;
    expect(kept.childLine).toBeUndefined();
    expect(kept.parentLine).toBeUndefined();
  });

  it('withoutLines 는 두 줄만 뺀다', () => {
    const obs = withoutLines(base)!;
    expect('childLine' in obs).toBe(false);
    expect(obs.childStates).toEqual(base.childStates);
    expect(withoutLines(null)).toBeNull();
  });
});

describe('선생님용 두 줄 — 빠진 줄을 확인된 태그로 채우기(fillLinesFromTags)', () => {
  const tagged = normalise({})!;

  it('모델 줄이 빠졌으면 첫 태그의 표시 문구로 한 줄씩 만든다', () => {
    const obs = fillLinesFromTags({ ...withoutLines(tagged)!, childStates: ['FOCUSED', 'PLAYING_ALONE'], adultResponses: ['WAITING'], peopleCount: 2 })!;
    expect(obs.childLine).toBe('아이는 한 가지에 푹 빠져 있어요.');
    expect(obs.parentLine).toBe('어른은 기다려 줘요.');
  });

  it('모델이 쓴 줄이 남아 있으면 바꾸지 않는다', () => {
    const obs = fillLinesFromTags({ ...tagged, childStates: ['FOCUSED'], peopleCount: 2, childLine: '아이가 블록을 쌓아요.', parentLine: '어른이 곁에서 기다려요.' })!;
    expect(obs.childLine).toBe('아이가 블록을 쌓아요.');
    expect(obs.parentLine).toBe('어른이 곁에서 기다려요.');
  });

  it('사람이 한 명뿐이면 어른 줄을, 아이가 보이지 않으면 두 줄 모두 만들지 않는다', () => {
    const one = fillLinesFromTags({ ...withoutLines(tagged)!, childStates: ['CALM'], adultResponses: ['WAITING'], peopleCount: 1 })!;
    expect(one.childLine).toBe('아이는 차분해요.');
    expect(one.parentLine).toBeUndefined();
    const none = fillLinesFromTags({ ...withoutLines(tagged)!, childStates: ['CALM'], adultResponses: ['WAITING'], peopleCount: 0 })!;
    expect(none.childLine).toBeUndefined();
    expect(none.parentLine).toBeUndefined();
  });

  it('태그가 없으면 줄을 만들지 않는다', () => {
    const obs = fillLinesFromTags({ ...withoutLines(tagged)!, childStates: [], adultResponses: [], peopleCount: 2 })!;
    expect(obs.childLine).toBeUndefined();
    expect(obs.parentLine).toBeUndefined();
    expect(fillLinesFromTags(null)).toBeNull();
  });

  it('모든 태그 문구가 선생님 줄 규칙을 통과한다(40자, 숫자 없음, 한 문장, 해요체)', () => {
    for (const s of ['PLAYING_TOGETHER', 'PLAYING_ALONE', 'FOCUSED', 'MOVING_AROUND', 'SEEKING_ADULT', 'UPSET_CRYING', 'REFUSING', 'THROWING_OR_HITTING', 'CALM'] as const) {
      expect(fillLinesFromTags({ ...withoutLines(tagged)!, childStates: [s], adultResponses: [], peopleCount: 1 })!.childLine, s).toBeDefined();
    }
    for (const a of ['JOINING_PLAY', 'TALKING', 'WAITING', 'COMFORTING', 'REDIRECTING', 'SETTING_LIMIT'] as const) {
      expect(fillLinesFromTags({ ...withoutLines(tagged)!, childStates: ['CALM'], adultResponses: [a], peopleCount: 2 })!.parentLine, a).toBeDefined();
    }
  });
});
