import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

async function openWorkInbox(page, host, bot) {
  await page.goto(host.launchUrl, { waitUntil: 'domcontentloaded' });
  await page
    .getByRole('button', { name: 'Continue', exact: true })
    .click({ timeout: 1800 })
    .catch(() => {});
  await page
    .getByRole('navigation', { name: 'Bot', exact: true })
    .getByRole('button', { name: bot.name, exact: true })
    .click();
  await page.getByRole('button', { name: '打开或收起当前 Bot 的工作', exact: true }).click();
  await page.getByRole('tab', { name: '收件箱', exact: true }).click();
}

async function assertWaitingProject(page, f, detail, project) {
  const ongoing = page.getByRole('region', { name: '进行中的项目委托', exact: true });
  await ongoing.getByText('1', { exact: true }).waitFor();
  await ongoing.getByRole('button', { name: project }).click();
  const projectDetail = page.getByRole('region', { name: '项目委托详情', exact: true });
  const goal = projectDetail.getByRole('heading', { name: detail.charter.goal, exact: true });
  await goal.waitFor();
  await projectDetail.getByText('在合并提交验证 A、B', { exact: true }).waitFor();
  await projectDetail.getByText(/下次检查/).waitFor();
  await projectDetail.getByRole('button', { name: 'MANDATE_STEP_MR', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: '任务详情' });
  await drawer.getByRole('heading', { name: 'MANDATE_STEP_MR', exact: true }).waitFor();
  await drawer.getByRole('button', { name: '查看项目委托', exact: true }).click();
  await drawer.waitFor({ state: 'hidden' });
  await goal.waitFor();
  assert.equal(f.writes, 1);
}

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
  let host, latest, browser, page;
  try {
    const { SUPER_BOT_TEST_PLAYWRIGHT: playwright, SUPER_BOT_TEST_BROWSER: executablePath } =
      process.env;
    if (playwright && executablePath) {
      const { chromium } = await import(pathToFileURL(playwright));
      browser = await chromium.launch({ executablePath });
      page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      page.setDefaultTimeout(10000);
    }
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
    const good = branches.get('good');
    if (page) {
      const detail = await snapshot(good);
      for (let i = 0; i < 8; i++) {
        const task = await call(host, 'task.create', {
          requestId: randomUUID(),
          botId: good.bot.id,
          goal: `较新的已取消任务 ${i + 1}`,
          scope: '',
          acceptance: '',
          controlMode: 'paused',
        });
        await call(host, 'task.close', {
          requestId: randomUUID(),
          id: task.id,
          expectedRowVersion: task.rowVersion,
        });
      }
      await openWorkInbox(page, host, good.bot);
      await page.getByRole('button', { name: /较新的已取消任务 8/ }).waitFor();
      assert.equal(await page.getByRole('button', { name: /MANDATE_STEP_MR/ }).count(), 0);
      await assertWaitingProject(page, good, detail, /fixture\/good/);
      await page.getByRole('button', { name: 'Super Bot', exact: true }).click();
      await page.getByRole('button', { name: `${good.bot.name} · 继续聊天`, exact: true }).click();
      const work = page.getByRole('button', { name: '打开或收起当前 Bot 的工作', exact: true });
      await work.waitFor();
      const project = page.getByRole('region', { name: '项目委托详情', exact: true });
      if (!(await project.isVisible())) await work.click();
      await project.getByRole('heading', { name: detail.charter.goal, exact: true }).waitFor();
      const repair = branches.get('repair');
      await assert.rejects(
        call(host, 'mandate.list', {
          botId: good.bot.id,
          sessionId: repair.bot.managerId,
          view: 'active',
        }),
        /当前会话不能查看此委托/,
      );
      await openWorkInbox(page, host, repair.bot);
      await assertWaitingProject(page, repair, await snapshot(repair), /fixture\/repair/);
      assert.equal(await page.getByText('fixture/good', { exact: false }).count(), 0);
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
    if (page) {
      await openWorkInbox(page, host, good.bot);
      await assertWaitingProject(page, good, await snapshot(good), /fixture\/good/);
      await page.getByText('已读到状态，仍缺该对象确切的提交。', { exact: true }).waitFor();
      await page.screenshot({ path: join(base, 'mandate-wait.png') });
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
    if (page) {
      await openWorkInbox(page, host, good.bot);
      await page.getByRole('tab', { name: '项目委托', exact: true }).click();
      await page.getByRole('button', { name: /跟到两个应用可以试用.*已完成/ }).click();
      const project = page.getByRole('region', { name: '项目委托详情', exact: true });
      await project.getByRole('heading', { name: '项目结论', exact: true }).waitFor();
      assert.equal(await project.getByRole('button', { name: '查看成果', exact: true }).count(), 2);
      await project.getByRole('button', { name: '查看成果', exact: true }).last().click();
      const drawer = page.getByRole('dialog', { name: '任务详情' });
      await drawer.getByRole('heading', { name: 'MANDATE_STEP_VERIFY', exact: true }).waitFor();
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
    await browser?.close();
    server.closeAllConnections();
    server.close();
  }
}
