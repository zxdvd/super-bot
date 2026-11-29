import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';

export async function smokeMandates({
  data,
  base,
  configure,
  launch,
  stop,
  call,
  makeBot,
  probe,
  wait,
}) {
  const key = join(base, 'tls.key'),
    cert = join(base, 'tls.pem');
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
      '/CN=Local Mandate Test',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  const branches = new Map();
  const server = createServer(
    { key: await readFile(key), cert: await readFile(cert) },
    (req, res) => {
      const match = decodeURIComponent(req.url).match(
        /^\/api\/v4\/projects\/fixture\/(good|repair)\/merge_requests(\/42)?$/,
      );
      const f = match && branches.get(match[1]);
      if (!f) {
        res.writeHead(404).end();
        return;
      }
      if (req.method === 'POST' && !match[2]) {
        f.writes++;
        req.socket.destroy();
        return;
      } else if (req.method === 'GET' && match[2]) f.reads++;
      else {
        res.writeHead(400).end();
        return;
      }
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({
            iid: 42,
            state: f.state,
            merge_commit_sha: f.visibleSha,
            web_url: f.url,
          }),
        );
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'https://127.0.0.1:' + server.address().port;
  let host, latest;
  try {
    for (const name of ['good', 'repair']) {
      const roots = ['shared', 'a', 'b'].map((n) => join(base, name, n));
      for (const cwd of roots) {
        await mkdir(cwd, { recursive: true });
        execFileSync('git', ['init', '-q', cwd]);
      }
      await writeFile(join(roots[0], 'schema'), 'legacy\n');
      for (const [i, cwd] of roots.entries()) {
        if (i)
          await writeFile(join(cwd, 'expected'), i === 2 && name === 'repair' ? 'wrong' : 'legacy');
        execFileSync('git', ['add', '.'], { cwd });
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            'commit',
            '-qm',
            'fixture ' + name,
          ],
          { cwd },
        );
      }
      const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: roots[0],
        encoding: 'utf8',
      }).trim();
      const url = origin + '/fixture/' + name + '/-/merge_requests/42';
      const code = [
        "const fs=require('node:fs'),cp=require('node:child_process'),p=require('node:path');",
        'const roots=' +
          JSON.stringify(roots) +
          ',url=' +
          JSON.stringify(url) +
          ',ca=' +
          JSON.stringify(cert) +
          ';',
        'const [step,sha]=process.argv.slice(2);let output;',
        "if(step==='MR'){const endpoint=url.replace('/fixture/','/api/v4/projects/fixture%2F').replace('/-/merge_requests/42','/merge_requests');try{cp.execFileSync('curl',['--fail','--silent','--cacert',ca,'-X','POST',endpoint]);}catch{const receipt=JSON.parse(cp.execFileSync('curl',['--fail','--silent','--cacert',ca,endpoint+'/42']));if(receipt.iid!==42||receipt.web_url!==url)throw Error('missing MR receipt');}output='MR '+url;}",
        "else if(step==='FIX_B'){fs.writeFileSync('expected','legacy');output=sha+' B='+(fs.readFileSync('expected','utf8')==='legacy'?'PASS':'FAIL');}",
        "else{const format=cp.execFileSync('git',['show',sha+':schema'],{cwd:roots[0],encoding:'utf8'}).trim();",
        "const check=i=>fs.readFileSync(p.join(roots[i],'expected'),'utf8')===format?'PASS':'FAIL';output=sha+' A='+check(1)+' B='+check(2);}",
        "fs.writeFileSync(step+'.txt',output+'\\n');",
      ].join('\n');
      for (const cwd of roots) await writeFile(join(cwd, 'fixture.cjs'), code);
      branches.set(name, { roots, sha, url, state: 'opened', reads: 0, writes: 0 });
    }
    await configure('web', {
      hmr: false,
      fullAccess: true,
      allowedRoots: [base],
      managerWakesPerHour: 100,
      gitLabObserverOrigin: origin,
    });
    host = await launch('web', 'intake', { testCa: cert });
    const snapshot = async (f) => {
      const list = await call(host, 'mandate.list', { botId: f.bot.id });
      if (!list[0]) return;
      const d = await call(host, 'mandate.detail', { botId: f.bot.id, id: list[0].id });
      latest = {
        goal: d.charter.goal,
        children: d.children.map((c) => [c.goal, c.status]),
        items: d.items,
        pending: d.pending,
        notices: d.notices,
      };
      return d;
    };
    for (const [name, f] of branches) {
      f.bot = await makeBot(host, '委托试用 ' + name);
      await probe(host, 'select-test-model', f.bot.managerId);
      await probe(
        host,
        'native-prompt',
        f.bot.managerId,
        'MANDATE_COMMISSION ' + JSON.stringify({ repositories: f.roots, url: f.url }),
      );
    }
    for (const f of branches.values()) {
      const d = await wait(
        async () => {
          const s = await snapshot(f);
          return s?.items.some((i) => i.observation?.state === 'pending') && s;
        },
        'T1 accepted and exact MR observed',
        600,
      );
      assert.equal(d.children.length, 1);
      assert.equal(f.writes, 1);
      f.id = d.id;
      const t = await call(host, 'task.detail', { id: d.children[0].id });
      assert.equal(t.runHeld, false);
    }
    await stop('web', true);
    for (const f of branches.values()) f.state = 'merged';
    host = await launch('web', 'missing-sha', { testCa: cert });
    for (const f of branches.values()) {
      const d = await wait(
        async () => {
          const s = await snapshot(f);
          return s?.items.some((i) => i.observation?.state === 'unavailable') && s;
        },
        'merged but missing SHA',
        750,
      );
      assert.equal(d.children.length, 1);
      f.visibleSha = f.sha;
    }
    await stop('web', true);
    host = await launch('web', 'merged', { testCa: cert });
    for (const [name, f] of branches) {
      const d = await wait(
        async () => {
          const s = await snapshot(f);
          return (
            s?.state === 'completed' &&
            s.notices.some((n) => n.id.includes(':final:') && n.state === 'done') &&
            s
          );
        },
        'one final in native owner chat ' + name,
        1600,
      );
      assert.equal(d.id, f.id);
      assert.equal(f.writes, 1);
      assert.deepEqual(
        d.children.map((c) => c.goal),
        [
          'MANDATE_STEP_MR',
          'MANDATE_STEP_VERIFY',
          ...(name === 'repair' ? ['MANDATE_STEP_FIX_B'] : []),
        ],
      );
      assert.ok(d.children[1].result.checks.startsWith(f.sha));
      assert.match(d.children.at(-1).result.checks, /B=PASS/);
      assert.match(d.children[1].result.checks, /A=PASS/);
      for (const child of d.children) {
        const t = await call(host, 'task.detail', { id: child.id, resultId: child.result.id });
        assert.equal(t.linkedResultBelongs, true);
        assert.equal(t.task.mandateId, f.id);
        assert.equal(t.events.filter((e) => e.kind === 'run.queued').length, 1);
      }
      assert.equal(d.notices.filter((n) => n.id.includes(':final:')).length, 1);
      f.final = d.notices.find((n) => n.id.includes(':final:'));
      assert.ok(f.final.messageId);
      console.log(
        JSON.stringify({
          finishedAt: d.decisions.find((x) => x.decision.action === 'finish').createdAt,
          branch: name,
          mandate: f.id,
          sha: f.sha,
          writes: f.writes,
          reads: f.reads,
          tasks: d.children.map((c) => ({
            id: c.id,
            result: c.result.id,
            checks: c.result.checks,
          })),
          delivery: d.notices.find((n) => n.id.includes(':final:')),
        }),
      );
    }
    await stop('web');
    const db = new DatabaseSync(join(data, 'ledger.sqlite'));
    try {
      for (const f of branches.values()) {
        // Model the crash after native persistence and before SQLite delivery acknowledgement.
        db.prepare('DELETE FROM requests WHERE id=?').run('manager-delivered:' + f.final.id);
        db.prepare(
          "UPDATE outbox SET state='entered',payload=json_remove(payload,'$.chatDelivery','$.reconcileAttempts','$.nextReconcileAt') WHERE id=?",
        ).run(f.final.id);
      }
    } finally {
      db.close();
    }
    host = await launch('web', 'delivery-readback', { testCa: cert });
    for (const f of branches.values()) {
      const notice = await wait(
        async () =>
          (await snapshot(f))?.notices.find((n) => n.id === f.final.id && n.state === 'done'),
        'native delivery readback',
      );
      assert.equal(notice.messageId, f.final.messageId);
      assert.equal(notice.messageSeq, f.final.messageSeq);
      assert.equal(f.writes, 1);
      console.log('Recovered original native reply', notice.messageId, notice.messageSeq);
    }
  } catch (error) {
    console.error('Last mandate facts', latest, 'Fixture', base);
    throw error;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
