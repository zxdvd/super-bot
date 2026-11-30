import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { reviewAnswer, reviewQuestion } from '../test/review-host-fixture.ts';

const head1 = '1'.repeat(40);
const head2 = '2'.repeat(40);
const mergedCommit = 'c'.repeat(40);
const project = 'fixture/docs';
const mrPath = '/api/v4/projects/fixture/docs/merge_requests/42';

const note = (id, body, author = 11) => ({
  id,
  body,
  system: false,
  resolvable: true,
  resolved: false,
  author: { id: author, username: author === 77 ? 'fixture-worker' : 'reviewer' },
});
const thread = (id, ...notes) => ({ id, notes });

async function fixture(base) {
  const key = join(base, 'local.key'),
    cert = join(base, 'local.crt');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=Review fixture',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  const mr = {
    sha: head1,
    state: 'opened',
    iid: 42,
    updated_at: '2026-11-30T00:00:00Z',
    head_pipeline: null,
  };
  const cr = {
    url: '',
    number: 43,
    project,
    status: 'NEW',
    lastUpdated: 200,
    currentPatchSet: {
      number: 2,
      revision: head1,
      approvals: [
        { type: 'Code-Review', value: '-1', by: { accountId: 13, username: 'Reviewer' } },
      ],
    },
    patchSets: [{ number: 2, revision: head1 }],
    submitRecords: [{ status: 'NOT_READY', labels: [{ label: 'Code-Review', status: 'NEED' }] }],
  };
  const sshDir = join(base, 'gerrit-fixture');
  await mkdir(sshDir);
  await writeFile(
    join(sshDir, 'ssh'),
    `#!/usr/bin/env node
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const args=process.argv.slice(2);
if(args[0]==='-G'){assert.deepEqual(args,['-G','--','127.0.0.1']);console.log('hostname 127.0.0.1\\nport 22');process.exit(0)}
assert.equal(args[args.indexOf('-p')+1],'29418');
assert.deepEqual(args.slice(args.indexOf('--')+1),['127.0.0.1','gerrit','query','--format=JSON','--current-patch-set','--patch-sets','--comments','--submit-records','--','change:43']);
console.log(readFileSync(new URL('./change.json',import.meta.url),'utf8'));
console.log(JSON.stringify({type:'stats',rowCount:1,moreChanges:false}));
`,
    { mode: 0o700 },
  );
  const threads = [];
  const counts = { writes: 0, lostReadbacks: 0 };
  let failReadback = false;
  const server = createServer(
    { key: await readFile(key), cert: await readFile(cert) },
    async (req, res) => {
      const path = decodeURIComponent(new URL(req.url, 'https://localhost').pathname);
      const json = (value, prefix = '') =>
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(prefix + JSON.stringify(value));
      const first = threads[0];
      if (req.method === 'GET') {
        if (path === mrPath)
          return json({
            ...mr,
            user_notes_count: threads.reduce((sum, t) => sum + t.notes.length, 0),
          });
        if (path === mrPath + '/discussions') return json(threads);
        if (path === mrPath + '/discussions/thread-one' && first) {
          if (failReadback) {
            failReadback = false;
            counts.lostReadbacks++;
            return res.writeHead(503).end();
          }
          return json(first);
        }
      } else if (
        req.method === 'POST' &&
        first &&
        path === mrPath + '/discussions/thread-one/notes'
      ) {
        const body = [];
        for await (const chunk of req) body.push(chunk);
        const reply = new URLSearchParams(Buffer.concat(body).toString()).get('body');
        if (!reply) return res.writeHead(400).end();
        counts.writes++;
        first.notes.push(note(1000 + counts.writes, reply, 77));
        failReadback = true;
        req.socket.destroy();
        return;
      }
      res.writeHead(404).end();
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'https://127.0.0.1:' + server.address().port;
  cr.url = origin + '/c/' + project + '/+/43';
  mr.web_url = origin + '/' + project + '/-/merge_requests/42';
  return { cert, origin, server, mr, cr, threads, counts, sshDir };
}

export async function smokeReviewWatch({
  data,
  base,
  configure,
  patch,
  launch,
  stop,
  call,
  makeBot,
  probe,
  wait,
}) {
  const f = await fixture(base);
  const roots = join(data, 'fixture-repos');
  const start = async (generation) => {
    await writeFile(join(f.sshDir, 'change.json'), JSON.stringify(f.cr));
    return launch('web', generation, {
      path: f.sshDir + ':' + process.env.PATH,
      testCa: f.cert,
      reviewFixture: true,
    });
  };
  let host, bot, last;
  const runs = (s) => s.events.filter((e) => e.kind === 'run.queued').length;
  const tasks = () => call(host, 'task.list', { botId: bot.id });
  const status = async (id) => {
    const d = await call(host, 'task.detail', { id, sessionId: bot.managerId });
    last = {
      generation: host.logPath,
      id,
      watch: d.reviewWatch,
      state: d.task.status,
      held: d.runHeld,
      run: d.run,
      events: d.events.slice(-4),
    };
    return d;
  };
  const watch = (id, test, label, attempts) =>
    wait(
      async () => {
        const d = await status(id);
        return test(d) && d;
      },
      label,
      attempts,
    );
  const restart = async (label, settings) => {
    await stop('web', true);
    if (settings) await patch('web', settings);
    // Advance only the due timestamp in the stopped test ledger. Preserve the real adapter,
    // scheduler, ownership checks, frozen batches, receipts and native session history.
    const db = new DatabaseSync(join(data, 'ledger.sqlite'));
    try {
      db.exec('UPDATE review_watches SET nextCheckAt=0 WHERE nextCheckAt IS NOT NULL');
    } finally {
      db.close();
    }
    host = await start(label);
  };
  try {
    const dirs = Object.fromEntries(['GITLAB', 'GERRIT'].map((p) => [p, join(roots, p)]));
    for (const dir of Object.values(dirs)) {
      await mkdir(dir, { recursive: true });
      execFileSync('git', ['init', '-q', dir]);
    }
    await copyFile(
      new URL('../test/review-reply-host-fixture.cjs', import.meta.url),
      join(dirs.GITLAB, 'reply.cjs'),
    );
    await writeFile(
      join(dirs.GITLAB, 'fixture.json'),
      JSON.stringify({
        cert: f.cert,
        api: f.origin + mrPath.replace('fixture/docs', 'fixture%2Fdocs'),
      }),
    );
    const settings = {
      hmr: false,
      fullAccess: true,
      allowedRoots: [roots],
      managerWakesPerHour: 100,
    };
    await configure('web', settings);
    host = await start('intake');
    bot = await makeBot(host, '持续跟进原始评审');
    await probe(host, 'select-test-model', bot.managerId);
    const submit = async (provider, url) => {
      const goal = 'REVIEW_WATCH_' + provider;
      await probe(
        host,
        'native-prompt',
        bot.managerId,
        [goal, url, dirs[provider], '请持续跟到合并，允许回复此讨论和修改工作目录。'].join('\n'),
      );
      return await wait(
        async () => (await tasks()).items.find((item) => item.goal === goal)?.id,
        'native intake ' + goal,
      );
    };
    const gl = await submit('GITLAB', f.mr.web_url);
    const ge = await submit('GERRIT', f.origin + '/c/' + project + '/+/43');
    const waiting = await watch(gl, (s) => s.reviewWatch?.state === 'open', 'GitLab baseline');
    assert.equal(waiting.reviewWatch.nextCheckAt - waiting.reviewWatch.observedAt, 300_000);
    assert.equal(waiting.runHeld, false);
    assert.equal(runs(waiting), 0);
    const question = await watch(
      ge,
      (s) => s.task.status === 'needs-input' && !s.runHeld && s.pendingQuestions?.[0],
      'Gerrit negative vote needs an owner decision',
    );
    assert.equal(question.pendingQuestions[0].question, reviewQuestion);
    assert.equal(question.reviewWatch.lastDisposition, null);
    assert.equal(question.reviewWatch.pendingCount, 1);
    await wait(
      async () =>
        (await probe(host, 'inspect-session', bot.managerId)).assistantTexts.some((text) =>
          text.includes(reviewQuestion),
        ),
      'original chat received the question',
    );
    await probe(host, 'native-prompt', bot.managerId, reviewAnswer);
    const vote = await watch(
      ge,
      (s) => s.reviewWatch?.lastDisposition && !s.runHeld,
      'initial Gerrit -1',
    );
    assert.equal(vote.result, null);
    assert.equal(runs(vote), 2);
    assert.equal(vote.binding.sessionId, question.binding.sessionId);
    assert.equal(vote.reviewWatch.pendingCount, 0);
    const readBatch = async (dir, snapshot) =>
      JSON.parse(await readFile(join(dir, snapshot.run.id + '.json'), 'utf8'));
    const votes = Object.values((await readBatch(dirs.GERRIT, vote)).facts);
    assert.equal(votes.length, 1);
    assert.match(votes[0], /Code-Review -1/);
    console.log(
      'Both native owner requests reached their providers; clean MR waits without a run, the original chat answered the Gerrit vote-only question and resumed its Worker.',
    );

    // The remaining rounds exercise an explicit short interval and a known Worker account.
    f.threads.push(thread('thread-one', note(101, 'HOLD_REVIEW_ONE')));
    await restart('round-one', {
      ...settings,
      gitLabObserverOrigin: f.origin,
      reviewPollSeconds: 8,
    });
    const first = await wait(
      async () => {
        const d = await status(gl);
        if (!d.runHeld || !d.binding?.sessionId) return;
        const native = await probe(host, 'inspect-session', d.binding.sessionId);
        return native.stalled && d;
      },
      'Worker holds the first native review turn',
      600,
    );
    const session = first.binding.sessionId;
    assert.deepEqual(f.counts, { writes: 1, lostReadbacks: 1 });
    const one = await readBatch(dirs.GITLAB, first);
    assert.match(JSON.stringify(one.facts), /HOLD_REVIEW_ONE/);
    f.threads[0].notes[0].body = 'EDIT_SAME_NOTE';
    f.threads.push(thread('thread-two', note(102, 'ROUND_TWO')));
    f.mr.head_pipeline = { id: 52, sha: head1, status: 'failed' };
    const pending = await watch(
      gl,
      (s) => s.runHeld && s.reviewWatch?.pendingCount > 0 && s.reviewWatch.version > one.version,
      'next real poll while first Worker is busy',
      1000,
    );
    assert.equal(runs(pending), 1);
    await probe(host, 'release-stalled-model', session);
    const second = await watch(
      gl,
      (s) => runs(s) === 2 && !s.runHeld && s.reviewWatch.lastDisposition,
      'edited discussion and failed CI delivered once',
      600,
    );
    const two = await readBatch(dirs.GITLAB, second);
    assert.match(JSON.stringify(two.facts), /EDIT_SAME_NOTE/);
    assert.match(JSON.stringify(two.facts), /ROUND_TWO/);
    assert.match(JSON.stringify(two.facts), /pipeline 52 failed/);
    assert.doesNotMatch(JSON.stringify(two.facts), /Fixture disposition|HOLD_REVIEW_ONE/);
    assert.equal(second.binding.sessionId, session);
    assert.equal(second.result, null);

    f.mr.sha = head2;
    f.threads.push(thread('thread-three', note(103, 'ROUND_THREE')));
    f.cr.status = 'ABANDONED';
    await restart('round-three');
    const third = await watch(
      gl,
      (s) => runs(s) === 3 && !s.runHeld && s.reviewWatch.head === head2,
      'third round after restart',
      600,
    );
    const three = await readBatch(dirs.GITLAB, third);
    assert.equal(three.head, head2);
    assert.match(JSON.stringify(three.facts), /ROUND_THREE/);
    assert.doesNotMatch(JSON.stringify(three.facts), /pipeline 52 failed/);
    assert.equal(third.result, null);
    assert.equal(third.binding.sessionId, session);
    const closed = await watch(
      ge,
      (s) =>
        s.reviewWatch.state === 'closed' &&
        s.task.status === 'blocked' &&
        !s.runHeld &&
        s.reviewWatch.nextCheckAt === null,
      'abandoned watch stops',
      600,
    );
    assert.equal(closed.result, null);
    assert.equal(closed.binding.sessionId, vote.binding.sessionId);
    assert.equal(runs(closed), 3);
    assert.equal((await readBatch(dirs.GERRIT, closed)).state, 'closed');
    assert.ok(
      !closed.events.some((e) => e.kind === 'work.report' && JSON.parse(e.data).kind === 'ready'),
    );
    console.log(
      'Three GitLab feedback batches reached the same Worker; abandoned Gerrit CR produced no ready result.',
    );

    f.mr.state = 'merged';
    f.mr.merge_commit_sha = mergedCommit;
    await restart('merge');
    const done = await watch(
      gl,
      (s) =>
        s.task.lifecycle === 'completed' &&
        !s.runHeld &&
        s.reviewWatch.nextCheckAt === null &&
        s.chatDelivery?.state === 'delivered',
      'merged exact revision accepted',
      800,
    );
    assert.equal(done.binding.sessionId, session);
    assert.equal(runs(done), 4);
    assert.equal(done.deliveredResult.id, done.result.id);
    const accepted = done.events
      .filter((e) => e.kind === 'manager.reviewed')
      .map((e) => JSON.parse(e.data));
    assert.ok(
      accepted.some(
        (decision) =>
          decision.resultId === done.result.id &&
          decision.decision === 'accept' &&
          decision.note.includes(mergedCommit),
      ),
    );
    assert.ok(done.result.checks.includes(mergedCommit));
    assert.equal((await readBatch(dirs.GITLAB, done)).commit, mergedCommit);
    assert.equal((await tasks()).total, 2);
    assert.deepEqual(f.counts, { writes: 1, lostReadbacks: 1 });
    console.log(
      'PASS merged commit',
      mergedCommit,
      'accepted; MR',
      gl,
      'Worker',
      session,
      'runs',
      runs(done),
      '; Gerrit',
      ge,
    );
  } catch (error) {
    console.error('Last DSH watch facts', last, 'fixture', base);
    throw error;
  } finally {
    f.server.closeAllConnections();
    f.server.close();
  }
}
