import type { CheckResult, Failure, Report } from './types.ts';

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const count = (number: number) => `${number} ${number === 1 ? 'check' : 'checks'}`;

/** The part of a name that differs on every run means nothing to a reader. */
const readable = (step: string) => step.replace(/\s*\{\{unique\}\}/g, '');

function whatFailed({ step, problem }: Failure): string {
  const gone = /^no longer see (.*)$/s.exec(readable(step))?.[1];
  return `${gone ? `${gone} should be gone` : `Could not ${readable(step)}`}. ${problem}`;
}

/** For the user: one line when all is well, otherwise one line per problem. */
export function summary(report: Report, newErrors: string[] = []): string {
  const { results } = report;
  if (report.status === 'passed') {
    const retried = results.filter((result) => result.retried).length;
    const line = `YouBrokeIt: ${count(results.length)} passed (${seconds(report.ms)}${retried ? `, ${retried} only on the second try` : ''})`;
    return [line, ...newErrors.map((error) => `! New since the last check: ${error}`)].join('\n');
  }
  if (results.length === 0) return `YouBrokeIt: not checked. ${report.note ?? ''}`.trim();
  const lines = results.flatMap((result) => {
    if (result.status === 'passed') return [];
    if (result.status === 'failed') return [`✗ Broken: ${result.must}`, `  ${whatFailed(result.failure!)}`];
    return [`? ${result.status === 'needs approval' ? 'Needs your approval' : 'Not checked'}: ${result.must}`, `  ${result.note}`];
  });
  const passed = results.filter((result) => result.status === 'passed').length;
  return [`YouBrokeIt: ${passed} of ${count(results.length)} passed (${seconds(report.ms)})`, ...lines].join('\n');
}

export function failureDetails(failure: Failure): string[] {
  return [
    `Failed at step ${failure.stepNumber}: ${failure.step}`,
    `What happened: ${failure.problem}`,
    `Page: ${failure.pageUrl}`,
    ...failure.messages.map((message) => `The page says: ${message}`),
    ...failure.pageErrors.map((error) => `Page error: ${error}`),
    ...failure.serverErrors.map((error) => `Request failed: ${error}`),
    ...(failure.screenshot ? [`Screenshot: ${failure.screenshot}`] : []),
  ];
}

/** For the agent that made the change: what broke, and the rules for fixing it. */
export function forAgent(report: Report): string {
  const failed = report.results.filter((result) => result.status === 'failed');
  if (failed.length === 0 && !report.note) {
    return [
      'YouBrokeIt could not tell whether this still works:',
      ...report.results.filter(({ status }) => status !== 'passed').map(({ must, note }) => `"${must}": ${note}`),
      'If your change broke it, fix that. If the app is fine, leave the app as it is and tell the user what could not be checked, and that the check may need to be written again.',
    ].join('\n');
  }
  if (failed.length === 0) {
    return [
      `YouBrokeIt could not check the app: ${report.note ?? report.results.find((item) => item.note)?.note}`,
      'If your change stopped it from starting, fix that. If it is simply not running, start its dev server or tell the user it was not checked.',
    ].join('\n');
  }
  const describe = (result: CheckResult) =>
    [`"${result.must}" no longer works.`, ...failureDetails(result.failure!).map((line) => `  ${line}`)].join('\n');
  return [
    'YouBrokeIt tested the running app after your change. This must keep working, but does not:',
    '',
    ...failed.map(describe),
    '',
    'Fix the app, then finish as usual; the checks run again by themselves.',
    'Do not edit anything in .youbrokeit to make this pass. If the user asked for this behaviour to change, or the cause is not your change, stop and tell them.',
  ].join('\n');
}
