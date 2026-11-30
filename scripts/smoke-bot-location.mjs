// Exercise native navigation in real, isolated DSH hosts while one Worker stays busy.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function smokeBotLocation({ configure, launch, call, makeBot, probe, wait }) {
  const { SUPER_BOT_TEST_PLAYWRIGHT: playwright, SUPER_BOT_TEST_BROWSER: executablePath } =
    process.env;
  assert.ok(playwright && executablePath, 'Set the Playwright and Chromium executable paths');
  const { chromium } = await import(pathToFileURL(playwright));
  const browser = await chromium.launch({
    executablePath,
    args: ['--disable-background-networking'],
  });
  try {
    for (const role of ['web', 'desktop']) {
      await configure(role, { hmr: false });
      const host = await launch(role, 'bot-location');
      async function fixture(name, goal, startPaused) {
        const bot = await makeBot(host, name);
        const task = await call(host, 'task.create', {
          requestId: randomUUID(),
          botId: bot.id,
          goal,
          scope: 'Synthetic task scope',
          acceptance: 'Synthetic acceptance',
          reviewPolicy: 'human',
          startPaused,
        });
        const worker = await call(host, 'session.prepare', {
          id: task.id,
          requestId: randomUUID(),
          expectedRowVersion: task.rowVersion,
        });
        assert.equal(worker.state, 'ready');
        return { ...bot, goal, worker, taskId: task.id };
      }
      const alpha = await fixture('Synthetic Alpha', 'RELIABILITY_HOLD', false);
      const beta = await fixture('Synthetic Beta', 'Beta document', true);
      const ordinary = await probe(host, 'create-attach-session');
      await probe(host, 'select-test-model', alpha.worker.sessionId);
      const alphaDetail = () => call(host, 'task.detail', { id: alpha.taskId });
      await call(host, 'task.dispatch', {
        id: alpha.taskId,
        requestId: randomUUID(),
        expectedRowVersion: (await alphaDetail()).task.rowVersion,
      });
      const inspectAlpha = () => probe(host, 'inspect-session', alpha.worker.sessionId);
      await wait(async () => (await inspectAlpha()).stalled, 'Alpha Worker stays active');
      const beforeReturn = await alphaDetail();
      const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      // Web assets can share the host. Desktop's launcher may generate same-machine asset URLs.
      await page.route('**/*', (route) =>
        new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
      );
      page.setDefaultTimeout(10000);
      await page.goto(host.launchUrl, { waitUntil: 'domcontentloaded' });
      const button = (name) => page.getByRole('button', { name, exact: true });
      await button('Continue')
        .click({ timeout: 1800 })
        .catch(() => {});
      const nav = page.getByRole('navigation', { name: 'Bot', exact: true });
      async function selectBot(bot) {
        const row = nav.getByRole('button', { name: new RegExp('^' + bot.name + '( · |$)') });
        await row.click();
        // Let navigation settle before switching sidebar modes to inspect the native selection.
        await row.and(page.locator('button:enabled')).waitFor();
      }
      const work = page.getByRole('button', { name: /^打开或收起当前 Bot 的工作( · |$)/ });
      const drawer = page.getByRole('dialog', { name: '任务详情', exact: true });
      const expectTask = (bot) =>
        drawer.getByRole('heading', { name: bot.goal, exact: true }).waitFor();
      const chatWork = (bot) =>
        work.and(page.getByTitle(new RegExp('^' + bot.name + ' · 打开或收起工作视图')));
      async function chooseTask(bot) {
        if (await drawer.isVisible())
          await drawer.getByRole('button', { name: '关闭任务详情', exact: true }).click();
        await page.getByRole('tab', { name: '全部', exact: true }).click();
        await page
          .getByRole('region', { name: '任务列表' })
          .getByRole('button', { name: new RegExp(bot.goal) })
          .click();
        await expectTask(bot);
      }
      async function sessionRow({ sessionId, cwd }, workspace = basename(cwd)) {
        const project = page
          .locator('[data-row-key^="workspace:"][aria-expanded]')
          .filter({ hasText: workspace });
        await project.waitFor();
        if ((await project.getAttribute('aria-expanded')) === 'false') await project.click();
        return page.locator(`[data-row-key="session:${sessionId}"]`);
      }
      async function expectWorker({ worker }) {
        await button('切换到 Workspace').click();
        await (await sessionRow(worker)).and(page.locator('[aria-selected="true"]')).waitFor();
        await button('切换到 Bot').click();
      }
      async function openWorker(bot) {
        await drawer.getByRole('button', { name: '打开 Worker 会话', exact: true }).click();
        await expectWorker(bot);
      }
      const returnToChat = button('返回这个 Bot 聊天 →');
      const returnFromWorker = button(`返回 ${alpha.name}`);
      async function openMainWork(bot) {
        await button('Super Bot').click();
        await page
          .locator('.bot-row')
          .filter({ hasText: bot.name })
          .getByRole('button', { name: '工作', exact: true })
          .click();
        await returnToChat.waitFor();
      }
      async function expectExplicitChat(bot) {
        await chatWork(bot).waitFor();
        await page.getByRole('tablist', { name: '视图', exact: true }).waitFor({ state: 'hidden' });
      }

      await selectBot(alpha);
      await chatWork(alpha).waitFor();
      await work.click();
      await chooseTask(alpha);
      await openWorker(alpha);
      await returnFromWorker.waitFor();
      await selectBot(beta);
      await chatWork(beta).waitFor();
      await selectBot(alpha);
      await expectWorker(alpha).catch(async (cause) => {
        const openedManager = await chatWork(alpha).isVisible();
        const message = openedManager ? 'Alpha’s Manager reopened' : 'Alpha’s Worker did not open';
        throw new Error(`${message} when returning from Beta chat`, { cause });
      });

      await selectBot(beta);
      await chatWork(beta).waitFor();
      await work.click();
      await chooseTask(beta);
      await openWorker(beta);
      await selectBot(alpha);
      await expectWorker(alpha);
      await selectBot(beta);
      await expectWorker(beta);

      await selectBot(alpha);
      await expectWorker(alpha);
      await returnFromWorker.click();
      await expectExplicitChat(alpha);
      await returnFromWorker.waitFor({ state: 'hidden' });
      await call(host, 'sidebar.pin', { botId: alpha.id, sessionId: alpha.managerId });
      await button('切换到 Workspace').click();
      await page
        .locator(`[data-row-key="session:${alpha.managerId}"][aria-selected="true"]`)
        .first()
        .waitFor();
      const afterReturn = await alphaDetail();
      assert.equal(afterReturn.task.rowVersion, beforeReturn.task.rowVersion);
      assert.equal(afterReturn.run.id, beforeReturn.run.id);
      assert.equal(afterReturn.run.state, 'running');
      const active = await inspectAlpha();
      assert.equal(active.stalled, true);
      assert.equal(active.stalledAborted, false);

      assert.equal(
        await call(host, 'session.worker-owner', {
          sessionId: ordinary.sessionId,
          includeHistorical: true,
        }),
        null,
      );
      await (await sessionRow(ordinary, '已有会话授权探针')).click();
      await page
        .locator(`[data-row-key="session:${ordinary.sessionId}"][aria-selected="true"]`)
        .waitFor();
      await work.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: /^返回 Synthetic / }).waitFor({ state: 'hidden' });
      await button('切换到 Bot').click();
      await selectBot(beta);
      await expectWorker(beta);

      await openMainWork(alpha);
      await returnToChat.click();
      await expectExplicitChat(alpha);
      await work.click();
      await expectTask(alpha);
      await button('Super Bot').click();
      await button(`${beta.name} · 继续聊天`).click();
      await expectExplicitChat(beta);
      await work.click();
      await expectTask(beta);
      await selectBot(alpha);
      await expectTask(alpha);
      await selectBot(beta);
      await expectTask(beta);

      await openMainWork(alpha);
      await chooseTask(alpha);
      await selectBot(beta);
      await expectTask(beta);
      await openMainWork(beta);
      await chooseTask(beta);
      for (const bot of [alpha, beta]) {
        await selectBot(bot);
        await returnToChat.waitFor();
        await expectTask(bot);
      }

      const betaTask = (await call(host, 'task.detail', { id: beta.taskId })).task;
      await call(host, 'session.detach', {
        id: betaTask.id,
        requestId: randomUUID(),
        expectedRowVersion: betaTask.rowVersion,
      });
      await drawer.getByText('执行会话与高级控制', { exact: true }).click();
      await drawer.getByText('历史执行会话（1）', { exact: true }).click();
      await drawer.getByRole('button', { name: '打开第 1 个会话', exact: true }).click();
      await expectWorker(beta);
      await button(`返回 ${beta.name}`).click();
      await expectExplicitChat(beta);
      await call(host, 'sidebar.pin', { botId: beta.id, sessionId: beta.managerId });
      await button('切换到 Workspace').click();
      await page
        .locator(`[data-row-key="session:${beta.managerId}"][aria-selected="true"]`)
        .first()
        .waitFor();

      await page.close();
      console.log(
        `${role}: verified return from active and historical Workers, exact Manager sessions, active Worker continuity, ordinary sessions, and independent Bot locations.`,
      );
    }
  } finally {
    await browser.close();
  }
}
