/** Real DSH host with the deterministic DF-14 provider in test/host-probe.ts. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { hostClient } from './host-client.mjs';
import {
  artifactDeliveryText,
  artifactDocumentPrimary,
  artifactDocumentPrimaryGoal,
  artifactGoal,
  artifactLinks,
  artifactPrimary,
  receiptReviewGoal,
} from '../test/delivery-link-fixture.ts';

export async function smokeDeliveryReceipt(host, browser, restartBeforeReceipt) {
  const call = async (action, payload = {}) => {
    const r = await (
      await host.post('/api/super-bot', {
        type: 'client-request',
        rpcId: randomUUID(),
        method: 'super-bot',
        payload: { action, ...payload },
      })
    ).json();
    assert.equal(r.result.ok, true, JSON.stringify(r.result));
    return r.result.value;
  };
  const probe = async (action, payload) => {
    const r = await (await host.post('/api/super-bot-probe', { action, ...payload })).json();
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  async function waitFor(read, label) {
    for (let i = 0; i < 180; i++) {
      const result = await read();
      if (result) return result;
      await delay(100);
    }
    assert.fail(`Timed out: ${label}`);
  }

  async function openChat(name) {
    const page = await browser.newPage();
    const base = host.base;
    try {
      await page.route('**/*', (route) =>
        new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
      );
      await page.goto(host.launchUrl, { waitUntil: 'domcontentloaded' });
      await page
        .getByRole('button', { name: 'Continue', exact: true })
        .click({ timeout: 3000 })
        .catch(() => {});
      await page.getByRole('button', { name: 'Super Bot', exact: true }).click({ timeout: 20000 });
      await page.locator('.bot-open').filter({ hasText: name }).click({ timeout: 10000 });
      await page
        .getByRole('button', { name: '打开或收起当前 Bot 的工作' })
        .waitFor({ timeout: 10000 });
      return page;
    } catch (error) {
      await page.close();
      throw error;
    }
  }

  for (const { name, goal, outcome, primary } of [
    {
      name: 'DF-14 plain result',
      goal: receiptReviewGoal,
      outcome: '已写入并回读合成事实，待你确认。',
    },
    {
      name: 'DF-14 registered review',
      goal: artifactGoal,
      outcome: artifactDeliveryText,
      primary: artifactPrimary,
    },
    {
      name: 'DF-14 registered document',
      goal: artifactDocumentPrimaryGoal,
      outcome: artifactDeliveryText,
      primary: artifactDocumentPrimary,
    },
  ]) {
    const bot = await call('bot.create', {
      requestId: randomUUID(),
      name,
      instructions: 'Synthetic files only',
    });
    const { sessionId } = await call('manager.prepare', { requestId: randomUUID(), botId: bot.id });
    const say = (text) => probe('native-prompt', { sessionId, text });
    const inspect = () => probe('inspect-session', { sessionId });
    await probe('select-test-model', { sessionId });
    const page = browser ? await openChat(name) : undefined;
    try {
      await say(goal);
      const task = await waitFor(async () => {
        const { items } = await call('task.list', { botId: bot.id });
        return items.find((item) => item.deliveredAt != null);
      }, 'Worker result delivered');
      const detail = () => call('task.detail', { id: task.id, sessionId });
      const delivered = await detail();
      const resultId = delivered.result.id;
      const workPath = `/#super-bot-task=${task.id}&resultId=${resultId}`;
      const filePath = `/api/super-bot-file?resultId=${resultId}&index=0`;
      assert.equal(delivered.chatDelivery.state, 'delivered');
      assert.equal(delivered.result.humanAcceptedAt, null);
      const receipts = (current) =>
        current.events.filter(
          (event) =>
            event.kind === 'manager.delivered' && JSON.parse(event.data).resultId === resultId,
        );
      assert.equal(receipts(delivered).length, 1);
      const { eventId, turn, endSeq, messageId } = JSON.parse(receipts(delivered)[0].data);
      const log = await inspect();
      assert.ok(log.assistantTexts.includes(outcome));
      assert.ok(
        !log.assistantTexts.some((reply) => reply.includes(workPath) || reply.includes(filePath)),
      );
      const tool = log.toolResults
        .filter((result) => !result.message.isError)
        .flatMap((result) => result.message.content)
        .filter((block) => block.type === 'text')
        .map((block) => {
          try {
            return JSON.parse(block.text)?.delivery;
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.nativeDelivery && entry.resultId === resultId);
      assert.equal(tool?.text, outcome);
      assert.equal(tool?.markdown, undefined);
      const expected = {
        taskId: task.id,
        resultId,
        links: primary ? artifactLinks : {},
        ...(primary ? { primaryLink: primary } : {}),
        nativeDelivery: true,
        deliveryText: outcome,
      };
      assert.deepEqual(
        (await call('chat.delivery', { sessionId, turn, endSeq, messageId })).deliveries,
        [expected],
      );
      assert.deepEqual(
        (await call('chat.delivery', { sessionId, turn, endSeq, messageId: 'other' })).deliveries,
        [],
      );
      assert.equal((await host.get(filePath)).status, 200);
      if (page) {
        const entry = page.getByRole('group', { name: '交付入口', exact: true });
        await entry.waitFor({ timeout: 15000 });
        const exact = entry.getByRole('link', { name: '查看完整交付', exact: true });
        assert.equal(await exact.count(), 1);
        assert.equal(await exact.getAttribute('href'), workPath);
        assert.equal(await entry.getByRole('link').count(), primary ? 2 : 1);
        if (primary)
          assert.equal(
            await entry.getByRole('link', { name: primary, exact: true }).getAttribute('href'),
            artifactLinks[primary],
          );
        await exact.click();
        await page.locator('.attention-box.result').first().waitFor({ timeout: 10000 });
        assert.ok(new URL(page.url()).hash.includes(`resultId=${resultId}`));
      }
      if (page && restartBeforeReceipt && goal === receiptReviewGoal) {
        await page.close();
        host = await restartBeforeReceipt(eventId);
        assert.equal((await detail()).chatDelivery.state, 'pending');
        const reopened = await openChat(name);
        try {
          const exact = reopened
            .getByRole('group', { name: '交付入口', exact: true })
            .getByRole('link', { name: '查看完整交付', exact: true });
          await exact.waitFor({ timeout: 15000 });
          assert.equal(await exact.getAttribute('href'), workPath);
          assert.equal((await detail()).chatDelivery.state, 'delivered');
          assert.equal(receipts(await detail()).length, 1);
          assert.deepEqual((await inspect()).assistantTexts, log.assistantTexts);
        } finally {
          await reopened.close();
        }
      }
      await say('请告诉我目前状态。');
      assert.equal(receipts(await detail()).length, 1);
      assert.equal((await detail()).run.id, delivered.run.id);
    } finally {
      await page?.close();
    }
  }
  console.log(
    `PASS exact native result receipts, linkless model replies, available attachments, one delivery per result${browser ? ', open chat entry and registered primary CR or document' : ''}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.ok(process.argv[2], 'Pass the isolated host startup log');
  await smokeDeliveryReceipt(await hostClient(process.argv[2]));
}
