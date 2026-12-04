// VL 관찰 기록 품질 평가 CLI. 사용법은 server/eval/README.md.
//   node server/eval/vl-eval.ts --labels server/eval/vl-labels.json [--csv out.csv] [--summary-json run.json]
//                               [--only clip-id] [--show-text] [--tolerance 0] [--budget 1,3,5]
//   node server/eval/vl-eval.ts --compare runs/a.json runs/b.json   # 실행끼리 비교(모델을 부르지 않음)
// 서버와 같은 환경 변수(OLLAMA_URL, VL_MODEL, VL_FALLBACK_MODEL, OLLAMA_AUTH_TOKEN, VL_TIMEOUT_MS …)로 모델을 부른다.
// 사진은 메모리에서만 다루고, 결과에는 태그·행동 이름과 숫자만 남긴다.
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from '../src/config.ts';
import { PROMPT_VERSION } from '../src/prompt.ts';
import { createProviderFromConfig } from '../src/providers.ts';
import { WINDOWED_PROMPT_VERSION } from '../src/windowedObservation.ts';
import { behaviorDef, isImportantBehavior } from './behaviors.ts';
import type { EventTotals } from './events.ts';
import {
  LabelError, buildRunSummary, compareRuns, failedResult, isRunSummary, parseLabels, runClip, toCsv,
} from './harness.ts';
import type { ClipResult, GroupTotals, RunSummary } from './harness.ts';

const USAGE = [
  '사용법: node server/eval/vl-eval.ts --labels <라벨 JSON> [--csv <결과 CSV>] [--summary-json <요약 JSON>]',
  '                                    [--only <클립 id>] [--show-text] [--tolerance <초>] [--budget 1,3,5]',
  '        node server/eval/vl-eval.ts --compare <요약 JSON> <요약 JSON> …',
].join('\n');

class UsageError extends Error {}

/** 결과 파일(CSV·요약 JSON)을 쓰지 못함. 입력 파일을 찾지 못한 것과 구분해 알린다. */
class OutputError extends Error {}

/**
 * 결과 파일을 쓸 수 있는지 모델을 부르기 전에 확인한다(폴더를 만들고, 그 자리가 폴더가 아닌지, 쓰기로 열리는지).
 * 오래 돌린 뒤 마지막에 실패하지 않게 하려는 것이다. 확인하려고 새로 만든 빈 파일은 지운다.
 */
async function prepareOutput(path: string): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
  } catch {
    throw new OutputError(`결과 파일을 둘 폴더를 만들지 못했어요: ${dirname(path)}`);
  }
  const existing = await stat(path).catch(() => null);
  if (existing?.isDirectory()) throw new OutputError(`결과 파일 자리에 같은 이름의 폴더가 있어요: ${path}`);
  try {
    const handle = await open(path, 'a');
    await handle.close();
  } catch {
    throw new OutputError(`결과 파일을 쓰기로 열 수 없어요(다른 프로그램이 열고 있지 않은지 확인해 주세요): ${path}`);
  }
  if (existing === null) await unlink(path).catch(() => undefined);
}

/** 결과 파일 하나를 쓴다. 실패해도 다른 결과 파일은 계속 쓰도록 예외 대신 false 를 돌려준다. */
async function saveOutput(path: string, text: string, done: string): Promise<boolean> {
  try {
    await writeFile(path, text, 'utf8');
    console.log(done);
    return true;
  } catch {
    console.error(`결과 파일을 쓰지 못했어요: ${path}`);
    return false;
  }
}

function ratio(value: number | null): string {
  return value === null ? '–' : value.toFixed(2);
}

function groupLine(name: string, totals: GroupTotals): string {
  return `${name}: 일치 ${totals.matched}, 놓침 ${totals.missed}, 더함 ${totals.extra} (precision ${ratio(totals.precision)}, recall ${ratio(totals.recall)})`;
}

function clipLine(r: ClipResult): string {
  const tags = (c: ClipResult['childStates']) => `${c.matched.length}/${c.missed.length}/${c.extra.length}`;
  const people = r.peopleExpected === null ? '–' : `${r.peopleGot ?? '–'}/${r.peopleExpected}`;
  const agreed = r.events.events.filter((e) => e.status === 'agreed');
  const events = agreed.length === 0 && r.events.moments.length === 0
    ? '–'
    : `${agreed.filter((e) => e.detectedAt !== null).length}/${agreed.length}·헛${r.events.moments.filter((m) => m.verdict === 'false').length}`;
  return [
    r.id.padEnd(24),
    r.outcome.padEnd(20),
    String(r.attempts).padStart(2),
    `${(r.ms / 1000).toFixed(1)}s`.padStart(8),
    tags(r.childStates).padStart(8),
    tags(r.adultResponses).padStart(8),
    people.padStart(6),
    `${r.text.wordingRejected}/${r.text.dropped}/${r.text.written}`.padStart(9),
    events.padStart(9),
    r.model ?? '–',
  ].join('  ');
}

function eventRow(name: string, t: EventTotals): string {
  const delay = t.medianDelaySec === null ? '–' : `${t.medianDelaySec.toFixed(1)}s`;
  return [
    name.padEnd(12),
    String(t.agreed).padStart(4), String(t.detected).padStart(4), String(t.missed).padStart(4), String(t.unobservable).padStart(8),
    String(t.disputed).padStart(4), String(t.uncertain).padStart(6), String(t.falseMoments).padStart(6), String(t.duplicateMoments).padStart(4),
    ratio(t.precision).padStart(9), ratio(t.recall).padStart(6), ratio(t.recallAll).padStart(9), delay.padStart(8),
  ].join(' ');
}

function parseBudgets(value: string): number[] {
  const budgets = value.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
  if (budgets.length === 0 || budgets.some((k) => !Number.isInteger(k) || k < 1 || k > 1000)) {
    throw new UsageError('--budget 는 1~1000 사이 정수를 쉼표로 적어 주세요(예: 1,3,5).');
  }
  return [...new Set(budgets)].sort((a, b) => a - b);
}

function parseTolerance(value: string): number {
  const tolerance = Number(value);
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 60) throw new UsageError('--tolerance 는 0~60 초예요.');
  return tolerance;
}

async function compare(files: readonly string[]): Promise<number> {
  if (files.length === 0) throw new UsageError('비교할 요약 JSON 을 하나 이상 적어 주세요.');
  const runs: { name: string; run: RunSummary }[] = [];
  for (const file of files) {
    const data = JSON.parse(await readFile(resolve(file), 'utf8')) as unknown;
    if (!isRunSummary(data)) {
      console.error(`${file}: vl-eval --summary-json 으로 만든 요약이 아니에요.`);
      return 1;
    }
    runs.push({ name: basename(file), run: data });
  }
  console.log('각 줄이 한 실행(작동점)이에요. 사건 recall 이 높고 헛기록/시간이 낮을수록 선생님이 덜 보고도 덜 놓쳐요.\n');
  for (const line of compareRuns(runs)) console.log(line);
  console.log('\n이 숫자는 내부 개선용이에요. 앱이나 발표 자료에 퍼센트로 옮기지 않아요.');
  return 0;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      labels: { type: 'string', default: 'server/eval/vl-labels.json' },
      csv: { type: 'string' },
      'summary-json': { type: 'string' },
      only: { type: 'string' },
      'show-text': { type: 'boolean', default: false },
      tolerance: { type: 'string', default: '0' },
      budget: { type: 'string', default: '1,3,5' },
      compare: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values.compare) return compare(positionals);
  if (positionals.length > 0) throw new UsageError(`알 수 없는 인자예요: ${positionals.join(' ')}`);
  const toleranceSec = parseTolerance(values.tolerance);
  const budgets = parseBudgets(values.budget);
  const csvPath = values.csv ? resolve(values.csv) : null;
  const summaryPath = values['summary-json'] ? resolve(values['summary-json']) : null;
  if (csvPath !== null && csvPath === summaryPath) throw new UsageError('--csv 와 --summary-json 은 서로 다른 파일이어야 해요.');

  const config = loadConfig(process.env);
  for (const warning of config.warnings) console.warn(`경고: ${warning}`);
  const labelsPath = resolve(values.labels);
  const baseDir = dirname(labelsPath);
  const labelsText = await readFile(labelsPath, 'utf8');
  const allClips = parseLabels(JSON.parse(labelsText) as unknown);
  const clips = values.only ? allClips.filter((clip) => clip.id === values.only) : allClips;
  if (clips.length === 0) {
    console.error('평가할 클립이 없어요. 라벨 파일과 --only 값을 확인해 주세요.');
    return 1;
  }

  for (const path of [csvPath, summaryPath]) if (path !== null) await prepareOutput(path);

  const provider = createProviderFromConfig(config);
  if (!(await provider.isReady(AbortSignal.timeout(5_000)))) {
    console.error(`모델을 쓸 수 없어요: ${config.ollamaUrl} 에서 ${config.model} 을(를) 확인해 주세요(ollama pull).`);
    return 1;
  }
  console.log(`모델 ${config.model}${config.fallbackModel ? ` (대신 쓰는 모델 ${config.fallbackModel})` : ''}, 프롬프트 ${PROMPT_VERSION}(7장 이상은 ${WINDOWED_PROMPT_VERSION}), 클립 ${clips.length}개`);
  console.log('태그 칸은 일치/놓침/더함, 사람 칸은 모델/라벨, 글 칸은 문장 검사에 걸림/버려짐/모델이 쓴 글 수, 사건 칸은 맞힘/합의 사건·헛기록 수예요.\n');
  console.log(['클립'.padEnd(24), '결과'.padEnd(20), '시도', '걸린 시간', '아이 태그', '어른 태그', '사람 수', '글', '사건', '모델'].join('  '));

  const results: ClipResult[] = [];
  for (const clip of clips) {
    let frames: { t: number; jpeg: Buffer }[];
    try {
      frames = await Promise.all(clip.frames.map(async (f) => ({ t: f.t, jpeg: await readFile(resolve(baseDir, f.file)) })));
    } catch {
      console.error(`${clip.id}: 사진 파일을 읽지 못했어요. 라벨 파일 기준 경로를 확인해 주세요.`);
      results.push(failedResult(clip, 'missing_files', { toleranceSec }));
      continue;
    }
    const result = await runClip(provider, clip, frames, config.timeoutMs, Date.now, { toleranceSec });
    for (const frame of frames) frame.jpeg.fill(0);
    results.push(result);
    console.log(clipLine(result));
    if (values['show-text']) {
      if (result.summary !== null) console.log(`    요약: ${result.summary}`);
      for (const m of result.moments) console.log(`    ${m.t}초: ${m.note}`);
    }
  }

  const summary = buildRunSummary(results, clips, {
    createdAt: new Date().toISOString(),
    promptVersion: PROMPT_VERSION,
    windowedPromptVersion: WINDOWED_PROMPT_VERSION,
    model: config.model,
    fallbackModel: config.fallbackModel ?? null,
    labelsSha256: createHash('sha256').update(labelsText).digest('hex'),
    toleranceSec,
    budgets,
    clipIds: clips.map((clip) => clip.id),
  });
  const totals = summary.totals;
  console.log(`\n클립 ${totals.clips}개 가운데 기록을 얻은 클립 ${totals.ok}개, 다시 부른 클립 ${totals.retried}개, 모두 ${(totals.msTotal / 1000).toFixed(1)}초`);
  console.log(groupLine('아이 모습', totals.childStates));
  console.log(groupLine('어른 반응', totals.adultResponses));
  console.log(groupLine('태그 전체', totals.allTags));
  if (totals.uncertainTagsAsserted > 0) console.log(`판단 불가로 둔 태그 가운데 모델이 붙인 것 ${totals.uncertainTagsAsserted}개(채점하지 않음)`);
  if (totals.peopleLabelled > 0) console.log(`사람 수: 라벨이 있는 ${totals.peopleLabelled}개 가운데 ${totals.peopleMatched}개 같음`);
  console.log(
    `글: 모델이 쓴 ${totals.text.written}개 가운데 문장 검사에 걸림 ${totals.text.wordingRejected}개, 최종 기록에서 빠짐 ${totals.text.dropped}개, 목록에 없는 태그 ${totals.text.invalidTags}개`,
  );

  const events = totals.events;
  const unlabelled = results.filter((r) => r.outcome === 'ok' && !r.events.labelled).length;
  if (events.clips > 0) {
    console.log(`\n행동 구간: 사람이 적은 구간 안에 AI 메모 시각이 들면 맞힘(허용 오차 ${toleranceSec}초). 기록을 얻고 events 칸이 있는 클립 ${events.clips}개만 셉니다.`);
    console.log([
      '행동'.padEnd(12), '합의', '맞힘', '놓침', '사진에없음', '다툼', '판단불가', '헛기록', '중복', 'precision', 'recall', '표본포함', '늦음',
    ].join(' '));
    for (const b of totals.byBehavior) console.log(eventRow(`${b.name}${b.important ? '*' : ''}`, b.totals));
    console.log(eventRow('전체', events));
    console.log('* 중요 행동(서버가 기록을 합칠 때 먼저 남기는 행동). 사진에없음 = 보낸 사진 가운데 그 구간에 든 사진이 없어 AI 가 볼 수 없었던 사건.');
    console.log('합의 = 라벨러 과반이 함께 적은 시간. 소수만 적은 앞뒤 끝은 사건으로 세지 않고, 그 시간의 메모는 채점하지 않아요.');
    console.log('recall 은 사진에 잡힌 사건 기준, 표본포함은 사진에없음까지 넣은 몫, 늦음은 AI 시각 − 합의 시작의 중앙값이에요.');
    const perHour = totals.falsePerHour === null ? '영상 길이를 모르는 클립이 있어 1시간당은 계산하지 않았어요' : `영상 1시간당 ${totals.falsePerHour.toFixed(1)}개`;
    console.log(`헛기록: ${perHour}, 기록 1건당 ${ratio(totals.falsePerRecord)}개. 행동으로 분류하지 못한 메모 ${events.unclassifiedMoments}개는 세지 않았어요.`);
    if (events.assertedUnscored > 0) console.log(`다툼·판단 불가 사건 가운데 AI 가 적은 것 ${events.assertedUnscored}개(채점하지 않음).`);
    if (events.untimed > 0) {
      console.log(`요약에만 적고 시각 메모는 없는 행동 ${events.untimed}건(사람 구간이 있는 것): 시각이 없어 사건과 맞추지 못해요. 합의 사건이면 놓침으로 남아요(선생님은 요약에서 볼 수 있어요).`);
    }
    if (events.summaryFalse > 0) {
      const which = totals.byBehavior.filter((b) => b.totals.summaryFalse > 0).map((b) => `${b.name} ${b.totals.summaryFalse}`).join(', ');
      console.log(`요약 헛기록 ${events.summaryFalse}건(${which}): 사람이 그 클립에 적지 않은 행동을 요약에만 적었어요. 시각 메모 헛기록과 따로 세요.`);
    }
  }
  if (unlabelled > 0) console.log(`events 칸이 없는 클립 ${unlabelled}개는 행동 채점·헛기록·검토 예산에서 뺐어요(행동이 없었으면 events: [] 로 적어 주세요).`);

  const agreement = summary.agreement.filter((a) => a.clips > 0);
  if (agreement.length > 0) {
    console.log(`\n라벨러 일치(라벨러가 둘 이상인 클립 ${agreement[0]!.clips}개):`);
    console.log(['행동'.padEnd(12), '사건', '합의', '다툼', '판단불가', '구간겹침', '카파(0.5초 칸)'].join(' '));
    for (const a of agreement) {
      console.log([
        (behaviorDef(a.behavior)?.name ?? a.behavior).padEnd(12), String(a.events).padStart(4), String(a.agreed).padStart(4), String(a.disputed).padStart(4),
        String(a.uncertain).padStart(8), ratio(a.meanIoU).padStart(8), ratio(a.kappa).padStart(10),
      ].join(' '));
    }
    console.log('사람끼리도 이만큼 다르다는 기준선이에요. AI 와 사람의 차이를 볼 때 함께 봅니다.');
  }

  if (summary.subgroups.length > 0) {
    console.log('\n조건별(어느 조건에서 떨어지는지):');
    console.log(['조건'.padEnd(24), '클립', '기록', '태그 P/R'.padStart(9), '사건 recall', '헛기록/시간'].join('  '));
    for (const s of summary.subgroups) {
      console.log([
        `${s.key}=${s.value}`.padEnd(24), String(s.clips).padStart(4), String(s.ok).padStart(4),
        `${ratio(s.allTags.precision)}/${ratio(s.allTags.recall)}`.padStart(9),
        ratio(s.events.recall).padStart(11), (s.falsePerHour === null ? '–' : s.falsePerHour.toFixed(1)).padStart(11),
      ].join('  '));
    }
  }

  const importantTotal = summary.budget[0]?.total ?? 0;
  if (importantTotal > 0) {
    console.log(`\n검토 예산: 선생님이 하루(day)에 기록 K건만 볼 때 중요 행동 사건이 검토 안에 남는 몫(사진에 잡힌 중요 사건 ${importantTotal}개 기준)`);
    console.log(['K'.padStart(4), '기록 순서'.padStart(14), '중요 기록 먼저'.padStart(16), '  (검토한 기록 / 그 안의 헛기록)'].join(''));
    for (const k of budgets) {
      const recorded = summary.budget.find((b) => b.policy === 'recorded' && b.budget === k)!;
      const first = summary.budget.find((b) => b.policy === 'important-first' && b.budget === k)!;
      const cell = (b: typeof recorded) => `${b.caught}/${b.total} ${ratio(b.recall)}`;
      console.log([
        String(k).padStart(4), cell(recorded).padStart(14), cell(first).padStart(16),
        `  ${recorded.reviewed}/${recorded.falseMoments} · ${first.reviewed}/${first.falseMoments}`,
      ].join(''));
    }
  } else if (clips.some((c) => c.events.some((e) => isImportantBehavior(e.behavior)))) {
    console.log('\n검토 예산: 사진에 잡힌 중요 행동 합의 사건이 없어 계산하지 않았어요.');
  }

  console.log('\n이 숫자는 내부 개선용이에요. 앱이나 발표 자료에 퍼센트로 옮기지 않아요.');

  // CSV 를 쓰지 못해도 요약 JSON 은 남긴다(다시 돌리려면 모델을 처음부터 불러야 하므로).
  let saved = true;
  if (csvPath !== null) {
    saved = (await saveOutput(csvPath, toCsv(results), `CSV: ${csvPath} (태그·행동 이름과 숫자만, 문장 없음)`)) && saved;
  }
  if (summaryPath !== null) {
    saved = (await saveOutput(
      summaryPath,
      `${JSON.stringify(summary, null, 2)}\n`,
      `요약 JSON: ${summaryPath} (숫자만, --compare 로 다른 실행과 견줄 수 있어요)`,
    )) && saved;
  }
  return saved ? 0 : 1;
}

// process.exit() 를 바로 부르면 Windows 의 Node 24 에서 모델 서버 연결(fetch)이 닫히는 도중에 libuv 가 멈춰
// 종료 코드가 127 이 된다(Assertion failed … async.c). 종료 코드만 정해 두고 연결이 정리되면 스스로 끝나게 한다.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof ConfigError || err instanceof LabelError || err instanceof OutputError) console.error(err.message);
    else if (err instanceof UsageError) console.error(`${err.message}\n${USAGE}`);
    else if (err instanceof SyntaxError) console.error('JSON 형식이 아니에요(라벨 파일이나 비교할 요약 파일).');
    else if ((err as NodeJS.ErrnoException).code === 'ENOENT') console.error(`파일을 찾지 못했어요.\n${USAGE}`);
    else if (err instanceof TypeError && /parseArgs|option/i.test(err.message)) console.error(USAGE);
    else console.error(`평가를 끝내지 못했어요: ${err instanceof Error ? err.name : 'unknown'}`);
    process.exitCode = 1;
  },
);
