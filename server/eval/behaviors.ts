// 평가용 행동 목록과, AI 메모 한 줄이 어떤 행동을 적었는지 가르는 규칙(파일·네트워크 없음).
// 사람 라벨의 행동 구간(events)과 AI 메모 시각을 맞춰 보려면 메모가 무슨 행동인지 알아야 한다.
// 서버가 쓰는 문장 모양(visualReview.ts, windowedObservation.ts)에 맞춘 규칙이라 완벽하지 않다.
// 걸러지지 않은 메모는 '분류 안 된 메모'로 따로 센다. 행동을 더하려면 이 표에 한 줄을 넣고 테스트를 더한다.
// 이 규칙은 서버의 중요도(importance) 규칙보다 넓다(예: '귀를 꽉 막아요', '귀를 감싸요'도 귀 가림으로 본다).

export interface BehaviorDef {
  /** 라벨 파일의 events[].behavior 값. */
  id: string;
  /** 화면에 보일 이름. */
  name: string;
  /** 서버가 기록을 합칠 때 먼저 남기는 행동(windowedObservation.ts 중요도 2)과 같은 묶음. 검토 예산 계산에 쓴다. */
  important: boolean;
  /** 아이(또는 역할을 밝히지 않은 사람)가 이 행동을 했다고 적은 구절. */
  pattern: RegExp;
  /** 구절 바로 앞이 이렇게 끝나면 이 행동이 아니다(예: '인형의 귀를 가려요', '탁자에 손을 올려요'). */
  excludeBefore?: RegExp;
  /** 구절 바로 뒤가 이렇게 시작하면 이 행동이 아니다(예: '손을 올려 놓아요'). */
  excludeAfter?: RegExp;
}

export const BEHAVIORS: readonly BehaviorDef[] = [
  {
    id: 'EAR_COVER',
    name: '귀 가림',
    important: true,
    pattern: /귀(?:를|도)?\s*(?:(?:양손|두\s*손|한\s*손|손(?:바닥)?)으로\s*)?(?:(?:꽉|꼭|살짝|단단히|세게)\s*)?(?:가리(?![키켜켰킨])|가려|가렸|가린|막[아고으았는은]|덮[어고으었는은]|감싸|감쌌|감싼|틀어막)/,
    // 남(어른·다른 아이·인형)의 귀를 가린 것은 아이가 제 귀를 가린 것이 아니다.
    excludeBefore: /(?:어른|보호자|엄마|아빠|선생님|사람|인형|장난감|친구|동생|다른\s*아이)(?:들)?(?:의)?\s*$/,
  },
  {
    id: 'CRYING',
    name: '울음',
    important: true,
    pattern: /(?<![가-힣])(?:울(?:어요|어서|어\s|고|며|면서|었|다가|자|기\s*시작)|우는(?!지)|울음을?\s*터뜨|울먹)|흐느[끼껴]|눈물(?:을|이)\s*(?:흘|흐르|흐른|맺|고여|고이)/,
  },
  {
    id: 'THROWING',
    name: '던지기',
    important: true,
    pattern: /던(?:지|져|졌|진)/,
  },
  {
    id: 'HANDS_RAISED',
    name: '손 들기',
    important: false,
    // '손·팔' 앞은 낱말 시작이거나 양·맨·두·한·왼·오른(양손, 왼팔). '나팔을 들어'는 아니다.
    pattern: /(?:(?<![가-힣])|(?<=[양맨두한]|왼|오른))(?:손|팔)(?:을)?\s*(?:(?:번쩍|높이|쭉|머리\s*위로|위로|하늘로)\s*)*(?:들(?:어|고|며|었|린)|드는(?!지)|든(?!지)|올[리려렸린])/,
    // 귀·머리·탁자·블록 '에/위에/쪽에' 손을 올리는 것은 손을 든 것이 아니라 그 자리에 손을 둔 것이다.
    // ('머리 위로' 올리는 것과, '뒤에·다음에·동시에·공중에'처럼 때·허공을 뜻하는 말은 손 든 것으로 본다.)
    excludeBefore: /(?<=[가-힣])(?<!뒤|다음|후|동시|순간|처음|마지막|끝|때|중|공중|하늘|허공)에(?:다)?\s*(?:(?:두|양|한)\s*)?$/,
    excludeAfter: /^\s*(?:놓|두(?:어|었|고|며|는|면|세요|요)|둬|뒀|얹)/,
  },
  {
    id: 'HAIR_PULL',
    name: '머리카락 잡기',
    important: false,
    pattern: /머리(?:카락|칼)(?:을|를)?\s*(?:붙?잡|당[기겨겼]|움켜|쥐)/,
  },
];

export const BEHAVIOR_IDS: readonly string[] = BEHAVIORS.map((b) => b.id);

export function behaviorDef(id: string): BehaviorDef | undefined {
  return BEHAVIORS.find((b) => b.id === id);
}

export function isImportantBehavior(id: string): boolean {
  return behaviorDef(id)?.important === true;
}

type Actor = 'child' | 'adult' | 'unknown';

const PERSON = '아이|유아|영아|어린이|아기|어른|보호자|엄마|아빠|선생님|사람';
const CHILD_ACTORS = new Set(['아이', '유아', '영아', '어린이', '아기']);
const ADULT_ACTORS = new Set(['어른', '보호자', '엄마', '아빠', '선생님']);

function roleOf(word: string): Actor {
  if (CHILD_ACTORS.has(word)) return 'child';
  if (ADULT_ACTORS.has(word)) return 'adult';
  return 'unknown';
}

/** 함께 적은 사람들의 역할. 아이가 하나라도 있으면 아이, 모두 어른이면 어른, 그 밖에는 모름. */
function roleOfGroup(words: readonly string[]): Actor {
  const roles = words.map(roleOf);
  if (roles.includes('child')) return 'child';
  return roles.every((r) => r === 'adult') ? 'adult' : 'unknown';
}

/**
 * 주어로 쓰인 사람(…가/는/이/은/도/께서). '어른들이', '어른 두 명이'처럼 여럿이거나,
 * '아이와 어른이'처럼 함께 적은 주어도 잡는다.
 */
const ACTOR = new RegExp(
  `(?:^|\\s)(?:(${PERSON})(?:들)?\\s*(?:와|과|이랑|랑|하고)\\s*)?(${PERSON})(?:들)?(?:\\s*(?:한|두|세|네|여러|몇)\\s*(?:명|분))?(?:가|는|이|은|도|께서)(?=\\s)`,
  'g',
);

/** 이음말처럼 끝나지만 실은 이름씨인 낱말(어른이 '탁자' 앞에서 …). */
const NOT_CONNECTIVE = new Set([
  '의자', '탁자', '액자', '상자', '모자', '과자', '여자', '남자', '숫자', '글자', '혼자', '감자', '박자', '왕자', '부자', '사자', '피자', '주전자',
  '화면', '장면', '정면', '측면', '표면', '가면', '라면', '반면', '앞면', '뒷면', '바닥면',
  '언니', '어머니', '할머니', '바구니',
]);
/** 앞 절을 끝내는 이음말(…자, …자마자, …면, …니까, …는데, …더니). */
const CONNECTIVE = /(?:자마자|자|면|니까|니|는데|은데|던데|더니)$/;
/** 꾸미는 말(…는, …ㄴ, …ㄹ) 뒤에서 앞 절을 끝내는 때 낱말(…는 동안, …할 때, …나간 뒤). */
const TIME_NOUN = /^(?:동안|때|때에|뒤|뒤에|후|후에|중|중에|순간|순간에|다음|다음에)$/;
/** '…는' 꾸밈말 뒤에서만 앞 절을 끝내는 자리 낱말(…보는 앞에서). '문 앞에서'처럼 이름씨 뒤에서는 끝내지 않는다. */
const PLACE_NOUN = /^(?:앞|앞에|앞에서|사이|사이에|사이에서)$/;
/** 받침이 ㄴ·ㄹ 이지만 꾸밈말이 아닌 낱말(어른이 '문 뒤에' 서서 …, '잠깐 동안' …). */
const NOT_MODIFIER = new Set(['잠깐', '문', '창문', '손', '발', '팔', '얼굴', '거울', '교실', '달', '년', '그늘']);
/** 주어 낱말(어른은, 아이는 …). 주제를 나타내는 '는·은'을 꾸밈말로 보지 않는다. */
const SUBJECT_WORD = new RegExp(`^(?:${PERSON})(?:들)?(?:가|는|이|은|도|께서)$`);

function finalConsonant(syllable: number): number {
  return syllable >= 0xac00 && syllable <= 0xd7a3 ? (syllable - 0xac00) % 28 : -1;
}

/** 이 자리에서 앞 절(그 절의 주어)이 끝나는 곳들(문장 앞부분 text 안의 위치). */
function clauseEnds(text: string): number[] {
  const ends: number[] = [];
  const words = [...text.matchAll(/\S+/g)].map((m) => ({ word: m[0].replace(/[,.!?…]+$/, ''), end: m.index + m[0].length }));
  for (const [i, { word, end }] of words.entries()) {
    if (word.length >= 2 && !NOT_CONNECTIVE.has(word) && CONNECTIVE.test(word)) {
      ends.push(end);
      continue;
    }
    const next = words[i + 1];
    if (!next || SUBJECT_WORD.test(word) || NOT_MODIFIER.has(word) || word.endsWith('들')) continue;
    const last = finalConsonant(word.charCodeAt(word.length - 1));
    const modifier = last === 4 || last === 8;
    if ((modifier && TIME_NOUN.test(next.word)) || (word.endsWith('는') && PLACE_NOUN.test(next.word))) ends.push(next.end);
  }
  return ends;
}

/**
 * 행동 구절 앞에서 아직 끝나지 않은 절의 주어. 주어가 나올 때마다 쌓고, 이음말로 그 절이 끝나면 꺼낸다.
 * '아이가 어른이 블록을 치우는 동안 울어요' → 어른 절이 '동안'에서 끝나 아이.
 * '어른이 블록을 치우자 울기 시작해요' → 어른 절이 '치우자'에서 끝나 모름(넣는다).
 */
function actorBefore(sentence: string, index: number): Actor {
  const text = sentence.slice(0, index);
  const marks: { at: number; role: Actor | null }[] = [];
  for (const m of text.matchAll(ACTOR)) {
    marks.push({ at: m.index + m[0].length, role: roleOfGroup([m[1], m[2]].filter((w): w is string => w !== undefined)) });
  }
  for (const at of clauseEnds(text)) marks.push({ at, role: null });
  marks.sort((a, b) => a.at - b.at || (a.role === null ? 1 : -1));
  const open: Actor[] = [];
  for (const mark of marks) {
    if (mark.role === null) open.pop();
    else open.push(mark.role);
  }
  return open[open.length - 1] ?? 'unknown';
}

/** 행동 구절 뒤가 사람 낱말을 꾸미는 꼴(…고 있는 아이를, 우는 아이에게, 던진 사람이)이면 그 사람이 행동한 사람이다. */
const RELATIVE = new RegExp(`^([가-힣]{0,3}(?:\\s*있[가-힣])?)\\s+(${PERSON})(?:들)?(?:를|을|에게|한테|의|와|과|랑|도|가|이|는|은)?(?![가-힣])`);

function relativeActor(sentence: string, matchText: string, end: number): Actor | null {
  const m = RELATIVE.exec(sentence.slice(end));
  if (!m) return null;
  // 받침이 ㄴ 인 꾸밈말(…는, …은, …던, …진, …든)로 끝나야 뒤 낱말을 꾸민다.
  // '울고 아이가'(…고), '올리면 어른이'(…면), '울지만 어른이'(…만)는 아니다.
  const modifier = `${matchText}${m[1]}`.replace(/\s+/g, '');
  const last = modifier.charCodeAt(modifier.length - 1);
  if (finalConsonant(last) !== 4 || /[면만]$/.test(modifier)) return null;
  return roleOf(m[2]!);
}

/**
 * 행동 구절의 바로 그 서술어가 부정·흉내·짐작·시도이면 그 행동을 했다고 적은 것이 아니다.
 * 행동 바로 뒤의 말(같은 낱말의 나머지 + '있'·'것'·'모습' 같은 보조 말)만 본다. 뒤 절의 부정
 * ('귀를 가리고 어른은 움직이지 않아요', '두 팔을 들어 새처럼 흔들어요')은 행동을 지우지 않는다.
 * 예: 막지 않아요, 막지는 않아요, 울고 있지 않아요, 막는 척해요, 가리듯, 우는 흉내, 우는 것처럼, 가리려고,
 * 울고 있는지는 분명하지 않아요, 덮는 모습은 확인하기 어려워요, 막는 동작은 보이지 않아요, 가리는 것은 아니에요.
 */
const HEDGED_AFTER = new RegExp(
  '^[가-힣]{0,3}(?:\\s*있[가-힣]{0,2})?\\s*(?:'
  + '지\\s*(?:는|도|를|가)?\\s*(?:않|못)'
  + '|진\\s*않'
  + '|(?:는|은)?\\s*(?:척|듯|흉내|것\\s*(?:처럼|같))'
  + '|려(?:고|는|다|면)'
  + '|(?:는|은)?지\\s*(?:는|도|가|를)?\\s+(?:[가-힣]+\\s+)?(?:분명|확실|알\\s*수\\s*없|모르|확인하기\\s*어려|보이지\\s*않)'
  + '|(?:는|은)?\\s*(?:모습|동작|장면|것)(?:은|이|도|까지는)?\\s*(?:[가-힣]+\\s+){0,2}'
  + '(?:확인하기\\s*어려|보이지\\s*않|안\\s*보|없|분명하지\\s*않|확실하지\\s*않|아니)'
  + ')',
);
const NEGATED_BEFORE = /(?:^|\s)(?:안|못)\s*$/;

/**
 * 메모(또는 요약 문장) 하나가 적은 행동들. 문장마다 따로 보고, 주어가 어른이면 넣지 않는다
 * (평가하는 행동은 아이의 행동이다). 역할을 밝히지 않은 '사람'이나 주어 없는 문장은 넣는다:
 * 서버는 역할이 분명하지 않으면 일부러 '사람'이라고 쓰기 때문이다.
 */
export function classifyNote(note: string): string[] {
  const found: string[] = [];
  const sentences = note.split(/(?<=[.!?…])\s+/);
  for (const behavior of BEHAVIORS) {
    const global = new RegExp(behavior.pattern.source, `${behavior.pattern.flags.replace('g', '')}g`);
    const counted = sentences.some((sentence) => {
      for (const match of sentence.matchAll(global)) {
        const end = match.index + match[0].length;
        const before = sentence.slice(0, match.index);
        const after = sentence.slice(end);
        if (behavior.excludeBefore?.test(before) || behavior.excludeAfter?.test(after)) continue;
        if (NEGATED_BEFORE.test(before) || HEDGED_AFTER.test(after)) continue;
        const actor = relativeActor(sentence, match[0], end) ?? actorBefore(sentence, match.index);
        if (actor === 'adult') continue;
        return true;
      }
      return false;
    });
    if (counted) found.push(behavior.id);
  }
  return found;
}
