import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { projectStateDir, readJson, writeJson } from './project.ts';
import type { Check, Config } from './types.ts';

type Approvals = Record<string, string>;

const approvalsFile = (root: string) => path.join(projectStateDir(root), 'approvals.json');

/**
 * Identifies exactly what the user approved: the sentence, the steps, and what they rely on
 * (which app, and how it signs in).
 */
export function fingerprint(check: Check, config: Config): string {
  const approved = {
    must: check.must,
    loggedOut: Boolean(check.loggedOut),
    steps: check.steps,
    url: config.url,
    login: check.loggedOut ? null : (config.login ?? null),
  };
  return createHash('sha256').update(JSON.stringify(approved)).digest('hex');
}

export function loadApprovals(root: string): Approvals {
  return readJson<Approvals>(approvalsFile(root), {});
}

export function approve(root: string, check: Check, config: Config): void {
  writeJson(approvalsFile(root), { ...loadApprovals(root), [check.name]: fingerprint(check, config) });
}

export function forget(root: string, name: string): void {
  const { [name]: _removed, ...rest } = loadApprovals(root);
  writeJson(approvalsFile(root), rest);
}

/** What the user was just asked about: exactly as they saw it, and for a short time only. */
type Shown = { at: number } & Partial<Record<Action, Approvals>>;
type Action = 'approve' | 'remove';
const SHOWN_FOR_MS = 10 * 60 * 1000;
const shownFile = (root: string) => path.join(projectStateDir(root), 'shown.json');

function loadShown(root: string): Shown {
  const shown = readJson<Shown>(shownFile(root), { at: 0 });
  return Date.now() - shown.at < SHOWN_FOR_MS ? shown : { at: 0 };
}

export function rememberShown(root: string, action: Action, items: Approvals): void {
  const shown = loadShown(root);
  writeJson(shownFile(root), { ...shown, at: Date.now(), [action]: { ...shown[action], ...items } } satisfies Shown);
}

/**
 * Refuses unless the user has just been asked about exactly this, or typed the command in a terminal.
 * `wanted` holds what each check looks like now.
 */
export function requireShown(root: string, action: Action, wanted: Approvals): void {
  if (process.stdin.isTTY) return;
  const shown = loadShown(root)[action] ?? {};
  const unseen = Object.keys(wanted).find((name) => shown[name] !== wanted[name]);
  if (unseen) {
    throw new Error(
      `The user has not been asked about "${unseen}" as it is now. Run "youbrokeit ${action} ${unseen}" as a command of its own, with nothing else in it, or have the user run it in their own terminal.`,
    );
  }
  rmSync(shownFile(root), { force: true });
}
