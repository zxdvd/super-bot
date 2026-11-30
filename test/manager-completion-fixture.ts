export const completionGoal = (label: string, port: number) => `COMPLETION_PROBE ${label} ${port}`;

export function completionTarget(goal: unknown) {
  if (typeof goal !== 'string') return null;
  const target = /^COMPLETION_PROBE ([a-z-]+) (\d{1,5})$/.exec(goal);
  return target ? { label: target[1]!, port: Number(target[2]) } : null;
}

export const completionReceipt = (label: string) => `publication ${label}: applied`;
export const completionText = (label: string) => `已发布并回读同一个合成对象 ${label}。`;
