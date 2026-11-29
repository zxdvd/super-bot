// Extract the frozen watch batch from the actual current native Worker message.
import assert from 'node:assert/strict';
import type { ReviewSnapshot } from '../src/review-source.ts';

export const reviewQuestion = '评审只有 Code-Review -1，请确认是否等评审人补充理由。';
export const reviewAnswer = '请保留这个负分，等评审人补充理由再改代码。';

export function reviewFixtureBatch(
  body: string,
): ReviewSnapshot & { url: string; version: number } {
  const start = body.indexOf('Review follow-up.');
  assert.notEqual(start, -1, 'missing review section in this native Worker input');
  const json = body
    .slice(start)
    .split('\n')
    .find((line) => line.startsWith('{'));
  assert.ok(json, 'missing structured review batch in this native Worker input');
  return JSON.parse(json);
}
