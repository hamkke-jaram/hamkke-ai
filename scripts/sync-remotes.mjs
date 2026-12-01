#!/usr/bin/env node
/**
 * GitHub·GitLab 두 원격을 같은 내용으로 맞춘다. (hamkke-api·hamkke-web·hamkke-ai에 같은 파일이 있다)
 *
 *   node scripts/sync-remotes.mjs              비교만 한다(아무것도 올리지 않음)
 *   node scripts/sync-remotes.mjs --push       뒤처진 쪽을 앞선 쪽으로 빨리 감기(fast-forward)해 올린다
 *   node scripts/sync-remotes.mjs --setup      이 작업 폴더의 `git push origin`이 두 곳에 함께 올라가게 설정한다
 *   --branch <이름>, --branch=<이름>           main 말고 맞출 브랜치를 더한다(여러 번 쓸 수 있다)
 *
 * 종료 코드: 0 모두 같음 · 1 맞출 브랜치·태그에 차이가 남음 · 3 맞출 것은 같지만 고르지 않은 브랜치 등 다른 차이가 있음 · 2 오류
 *
 * 지키는 것
 * - 덮어쓰기(force push)·지우기를 하지 않는다. 두 쪽이 서로 다른 커밋으로 갈라졌으면 멈추고 알린다(직접 합친 뒤 push).
 * - GitLab은 비공개, GitHub는 공개다. 기본으로는 main과, 받는 쪽 main에 실제로 들어간 커밋을 가리키는 태그만 맞춘다.
 *   브랜치 push가 거절되면 그 커밋의 태그도 보내지 않는다. 한쪽에만 있는 작업 브랜치는 알리기만 하고 `--branch`로 고른 것만 옮긴다.
 * - 계획한 ref만 보낸다. 사용자 설정(push.followTags 등)이 로컬 태그를 덧붙여 보내지 않게 막는다.
 * - 주석 태그는 태그 객체 그대로 옮긴다(메시지·서명 유지).
 * - 내 로컬 브랜치·작업 폴더는 건드리지 않는다. 비교에 필요한 커밋은 refs/sync/* 에 잠깐 받아 두고 끝나면 지운다.
 *
 * 원격 주소는 origin 주소의 저장소 이름과 방식(https 또는 ssh)으로 정한다
 * (github.com/hamkke-jaram/<이름>, gitlab.com/hamkke-jaram/<이름>). SYNC_GITHUB_URL·SYNC_GITLAB_URL로 바꿀 수 있다.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ORG = 'hamkke-jaram';
const SIDES = ['github', 'gitlab'];
const LABEL = { github: 'GitHub', gitlab: 'GitLab' };
const NS = 'refs/sync';
const USAGE = '쓰임: node scripts/sync-remotes.mjs [--push] [--setup] [--branch <이름>]...';

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function gitTry(args) {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}
function gitOk(args) {
  return spawnSync('git', args, { stdio: 'ignore' }).status === 0;
}

export function repoName(originUrl, topLevel) {
  const m = /([^/:\\]+?)(?:\.git)?\/?$/.exec(originUrl ?? '');
  return m ? m[1] : basename(topLevel);
}

/** origin이 ssh(git@… 또는 ssh://…)면 ssh 주소로, 아니면 https 주소로 만든다. */
export function remoteUrls(env, name, originUrl = '') {
  const ssh = /^(git@|ssh:\/\/)/.test(originUrl);
  const at = (host) => (ssh ? `git@${host}:${ORG}/${name}.git` : `https://${host}/${ORG}/${name}.git`);
  return { github: env.SYNC_GITHUB_URL || at('github.com'), gitlab: env.SYNC_GITLAB_URL || at('gitlab.com') };
}

/** `git ls-remote` 결과 → { refs: 원래 객체 id, commit(ref): 가리키는 커밋(주석 태그는 벗긴 값) } */
export function parseLsRemote(text) {
  const refs = {};
  const peeled = {};
  for (const line of text.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!sha || !ref) continue;
    if (ref.endsWith('^{}')) peeled[ref.slice(0, -3)] = sha;
    else refs[ref] = sha;
  }
  return { refs, commit: (ref) => peeled[ref] ?? refs[ref] };
}

const other = (side) => (side === 'github' ? 'gitlab' : 'github');
const short = (ref) => ref.replace(/^refs\/heads\//, '').replace(/^refs\/tags\//, '태그 ');

/** 고른 브랜치: same | push | diverged | missing */
export function planHeads(sides, branches, ancestor) {
  return branches.map((b) => {
    const ref = `refs/heads/${b}`;
    const g = sides.github.commit(ref);
    const l = sides.gitlab.commit(ref);
    if (!g && !l) return { ref, kind: 'missing' };
    if (g === l) return { ref, kind: 'same', sha: g };
    if (!g || !l) return { ref, kind: 'push', from: g ? 'github' : 'gitlab', to: g ? 'gitlab' : 'github', sha: g ?? l };
    if (ancestor(l, g)) return { ref, kind: 'push', from: 'github', to: 'gitlab', sha: g };
    if (ancestor(g, l)) return { ref, kind: 'push', from: 'gitlab', to: 'github', sha: l };
    return { ref, kind: 'diverged', github: g, gitlab: l };
  });
}

/**
 * 태그: same | push | skip | diverged.
 * headsOn[side]: 그쪽 원격에 실제로 있는(또는 이번에 올라간) 고른 브랜치 끝 커밋들. 이 안에 든 커밋의 태그만 옮긴다.
 */
export function planTags(sides, headsOn, ancestor) {
  const tags = new Set([...Object.keys(sides.github.refs), ...Object.keys(sides.gitlab.refs)].filter((r) => r.startsWith('refs/tags/')));
  return [...tags].sort().map((ref) => {
    const g = sides.github.refs[ref];
    const l = sides.gitlab.refs[ref];
    if (g && l) {
      if (g === l) return { ref, kind: 'same', sha: sides.github.commit(ref) };
      return { ref, kind: 'diverged', github: sides.github.commit(ref), gitlab: sides.gitlab.commit(ref), tag: true };
    }
    const from = g ? 'github' : 'gitlab';
    const to = other(from);
    const commit = sides[from].commit(ref);
    const ok = (headsOn[to] ?? []).some((head) => ancestor(commit, head));
    return ok
      ? { ref, kind: 'push', from, to, sha: commit }
      : { ref, kind: 'skip', note: `${LABEL[from]}에만 있고, ${LABEL[to]}의 맞춘 브랜치에 들어 있지 않은 커밋이라 옮기지 않았어요` };
  });
}

/** 고르지 않은 브랜치: same | info */
export function planOthers(sides, branches) {
  const chosen = new Set(branches.map((b) => `refs/heads/${b}`));
  const heads = new Set([...Object.keys(sides.github.refs), ...Object.keys(sides.gitlab.refs)].filter((r) => r.startsWith('refs/heads/') && !chosen.has(r)));
  return [...heads].sort().map((ref) => {
    const g = sides.github.refs[ref];
    const l = sides.gitlab.refs[ref];
    if (g === l) return { ref, kind: 'same', sha: g };
    const name = ref.slice('refs/heads/'.length);
    return { ref, kind: 'info', note: !g || !l ? `${LABEL[g ? 'github' : 'gitlab']}에만 있어요 — 옮기려면 --branch ${name}` : `서로 달라요 — 맞추려면 --branch ${name}` };
  });
}

function pushRef(url, src, dst) {
  // 계획한 ref 하나만 보낸다: followTags·하위 모듈 설정을 끄고, 덮어쓰기(+, --force)는 쓰지 않는다.
  const r = spawnSync('git', ['-c', 'push.followTags=false', '-c', 'push.recurseSubmodules=no', 'push', '--no-follow-tags', '--porcelain', url, `${src}:${dst}`], { encoding: 'utf8' });
  if (r.status === 0) return { ok: true };
  const lines = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').map((s) => s.trim());
  const reason = lines.filter((s) => s.startsWith('!') || s.startsWith('remote:') || s.startsWith('fatal:')).join(' / ') || lines.filter(Boolean).pop() || '알 수 없는 오류';
  let hint = '';
  if (/protected|pre-receive hook declined|GH006|not allowed to push/i.test(reason)) hint = ' — 보호된 브랜치예요. 올릴 권한이 있는 사람이 실행하거나 MR/PR로 합쳐 주세요.';
  else if (/fetch first|non-fast-forward|stale info|rejected/i.test(reason)) hint = ' — 그사이 누가 올렸어요. 다시 실행해 주세요.';
  else if (/Authentication|could not read Username|Permission denied|403|401/i.test(reason)) hint = ' — 로그인(자격 증명)을 확인해 주세요.';
  return { ok: false, reason: reason + hint };
}

function fetchSide(side, url, branches) {
  git(['fetch', '--no-tags', '--quiet', url, `+refs/tags/*:${NS}/${side}/tags/*`]);
  for (const b of branches) gitOk(['fetch', '--no-tags', '--quiet', url, `+refs/heads/${b}:${NS}/${side}/heads/${b}`]);
}

function cleanup() {
  const refs = gitTry(['for-each-ref', '--format=%(refname)', NS]) ?? '';
  for (const ref of refs.split('\n').filter(Boolean)) gitOk(['update-ref', '-d', ref]);
}

function setup(urls) {
  const remotes = git(['remote']).split('\n');
  if (!remotes.includes('origin')) git(['remote', 'add', 'origin', urls.github]);
  const want = [urls.github, urls.gitlab];
  const now = (gitTry(['remote', 'get-url', '--push', '--all', 'origin']) ?? '').split('\n');
  if (now.join('\n') !== want.join('\n')) {
    gitOk(['config', '--unset-all', 'remote.origin.pushurl']); // 없으면 실패해도 괜찮다
    for (const url of want) git(['remote', 'set-url', '--add', '--push', 'origin', url]);
  }
  if (remotes.includes('gitlab')) git(['remote', 'set-url', 'gitlab', urls.gitlab]);
  else git(['remote', 'add', 'gitlab', urls.gitlab]);
  console.log('설정했어요. 이제 `git push origin <브랜치>` 한 번으로 GitHub와 GitLab에 함께 올라가요.');
  console.log(git(['remote', '-v']));
  return 0;
}

function report(step, pushMode) {
  const s = short(step.ref);
  switch (step.kind) {
    case 'same': return console.log(`  ✓ ${s} 같음 ${step.sha.slice(0, 7)}`);
    case 'info': case 'skip': return console.log(`  · ${s} ${step.note}`);
    case 'missing': return console.log(`  ✗ ${s} 두 원격 모두에 없어요(브랜치 이름을 확인해 주세요)`);
    case 'diverged':
      return console.log(step.tag
        ? `  ✗ ${s} 같은 이름이 서로 달라요(GitHub ${step.github.slice(0, 7)} · GitLab ${step.gitlab.slice(0, 7)}) — 맞는 쪽을 정해 틀린 쪽 태그를 그 저장소 웹(Tags)에서 지운 뒤 다시 실행해 주세요. 이 도구는 지우지 않아요.`
        : `  ✗ ${s} 갈라졌어요(GitHub ${step.github.slice(0, 7)} · GitLab ${step.gitlab.slice(0, 7)}) — 두 쪽을 받아 직접 합친 뒤 \`git push origin ${s}\` 해 주세요. 덮어쓰지 않았어요.`);
    case 'push':
      if (!pushMode) return console.log(`  → ${s} ${LABEL[step.to]}가 뒤처졌어요(${LABEL[step.from]} ${step.sha.slice(0, 7)}) — --push로 올릴 수 있어요`);
      return step.result?.ok
        ? console.log(`  ↑ ${s} ${LABEL[step.to]}에 올렸어요 ${step.sha.slice(0, 7)}`)
        : console.log(`  ✗ ${s} ${LABEL[step.to]}에 올리지 못했어요: ${step.result?.reason}`);
    default: return undefined;
  }
}

export function main(argv, env = process.env) {
  let opts;
  try {
    opts = parseArgs({ args: argv, options: { push: { type: 'boolean' }, setup: { type: 'boolean' }, branch: { type: 'string', multiple: true }, help: { type: 'boolean', short: 'h' } }, strict: true }).values;
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  if (opts.help) return console.log(USAGE), 0;
  const top = gitTry(['rev-parse', '--show-toplevel']);
  if (!top) {
    console.error('git 저장소 폴더 안에서 실행해 주세요. 예: cd hamkke-web 다음 node scripts/sync-remotes.mjs');
    return 2;
  }
  process.chdir(top);
  const origin = gitTry(['remote', 'get-url', 'origin']) ?? '';
  const name = env.SYNC_REPO || repoName(origin, top);
  const urls = remoteUrls(env, name, origin);
  if (opts.setup) return setup(urls);

  const branches = ['main', ...(opts.branch ?? [])].filter((b, i, a) => b && a.indexOf(b) === i);
  console.log(`저장소 ${name}: GitHub ${urls.github} · GitLab ${urls.gitlab}`);
  const ancestor = (a, b) => a === b || gitOk(['merge-base', '--is-ancestor', a, b]);
  try {
    const sides = {};
    for (const side of SIDES) {
      sides[side] = parseLsRemote(git(['ls-remote', '--heads', '--tags', urls[side]]));
      fetchSide(side, urls[side], branches);
    }
    const heads = planHeads(sides, branches, ancestor);
    // 브랜치를 먼저 올리고, 실제로 받는 쪽에 들어간 끝 커밋만 태그 판단에 쓴다.
    const headsOn = { github: [], gitlab: [] };
    for (const step of heads) {
      if (step.kind === 'same') { headsOn.github.push(step.sha); headsOn.gitlab.push(step.sha); }
      if (step.kind === 'push') {
        headsOn[step.from].push(step.sha);
        if (opts.push) step.result = pushRef(urls[step.to], step.sha, step.ref);
        if (!opts.push || step.result.ok) headsOn[step.to].push(step.sha);
      }
      if (step.kind === 'diverged') { headsOn.github.push(step.github); headsOn.gitlab.push(step.gitlab); }
    }
    const tags = planTags(sides, headsOn, ancestor);
    for (const step of tags) {
      // 주석 태그는 받아 둔 태그 객체 그대로 보낸다(가벼운 태그로 바뀌지 않게).
      if (step.kind === 'push' && opts.push) step.result = pushRef(urls[step.to], `${NS}/${step.from}/tags/${step.ref.slice('refs/tags/'.length)}`, step.ref);
    }
    const others = planOthers(sides, branches);
    const all = [...heads, ...tags, ...others];
    for (const step of all) report(step, opts.push);

    const unresolved = all.filter((s) => s.kind === 'diverged' || s.kind === 'missing' || (s.kind === 'push' && !(opts.push && s.result?.ok))).length;
    const leftover = all.filter((s) => s.kind === 'info' || s.kind === 'skip').length;
    if (unresolved) {
      console.log(`\n맞추지 못한 것 ${unresolved}개${leftover ? `, 고르지 않은 차이 ${leftover}개` : ''}`);
      return 1;
    }
    if (leftover) {
      console.log(`\n맞출 브랜치(${branches.join(', ')})와 태그는 같아요. 고르지 않은 차이 ${leftover}개는 위 안내를 봐 주세요.`);
      return 3;
    }
    console.log('\n두 원격이 같아요.');
    return 0;
  } finally {
    cleanup();
  }
}

// 직접 실행했을 때만 돈다(selftest가 import할 때는 돌지 않는다).
function runDirectly() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync.native(process.argv[1]);
    const b = realpathSync.native(fileURLToPath(import.meta.url));
    return process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase();
  } catch {
    return false;
  }
}

if (runDirectly()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`멈췄어요: ${err.stderr?.toString().trim() || err.message}`);
    process.exitCode = 2;
  }
}
