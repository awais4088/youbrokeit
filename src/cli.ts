import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseAgent } from './agents.ts';
import { approve, fingerprint, forget, loadApprovals, requireShown } from './approvals.ts';
import { launchBrowser } from './browser.ts';
import { requestInspect, requestRun, requestStop, serve } from './daemon.ts';
import { runHook } from './hooks.ts';
import { findProjects, findRoot, FOLDER, initProject, loadChecks, loadConfig } from './project.ts';
import { failureDetails, summary } from './report.ts';
import { runProject } from './runner.ts';
import type { Report } from './types.ts';

const HELP = `YouBrokeIt: checks what your AI broke, and sends it back to fix it

  init <url>             set up this folder, e.g. init http://localhost:3000
  inspect <path>         list what a page offers, to help write steps  [--logged-out]
  try <name...>          run checks that are still being written       [--show to watch]
  approve <name...>      run checks and, if they pass, protect them    [--all]
  run [name...]          run the approved checks                       [--json]
  remove <name...>       stop protecting and delete checks     [--all]
  stop                   close the background browser`;

function projectRoot(): string {
  const cwd = process.cwd();
  const root = findRoot(cwd) ?? findProjects(cwd).find((known) => known === cwd);
  if (!root) throw new Error('This project is not set up yet. Run: youbrokeit init http://localhost:<port>');
  return root;
}

function print(report: Report, withDetails: boolean): void {
  console.log(summary(report));
  if (withDetails) {
    for (const { name, failure, advice } of report.results) {
      if (advice) console.log(`\nWeak check: ${name}\n  ${advice}`);
      if (!failure) continue;
      console.log(`\n${name}\n${failureDetails(failure).map((line) => `  ${line}`).join('\n')}`);
      if (failure.snapshot) console.log(`  The page at that moment:\n${failure.snapshot.replace(/^/gm, '    ')}`);
    }
  }
  process.exitCode = report.status === 'passed' ? 0 : 1;
}

function requireNames(names: string[]): string[] {
  if (names.length === 0) throw new Error('Name at least one check.');
  return names;
}

async function runWhileWatching(root: string, only: string[]): Promise<Report> {
  const browser = await launchBrowser({ show: true });
  try {
    return await runProject(async () => browser, root, { only, includeUnapproved: true, withAdvice: true });
  } finally {
    await browser.close();
  }
}

async function main([command, ...args]: string[]): Promise<void> {
  const flags = new Set(args.filter((arg) => arg.startsWith('--')));
  const names = args.filter((arg) => !arg.startsWith('--'));

  switch (command) {
    case 'init': {
      if (!names[0]) throw new Error('Give the address of your app, e.g. init http://localhost:3000');
      initProject(process.cwd(), names[0]);
      console.log(`Created ${FOLDER}/. Add checks in ${FOLDER}/checks/.`);
      return;
    }
    case 'inspect': {
      if (!names[0]) throw new Error('Give a path, e.g. inspect /login');
      console.log(await requestInspect(projectRoot(), names[0], flags.has('--logged-out')));
      return;
    }
    case 'try': {
      const root = projectRoot();
      const only = requireNames(names);
      const report = flags.has('--show')
        ? await runWhileWatching(root, only)
        : await requestRun(root, { only, includeUnapproved: true, withSnapshot: true, withAdvice: true });
      return print(report, true);
    }
    case 'approve': {
      const root = projectRoot();
      const only = flags.has('--all') ? loadChecks(root).map((item) => item.name) : requireNames(names);
      const config = loadConfig(root);
      const before = loadChecks(root);
      const wanted = before.flatMap(({ name, check }) => (check && only.includes(name) ? [[name, fingerprint(check, config)]] : []));
      requireShown(root, 'approve', Object.fromEntries(wanted));
      const report = await requestRun(root, { only, includeUnapproved: true, withAdvice: true });
      for (const { name, status } of report.results) {
        const check = before.find((item) => item.name === name)?.check;
        if (status === 'passed' && check) approve(root, check, config);
      }
      print(report, true);
      console.log(report.status === 'passed' ? 'Protected from now on.' : 'Only checks that pass can be protected.');
      return;
    }
    case 'run': {
      const report = await requestRun(projectRoot(), names.length > 0 ? { only: names } : {});
      if (!flags.has('--json')) return print(report, true);
      console.log(JSON.stringify(report));
      process.exitCode = report.status === 'passed' ? 0 : 1;
      return;
    }
    case 'remove': {
      const root = projectRoot();
      const chosen = flags.has('--all') ? Object.keys(loadApprovals(root)) : requireNames(names);
      requireShown(root, 'remove', Object.fromEntries(chosen.map((name) => [name, name])));
      for (const name of chosen) {
        if (path.basename(name) !== name) throw new Error(`"${name}" is not a check name.`);
        rmSync(path.join(root, FOLDER, 'checks', `${name}.json`), { force: true });
        forget(root, name);
      }
      console.log(`No longer protected: ${chosen.join(', ')}`);
      return;
    }
    case 'stop':
      await requestStop();
      return;
    case 'daemon':
      return serve();
    case 'hook': {
      const output = await runHook(names[0] ?? '', parseAgent(names[1]), JSON.parse(readFileSync(0, 'utf8')));
      if (output) console.log(JSON.stringify(output));
      return;
    }
    default:
      console.log(HELP);
      process.exitCode = command && command !== 'help' && command !== '--help' ? 1 : 0;
  }
}

const args = process.argv.slice(2);
try {
  if (Number(process.versions.node.split('.')[0]) < 22) {
    throw new Error(`YouBrokeIt needs Node 22 or newer, and this is ${process.version}. Get it from https://nodejs.org`);
  }
  await main(args);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
