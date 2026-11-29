export const receiptReviewGoal = 'DF14_RECEIPT_PROBE：生成合成说明，交付后由我亲自验收。';
export const mirrorReviewGoal = 'MIRROR_PROGRESS_PROBE：整理合成材料，交付后由我亲自验收。';
export const artifactGoal = '请核对两条合成 MR、一个 CR 和联调方案，登记为交付物，由我亲自验收。';
export const artifactDeliveryText = '已核对两条 MR、客户端 CR 和联调方案，等待你确认。';
export const artifactEditReply = '已按要求更新这项任务的交付物。';
export const artifactLinks = {
  '后端 MR': 'https://gitlab.example.invalid/team/service/-/merge_requests/1087',
  '前端 MR !37': 'https://gitlab.example.invalid/team/web/-/merge_requests/37',
  '客户端 CR 1842763': 'https://review.example.invalid/c/client/+/1842763',
  '飞书文档 · 联调方案': 'https://example.feishu.cn/docx/synthetic-plan',
};
export const artifactPrimary = '客户端 CR 1842763';
export const artifactDocumentPrimary = '飞书文档 · 联调方案';
export const artifactDocumentPrimaryGoal = '请将这份隔离联调方案登记为首要交付入口，由我亲自验收。';
export const supplementalDoc = 'https://example.feishu.cn/docx/synthetic-notes';
export const replacementMr = 'https://gitlab.example.invalid/team/service/-/merge_requests/1092';
export const artifactReference = 'https://reference.example.invalid/guide';
export const artifactPortProbeGoal = '请联调并交付这项隔离任务的合成评审和方案，由我最终验收。';
export const artifactPortProbeTail = '确认后可把本轮核对的结论作为下一次联调的起点。';
export const artifactPortProbeText = [
  `${artifactDeliveryText} [核对后端评审](${artifactLinks['后端 MR']})`,
  '两条合并请求覆盖服务响应和网页提示。客户端评审核对了空结果、重试和错误提示。',
  '联调方案记录了模拟输入、预期返回、测试顺序以及出错时应当保存的诊断信息。',
  artifactPortProbeTail,
].join('\n\n');
export const artifactRevision = {
  text: '已完成返工并回读修订后的合成方案。',
  checks: '已核对修订版文件中的新增结论。',
  links: { '飞书文档 · 修订版方案': 'https://example.feishu.cn/docx/synthetic-revision' },
};
