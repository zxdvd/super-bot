import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

export async function observeRecoveryPanel({ host, bot, goal }) {
  const { SUPER_BOT_TEST_PLAYWRIGHT: playwright, SUPER_BOT_TEST_BROWSER: executablePath } =
    process.env;
  assert.ok(playwright && executablePath, 'Set the Playwright and Chromium executable paths');
  const { chromium } = await import(pathToFileURL(playwright));
  const browser = await chromium.launch({
    executablePath,
    args: ['--disable-background-networking'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
    );
    // Supplement the real task response with two terminal records to exercise a crowded history.
    // The active Job and pending input below come from the isolated native host.
    const oldJobs = ['fixture-old-1', 'fixture-old-2'];
    await page.route(new URL('/api/super-bot', host.base).href, async (route) => {
      if (route.request().postDataJSON()?.payload?.action !== 'task.detail')
        return route.fallback();
      const response = await route.fetch();
      const body = await response.json();
      const value = body.result?.value;
      if (value?.task.goal === goal && value.recovery?.worker && value.recovery.jobs)
        value.recovery.jobs.push(
          ...oldJobs.map((id) => ({
            id,
            status: 'completed',
            sessionId: value.recovery.worker.sessionId,
          })),
        );
      await route.fulfill({ response, json: body });
    });
    page.setDefaultTimeout(12000);
    await page.goto(host.launchUrl, { waitUntil: 'domcontentloaded' });
    await page
      .getByRole('button', { name: 'Continue', exact: true })
      .click({ timeout: 1800 })
      .catch(() => {});
    await page
      .getByRole('navigation', { name: 'Bot', exact: true })
      .getByRole('button', { name: new RegExp('^' + bot.name + '( · |$)') })
      .click();
    await page.getByRole('button', { name: /^打开或收起当前 Bot 的工作/ }).click();
    await page.getByRole('tab', { name: '全部', exact: true }).click();
    await page
      .getByRole('region', { name: '任务列表' })
      .getByRole('button', { name: new RegExp(goal) })
      .click();
    const panel = page.getByRole('region', { name: '恢复核对', exact: true });
    const history = panel.locator('details').filter({ hasText: '原生状态与历史记录' });
    const liveNotice = (text) => panel.getByText(text, { exact: true });
    const liveJob = (id) => liveNotice(id).and(panel.locator(':scope > dl code'));
    return {
      async check({ activeJobId, terminalJobIds, pendingResult }) {
        const title = activeJobId ? '等待后台 Job 结束' : '结果待原 Worker 读取';
        await liveNotice(title).waitFor();
        assert.equal(await history.getAttribute('open'), null);
        if (activeJobId) await liveJob(activeJobId).waitFor();
        else await liveNotice('当前后台 Job').waitFor({ state: 'hidden' });
        await liveNotice('结果待读取').waitFor({ state: pendingResult ? 'visible' : 'hidden' });
        await panel.getByText(/后台工作尚未停止/).waitFor({ state: 'hidden' });
        const historyIds = [...oldJobs, ...terminalJobIds];
        for (const id of historyIds) {
          await liveJob(id).waitFor({ state: 'hidden' });
          await history.getByText(id, { exact: true }).waitFor({ state: 'attached' });
        }
        await history.locator('summary').click();
        for (const id of historyIds) await history.getByText(id, { exact: true }).waitFor();
        await history.locator('summary').click();
        console.log(
          `Web recovery panel: ${title}; current objects and collapsed history verified.`,
        );
      },
      async checkRecovered() {
        const drawer = page.getByRole('dialog', { name: '任务详情', exact: true });
        await drawer.getByRole('heading', { name: '成果 · 已接受', exact: true }).waitFor();
        await panel.waitFor({ state: 'hidden' });
        console.log('Web task detail: delivered result displayed and old recovery panel cleared.');
      },
      close: () => browser.close(),
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
