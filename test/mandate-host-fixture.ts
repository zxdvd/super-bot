import type { Mandates } from '../src/store/mandates.ts';
export type CommissionFixture = { repositories: string[]; url: string };
export const criteria = ['共享库 MR', '验证 A', '验证 B'];
export const fixtureCharter = (f: CommissionFixture) => ({
  goal: '跟到两个应用可以试用',
  criteria,
  repositories: f.repositories,
  actions: ['read', 'edit', 'test', 'open-review'],
  boundaries: '保留旧配置，仅使用三个夹具仓库。',
});
export function fixtureDecision(s: ReturnType<Mandates['detail']>) {
  const children = s.children,
    repos = s.charter.repositories;
  const mr = children[0]?.result,
    verify = children[1]?.result,
    fix = children[2]?.result;
  const wait = s.items.find((i) => i.kind === 'wait');
  const create = (step: string, c: string[], repositories: string[], evidence: string[]) => ({
    action: 'create_task',
    goal: 'MANDATE_STEP_' + step,
    reason: '按已核对的事实执行 ' + step,
    criteria: c,
    acceptance: '独立保存实际检查输出与版本。',
    actions:
      step === 'VERIFY' ? ['read', 'test'] : step === 'FIX_B' ? ['edit', 'test'] : ['open-review'],
    repositories,
    evidence,
  });
  if (!mr) return create('MR', criteria.slice(0, 1), [repos[0]!], []);
  const url = new URL(children[0]!.links.mr!);
  if (!wait)
    return {
      action: 'wait',
      criteria: criteria.slice(1),
      evidence: [mr.id],
      condition: {
        kind: 'gitlab-merge',
        sourceOrigin: url.origin,
        project: url.pathname.split('/-/')[0]!.slice(1),
        number: 42,
      },
      requireCommit: true,
      goal: '在合并提交验证 A、B',
      reason: '等待原 MR 合并',
    };
  if (!verify) return create('VERIFY', criteria.slice(1), repos, [mr.id, wait.id]);
  if (verify.checks?.includes('B=FAIL') && !fix)
    return create('FIX_B', [criteria[2]!], [repos[2]!], [verify.id, wait.id]);
  const results = [mr, verify, fix ?? verify];
  return {
    action: 'finish',
    criteria,
    reason: '所有判据均有验收结果',
    evidence: [...new Set(results.map((r) => r.id))],
    conclusions: criteria.map((criterion, i) => ({
      criterion,
      resultId: results[i]!.id,
      finding: results[i]!.checks,
    })),
  };
}
