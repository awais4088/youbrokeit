import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { FAILURES_FOLDER, FOLDER } from './project.ts';

const SKIPPED_FOLDERS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.next', 'dist', 'build']);
/** Notes about the project, never shown by the app. Other .md files may be app content, and Todo.tsx is code. */
const NOTES = /(^|\/)(README|CHANGELOG|CONTRIBUTING|LICENSE|CLAUDE|AGENTS|TODO)(\.(md|txt|rst))?$/i;
/** Written by the running app itself, so a change says nothing about the code. */
const WRITTEN_BY_APP = /\.(log|sqlite3?|db3?)(-(wal|shm|journal))?$/i;

export type Tree = { hash: string; newestMs: number };

function git(cwd: string, args: string[]): string {
  // A repository's own settings can name a program to run; we only want a list.
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).toString('utf8');
}

/** The top folder of the repository that `folder` is in. A home folder kept in git is not a project. */
export function repositoryOf(folder: string): string | null {
  try {
    const top = git(folder, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '');
    return top === realpathSync(homedir()) ? null : top;
  } catch {
    return null;
  }
}

const listGit = (folder: string): string[] | null => {
  try {
    return git(folder, ['ls-files', '-coz', '--exclude-standard']).split('\0').filter(Boolean);
  } catch {
    return null;
  }
};

/** Files below `root`, without asking git. Skips what can't be read, such as a database's own folder. */
function walk(root: string, dir = '', followLinks = true): string[] {
  let entries;
  try {
    entries = readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const file = dir ? `${dir}/${entry.name}` : entry.name;
    if (SKIPPED_FOLDERS.has(entry.name) || file === `${FOLDER}/${FAILURES_FOLDER}`) return [];
    if (entry.isDirectory()) return walk(root, file, followLinks);
    // Links are followed once, so that a circle of links ends.
    if (entry.isSymbolicLink() && followLinks && isFolder(path.join(root, file))) return walk(root, file, false);
    return entry.isFile() || entry.isSymbolicLink() ? [file] : [];
  });
}

const isFolder = (full: string) => statSync(full, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** The files of each part, leaving out what its own repository ignores. */
function listParts(workspace: string): string[] {
  return readdirSync(workspace, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isFile()) return [entry.name];
    if (!entry.isDirectory() || SKIPPED_FOLDERS.has(entry.name)) return [];
    const part = path.join(workspace, entry.name);
    const files = (repositoryOf(part) === part && listGit(part)) || walk(part);
    return files.map((file) => `${entry.name}/${file}`);
  });
}

/**
 * All files of the repository the project is in, because a website often depends on code in the folder next to it.
 * Without a repository, or in one that ignores the project, just the project's own files.
 */
function listFiles(root: string, workspace?: string): { base: string; files: string[] } {
  if (workspace) return { base: workspace, files: listParts(workspace) };
  const top = repositoryOf(root);
  if (top) {
    const own = path.relative(top, root).split(path.sep).join('/');
    const files = listGit(top);
    if (files && (!own || files.some((file) => file.startsWith(`${own}/`)))) return { base: top, files };
  }
  return { base: root, files: walk(root) };
}

/** Git names a repository or linked folder inside this one without its files. */
function filesInside(folder: string): string[] {
  const link = path.join(folder, '.git');
  if (!existsSync(link)) return walk(folder, '', false);
  // A worktree is another copy of the same project, not a part of it.
  if (statSync(link).isFile() && readFileSync(link, 'utf8').includes('/worktrees/')) return [];
  return listGit(folder) ?? walk(folder, '', false);
}

/** Files that count although git usually ignores them: the app's settings, and the checks themselves. */
function alwaysIncluded(base: string, own: string, files: string[]): string[] {
  const dirs = new Set(['', own]);
  for (const file of files) {
    const parts = file.split('/').slice(0, -1);
    if (parts.length > 0) dirs.add(parts[0]!);
    if (parts.length > 1) dirs.add(parts.slice(0, 2).join('/'));
  }
  const inFolder = (dir: string, wanted: RegExp) => {
    try {
      return readdirSync(path.join(base, dir)).filter((name) => wanted.test(name)).map((name) => path.posix.join(dir, name));
    } catch {
      return [];
    }
  };
  const ours = path.posix.join(own, FOLDER);
  return [
    ...[...dirs].flatMap((dir) => inFolder(dir, /^\.env/)),
    ...inFolder(ours, /^(\.env|config\.json)$/),
    ...inFolder(`${ours}/checks`, /\.json$/),
  ];
}

const MAX_PARTS = 8;

/**
 * Is `folder`, where the agent works, just the parts of one app side by side, such as "frontend" and "backend"?
 * Not if one repository holds them all (it is listed as a whole), nor if it is a folder full of projects.
 */
function isWorkspace(folder: string, root: string): boolean {
  if (path.dirname(root) !== folder || folder === realpathSync(homedir()) || repositoryOf(folder)) return false;
  const parts = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_FOLDERS.has(entry.name));
  return parts.length <= MAX_PARTS;
}

/** Changes whenever a file that could affect the app changes. Reads sizes and times, not contents. */
export function readTree(root: string, folders: string[] = []): Tree {
  const { base, files: listed } = listFiles(root, folders.filter(existsSync).map((folder) => realpathSync(folder)).find((folder) => isWorkspace(folder, root)));
  const own = path.relative(base, root).split(path.sep).join('/');
  const hash = createHash('sha256');
  const touched = new Set<string>();
  let newestMs = 0;

  const add = (file: string, mayBeFolder: boolean): void => {
    if (NOTES.test(file) || WRITTEN_BY_APP.test(file)) return;
    const full = path.join(base, file);
    const stat = statSync(full, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      if (mayBeFolder) for (const inner of filesInside(full).sort()) add(path.posix.join(file, inner), false);
      return;
    }
    hash.update(stat ? `${file}\0${stat.size}\0${stat.mtimeMs}\n` : `${file}\0gone\n`);
    touched.add(path.posix.dirname(file));
    // A moved file keeps its old modification time; the other time tells when it was moved.
    if (stat) newestMs = Math.max(newestMs, stat.mtimeMs, stat.ctimeMs);
  };
  for (const file of [...new Set([...listed, ...alwaysIncluded(base, own, listed)])].sort()) add(file, true);

  // Deleting a file leaves its mark only on the folder, and deleting that folder on the one above.
  for (const folder of [...touched]) touched.add(path.posix.dirname(folder));
  for (const folder of touched) {
    newestMs = Math.max(newestMs, statSync(path.join(base, folder), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  }
  return { hash: hash.digest('hex'), newestMs };
}
