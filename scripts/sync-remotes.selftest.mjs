#!/usr/bin/env node
/**
 * sync-remotes.mjs 점검: 임시 폴더에 가짜 GitHub·GitLab(bare 저장소)을 만들어 실제 git으로 돌려 본다.
 *   node scripts/sync-remotes.selftest.mjs
 * (vitest가 집어 가지 않게 이름을 *.test.mjs로 하지 않았다)
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLsRemote, planHeads, planOthers, planTags, remoteUrls, repoName } from './sync-remotes.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'sync-remotes.mjs');
const ID = ['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.test', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'];
let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`ok  ${name}`);
}

// ── 순수 함수 ──
check('저장소 이름과 주소는 origin에서 읽고, ssh면 ssh 주소를 쓴다', () => {
  assert.equal(repoName('https://github.com/hamkke-jaram/hamkke-web.git', '/x/y'), 'hamkke-web');
  assert.equal(repoName('git@gitlab.com:hamkke-jaram/hamkke-ai.git', '/x/y'), 'hamkke-ai');
  assert.equal(repoName('', '/x/hamkke-api'), 'hamkke-api');
  assert.deepEqual(remoteUrls({}, 'hamkke-api', 'https://github.com/hamkke-jaram/hamkke-api.git'), { github: 'https://github.com/hamkke-jaram/hamkke-api.git', gitlab: 'https://gitlab.com/hamkke-jaram/hamkke-api.git' });
  assert.deepEqual(remoteUrls({}, 'hamkke-api', 'git@github.com:hamkke-jaram/hamkke-api.git'), { github: 'git@github.com:hamkke-jaram/hamkke-api.git', gitlab: 'git@gitlab.com:hamkke-jaram/hamkke-api.git' });
});

check('주석 태그는 원래 객체와 가리키는 커밋을 따로 안다', () => {
  const s = parseLsRemote('aaa\trefs/heads/main\nttt\trefs/tags/v1\nccc\trefs/tags/v1^{}\n');
  assert.equal(s.refs['refs/tags/v1'], 'ttt');
  assert.equal(s.commit('refs/tags/v1'), 'ccc');
});

check('할 일 정하기: 뒤처짐·갈라짐·비공개 태그·받는 쪽에 없는 브랜치의 태그·작업 브랜치', () => {
  const side = (refs) => parseLsRemote(Object.entries(refs).map(([r, s]) => `${s}\t${r}`).join('\n'));
  const order = { m1: ['m2'], m2: [] };
  const anc = (a, b) => a === b || (order[a] ?? []).includes(b);
  const sides = { github: side({ 'refs/heads/main': 'm1' }), gitlab: side({ 'refs/heads/main': 'm2', 'refs/tags/v1': 'm2', 'refs/tags/secret': 'p1', 'refs/heads/wip': 'p1' }) };
  const [main] = planHeads(sides, ['main'], anc);
  assert.deepEqual([main.kind, main.to, main.sha], ['push', 'github', 'm2']);
  const byTag = (headsOn) => Object.fromEntries(planTags(sides, headsOn, anc).map((s) => [s.ref, s.kind]));
  assert.deepEqual(byTag({ github: ['m2'], gitlab: ['m2'] }), { 'refs/tags/secret': 'skip', 'refs/tags/v1': 'push' });
  // main push가 거절돼 GitHub에 m2가 없으면 v1도 보내지 않는다
  assert.deepEqual(byTag({ github: ['m1'], gitlab: ['m2'] }), { 'refs/tags/secret': 'skip', 'refs/tags/v1': 'skip' });
  assert.equal(planOthers(sides, ['main'])[0].kind, 'info');
  assert.equal(planHeads({ github: side({ 'refs/heads/main': 'x' }), gitlab: side({ 'refs/heads/main': 'y' }) }, ['main'], () => false)[0].kind, 'diverged');
  assert.equal(planHeads({ github: side({}), gitlab: side({}) }, ['nope'], anc)[0].kind, 'missing');
});

// ── 실제 git으로 ──
const root = mkdtempSync(join(tmpdir(), 'sync-remotes-'));
const gh = join(root, 'gh.git');
const gl = join(root, 'gl.git');
const g = (cwd, ...args) => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const rev = (bare, ref) => {
  const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: bare, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};
const env = { ...process.env, SYNC_GITHUB_URL: gh, SYNC_GITLAB_URL: gl, SYNC_REPO: 'selftest' };
const run = (cwd, ...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
};
function commit(dir, msg) {
  writeFileSync(join(dir, 'f.txt'), `${msg}\n`);
  g(dir, 'add', 'f.txt');
  g(dir, 'commit', '-q', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
}

try {
  g(root, 'init', '-q', '--bare', '-b', 'main', gh);
  g(root, 'init', '-q', '--bare', '-b', 'main', gl);
  const w = join(root, 'work');
  g(root, 'init', '-q', '-b', 'main', w);
  const c1 = commit(w, 'one');
  g(w, 'push', '-q', gh, 'main');
  g(w, 'push', '-q', gl, 'main');
  g(w, 'remote', 'add', 'origin', gh);
  // 세 실제 저장소처럼 push.followTags를 켜 둔다(계획에 없던 로컬 태그가 따라 올라가면 안 된다).
  g(w, 'config', 'push.followTags', 'true');

  check('같으면 0으로 끝난다', () => {
    const r = run(w);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /두 원격이 같아요/);
  });

  check('모르는 옵션은 사용법을 보이고 2로 끝난다', () => {
    const r = run(w, '--pussh');
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /쓰임:/);
  });

  check('저장소 밖에서 실행하면 어디서 실행할지 알려 준다', () => {
    const outside = join(root, 'not-a-repo');
    mkdirSync(outside);
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: outside, env: { ...env, GIT_CEILING_DIRECTORIES: root }, encoding: 'utf8' });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /저장소 폴더 안에서/);
  });

  // GitLab만 앞서감(GitLab 웹에서 MR을 합친 경우와 같다) + 이 작업 폴더에만 있는 초안 주석 태그
  const c2 = commit(w, 'two');
  g(w, 'push', '-q', gl, 'main');
  g(w, 'tag', '-a', 'draft-local', '-m', 'internal note', c2);
  check('비교만 하면 뒤처진 쪽을 알리고 1로 끝나며 올리지 않는다', () => {
    const r = run(w);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /GitHub가 뒤처졌어요/);
    assert.equal(rev(gh, 'refs/heads/main'), c1);
  });
  check('--push는 GitHub를 빨리 감기로 올리고, 로컬에만 있는 태그는 따라 올라가지 않는다', () => {
    const r = run(w, '--push');
    assert.equal(r.code, 0, r.out);
    assert.equal(rev(gh, 'refs/heads/main'), c2);
    assert.equal(rev(gh, 'refs/tags/draft-local'), null);
    assert.equal(rev(gl, 'refs/tags/draft-local'), null);
  });
  g(w, 'tag', '-d', 'draft-local');

  // 반대로 GitHub만 앞서감(맥에서 GitHub에만 push한 경우) + GitHub에만 있는 주석 태그
  const c3 = commit(w, 'three');
  g(w, 'push', '-q', gh, 'main');
  g(w, 'tag', '-a', 'v1', '-m', 'release v1', c3);
  g(w, 'push', '-q', gh, 'refs/tags/v1');
  g(w, 'tag', '-d', 'v1');
  check('--push는 GitLab도 올리고, 주석 태그는 태그 객체 그대로 옮긴다', () => {
    const r = run(w, '--push');
    assert.equal(r.code, 0, r.out);
    assert.equal(rev(gl, 'refs/heads/main'), c3);
    assert.equal(g(gl, 'cat-file', '-t', 'refs/tags/v1'), 'tag');
    assert.equal(rev(gl, 'refs/tags/v1'), rev(gh, 'refs/tags/v1'));
  });

  // GitHub main이 보호돼 push가 거절되는 경우: 새 커밋을 가리키는 태그도 보내면 안 된다
  const c4 = commit(w, 'four');
  g(w, 'push', '-q', gl, 'main');
  g(w, 'tag', 'v2', c4);
  g(w, 'push', '-q', gl, 'refs/tags/v2');
  g(w, 'tag', '-d', 'v2');
  writeFileSync(join(gh, 'hooks', 'pre-receive'), '#!/bin/sh\nwhile read old new ref; do [ "$ref" = refs/heads/main ] && { echo "protected branch"; exit 1; }; done\nexit 0\n');
  check('main push가 거절되면 그 커밋의 태그도 보내지 않고 1로 끝난다', () => {
    const r = run(w, '--push');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /보호된 브랜치/);
    assert.equal(rev(gh, 'refs/heads/main'), c3);
    assert.equal(rev(gh, 'refs/tags/v2'), null);
    // cat-file -e는 객체가 없으면 0이 아닌 값으로 끝난다
    assert.notEqual(spawnSync('git', ['cat-file', '-e', c4], { cwd: gh }).status, 0, 'GitLab에만 있는 커밋이 GitHub에 들어가면 안 된다');
  });
  rmSync(join(gh, 'hooks', 'pre-receive'));
  check('보호가 풀리면 main과 태그가 함께 맞춰진다', () => {
    const r = run(w, '--push');
    assert.equal(r.code, 0, r.out);
    assert.equal(rev(gh, 'refs/heads/main'), c4);
    assert.equal(rev(gh, 'refs/tags/v2'), c4);
  });

  // GitLab(비공개)에만 있는 작업 브랜치와 그 커밋을 가리키는 태그
  g(w, 'checkout', '-q', '-b', 'wip');
  const p1 = commit(w, 'private work');
  g(w, 'push', '-q', gl, 'wip');
  g(w, 'tag', 'secret', p1);
  g(w, 'push', '-q', gl, 'refs/tags/secret');
  g(w, 'tag', '-d', 'secret');
  g(w, 'checkout', '-q', 'main');
  check('비공개 작업 브랜치와 그 커밋의 태그는 옮기지 않고, 남은 차이를 3으로 알린다', () => {
    const r = run(w, '--push');
    assert.equal(r.code, 3, r.out);
    assert.equal(rev(gh, 'refs/heads/wip'), null);
    assert.equal(rev(gh, 'refs/tags/secret'), null);
    assert.match(r.out, /--branch wip/);
    assert.doesNotMatch(r.out, /두 원격이 같아요/);
  });
  check('--branch=wip로 고르면 그 브랜치와 이제 브랜치에 든 태그를 옮긴다', () => {
    const r = run(w, '--push', '--branch=wip');
    assert.equal(r.code, 0, r.out);
    assert.equal(rev(gh, 'refs/heads/wip'), p1);
    assert.equal(rev(gh, 'refs/tags/secret'), p1);
  });

  // 두 쪽이 갈라짐: 덮어쓰지 않는다
  const base = g(w, 'rev-parse', 'HEAD');
  const x = commit(w, 'github side');
  g(w, 'push', '-q', gh, 'main');
  g(w, 'reset', '-q', '--hard', base);
  const y = commit(w, 'gitlab side');
  g(w, 'push', '-q', gl, 'main');
  check('갈라지면 멈추고 어느 쪽도 덮어쓰지 않는다', () => {
    const r = run(w, '--push');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /갈라졌어요/);
    assert.equal(rev(gh, 'refs/heads/main'), x);
    assert.equal(rev(gl, 'refs/heads/main'), y);
  });

  check('끝나면 임시 refs/sync/* 를 남기지 않고 내 브랜치도 그대로다', () => {
    assert.equal(g(w, 'for-each-ref', 'refs/sync'), '');
    assert.equal(g(w, 'rev-parse', 'main'), y);
  });

  check('--setup은 origin 한 번 push로 두 곳에 올라가게 하고, 다시 해도 0으로 끝난다', () => {
    const fresh = join(root, 'fresh');
    g(root, 'clone', '-q', gh, fresh);
    const r = run(fresh, '--setup');
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(g(fresh, 'remote', 'get-url', '--push', '--all', 'origin').split('\n'), [gh, gl]);
    assert.equal(g(fresh, 'remote', 'get-url', 'gitlab'), gl);
    const again = run(fresh, '--setup');
    assert.equal(again.code, 0, again.out);
    assert.deepEqual(g(fresh, 'remote', 'get-url', '--push', '--all', 'origin').split('\n'), [gh, gl]);
    // 엉뚱한 pushurl이 여러 개 있어도 두 곳으로 바로잡는다
    g(fresh, 'remote', 'set-url', '--add', '--push', 'origin', join(root, 'elsewhere.git'));
    const fixed = run(fresh, '--setup');
    assert.equal(fixed.code, 0, fixed.out);
    assert.deepEqual(g(fresh, 'remote', 'get-url', '--push', '--all', 'origin').split('\n'), [gh, gl]);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`\n${passed}개 통과`);
