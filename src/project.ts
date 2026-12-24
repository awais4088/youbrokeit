import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseCheck, parseConfig } from './validate.ts';
import type { Check, Config } from './types.ts';

export const FOLDER = '.youbrokeit';
export const FAILURES_FOLDER = 'last-failure';
/** Remembers which folder a record belongs to. */
const ROOT_NOTE = 'root';

/** The nearest folder at or above `start` that has been set up, or null. */
export function findRoot(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, FOLDER, 'config.json'))) return realpathSync(dir);
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Where YouBrokeIt keeps its own records. Outside the project, so editing the project can't change them. */
export function stateHome(): string {
  if (process.env.YOUBROKEIT_HOME) return process.env.YOUBROKEIT_HOME;
  const base = process.env.XDG_STATE_HOME ?? path.join(homedir(), '.local', 'state');
  return path.join(base, 'youbrokeit');
}

export function projectStateDir(root: string): string {
  const id = createHash('sha256').update(root).digest('hex').slice(0, 16);
  const dir = path.join(stateHome(), 'projects', id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const note = path.join(dir, ROOT_NOTE);
  if (!existsSync(note)) writeFileSync(note, root);
  return dir;
}

const isInside = (folder: string, parent: string) => folder === parent || folder.startsWith(parent + path.sep);

/**
 * Every set-up project an agent working in `folder` could be changing: the one it is in, and those below it.
 * Also a project that was set up here but whose settings have since disappeared, so that this can be reported.
 */
export function findProjects(folder: string): string[] {
  const here = existsSync(folder) ? realpathSync(folder) : path.resolve(folder);
  const nearest = findRoot(here);
  const records = path.join(stateHome(), 'projects');
  const known = existsSync(records)
    ? readdirSync(records).flatMap((id) => {
        const note = path.join(records, id, ROOT_NOTE);
        return existsSync(note) ? [{ root: readFileSync(note, 'utf8'), dir: path.join(records, id) }] : [];
      })
    : [];
  const found = known.filter(({ root, dir }) => {
    if (!existsSync(root)) return false;
    if (existsSync(path.join(root, FOLDER, 'config.json'))) return isInside(root, here);
    const wasProtected = Object.keys(readJson(path.join(dir, 'approvals.json'), {})).length > 0;
    return wasProtected && (isInside(root, here) || isInside(here, root));
  });
  return [...new Set([...(nearest ? [nearest] : []), ...found.map(({ root }) => root)])];
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function parseFile(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${path.basename(file)} is not valid JSON: ${(error as Error).message}`);
  }
}

export function loadConfig(root: string): Config {
  return parseConfig(parseFile(path.join(root, FOLDER, 'config.json')));
}

export type LoadedCheck = { name: string; check?: Check; error?: string };

/** Every check file. A broken file is returned with its error, so it is reported rather than ignored. */
export function loadChecks(root: string): LoadedCheck[] {
  const dir = path.join(root, FOLDER, 'checks');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => {
      const name = file.slice(0, -'.json'.length);
      try {
        return { name, check: parseCheck(name, parseFile(path.join(dir, file))) };
      } catch (error) {
        return { name, error: (error as Error).message };
      }
    });
}

/** Values for {{NAME}} in steps, from .youbrokeit/.env. */
export function loadSecrets(root: string): Record<string, string> {
  const file = path.join(root, FOLDER, '.env');
  if (!existsSync(file)) return {};
  const secrets: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) secrets[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, '$2');
  }
  return secrets;
}

export function initProject(root: string, url: string): void {
  const config = parseConfig({ url });
  const folder = path.join(root, FOLDER);
  if (existsSync(path.join(folder, 'config.json'))) throw new Error(`${FOLDER}/config.json already exists.`);
  mkdirSync(path.join(folder, 'checks'), { recursive: true });
  writeJson(path.join(folder, 'config.json'), { url: config.url });
  writeFileSync(path.join(folder, '.gitignore'), `.env\n${FAILURES_FOLDER}/\n`);
}
