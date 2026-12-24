// src/cli.ts
import { readFileSync as readFileSync3, rmSync as rmSync4 } from "node:fs";
import path7 from "node:path";

// src/agents.ts
var AGENTS = ["claude", "codex", "copilot", "cursor"];
var SHOWS_MESSAGES = { claude: true, codex: true, copilot: false, cursor: false };
function readInput(raw) {
  const folders = [process.env.CLAUDE_PROJECT_DIR, raw.cwd, ...raw.workspace_roots ?? []];
  return {
    sessionId: raw.session_id ?? raw.conversation_id,
    folders: folders.filter((folder) => Boolean(folder)),
    prompt: raw.prompt,
    interrupted: raw.status === "aborted" || raw.status === "error",
    sentBackBefore: raw.stop_hook_active === true || (raw.loop_count ?? 0) > 0,
    // Codex sends the text of a file edit as a "command". That is not something being run.
    command: raw.tool_name === "apply_patch" ? void 0 : raw.tool_input?.command ?? raw.command,
    editedFile: raw.tool_input?.file_path ?? raw.tool_input?.path ?? raw.tool_input?.notebook_path
  };
}
var NAME = "YouBrokeIt";
var RELAY = "Tell the user this in one or two plain sentences, and change nothing:";
function sendBack(agent, reason, summary2) {
  if (agent === "cursor") return { followup_message: reason };
  return { decision: "block", reason, ...summary2 && SHOWS_MESSAGES[agent] ? { systemMessage: summary2 } : {} };
}
function askUser(agent, question, command) {
  if (agent === "cursor") return { permission: "ask", user_message: question };
  if (agent === "copilot") return { permissionDecision: "ask", permissionDecisionReason: question };
  const decide = (permissionDecision, permissionDecisionReason) => ({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason }
  });
  if (agent === "claude") return decide("ask", question);
  if (!command) return null;
  return decide("deny", `${question}

Only the user can do this. Show them the check in plain words, and ask them to run this in their own terminal, in the project folder:
${command}`);
}
function writeAnswer(agent, answer, alreadyTold = false) {
  if (!answer) return null;
  if (answer.do === "send back") return sendBack(agent, answer.reason, answer.summary);
  if (answer.do === "ask user") return askUser(agent, answer.question, answer.command);
  if (SHOWS_MESSAGES[agent]) return { systemMessage: answer.summary };
  return answer.passed || alreadyTold ? null : sendBack(agent, `${RELAY}
${answer.summary}`);
}
function parseAgent(name) {
  const agent = AGENTS.find((known) => known === (name ?? "claude"));
  if (!agent) throw new Error(`Unknown agent "${name}".`);
  return agent;
}
var isOurOwnMessage = (prompt = "") => [`${NAME} tested the running app`, `${NAME} could not check the app`, RELAY].some((start) => prompt.startsWith(start));

// src/approvals.ts
import { createHash as createHash2 } from "node:crypto";
import { rmSync } from "node:fs";
import path2 from "node:path";

// src/project.ts
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// src/validate.ts
var LOCAL_HOSTS = /* @__PURE__ */ new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);
var TARGET_KEYS = /* @__PURE__ */ new Set(["role", "name", "label", "placeholder", "text", "testid", "nth"]);
var FINDERS = ["role", "label", "placeholder", "text", "testid"];
var DEFAULT_STEP_TIMEOUT_MS = 6e3;
var STEP_KEYS = {
  open: { required: [], optional: [] },
  click: { required: [], optional: ["confirm"] },
  fill: { required: ["with"], optional: [] },
  select: { required: ["option"], optional: [] },
  press: { required: [], optional: [] },
  see: { required: [], optional: ["value"] },
  "not-see": { required: [], optional: [] },
  at: { required: [], optional: [] }
};
var TARGET_STEPS = /* @__PURE__ */ new Set(["click", "fill", "select", "see", "not-see"]);
function asObject(value, what) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} must be an object.`);
  return value;
}
function requireText(value, what) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${what} must be non-empty text.`);
  return value;
}
function isLocalUrl(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return /^https?:$/.test(protocol) && (LOCAL_HOSTS.has(hostname) || /\.(localhost|test)$/.test(hostname));
  } catch {
    return false;
  }
}
var isAppPath = (value) => /^\/(?![/\\])[^\t\r\n]*$/.test(value);
function parseTarget(value, where) {
  if (typeof value === "string") return requireText(value, where);
  const target = asObject(value, where);
  for (const key of Object.keys(target)) {
    if (!TARGET_KEYS.has(key)) throw new Error(`${where} has an unknown key "${key}".`);
    if (key === "nth") {
      if (!Number.isInteger(target.nth) || target.nth < 1) throw new Error(`${where}: nth starts at 1.`);
    } else requireText(target[key], `${where}.${key}`);
  }
  if (FINDERS.filter((key) => key in target).length !== 1) {
    throw new Error(`${where} needs exactly one of: ${FINDERS.join(", ")}.`);
  }
  if ("name" in target && !("role" in target)) throw new Error(`${where}: "name" only works together with "role".`);
  return target;
}
function parseStep(value, where) {
  const step = asObject(value, where);
  const kinds = Object.keys(step).filter((key) => key in STEP_KEYS);
  if (kinds.length !== 1) throw new Error(`${where} needs exactly one of: ${Object.keys(STEP_KEYS).join(", ")}.`);
  const kind = kinds[0];
  const { required, optional } = STEP_KEYS[kind];
  for (const key of required) {
    if (typeof step[key] !== "string") throw new Error(`${where}: "${kind}" also needs "${key}" (text).`);
  }
  for (const key of Object.keys(step)) {
    if (key !== kind && !required.includes(key) && !optional.includes(key)) {
      throw new Error(`${where}: "${kind}" does not take "${key}".`);
    }
  }
  if ("confirm" in step && typeof step.confirm !== "boolean") throw new Error(`${where}: "confirm" is true or false.`);
  if ("value" in step && typeof step.value !== "string") throw new Error(`${where}: "value" must be text.`);
  if (TARGET_STEPS.has(kind)) parseTarget(step[kind], `${where}.${kind}`);
  else requireText(step[kind], `${where}.${kind}`);
  if ((kind === "open" || kind === "at") && !isAppPath(step[kind])) {
    throw new Error(`${where}: "${kind}" takes a path in the app, such as "/login".`);
  }
  return step;
}
function parseSteps(value, what) {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${what} must be a non-empty list.`);
  const steps = value.map((step, index) => parseStep(step, `${what}[${index + 1}]`));
  if (!("open" in steps[0])) throw new Error(`${what} must start with an "open" step.`);
  if (!steps.some((step) => "see" in step || "at" in step)) {
    throw new Error(`${what} must include "see" or "at"; without one it proves nothing.`);
  }
  let hasSeenSomething = false;
  steps.forEach((step, index) => {
    if ("open" in step) hasSeenSomething = false;
    if ("see" in step) hasSeenSomething = true;
    if ("not-see" in step && !hasSeenSomething) {
      throw new Error(`${what}[${index + 1}]: put a "see" before "not-see", so the page has loaded first.`);
    }
  });
  return steps;
}
function parseCheck(name, value) {
  const raw = asObject(value, "The check");
  for (const key of Object.keys(raw)) {
    if (!["must", "loggedOut", "steps"].includes(key)) throw new Error(`Unknown key "${key}".`);
  }
  if ("loggedOut" in raw && typeof raw.loggedOut !== "boolean") throw new Error('"loggedOut" is true or false.');
  return {
    name,
    must: requireText(raw.must, '"must"').replace(/\s+/g, " ").trim(),
    ...raw.loggedOut ? { loggedOut: true } : {},
    steps: parseSteps(raw.steps, "steps")
  };
}
function parseConfig(value) {
  const raw = asObject(value, "config.json");
  const url = requireText(raw.url, '"url"').replace(/\/+$/, "");
  if (!isLocalUrl(url)) {
    throw new Error(`"url" must be on this computer, such as http://localhost:3000. Checks create data, so ${url} is refused.`);
  }
  if (new URL(url).pathname !== "/") {
    throw new Error('"url" is only the address, such as http://localhost:3000. Put the path in the steps, such as "/app/login".');
  }
  const timeout = raw.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  if (typeof timeout !== "number" || timeout < 500 || timeout > 6e4) {
    throw new Error('"stepTimeoutMs" must be between 500 and 60000.');
  }
  return {
    url,
    stepTimeoutMs: timeout,
    ...raw.login === void 0 ? {} : { login: parseSteps(raw.login, "login") }
  };
}

// src/project.ts
var FOLDER = ".youbrokeit";
var FAILURES_FOLDER = "last-failure";
var ROOT_NOTE = "root";
function findRoot(start) {
  let dir = path.resolve(start);
  for (; ; ) {
    if (existsSync(path.join(dir, FOLDER, "config.json"))) return realpathSync(dir);
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
function stateHome() {
  if (process.env.YOUBROKEIT_HOME) return process.env.YOUBROKEIT_HOME;
  const base = process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state");
  return path.join(base, "youbrokeit");
}
function projectStateDir(root) {
  const id = createHash("sha256").update(root).digest("hex").slice(0, 16);
  const dir = path.join(stateHome(), "projects", id);
  mkdirSync(dir, { recursive: true, mode: 448 });
  const note = path.join(dir, ROOT_NOTE);
  if (!existsSync(note)) writeFileSync(note, root);
  return dir;
}
var isInside = (folder, parent) => folder === parent || folder.startsWith(parent + path.sep);
function findProjects(folder) {
  const here = existsSync(folder) ? realpathSync(folder) : path.resolve(folder);
  const nearest = findRoot(here);
  const records = path.join(stateHome(), "projects");
  const known = existsSync(records) ? readdirSync(records).flatMap((id) => {
    const note = path.join(records, id, ROOT_NOTE);
    return existsSync(note) ? [{ root: readFileSync(note, "utf8"), dir: path.join(records, id) }] : [];
  }) : [];
  const found = known.filter(({ root, dir }) => {
    if (!existsSync(root)) return false;
    if (existsSync(path.join(root, FOLDER, "config.json"))) return isInside(root, here);
    const wasProtected = Object.keys(readJson(path.join(dir, "approvals.json"), {})).length > 0;
    return wasProtected && (isInside(root, here) || isInside(here, root));
  });
  return [.../* @__PURE__ */ new Set([...nearest ? [nearest] : [], ...found.map(({ root }) => root)])];
}
function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}
`);
}
function parseFile(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${path.basename(file)} is not valid JSON: ${error.message}`);
  }
}
function loadConfig(root) {
  return parseConfig(parseFile(path.join(root, FOLDER, "config.json")));
}
function loadChecks(root) {
  const dir = path.join(root, FOLDER, "checks");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => file.endsWith(".json")).sort().map((file) => {
    const name = file.slice(0, -".json".length);
    try {
      return { name, check: parseCheck(name, parseFile(path.join(dir, file))) };
    } catch (error) {
      return { name, error: error.message };
    }
  });
}
function loadSecrets(root) {
  const file = path.join(root, FOLDER, ".env");
  if (!existsSync(file)) return {};
  const secrets = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) secrets[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return secrets;
}
function initProject(root, url) {
  const config = parseConfig({ url });
  const folder = path.join(root, FOLDER);
  if (existsSync(path.join(folder, "config.json"))) throw new Error(`${FOLDER}/config.json already exists.`);
  mkdirSync(path.join(folder, "checks"), { recursive: true });
  writeJson(path.join(folder, "config.json"), { url: config.url });
  writeFileSync(path.join(folder, ".gitignore"), `.env
${FAILURES_FOLDER}/
`);
}

// src/approvals.ts
var approvalsFile = (root) => path2.join(projectStateDir(root), "approvals.json");
function fingerprint(check, config) {
  const approved = {
    must: check.must,
    loggedOut: Boolean(check.loggedOut),
    steps: check.steps,
    url: config.url,
    login: check.loggedOut ? null : config.login ?? null
  };
  return createHash2("sha256").update(JSON.stringify(approved)).digest("hex");
}
function loadApprovals(root) {
  return readJson(approvalsFile(root), {});
}
function approve(root, check, config) {
  writeJson(approvalsFile(root), { ...loadApprovals(root), [check.name]: fingerprint(check, config) });
}
function forget(root, name) {
  const { [name]: _removed, ...rest } = loadApprovals(root);
  writeJson(approvalsFile(root), rest);
}
var SHOWN_FOR_MS = 10 * 60 * 1e3;
var shownFile = (root) => path2.join(projectStateDir(root), "shown.json");
function loadShown(root) {
  const shown = readJson(shownFile(root), { at: 0 });
  return Date.now() - shown.at < SHOWN_FOR_MS ? shown : { at: 0 };
}
function rememberShown(root, action, items) {
  const shown = loadShown(root);
  writeJson(shownFile(root), { ...shown, at: Date.now(), [action]: { ...shown[action], ...items } });
}
function requireShown(root, action, wanted) {
  if (process.stdin.isTTY) return;
  const shown = loadShown(root)[action] ?? {};
  const unseen = Object.keys(wanted).find((name) => shown[name] !== wanted[name]);
  if (unseen) {
    throw new Error(
      `The user has not been asked about "${unseen}" as it is now. Run "youbrokeit ${action} ${unseen}" as a command of its own, with nothing else in it, or have the user run it in their own terminal.`
    );
  }
  rmSync(shownFile(root), { force: true });
}

// src/browser.ts
import { existsSync as existsSync2 } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
function loadPlaywright() {
  const require2 = createRequire(import.meta.url);
  const vendored = new URL("./vendor/playwright-core/index.js", import.meta.url);
  return existsSync2(vendored) ? require2("./vendor/playwright-core/index.js") : require2("playwright-core");
}
async function launchBrowser({ show = false } = {}) {
  const { chromium } = loadPlaywright();
  const options = { headless: !show, slowMo: show ? 600 : 0 };
  try {
    return await chromium.launch({ ...options, channel: "chrome" });
  } catch (chromeError) {
    try {
      return await chromium.launch(options);
    } catch {
      const reason = chromeError.message.split("\n")[0];
      const installer = fileURLToPath(new URL("./vendor/playwright-core/cli.js", import.meta.url));
      throw new Error(`No browser could be started. Install Google Chrome, or run: node "${installer}" install chromium (${reason})`);
    }
  }
}

// src/daemon.ts
import { spawn } from "node:child_process";
import { createHash as createHash3 } from "node:crypto";
import { mkdirSync as mkdirSync3, statSync, unlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import path4 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/runner.ts
import { mkdirSync as mkdirSync2, rmSync as rmSync2 } from "node:fs";
import http from "node:http";
import https from "node:https";
import path3 from "node:path";

// src/seen.ts
function judge(elements, { wanted, placeOnly }) {
  const parentOf = (element) => element.assignedSlot ?? element.parentElement ?? element.getRootNode().host ?? null;
  const isShown = (element) => element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || getComputedStyle(element).display === "contents";
  const isForReaders = (style, area) => !placeOnly && (area.width <= 1 && style.overflowX !== "visible" || area.height <= 1 && style.overflowY !== "visible" || /^rect\((0px|1px)(,? \1){3}\)$/.test(style.clip) || /^inset\((50|100)%\)$/.test(style.clipPath));
  const isInReach2 = (element) => {
    let { left, right, top, bottom } = element.getBoundingClientRect();
    let position = getComputedStyle(element).position;
    for (let up = element; up; up = parentOf(up)) {
      if (up === document.body || up === document.documentElement) break;
      const style = getComputedStyle(up);
      const holds = style.position !== "static" || style.transform !== "none";
      if (up !== element && (position === "absolute" && !holds || position === "fixed" && style.transform === "none")) continue;
      const area = up.getBoundingClientRect();
      if (style.display !== "contents" && isForReaders(style, area)) return false;
      if (style.display !== "inline" && style.display !== "contents") {
        if (/auto|scroll/.test(style.overflowX) && up.scrollWidth > up.clientWidth) [left, right] = [area.left, area.right];
        else if (style.overflowX !== "visible") [left, right] = [Math.max(left, area.left), Math.min(right, area.right)];
        if (/auto|scroll/.test(style.overflowY) && up.scrollHeight > up.clientHeight) [top, bottom] = [area.top, area.bottom];
        else if (style.overflowY !== "visible") [top, bottom] = [Math.max(top, area.top), Math.min(bottom, area.bottom)];
        if (style.overflowX !== "visible" && right - left < 1) return false;
        if (style.overflowY !== "visible" && bottom - top < 1) return false;
      }
      if (up === element || holds) position = style.position;
      if (up.matches(":modal, :popover-open")) {
        position = "fixed";
        break;
      }
    }
    if (position === "fixed") return left < innerWidth && right > 0 && top < innerHeight && bottom > 0;
    return right + scrollX > 0 && bottom + scrollY > 0;
  };
  const isWord = (char = "") => /[\p{L}\p{N}]/u.test(char) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(char);
  const tidy = (text) => text.replace(/\s+/g, " ");
  const hasWords = (element, words) => {
    let text = "";
    const edges = /* @__PURE__ */ new Set([0]);
    const read = (node) => {
      if (node instanceof Text) {
        const piece = tidy(node.data);
        text += text.endsWith(" ") ? piece.trimStart() : piece;
      } else if (node instanceof Element && !/^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA)$/.test(node.tagName)) {
        if (node !== element && !isShown(node)) return;
        edges.add(text.length);
        for (const child of (node.shadowRoot ?? node).childNodes) read(child);
        edges.add(text.length);
      }
    };
    if (element instanceof HTMLInputElement) text = tidy(element.value);
    else read(element);
    edges.add(text.length);
    const page = text.toLowerCase();
    const find = tidy(words).trim().toLowerCase();
    for (let start = page.indexOf(find); start >= 0; start = page.indexOf(find, start + 1)) {
      const end = start + find.length;
      const cutsWord = (at, inner, outer) => !edges.has(at) && isWord(inner) && isWord(outer);
      const more = /^[.,]\d+/.exec(page.slice(end))?.[0];
      const cutsNumber = /\d/.test(find.at(-1)) && more !== void 0 && !/^.0{1,2}$/.test(more) && !edges.has(end);
      const cutsNumberBefore = /\d/.test(find[0]) && /\d[.,]$/.test(page.slice(Math.max(0, start - 2), start)) && !edges.has(start);
      if (cutsWord(start, find[0], page[start - 1]) || cutsWord(end, find.at(-1), page[end])) continue;
      const isNegative = /^[\d\p{Sc}]/u.test(find) && /(^|\s)[-−]$/.test(page.slice(Math.max(0, start - 2), start));
      if (cutsNumber || cutsNumberBefore || isNegative) continue;
      return true;
    }
    return false;
  };
  return elements.map((element) => isInReach2(element) && (placeOnly || isShown(element)) && (wanted === null || hasWords(element, wanted)));
}
async function seenNow(page, target, find) {
  const { nth = 1, ...rest } = typeof target === "string" ? { text: target } : target;
  const seen = await find(rest).evaluateAll(judge, { wanted: rest.text ?? null });
  return seen.filter(Boolean).length >= nth;
}
async function isInReach(found) {
  const all = await found.evaluateAll(judge, { wanted: null, placeOnly: true });
  return all.length !== 1 || all[0];
}

// src/steps.ts
var CLICKABLE = [
  "button",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "checkbox",
  "radio",
  "switch",
  "option",
  "combobox"
];
var FIELDS = ["textbox", "searchbox", "combobox", "spinbutton", "listbox", "slider"];
var FILLABLE = ["input", "textarea", "select", "[contenteditable]", ...FIELDS.map((role) => `[role=${role}]`)].join(", ");
var SLOW_OPEN_MS = 2e4;
var FULLY_LOADED_MS = 5e3;
var POLL_MS = 50;
function describeTarget(target) {
  if (typeof target === "string") return `"${target}"`;
  const { nth, role, name, label, placeholder, text, testid } = target;
  const what = role ? `${role}${name ? ` "${name}"` : ""}` : label ? `field "${label}"` : placeholder ? `field with hint "${placeholder}"` : text ? `"${text}"` : `test id "${testid}"`;
  return `${what}${nth ? ` (number ${nth})` : ""}`;
}
function describeStep(step) {
  if ("open" in step) return `open ${step.open}`;
  if ("click" in step) return `click ${describeTarget(step.click)}${step.confirm ? " and confirm" : ""}`;
  if ("fill" in step) return `fill ${describeTarget(step.fill)} with "${step.with}"`;
  if ("select" in step) return `choose "${step.option}" in ${describeTarget(step.select)}`;
  if ("press" in step) return `press ${step.press}`;
  if ("see" in step) return `see ${describeTarget(step.see)}${step.value === void 0 ? "" : ` containing "${step.value}"`}`;
  if ("not-see" in step) return `no longer see ${describeTarget(step["not-see"])}`;
  return `be at ${step.at}`;
}
function fillIn(step, values) {
  const replace = (value) => {
    if (typeof value === "string") {
      return value.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, name) => {
        const found = values[name];
        if (found === void 0) throw new MissingValueError(name);
        return found;
      });
    }
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, replace(inner)]));
    }
    return value;
  };
  return replace(step);
}
var MissingValueError = class extends Error {
  constructor(name) {
    super(`{{${name}}} has no value. Add ${name}=... to .youbrokeit/.env`);
  }
};
var visibleOnly = (found) => found.filter({ visible: true });
var anyRole = (page, roles, name) => roles.map((role) => page.getByRole(role, { name, exact: true })).reduce((all, one) => all.or(one));
var escaped = (text) => text.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
var asPattern = (text, after = "") => new RegExp(`^\\s*${escaped(text)}\\s*${after}$`);
function byObject(page, target) {
  const { role, name, label, placeholder, text, testid, nth } = target;
  const found = role ? page.getByRole(role, name ? { name, exact: true } : {}) : label ? page.getByLabel(label, { exact: true }) : placeholder ? page.getByPlaceholder(placeholder, { exact: true }) : text ? page.getByText(text) : page.getByTestId(testid);
  return nth ? visibleOnly(found).nth(nth - 1) : visibleOnly(found);
}
function fieldsNamed(page, target) {
  if (typeof target !== "string") return { exact: byObject(page, target) };
  const labelled = (name) => page.getByLabel(name, { exact: true }).and(page.locator(FILLABLE)).or(anyRole(page, FIELDS, name));
  const exact = visibleOnly(labelled(target).or(page.getByPlaceholder(target, { exact: true })));
  const marked = visibleOnly(labelled(asPattern(target, "[*:]\\s*")));
  return { exact, marked };
}
async function findField(page, target, timeout) {
  const { exact, marked } = fieldsNamed(page, target);
  const kindOf = (found) => found.evaluateAll((all) => all.map((element) => ({ tag: element.tagName, type: element.type })));
  let kinds = await kindOf(exact);
  let field = exact;
  if (kinds.length === 0) {
    await (marked ? exact.or(marked) : exact).first().waitFor({ timeout });
    kinds = await kindOf(exact);
    if (kinds.length === 0 && marked) {
      field = marked;
      kinds = await kindOf(marked);
    }
  }
  return { field, tag: kinds[0]?.tag ?? "", type: kinds[0]?.type ?? "" };
}
async function valueNow(page, target) {
  const { exact, marked } = fieldsNamed(page, target);
  for (const found of marked ? [exact, marked] : [exact]) {
    if (await found.count() > 0) return found.first().inputValue({ timeout: 1e3 }).catch(() => null);
  }
  return null;
}
async function findClickable(page, target, timeout) {
  if (typeof target !== "string") return byObject(page, target);
  const exact = visibleOnly(anyRole(page, CLICKABLE, target));
  const labels = page.locator("label").filter({ hasText: asPattern(target), visible: true });
  const look = () => exact.evaluateAll(
    (all) => all.map((element) => {
      const box = element.getBoundingClientRect();
      return {
        href: element instanceof HTMLAnchorElement ? element.href : "",
        tiny: box.width <= 1 || box.height <= 1,
        onScreen: box.right > 0 && box.left < innerWidth
      };
    })
  );
  let found = await look();
  if (found.length === 0) {
    await exact.or(labels).first().waitFor({ timeout });
    found = await look();
  }
  if (found.length > 1 && found.every(({ href }) => href && href === found[0].href)) {
    return exact.nth(Math.max(0, found.findIndex(({ onScreen }) => onScreen)));
  }
  const boxIsHidden = found.length === 0 || found.length === 1 && found[0].tiny;
  if (boxIsHidden && await labels.count() === 1) {
    const type = await labels.evaluate((label) => label.control?.type);
    if (type === "checkbox" || type === "radio") return labels;
  }
  return exact;
}
async function openPage(page, address, careful) {
  const settings = { waitUntil: "domcontentloaded", timeout: SLOW_OPEN_MS };
  const response = await page.goto(address, settings) ?? await page.reload(settings);
  await page.waitForLoadState("load", { timeout: careful ? SLOW_OPEN_MS : FULLY_LOADED_MS }).catch(() => void 0);
  if (response?.status() === 404) throw new Error("The app has no such page (error 404).");
  if (careful) await page.waitForLoadState("networkidle", { timeout: 3e3 }).catch(() => void 0);
}
async function reachable(found) {
  if (await isInReach(found)) return found;
  throw new Error("It is on the page, but is not visible to a person.");
}
async function choose(page, step, timeout) {
  const { field: list, tag } = await findField(page, step.select, timeout);
  await reachable(list);
  if (tag === "SELECT") {
    await list.selectOption({ label: step.option }, { timeout });
    return;
  }
  await list.click({ timeout });
  await visibleOnly(page.getByRole("option", { name: step.option, exact: true })).click({ timeout, noWaitAfter: true });
}
async function fill(page, step, timeout) {
  const { field: input, type } = await findField(page, step.fill, timeout);
  if (type === "file") throw new Error("Choosing a file is not possible in a check yet.");
  await (await reachable(input)).fill(step.with, { timeout });
}
async function holdsNow(page, step) {
  if ("see" in step) {
    if (step.value === void 0) return seenNow(page, step.see, (target) => byObject(page, target));
    return hasValue(await valueNow(page, step.see), step.value);
  }
  if ("not-see" in step) return !await seenNow(page, step["not-see"], (target) => byObject(page, target));
  if ("at" in step) return isAt(new URL(page.url()), step.at);
  return false;
}
function hasValue(current, wanted) {
  if (current === null) return false;
  if (wanted === "") return current === "";
  const inside = (char) => /[\p{L}\p{N}]/u.test(char ?? "");
  for (let at = current.indexOf(wanted); at >= 0; at = current.indexOf(wanted, at + 1)) {
    const cutsStart = inside(wanted[0]) && inside(current[at - 1]);
    const cutsEnd = inside(wanted.at(-1)) && inside(current[at + wanted.length]);
    if (!cutsStart && !cutsEnd) return true;
  }
  return false;
}
function isAt(url, wanted) {
  const [, path8, search, hash] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(wanted);
  const tidy = (text) => text.replace(/(.)\/$/, "$1");
  return tidy(url.pathname) === tidy(path8) && (!search || url.search === search) && (!hash || tidy(url.hash) === tidy(hash));
}
async function waitUntilHolds(page, step, timeout) {
  const deadline = Date.now() + timeout;
  while (!await holdsNow(page, step).catch(duringNavigation)) {
    if (Date.now() > deadline) throw new Error(await whatIsWrong(page, step));
    await page.waitForTimeout(POLL_MS);
  }
}
function duringNavigation(error) {
  if (/context was destroyed|navigation|frame was detached/i.test(error.message)) return false;
  throw error;
}
async function whatIsWrong(page, step) {
  if ("not-see" in step) return "It is still on the page.";
  if ("at" in step) return "The page address never changed to that.";
  if ("see" in step && step.value !== void 0) {
    const current = await valueNow(page, step.see);
    if (current !== null) return `It contains "${current}" instead.`;
  }
  return "It never appeared.";
}
var NOT_YET = /strict mode violation|Execution context was destroyed|is not visible to a person/;
async function whenSettled(page, timeoutMs, act) {
  const deadline = Date.now() + timeoutMs;
  for (; ; ) {
    try {
      return await act();
    } catch (error) {
      if (!NOT_YET.test(error.message) || Date.now() > deadline) throw error;
      await page.waitForTimeout(POLL_MS);
    }
  }
}
var runStep = (page, step, options) => whenSettled(page, options.timeoutMs, () => runOnce(page, step, options));
async function runOnce(page, step, { timeoutMs: timeout, careful }) {
  if ("open" in step) return openPage(page, step.open, careful);
  if ("fill" in step) return fill(page, step, timeout);
  if ("select" in step) return choose(page, step, timeout);
  if ("press" in step) return page.keyboard.press(step.press);
  if ("click" in step) {
    return (await reachable(await findClickable(page, step.click, timeout))).click({ timeout, noWaitAfter: true });
  }
  return waitUntilHolds(page, step, timeout);
}
function explain(error, step) {
  const message = error.message ?? String(error);
  const clashes = /strict mode violation.*resolved to (\d+) elements/s.exec(message);
  if (clashes) return `${clashes[1]} things on the page match, so it is unclear which one the check means. If the app is fine, tell the user that this check must be more specific.`;
  if (/ERR_CONNECTION|ECONNREFUSED/.test(message)) return "The app did not answer.";
  if (/intercepts pointer events/.test(message)) return "Something else on the page is covering it.";
  if (/element is not enabled/.test(message)) return "It is there but disabled.";
  if (/Timeout .*exceeded/.test(message)) {
    if ("open" in step) return "The page did not finish loading.";
    return "It never appeared.";
  }
  return message.split("\n")[0].slice(0, 300);
}

// src/stay-local.ts
var guards = /* @__PURE__ */ new WeakMap();
var leadsAway = (url) => /^https?:/.test(url) && !isLocalUrl(url);
async function startGuard(browser) {
  const session = await browser.newBrowserCDPSession();
  const abandon = /* @__PURE__ */ new Map();
  session.on("Fetch.requestPaused", async ({ requestId, frameId, request }) => {
    try {
      if (leadsAway(request.url)) {
        const { targetInfo } = await session.send("Target.getTargetInfo", { targetId: frameId }).catch(() => ({ targetInfo: null }));
        if (targetInfo?.type === "page") {
          await session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
          const host = new URL(request.url).host;
          abandon.get(targetInfo.browserContextId ?? "")?.(`The app led to ${host}, which is not on this computer, so the check was stopped there.`);
          return;
        }
      }
      await session.send("Fetch.continueRequest", { requestId });
    } catch {
    }
  });
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] });
  return { session, abandon };
}
async function stayLocal(browser, context, page, abandon) {
  let guard = guards.get(browser);
  if (!guard) {
    guard = startGuard(browser);
    guards.set(browser, guard);
  }
  const { abandon: abandons } = await guard;
  const own = await context.newCDPSession(page);
  const { targetInfo } = await own.send("Target.getTargetInfo");
  const id = targetInfo.browserContextId;
  abandons.set(id, abandon);
  context.on("close", () => abandons.delete(id));
}

// src/watch.ts
var MAX_NOTED = 3;
var QUIET_MS = 100;
var describe = (request) => `${request.method()} ${new URL(request.url()).pathname}`;
var endpoint = (request) => `${request.method()} ${request.url().split("?")[0]}`;
var isAppRequest = (request) => ["document", "fetch", "xhr", "script"].includes(request.resourceType());
var PageWatch = class {
  /** Mistakes in the page's own code that nothing caught. */
  pageErrors = [];
  /** Requests the app's server refused or failed. They explain many failures. */
  refused = [];
  /** Saves that failed after the check first did something. */
  failedSaves = [];
  /** Requests that failed inside the server. */
  crashes = [];
  /** What the server said about the page itself, such as 200 or 500. */
  pageStatus = 0;
  /** The server asked us to slow down. */
  limited = false;
  /** The server was gone for a moment, as while it restarts. */
  outage = false;
  /** The check has done more than open a page. */
  acted = false;
  /** The server said no to something the check did. */
  wasRefused = false;
  /** How many signs of trouble there were, harmless ones included. */
  troubles = 0;
  /** An "are you sure?" that the check answers has not come up. */
  unansweredQuestion = false;
  unanswered = /* @__PURE__ */ new Set();
  /** Requests that stay open for as long as the page does, waiting for news. */
  endless = /* @__PURE__ */ new Set();
  page;
  constructor(page) {
    this.page = page;
    page.on("console", (message) => this.troubles += Number(message.type() === "error"));
    page.on("pageerror", () => this.troubles += 1);
    page.on("pageerror", (error) => this.note(this.pageErrors, error.message.split("\n")[0].slice(0, 300)));
    page.on("request", (request) => {
      if (isAppRequest(request) && !this.endless.has(endpoint(request))) this.unanswered.add(request);
    });
    page.on("requestfinished", (request) => this.unanswered.delete(request));
    page.on("requestfailed", (request) => {
      this.unanswered.delete(request);
      const reason = request.failure()?.errorText ?? "";
      if (isAppRequest(request) && isLocalUrl(request.url()) && /CONNECTION_|EMPTY_RESPONSE/.test(reason)) this.outage = true;
      if (this.isSave(request) && !/ABORTED/.test(reason)) this.note(this.failedSaves, `no answer to ${describe(request)}`);
    });
    page.on("response", (response) => {
      const request = response.request();
      const status = response.status();
      if (response.headers()["content-type"]?.includes("text/event-stream")) this.unanswered.delete(request);
      if (status === 429) this.limited = true;
      if (status >= 502 && status <= 504 && isAppRequest(request) && isLocalUrl(request.url())) this.outage = true;
      if (request.isNavigationRequest() && request.frame() === page.mainFrame() && (status < 300 || status >= 400)) this.pageStatus = status;
      if (status < 400 || !isAppRequest(request)) return;
      this.troubles += 1;
      const text = `${status} from ${describe(request)}`;
      this.note(this.refused, text);
      if (this.isSave(request)) this.wasRefused = true;
      if (status < 500 || !isLocalUrl(request.url())) return;
      this.note(this.crashes, text);
      if (this.isSave(request)) this.note(this.failedSaves, text);
    });
  }
  note(list, text) {
    if (list.length < MAX_NOTED && !list.includes(text)) list.push(text);
  }
  isSave(request) {
    return this.acted && isAppRequest(request) && !["GET", "HEAD", "OPTIONS"].includes(request.method()) && isLocalUrl(request.url());
  }
  expectQuestion() {
    this.unansweredQuestion = true;
    this.page.once("dialog", (dialog) => {
      this.unansweredQuestion = false;
      dialog.accept().catch(() => void 0);
    });
  }
  /** Parts of the app's code that are still loading count only if asked: some dev servers send hundreds. */
  isWaiting(alsoForCode = false) {
    return [...this.unanswered].some((request) => alsoForCode || request.resourceType() !== "script");
  }
  /** Waits until nothing has been asked or loaded for a moment. False if that didn't happen in time. */
  async untilQuiet(limitMs) {
    const deadline = Date.now() + limitMs;
    let quietSince = Date.now();
    while (Date.now() - quietSince < QUIET_MS) {
      if (Date.now() > deadline) return false;
      await this.page.waitForTimeout(25);
      if (this.isWaiting(true)) quietSince = Date.now();
    }
    return true;
  }
  async untilAnswered(limitMs, alsoForCode = false) {
    const deadline = Date.now() + limitMs;
    while (this.isWaiting(alsoForCode) && Date.now() < deadline) await this.page.waitForTimeout(50);
    if (!this.isWaiting(alsoForCode)) return;
    for (const request of this.unanswered) {
      if (request.method() !== "GET" || request.resourceType() === "script") continue;
      this.endless.add(endpoint(request));
      this.unanswered.delete(request);
    }
  }
  allErrors() {
    return [...this.pageErrors.map((text) => `The page reported: ${text}`), ...this.crashes.map((text) => `The server failed: ${text}`)];
  }
};

// src/runner.ts
var MAX_PARALLEL = 4;
var APP_WAIT_MS = 6e3;
var MAX_MESSAGES = 3;
var UNANSWERED_WAIT_MS = 15e3;
var LAST_ANSWER_MS = 1500;
var RESTART_MS = 1e4;
var SNAPSHOT_CHARS = 4e3;
var LONGEST_TIMER_MS = 2 ** 31 - 1;
function answersOnce(url) {
  return new Promise((resolve) => {
    const get = url.startsWith("https:") ? https.get : http.get;
    const request = get(url, { rejectUnauthorized: false, timeout: APP_WAIT_MS }, (response) => {
      response.destroy();
      resolve(true);
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(false));
  });
}
async function appAnswers(url, waitMs = APP_WAIT_MS) {
  const deadline = Date.now() + waitMs;
  while (!await answersOnce(url)) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return true;
}
function hideSecrets(text, secrets) {
  const spellings = Object.entries(secrets).filter(([, value]) => value.length >= 4).flatMap(([name, value]) => {
    const inAddress = encodeURIComponent(value);
    const inForm = new URLSearchParams({ value }).toString().slice("value=".length);
    return [value, inAddress, inForm, JSON.stringify(value).slice(1, -1)].map((spelling) => ({ name, spelling }));
  }).sort((a, b) => b.spelling.length - a.spelling.length);
  return spellings.reduce((result, { name, spelling }) => result.replaceAll(spelling, `{{${name}}}`), text);
}
async function doStep(page, step, options, watch) {
  const patienceMs = options.careful ? UNANSWERED_WAIT_MS : options.timeoutMs;
  if ("open" in step && page.url() !== "about:blank") {
    await page.waitForTimeout(options.careful ? 500 : 100);
    await watch.untilAnswered(patienceMs);
  }
  if (isAboutAbsence(step) && !await watch.untilQuiet(patienceMs) && !options.careful) {
    throw new Error("The page was still loading.");
  }
  try {
    await runStep(page, step, options);
  } catch (error) {
    if (!options.careful || !watch.isWaiting(true)) throw error;
    await watch.untilAnswered(patienceMs, true);
    await runStep(page, step, options);
  }
  if ("open" in step || isJudging(step)) rejectErrorPage(watch);
}
var isJudging = (step) => "see" in step || "not-see" in step || "at" in step;
var isAboutAbsence = (step) => "not-see" in step || "see" in step && step.value === "";
var isActing = (step) => "click" in step || "press" in step;
function rejectErrorPage(watch) {
  if (watch.pageStatus >= 500) throw new Error(`The server answered with error ${watch.pageStatus}.`);
}
async function rejectAfterthoughts(page, last, options, watch, troublesBefore) {
  const errorsBefore = watch.pageErrors.length;
  const address = page.url();
  await page.waitForTimeout(50);
  await watch.untilAnswered(LAST_ANSWER_MS);
  rejectErrorPage(watch);
  if (watch.failedSaves.length > 0) throw new Error(`The page looked right, but the app could not save it: ${watch.failedSaves[0]}.`);
  if (watch.unansweredQuestion) throw new Error('The app no longer asks "are you sure?".');
  const { hasErrorScreen, isBlank } = await whenSettled(
    page,
    options.timeoutMs,
    () => page.evaluate(() => ({
      hasErrorScreen: document.querySelector("vite-error-overlay") !== null,
      isBlank: !document.body?.innerText.trim() && ![...document.body?.querySelectorAll("*") ?? []].some((item) => item.shadowRoot || item.matches("img, svg, canvas, video, iframe, input, button"))
    }))
  );
  if (hasErrorScreen) throw new Error("The dev server shows an error instead of the app.");
  if (isBlank) await untilNotBlank(page, options.timeoutMs, watch);
  if (isAboutAbsence(last)) await runStep(page, last, options);
  const hadTrouble = page.url() === address && (watch.wasRefused || watch.troubles > troublesBefore);
  if (hadTrouble) await page.waitForTimeout(100);
  if ((watch.pageErrors.length > errorsBefore || hadTrouble) && isJudging(last)) {
    await runStep(page, last, { ...options, timeoutMs: 300 }).catch((error) => {
      throw "see" in last ? new Error("It was there for a moment, and then disappeared again.") : error;
    });
  }
}
async function untilNotBlank(page, limitMs, watch) {
  await watch.untilAnswered(limitMs, true);
  const hasContent = () => Boolean(document.body?.innerText.trim() || document.body?.querySelector("img, svg, canvas, video, iframe, input, button"));
  await page.waitForFunction(hasContent, void 0, { timeout: limitMs }).catch(() => {
    throw new Error("The page went blank.");
  });
}
async function findWeakness(page, steps, index) {
  if (index !== steps.findLastIndex(isActing)) return void 0;
  const after = steps.slice(index + 1).filter(isJudging);
  if (after.length === 0) return "It ends with a click, and nothing looks at what the click did.";
  await page.waitForTimeout(300);
  for (const step of after) {
    if (!await holdsNow(page, step).catch(() => false)) return void 0;
  }
  const what = after.map(describeStep).join(", ");
  return `Before the last click, this was already true: ${what}. So the check would pass even if the click did nothing. Look for something new, or use {{unique}}.`;
}
async function shownMessages(page) {
  const alerts = page.locator("[role=alert], [aria-live=assertive]").filter({ visible: true });
  const texts = await alerts.allInnerTexts().catch(() => []);
  return texts.map((text) => text.replace(/\s+/g, " ").trim().slice(0, 200)).filter(Boolean).slice(0, MAX_MESSAGES);
}
var OUT_OF_TIME = "YouBrokeIt ran out of time before this could be checked.";
async function attempt(browser, session, name, steps, options) {
  const { config, deadline } = session;
  if (Date.now() >= deadline) return { unsure: OUT_OF_TIME };
  const context = await browser.newContext({
    baseURL: config.url,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
    // clicks wait for animations to end
    ...options.state ? { storageState: options.state } : {}
  });
  let stop = () => void 0;
  const stopped = new Promise((resolve) => stop = (reason) => resolve({ unsure: reason }));
  const alarm = setTimeout(() => stop(OUT_OF_TIME), Math.min(deadline - Date.now(), LONGEST_TIMER_MS));
  try {
    const work = followSteps(browser, context, session, name, steps, options, (reason) => {
      stop(reason);
      void context.close().catch(() => void 0);
    });
    work.catch(() => void 0);
    return await Promise.race([stopped, work]);
  } finally {
    clearTimeout(alarm);
    await Promise.race([context.close().catch(() => void 0), new Promise((resolve) => setTimeout(resolve, 2e3).unref())]);
  }
}
async function followSteps(browser, context, session, name, steps, options, abandon) {
  const { config, secrets } = session;
  const values = { ...secrets, unique: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` };
  let page = await context.newPage();
  await stayLocal(browser, context, page, abandon);
  let watch = new PageWatch(page);
  let newTab;
  context.on("page", (opened) => newTab = opened);
  const restored = options.state?.tab && await restoreTab(page, options.state.tab);
  const stepOptions = { timeoutMs: options.careful ? config.stepTimeoutMs : config.stepTimeoutMs / 3, careful: options.careful };
  let advice;
  let signInPath;
  for (const [index, step] of steps.entries()) {
    const troublesBefore = watch.troubles;
    try {
      const filled = fillIn(step, values);
      if (options.withAdvice) advice ??= await findWeakness(page, steps.map((item) => fillIn(item, values)), index);
      if (!("open" in step)) watch.acted = true;
      if ("click" in step && step.confirm) watch.expectQuestion();
      await doStep(page, filled, stepOptions, watch).catch(async (error) => {
        if (!newTab || newTab === page || newTab.isClosed()) throw error;
        page = newTab;
        watch = new PageWatch(page);
        await doStep(page, filled, stepOptions, watch);
      });
      if (index === 0) await restored?.dispose();
      if (options.keepState && "fill" in step) signInPath ??= new URL(page.url()).pathname;
      if (index === steps.length - 1 && !options.keepState) await rejectAfterthoughts(page, filled, stepOptions, watch, troublesBefore);
    } catch (error) {
      if (error instanceof MissingValueError) return { unsure: error.message };
      if (watch.limited) return { unsure: "The app is limiting requests (error 429). Raise its rate limit for local development." };
      return { failure: await describeFailure(page, session, name, step, index, error, watch, options), outage: watch.outage };
    }
  }
  if (options.keepState) return { state: { ...await saveSession(context, page), ...signInPath ? { signInPath } : {} } };
  return { errors: watch.allErrors().map((text) => hideSecrets(text, secrets)), ...advice ? { advice: hideSecrets(advice, secrets) } : {} };
}
async function describeFailure(page, { secrets, root }, name, step, index, error, watch, options) {
  const failure = {
    step: describeStep(step),
    stepNumber: index + 1,
    problem: hideSecrets(explain(error, step), secrets),
    pageUrl: hideSecrets(page.url(), secrets),
    messages: (await shownMessages(page)).map((text) => hideSecrets(text, secrets)),
    pageErrors: watch.pageErrors.map((text) => hideSecrets(text, secrets)),
    serverErrors: watch.refused.map((text) => hideSecrets(text, secrets))
  };
  if (!options.careful) return failure;
  const file = path3.join(root, FOLDER, FAILURES_FOLDER, `${name}.png`);
  mkdirSync2(path3.dirname(file), { recursive: true });
  const saved = await page.screenshot({ path: file, timeout: 5e3 }).then(() => true, () => false);
  if (saved) failure.screenshot = file;
  if (options.withSnapshot) {
    const snapshot = await page.locator("body").ariaSnapshot({ timeout: 3e3 }).catch(() => "");
    failure.snapshot = hideSecrets(snapshot, secrets).slice(0, SNAPSHOT_CHARS);
  }
  return failure;
}
async function saveSession(context, page) {
  const tab = await page.evaluate(() => ({ origin: location.origin, items: { ...sessionStorage } })).catch(() => void 0);
  return { ...await context.storageState({ indexedDB: true }), ...tab ? { tab } : {} };
}
var restoreTab = (page, tab) => page.addInitScript((saved) => {
  if (location.origin !== saved.origin) return;
  for (const [key, value] of Object.entries(saved.items)) sessionStorage.setItem(key, value);
}, tab);
async function attemptTwice(browser, session, name, steps, options) {
  const first = await attempt(browser, session, name, steps, { ...options, careful: false });
  if (!first.failure) return { ...first, retried: false };
  return { ...await attemptPatiently(browser, session, name, steps, options), retried: true };
}
async function attemptPatiently(browser, session, name, steps, options) {
  const giveUpAt = Math.min(Date.now() + RESTART_MS, session.deadline - 2 * RESTART_MS);
  for (; ; ) {
    const outcome = await attempt(browser, session, name, steps, { ...options, careful: true });
    if (!outcome.failure || !outcome.outage || Date.now() > giveUpAt) return outcome;
    await new Promise((resolve) => setTimeout(resolve, 1e3));
    await appAnswers(session.config.url, RESTART_MS);
  }
}
async function inParallel(items, limit, work) {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== void 0; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
function overall(results) {
  for (const status of ["failed", "needs approval", "not checked"]) {
    if (results.some((result) => result.status === status)) return status;
  }
  return results.length > 0 ? "passed" : "not checked";
}
function sortOut(root, config, options) {
  const approvals = loadApprovals(root);
  const loaded = loadChecks(root);
  const wanted = (name) => !options.only || options.only.includes(name);
  const toRun = [];
  const results = [];
  const add = (name, must, status, note) => results.push({ name, must, status, note, ms: 0, retried: false });
  for (const { name, check, error } of loaded.filter((item) => wanted(item.name))) {
    if (!check) add(name, name, approvals[name] ? "needs approval" : "not checked", `The check file is broken. ${error}`);
    else if (options.includeUnapproved || approvals[name] === fingerprint(check, config)) toRun.push(check);
    else add(name, check.must, "needs approval", approvals[name] ? "It changed since you approved it." : "You have not approved it yet.");
  }
  for (const name of Object.keys(approvals).filter(wanted)) {
    if (!loaded.some((item) => item.name === name)) add(name, name, "needs approval", "An approved check was removed.");
  }
  for (const name of options.only ?? []) {
    if (!loaded.some((item) => item.name === name) && !approvals[name]) add(name, name, "not checked", "There is no such check.");
  }
  return { toRun, results };
}
async function runProject(getBrowser, root, options = {}) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let config;
  try {
    config = loadConfig(root);
  } catch (error) {
    return { status: "not checked", ms: elapsed(), results: [], note: `config.json: ${error.message}` };
  }
  const { toRun, results } = sortOut(root, config, options);
  const finish = (note) => ({
    status: overall(results),
    ms: elapsed(),
    results: results.sort((a, b) => a.name.localeCompare(b.name)),
    ...note ? { note } : {}
  });
  if (toRun.length === 0) return finish(results.length === 0 ? "There are no checks yet." : void 0);
  const skipAll = (note) => {
    for (const { name, must } of toRun) results.push({ name, must, status: "not checked", note, ms: 0, retried: false });
    return finish(note);
  };
  if (!await appAnswers(config.url, options.appWaitMs)) return skipAll(`The app is not answering at ${config.url}.`);
  let browser;
  try {
    browser = await getBrowser();
  } catch (error) {
    return skipAll(error.message);
  }
  const session = { config, secrets: loadSecrets(root), root, deadline: options.deadline ?? Infinity };
  rmSync2(path3.join(root, FOLDER, FAILURES_FOLDER), { recursive: true, force: true });
  const signIn = (steps) => attemptTwice(browser, session, "login", steps, { keepState: true, withSnapshot: options.withSnapshot });
  const sharedLogin = config.login && toRun.some((check) => !check.loggedOut) ? signIn(config.login) : void 0;
  const add = (check, status, ms, retried, extra = {}) => results.push({ name: check.name, must: check.must, status, ms: Math.round(ms), retried, ...extra });
  const toRetry = [];
  const signedOut = [];
  const run = async (check, careful, earlierMs = 0) => {
    const checkStarted = performance.now();
    const ms = () => earlierMs + performance.now() - checkStarted;
    try {
      let state;
      if (config.login && sharedLogin && !check.loggedOut) {
        const signedIn = await (careful ? signIn(config.login) : sharedLogin);
        if (signedIn.unsure) return void add(check, "not checked", ms(), false, { note: signedIn.unsure });
        if (signedIn.failure) {
          const failure = { ...signedIn.failure, step: `sign in (${signedIn.failure.step})` };
          return void add(check, "failed", ms(), true, { failure });
        }
        state = signedIn.state;
      }
      const tryIt = careful ? attemptPatiently : attempt;
      const outcome = await tryIt(browser, session, check.name, check.steps, {
        careful,
        state,
        withSnapshot: options.withSnapshot,
        withAdvice: options.withAdvice
      });
      if (outcome.unsure) add(check, "not checked", ms(), careful, { note: outcome.unsure });
      else if (!outcome.failure) add(check, "passed", ms(), careful, { errors: outcome.errors, advice: outcome.advice });
      else if (careful) add(check, "failed", ms(), true, { failure: outcome.failure });
      else {
        const isSignedOut = state?.signInPath !== void 0 && new URL(outcome.failure.pageUrl, config.url).pathname === state.signInPath;
        (isSignedOut ? signedOut : toRetry).push({ check, ms: ms() });
      }
    } catch (error) {
      const note = `The browser had a problem: ${error.message.split("\n")[0]}`;
      add(check, "not checked", ms(), careful, { note });
    }
  };
  const ordered = [...toRun].sort((a, b) => Number(Boolean(b.loggedOut)) - Number(Boolean(a.loggedOut)));
  await inParallel(ordered, MAX_PARALLEL, (check) => run(check, false));
  await inParallel(toRetry, MAX_PARALLEL, ({ check, ms }) => run(check, true, ms));
  await inParallel(signedOut, 1, ({ check, ms }) => run(check, true, ms));
  if (results.some((result) => result.status === "failed") && !await appAnswers(config.url)) {
    for (const result of results) {
      if (result.status !== "failed") continue;
      result.status = "not checked";
      result.note = `The app stopped answering at ${config.url}.`;
      delete result.failure;
    }
  }
  return finish();
}
async function inspectPage(browser, root, pagePath, loggedOut) {
  if (!isAppPath(pagePath)) throw new Error("Give a path in the app, such as /login.");
  const config = loadConfig(root);
  const session = { config, secrets: loadSecrets(root), root, deadline: Infinity };
  let state;
  if (config.login && !loggedOut) {
    const signedIn = await attemptTwice(browser, session, "login", config.login, { keepState: true });
    if (signedIn.unsure) throw new Error(signedIn.unsure);
    if (signedIn.failure) throw new Error(`Signing in failed at "${signedIn.failure.step}": ${signedIn.failure.problem}`);
    state = signedIn.state;
  }
  const context = await browser.newContext({ baseURL: config.url, ignoreHTTPSErrors: true, ...state ? { storageState: state } : {} });
  let left;
  try {
    const page = await context.newPage();
    await stayLocal(browser, context, page, (reason) => left = reason);
    await runStep(page, { open: pagePath }, { timeoutMs: config.stepTimeoutMs, careful: true }).catch((error) => {
      throw left ? new Error(left.replace("the check was stopped there", "it was not opened")) : error;
    });
    const snapshot = await page.locator("body").ariaSnapshot();
    return `Page: ${new URL(page.url()).pathname}
${hideSecrets(snapshot, session.secrets).slice(0, SNAPSHOT_CHARS * 3)}`;
  } finally {
    await context.close();
  }
}

// src/daemon.ts
var IDLE_MS = 10 * 60 * 1e3;
var START_WAIT_MS = 8e3;
var GRACE_MS = 1e4;
var LONGEST_RUN_MS = 10 * 60 * 1e3;
var deadlineOf = (request) => request.type === "run" ? request.options.deadline : void 0;
function readRequest(text) {
  try {
    const request = JSON.parse(text);
    return request && ["stop", "run", "inspect"].includes(request.type) ? request : null;
  } catch {
    return null;
  }
}
var entry = fileURLToPath2(import.meta.url);
function socketPath() {
  const id = createHash3("sha256").update(`${entry}:${statSync(entry).mtimeMs}:${stateHome()}`).digest("hex").slice(0, 12);
  if (process.platform === "win32") return `\\\\.\\pipe\\youbrokeit-${id}`;
  mkdirSync3(stateHome(), { recursive: true, mode: 448 });
  return path4.join(stateHome(), `${id}.sock`);
}
function open() {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath());
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}
function startInBackground() {
  spawn(process.execPath, [...process.execArgv, process.argv[1], "daemon"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}
async function ask(request) {
  let socket;
  try {
    socket = await open();
  } catch {
    if (request.type === "stop") return null;
    startInBackground();
    socket = await openWhenReady();
  }
  return new Promise((resolve, reject) => {
    const deadline = deadlineOf(request);
    const limit = deadline ? deadline + GRACE_MS - Date.now() : 0;
    if (limit > 0) setTimeout(() => socket.destroy(new Error("The checks took too long.")), limit).unref();
    let answer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => answer += chunk);
    socket.on("error", reject);
    socket.on("close", () => {
      try {
        const reply = JSON.parse(answer);
        if (reply.ok) resolve(reply.value);
        else reject(new Error(reply.error));
      } catch {
        reject(new Error("The background browser stopped unexpectedly."));
      }
    });
    socket.write(`${JSON.stringify(request)}
`);
  });
}
async function openWhenReady() {
  const deadline = Date.now() + START_WAIT_MS;
  for (; ; ) {
    try {
      return await open();
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`The background browser did not start: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}
var requestRun = (root, options = {}) => ask({ type: "run", root, options });
var requestInspect = (root, pagePath, loggedOut) => ask({ type: "inspect", root, path: pagePath, loggedOut });
var requestStop = () => ask({ type: "stop" });
async function warmUp() {
  try {
    (await open()).destroy();
  } catch {
    startInBackground();
  }
}
async function serve() {
  let browser;
  const getBrowser = async () => {
    const current = await browser?.catch(() => void 0);
    if (current?.isConnected()) return current;
    browser = launchBrowser();
    return browser;
  };
  let idle;
  const quit = async () => {
    setTimeout(() => process.exit(0), 3e3);
    const current = await browser?.catch(() => void 0);
    await current?.close().catch(() => void 0);
    server.close();
    process.exit(0);
  };
  const stayAwake = () => {
    clearTimeout(idle);
    idle = setTimeout(() => void quit(), IDLE_MS);
  };
  const handle2 = async (request) => {
    if (request.type === "run") return runProject(getBrowser, request.root, request.options);
    if (request.type === "inspect") return inspectPage(await getBrowser(), request.root, request.path, request.loggedOut);
    return null;
  };
  let line = Promise.resolve();
  const server = createServer((socket) => {
    stayAwake();
    let received = "";
    socket.setEncoding("utf8");
    socket.on("error", () => void 0);
    socket.on("data", (chunk) => {
      received += chunk;
      if (!received.endsWith("\n")) return;
      const request = readRequest(received);
      if (!request) return void socket.destroy();
      if (request.type === "stop") {
        socket.end(JSON.stringify({ ok: true, value: null }));
        return void quit();
      }
      line = line.then(async () => {
        clearTimeout(idle);
        const limitMs = (deadlineOf(request) ?? Date.now() + LONGEST_RUN_MS) + GRACE_MS - Date.now();
        const hanging = setTimeout(() => process.exit(1), Math.max(limitMs, GRACE_MS));
        const reply = await handle2(request).then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error: error.message })
        );
        clearTimeout(hanging);
        socket.end(JSON.stringify(reply));
        stayAwake();
      });
    });
  });
  server.on("error", (error) => {
    if (error.code !== "EADDRINUSE") throw error;
    open().then(
      () => process.exit(0),
      () => {
        unlinkSync(socketPath());
        server.listen(socketPath());
      }
    );
  });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void quit());
  server.listen(socketPath(), () => {
    stayAwake();
    void getBrowser().catch(() => void 0);
  });
}

// src/hooks.ts
import { existsSync as existsSync4, readdirSync as readdirSync3, realpathSync as realpathSync3, rmSync as rmSync3, statSync as statSync3 } from "node:fs";
import path6 from "node:path";

// src/report.ts
var seconds = (ms) => `${(ms / 1e3).toFixed(1)}s`;
var count = (number) => `${number} ${number === 1 ? "check" : "checks"}`;
var readable = (step) => step.replace(/\s*\{\{unique\}\}/g, "");
function whatFailed({ step, problem }) {
  const gone = /^no longer see (.*)$/s.exec(readable(step))?.[1];
  return `${gone ? `${gone} should be gone` : `Could not ${readable(step)}`}. ${problem}`;
}
function summary(report, newErrors = []) {
  const { results } = report;
  if (report.status === "passed") {
    const retried = results.filter((result) => result.retried).length;
    const line = `YouBrokeIt: ${count(results.length)} passed (${seconds(report.ms)}${retried ? `, ${retried} only on the second try` : ""})`;
    return [line, ...newErrors.map((error) => `! New since the last check: ${error}`)].join("\n");
  }
  if (results.length === 0) return `YouBrokeIt: not checked. ${report.note ?? ""}`.trim();
  const lines = results.flatMap((result) => {
    if (result.status === "passed") return [];
    if (result.status === "failed") return [`\u2717 Broken: ${result.must}`, `  ${whatFailed(result.failure)}`];
    return [`? ${result.status === "needs approval" ? "Needs your approval" : "Not checked"}: ${result.must}`, `  ${result.note}`];
  });
  const passed = results.filter((result) => result.status === "passed").length;
  return [`YouBrokeIt: ${passed} of ${count(results.length)} passed (${seconds(report.ms)})`, ...lines].join("\n");
}
function failureDetails(failure) {
  return [
    `Failed at step ${failure.stepNumber}: ${failure.step}`,
    `What happened: ${failure.problem}`,
    `Page: ${failure.pageUrl}`,
    ...failure.messages.map((message) => `The page says: ${message}`),
    ...failure.pageErrors.map((error) => `Page error: ${error}`),
    ...failure.serverErrors.map((error) => `Request failed: ${error}`),
    ...failure.screenshot ? [`Screenshot: ${failure.screenshot}`] : []
  ];
}
function forAgent(report) {
  const failed = report.results.filter((result) => result.status === "failed");
  if (failed.length === 0 && !report.note) {
    return [
      "YouBrokeIt could not tell whether this still works:",
      ...report.results.filter(({ status }) => status !== "passed").map(({ must, note }) => `"${must}": ${note}`),
      "If your change broke it, fix that. If the app is fine, leave the app as it is and tell the user what could not be checked, and that the check may need to be written again."
    ].join("\n");
  }
  if (failed.length === 0) {
    return [
      `YouBrokeIt could not check the app: ${report.note ?? report.results.find((item) => item.note)?.note}`,
      "If your change stopped it from starting, fix that. If it is simply not running, start its dev server or tell the user it was not checked."
    ].join("\n");
  }
  const describe2 = (result) => [`"${result.must}" no longer works.`, ...failureDetails(result.failure).map((line) => `  ${line}`)].join("\n");
  return [
    "YouBrokeIt tested the running app after your change. This must keep working, but does not:",
    "",
    ...failed.map(describe2),
    "",
    "Fix the app, then finish as usual; the checks run again by themselves.",
    "Do not edit anything in .youbrokeit to make this pass. If the user asked for this behaviour to change, or the cause is not your change, stop and tell them."
  ].join("\n");
}

// src/tree.ts
import { execFileSync } from "node:child_process";
import { createHash as createHash4 } from "node:crypto";
import { existsSync as existsSync3, readFileSync as readFileSync2, readdirSync as readdirSync2, realpathSync as realpathSync2, statSync as statSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import path5 from "node:path";
var SKIPPED_FOLDERS = /* @__PURE__ */ new Set(["node_modules", ".git", ".venv", "venv", "__pycache__", ".next", "dist", "build"]);
var NOTES = /(^|\/)(README|CHANGELOG|CONTRIBUTING|LICENSE|CLAUDE|AGENTS|TODO)(\.(md|txt|rst))?$/i;
var WRITTEN_BY_APP = /\.(log|sqlite3?|db3?)(-(wal|shm|journal))?$/i;
function git(cwd, args2) {
  return execFileSync("git", ["-c", "core.fsmonitor=false", ...args2], {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
    timeout: 3e3,
    stdio: ["ignore", "pipe", "ignore"]
  }).toString("utf8");
}
function repositoryOf(folder) {
  try {
    const top = git(folder, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
    return top === realpathSync2(homedir2()) ? null : top;
  } catch {
    return null;
  }
}
var listGit = (folder) => {
  try {
    return git(folder, ["ls-files", "-coz", "--exclude-standard"]).split("\0").filter(Boolean);
  } catch {
    return null;
  }
};
function walk(root, dir = "", followLinks = true) {
  let entries;
  try {
    entries = readdirSync2(path5.join(root, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry2) => {
    const file = dir ? `${dir}/${entry2.name}` : entry2.name;
    if (SKIPPED_FOLDERS.has(entry2.name) || file === `${FOLDER}/${FAILURES_FOLDER}`) return [];
    if (entry2.isDirectory()) return walk(root, file, followLinks);
    if (entry2.isSymbolicLink() && followLinks && isFolder(path5.join(root, file))) return walk(root, file, false);
    return entry2.isFile() || entry2.isSymbolicLink() ? [file] : [];
  });
}
var isFolder = (full) => statSync2(full, { throwIfNoEntry: false })?.isDirectory() ?? false;
function listParts(workspace) {
  return readdirSync2(workspace, { withFileTypes: true }).flatMap((entry2) => {
    if (entry2.isFile()) return [entry2.name];
    if (!entry2.isDirectory() || SKIPPED_FOLDERS.has(entry2.name)) return [];
    const part = path5.join(workspace, entry2.name);
    const files = repositoryOf(part) === part && listGit(part) || walk(part);
    return files.map((file) => `${entry2.name}/${file}`);
  });
}
function listFiles(root, workspace) {
  if (workspace) return { base: workspace, files: listParts(workspace) };
  const top = repositoryOf(root);
  if (top) {
    const own = path5.relative(top, root).split(path5.sep).join("/");
    const files = listGit(top);
    if (files && (!own || files.some((file) => file.startsWith(`${own}/`)))) return { base: top, files };
  }
  return { base: root, files: walk(root) };
}
function filesInside(folder) {
  const link = path5.join(folder, ".git");
  if (!existsSync3(link)) return walk(folder, "", false);
  if (statSync2(link).isFile() && readFileSync2(link, "utf8").includes("/worktrees/")) return [];
  return listGit(folder) ?? walk(folder, "", false);
}
function alwaysIncluded(base, own, files) {
  const dirs = /* @__PURE__ */ new Set(["", own]);
  for (const file of files) {
    const parts = file.split("/").slice(0, -1);
    if (parts.length > 0) dirs.add(parts[0]);
    if (parts.length > 1) dirs.add(parts.slice(0, 2).join("/"));
  }
  const inFolder = (dir, wanted) => {
    try {
      return readdirSync2(path5.join(base, dir)).filter((name) => wanted.test(name)).map((name) => path5.posix.join(dir, name));
    } catch {
      return [];
    }
  };
  const ours = path5.posix.join(own, FOLDER);
  return [
    ...[...dirs].flatMap((dir) => inFolder(dir, /^\.env/)),
    ...inFolder(ours, /^(\.env|config\.json)$/),
    ...inFolder(`${ours}/checks`, /\.json$/)
  ];
}
var MAX_PARTS = 8;
function isWorkspace(folder, root) {
  if (path5.dirname(root) !== folder || folder === realpathSync2(homedir2()) || repositoryOf(folder)) return false;
  const parts = readdirSync2(folder, { withFileTypes: true }).filter((entry2) => entry2.isDirectory() && !entry2.name.startsWith(".") && !SKIPPED_FOLDERS.has(entry2.name));
  return parts.length <= MAX_PARTS;
}
function readTree(root, folders = []) {
  const { base, files: listed } = listFiles(root, folders.filter(existsSync3).map((folder) => realpathSync2(folder)).find((folder) => isWorkspace(folder, root)));
  const own = path5.relative(base, root).split(path5.sep).join("/");
  const hash = createHash4("sha256");
  const touched = /* @__PURE__ */ new Set();
  let newestMs = 0;
  const add = (file, mayBeFolder) => {
    if (NOTES.test(file) || WRITTEN_BY_APP.test(file)) return;
    const full = path5.join(base, file);
    const stat = statSync2(full, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      if (mayBeFolder) for (const inner of filesInside(full).sort()) add(path5.posix.join(file, inner), false);
      return;
    }
    hash.update(stat ? `${file}\0${stat.size}\0${stat.mtimeMs}
` : `${file}\0gone
`);
    touched.add(path5.posix.dirname(file));
    if (stat) newestMs = Math.max(newestMs, stat.mtimeMs, stat.ctimeMs);
  };
  for (const file of [.../* @__PURE__ */ new Set([...listed, ...alwaysIncluded(base, own, listed)])].sort()) add(file, true);
  for (const folder of [...touched]) touched.add(path5.posix.dirname(folder));
  for (const folder of touched) {
    newestMs = Math.max(newestMs, statSync2(path5.join(base, folder), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  }
  return { hash: hash.digest("hex"), newestMs };
}

// src/hooks.ts
var MAX_SEND_BACKS = 3;
var SETTLE_MS = 2500;
var TIME_LIMIT_MS = 14e4;
var MAX_KNOWN_ERRORS = 50;
var FORGET_SESSION_MS = 7 * 24 * 60 * 60 * 1e3;
var sessionFile = (dir, id = "unknown") => path6.join(dir, `session-${id.replace(/[^\w-]/g, "")}.json`);
var passedFile = (dir) => path6.join(dir, "passed.json");
var uncheckedFile = (dir) => path6.join(dir, "unchecked.json");
function forgetOldSessions(dir) {
  for (const file of readdirSync3(dir).filter((name) => name.startsWith("session-"))) {
    const full = path6.join(dir, file);
    if (Date.now() - statSync3(full).mtimeMs > FORGET_SESSION_MS) rmSync3(full, { force: true });
  }
}
function onPrompt(root, input) {
  const dir = projectStateDir(root);
  forgetOldSessions(dir);
  const unchecked = readJson(uncheckedFile(dir), null) ?? { since: readTree(root, input.folders).hash };
  writeJson(uncheckedFile(dir), unchecked);
  writeJson(sessionFile(dir, input.sessionId), { promptTree: unchecked.since, sendBacks: 0 });
}
async function onStop(root, input, deadline) {
  if (input.interrupted) return { answer: null };
  const dir = projectStateDir(root);
  const file = sessionFile(dir, input.sessionId);
  const session = readJson(file, { sendBacks: 0 });
  const unchecked = readJson(uncheckedFile(dir), null);
  const passedBefore = readJson(passedFile(dir), {});
  const tree = readTree(root, input.folders);
  const settle = (told) => {
    writeJson(file, { promptTree: tree.hash, sendBacks: 0, told });
    rmSync3(uncheckedFile(dir), { force: true });
  };
  const untouched = session.sendBacks === 0 && tree.hash === session.promptTree;
  if (untouched || tree.hash === passedBefore.tree) {
    settle(session.told);
    return { answer: null };
  }
  const age = Date.now() - tree.newestMs;
  if (age >= 0 && age < SETTLE_MS) await new Promise((resolve) => setTimeout(resolve, SETTLE_MS - age));
  const knownToBeDown = unchecked?.toldFor === tree.hash && session.sendBacks === 0;
  const report = await requestRun(root, { deadline, ...knownToBeDown ? { appWaitMs: 300 } : {} });
  if (report.status === "passed") {
    const errors = report.results.flatMap((result) => result.errors ?? []);
    const known = passedBefore.errors ?? errors;
    const newErrors = errors.filter((error) => !known.some((other) => alike(error, other)));
    writeJson(passedFile(dir), { tree: tree.hash, errors: [...known, ...newErrors].slice(-MAX_KNOWN_ERRORS) });
    settle();
    return { answer: { do: "tell user", summary: summary(report, newErrors), passed: newErrors.length === 0 } };
  }
  const nothingChecked = report.status === "not checked" && report.results.length > 0;
  if (nothingChecked && knownToBeDown) return { answer: null };
  const worthSendingBack = report.status === "failed" || nothingChecked && session.sendBacks === 0;
  const gaveUp = session.sendBacks >= MAX_SEND_BACKS || tree.hash === session.failedTree;
  if (!worthSendingBack || gaveUp) {
    const told = tellable(report);
    settle(told);
    if (nothingChecked) {
      const since = unchecked?.since ?? session.promptTree ?? "";
      writeJson(uncheckedFile(dir), { since, toldFor: tree.hash });
      writeJson(file, { promptTree: since, sendBacks: 0, told });
    }
    return { answer: { do: "tell user", summary: summary(report), passed: false }, alreadyTold: session.sendBacks > 0 || session.told === told };
  }
  writeJson(file, { ...session, sendBacks: session.sendBacks + 1, failedTree: readTree(root, input.folders).hash });
  return { answer: { do: "send back", reason: forAgent(report), summary: summary(report) } };
}
var tellable = ({ note, results }) => JSON.stringify([note, results.map(({ name, status, note: why }) => [name, status, why])]);
var alike = (one, other) => one.replace(/[\da-f-]{4,}|\d+/gi, "#") === other.replace(/[\da-f-]{4,}|\d+/gi, "#");
var askUser2 = (question, command) => ({ do: "ask user", question: `YouBrokeIt: ${question}`, command });
var OUR_COMMAND = /(?:youbrokeit(?:\.m?js)?|\$\{?\w+\}?)["']?\s+(approve|remove)\b([^\n;&|]*)/g;
function onCommand(agent, roots, command) {
  const actions = [...command.replace(/\\\r?\n/g, " ").matchAll(OUR_COMMAND)];
  if (actions.length === 0) return null;
  const questions = actions.map(([, action, rest = ""]) => {
    const words = rest.split(/\s+/).map((word) => word.replace(/^["']|["']$/g, ""));
    const about = roots.flatMap((root) => {
      const { lines, items } = action === "approve" ? forApproval(root, words) : forRemoval(root, words);
      if (agent !== "codex") rememberShown(root, action, items);
      return lines;
    });
    const question = action === "approve" ? "Protect this from now on?" : "Stop protecting this, and delete the check?";
    return `${question}
${about.join("\n") || rest.trim()}`;
  });
  return askUser2(questions.join("\n\n"), command);
}
var mayDeleteTheWrongThing = (step) => "click" in step && /\b(delete|remove)\b/i.test(describeStep(step)) && !/\{\{\s*unique\s*\}\}/.test(describeStep(step));
function forApproval(root, words) {
  const chosen = loadChecks(root).filter(({ name }) => words.includes("--all") || words.includes(name));
  if (chosen.length === 0) return { lines: [], items: {} };
  const config = loadConfig(root);
  const steps = (list) => list.map(describeStep).join(" \u2192 ");
  const signsIn = config.login && chosen.some(({ check }) => check && !check.loggedOut);
  return {
    lines: [
      ...chosen.map(({ name, check, error }) => check ? `\u2022 ${check.must}
  (${steps(check.steps)})` : `\u2022 ${name}: ${error}`),
      ...chosen.some(({ check }) => check?.steps.some(mayDeleteTheWrongThing)) ? ["Careful: this clicks a delete button. If the app is broken, that could delete something else. Only use it with test data."] : [],
      `App: ${config.url}${signsIn ? `, after signing in (${steps(config.login)})` : ""}`
    ],
    items: Object.fromEntries(chosen.flatMap(({ name, check }) => check ? [[name, fingerprint(check, config)]] : []))
  };
}
function forRemoval(root, words) {
  const checks = loadChecks(root);
  const all = [.../* @__PURE__ */ new Set([...Object.keys(loadApprovals(root)), ...checks.map(({ name }) => name)])];
  const chosen = all.filter((name) => words.includes("--all") || words.includes(name));
  return {
    lines: chosen.map((name) => `\u2022 ${checks.find((item) => item.name === name)?.check?.must ?? name}`),
    items: Object.fromEntries(chosen.map((name) => [name, name]))
  };
}
function realPath(file) {
  if (existsSync4(file)) return realpathSync3(file);
  const parent = path6.dirname(file);
  return parent === file ? file : path6.join(realPath(parent), path6.basename(file));
}
function onEdit(root, input) {
  const edited = input.editedFile;
  if (!edited) return null;
  const [folder, section, file] = path6.relative(root, realPath(path6.resolve(input.folders.at(-1) ?? root, edited))).split(path6.sep);
  if (folder !== FOLDER) return null;
  const approvals = loadApprovals(root);
  if (section === "config.json" && Object.keys(approvals).length > 0) {
    return askUser2("The AI wants to change how your checks sign in or which app they test.");
  }
  const name = section === "checks" ? file?.replace(/\.json$/, "") : void 0;
  if (!name || !approvals[name]) return null;
  const must = loadChecks(root).find((item) => item.name === name)?.check?.must ?? name;
  return askUser2(`The AI wants to change a check you approved: "${must}"`);
}
function together(answers) {
  const given = answers.flatMap(({ answer }) => answer ? [answer] : []);
  const summaries = given.map((answer) => "summary" in answer ? answer.summary : "").join("\n");
  const reasons = given.flatMap((answer) => answer.do === "send back" ? [answer.reason] : []);
  if (reasons.length > 0) {
    const others = given.flatMap((answer) => answer.do === "tell user" && !answer.passed ? [answer.summary] : []);
    if (others.length > 0) reasons.push(`Also tell the user about this other project:
${others.join("\n")}`);
    return { answer: { do: "send back", reason: reasons.join("\n\n"), summary: summaries } };
  }
  if (given.length === 0) return { answer: null };
  const passed = given.every((answer) => answer.do === "tell user" && answer.passed);
  return { answer: { do: "tell user", summary: summaries, passed }, alreadyTold: answers.every(({ answer, alreadyTold }) => !answer || alreadyTold || answer.do === "tell user" && answer.passed) };
}
function projectsFor(folders) {
  const near = folders.flatMap(findProjects);
  if (near.length > 0) return [...new Set(near)];
  const repositories = folders.flatMap((folder) => existsSync4(folder) ? repositoryOf(folder) ?? [] : []);
  return [...new Set(repositories.flatMap(findProjects))];
}
var notChecked = (error) => `YouBrokeIt: not checked. ${error.message}`;
async function handle(event, agent, input) {
  const folders = input.folders.length > 0 ? input.folders : [process.cwd()];
  if (event === "pretool") {
    if (input.command !== void 0) {
      return { answer: /approve|remove/.test(input.command) ? onCommand(agent, projectsFor(folders), input.command) : null };
    }
    return { answer: projectsFor(folders).map((root) => onEdit(root, input)).find((answer) => answer !== null) ?? null };
  }
  const roots = projectsFor(folders);
  if (roots.length === 0) return { answer: null };
  if (event === "prompt") {
    if (isOurOwnMessage(input.prompt)) return { answer: null };
    for (const root of roots) {
      try {
        onPrompt(root, input);
      } catch {
        continue;
      }
    }
    await warmUp();
    return { answer: null };
  }
  if (event !== "stop") throw new Error(`Unknown hook "${event}".`);
  const deadline = Date.now() + TIME_LIMIT_MS;
  const answers = [];
  for (const root of roots) {
    const answer = await onStop(root, input, deadline).catch(
      (error) => ({ answer: { do: "tell user", summary: notChecked(error), passed: false }, alreadyTold: input.sentBackBefore })
    );
    answers.push(answer);
  }
  return together(answers);
}
async function runHook(event, agent, raw) {
  const input = readInput(raw);
  try {
    const { answer, alreadyTold } = await handle(event, agent, input);
    return writeAnswer(agent, answer, alreadyTold);
  } catch (error) {
    if (event !== "stop") return { systemMessage: notChecked(error) };
    return writeAnswer(agent, { do: "tell user", summary: notChecked(error), passed: false }, input.sentBackBefore);
  }
}

// src/cli.ts
var HELP = `YouBrokeIt: checks what your AI broke, and sends it back to fix it

  init <url>             set up this folder, e.g. init http://localhost:3000
  inspect <path>         list what a page offers, to help write steps  [--logged-out]
  try <name...>          run checks that are still being written       [--show to watch]
  approve <name...>      run checks and, if they pass, protect them    [--all]
  run [name...]          run the approved checks                       [--json]
  remove <name...>       stop protecting and delete checks     [--all]
  stop                   close the background browser`;
function projectRoot() {
  const cwd = process.cwd();
  const root = findRoot(cwd) ?? findProjects(cwd).find((known) => known === cwd);
  if (!root) throw new Error("This project is not set up yet. Run: youbrokeit init http://localhost:<port>");
  return root;
}
function print(report, withDetails) {
  console.log(summary(report));
  if (withDetails) {
    for (const { name, failure, advice } of report.results) {
      if (advice) console.log(`
Weak check: ${name}
  ${advice}`);
      if (!failure) continue;
      console.log(`
${name}
${failureDetails(failure).map((line) => `  ${line}`).join("\n")}`);
      if (failure.snapshot) console.log(`  The page at that moment:
${failure.snapshot.replace(/^/gm, "    ")}`);
    }
  }
  process.exitCode = report.status === "passed" ? 0 : 1;
}
function requireNames(names) {
  if (names.length === 0) throw new Error("Name at least one check.");
  return names;
}
async function runWhileWatching(root, only) {
  const browser = await launchBrowser({ show: true });
  try {
    return await runProject(async () => browser, root, { only, includeUnapproved: true, withAdvice: true });
  } finally {
    await browser.close();
  }
}
async function main([command, ...args2]) {
  const flags = new Set(args2.filter((arg) => arg.startsWith("--")));
  const names = args2.filter((arg) => !arg.startsWith("--"));
  switch (command) {
    case "init": {
      if (!names[0]) throw new Error("Give the address of your app, e.g. init http://localhost:3000");
      initProject(process.cwd(), names[0]);
      console.log(`Created ${FOLDER}/. Add checks in ${FOLDER}/checks/.`);
      return;
    }
    case "inspect": {
      if (!names[0]) throw new Error("Give a path, e.g. inspect /login");
      console.log(await requestInspect(projectRoot(), names[0], flags.has("--logged-out")));
      return;
    }
    case "try": {
      const root = projectRoot();
      const only = requireNames(names);
      const report = flags.has("--show") ? await runWhileWatching(root, only) : await requestRun(root, { only, includeUnapproved: true, withSnapshot: true, withAdvice: true });
      return print(report, true);
    }
    case "approve": {
      const root = projectRoot();
      const only = flags.has("--all") ? loadChecks(root).map((item) => item.name) : requireNames(names);
      const config = loadConfig(root);
      const before = loadChecks(root);
      const wanted = before.flatMap(({ name, check }) => check && only.includes(name) ? [[name, fingerprint(check, config)]] : []);
      requireShown(root, "approve", Object.fromEntries(wanted));
      const report = await requestRun(root, { only, includeUnapproved: true, withAdvice: true });
      for (const { name, status } of report.results) {
        const check = before.find((item) => item.name === name)?.check;
        if (status === "passed" && check) approve(root, check, config);
      }
      print(report, true);
      console.log(report.status === "passed" ? "Protected from now on." : "Only checks that pass can be protected.");
      return;
    }
    case "run": {
      const report = await requestRun(projectRoot(), names.length > 0 ? { only: names } : {});
      if (!flags.has("--json")) return print(report, true);
      console.log(JSON.stringify(report));
      process.exitCode = report.status === "passed" ? 0 : 1;
      return;
    }
    case "remove": {
      const root = projectRoot();
      const chosen = flags.has("--all") ? Object.keys(loadApprovals(root)) : requireNames(names);
      requireShown(root, "remove", Object.fromEntries(chosen.map((name) => [name, name])));
      for (const name of chosen) {
        if (path7.basename(name) !== name) throw new Error(`"${name}" is not a check name.`);
        rmSync4(path7.join(root, FOLDER, "checks", `${name}.json`), { force: true });
        forget(root, name);
      }
      console.log(`No longer protected: ${chosen.join(", ")}`);
      return;
    }
    case "stop":
      await requestStop();
      return;
    case "daemon":
      return serve();
    case "hook": {
      const output = await runHook(names[0] ?? "", parseAgent(names[1]), JSON.parse(readFileSync3(0, "utf8")));
      if (output) console.log(JSON.stringify(output));
      return;
    }
    default:
      console.log(HELP);
      process.exitCode = command && command !== "help" && command !== "--help" ? 1 : 0;
  }
}
var args = process.argv.slice(2);
try {
  if (Number(process.versions.node.split(".")[0]) < 22) {
    throw new Error(`YouBrokeIt needs Node 22 or newer, and this is ${process.version}. Get it from https://nodejs.org`);
  }
  await main(args);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
