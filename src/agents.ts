/*
 * Each coding agent calls us at the same three moments, but words its questions and expects its answers differently.
 * This file is the only place that knows those differences.
 */

export const AGENTS = ['claude', 'codex', 'copilot', 'cursor'] as const;
export type Agent = (typeof AGENTS)[number];

export type HookEvent = 'prompt' | 'stop' | 'pretool';

/** What an agent sends us, in any of the spellings in use. */
export type RawInput = {
  session_id?: string;
  conversation_id?: string;
  cwd?: string;
  workspace_roots?: string[];
  prompt?: string;
  status?: string;
  stop_hook_active?: boolean;
  loop_count?: number;
  tool_name?: string;
  tool_input?: { file_path?: string; path?: string; notebook_path?: string; command?: string };
  command?: string;
};

export type HookInput = {
  sessionId?: string;
  folders: string[];
  prompt?: string;
  /** The user pressed stop, or the agent crashed: not a moment to send it back to work. */
  interrupted: boolean;
  /** The agent is finishing again because we sent it back. */
  sentBackBefore: boolean;
  command?: string;
  editedFile?: string;
};

/** What we want to happen, in our own words. */
export type HookAnswer =
  | { do: 'send back'; reason: string; summary: string }
  | { do: 'tell user'; summary: string; passed: boolean }
  | { do: 'ask user'; question: string; command?: string }
  | null;

/** Agents that can show the user a line of ours when they finish. */
const SHOWS_MESSAGES: Record<Agent, boolean> = { claude: true, codex: true, copilot: false, cursor: false };

export function readInput(raw: RawInput): HookInput {
  const folders = [process.env.CLAUDE_PROJECT_DIR, raw.cwd, ...(raw.workspace_roots ?? [])];
  return {
    sessionId: raw.session_id ?? raw.conversation_id,
    folders: folders.filter((folder): folder is string => Boolean(folder)),
    prompt: raw.prompt,
    interrupted: raw.status === 'aborted' || raw.status === 'error',
    sentBackBefore: raw.stop_hook_active === true || (raw.loop_count ?? 0) > 0,
    // Codex sends the text of a file edit as a "command". That is not something being run.
    command: raw.tool_name === 'apply_patch' ? undefined : (raw.tool_input?.command ?? raw.command),
    editedFile: raw.tool_input?.file_path ?? raw.tool_input?.path ?? raw.tool_input?.notebook_path,
  };
}

const NAME = 'YouBrokeIt';
const RELAY = 'Tell the user this in one or two plain sentences, and change nothing:';

function sendBack(agent: Agent, reason: string, summary?: string): object {
  if (agent === 'cursor') return { followup_message: reason };
  return { decision: 'block', reason, ...(summary && SHOWS_MESSAGES[agent] ? { systemMessage: summary } : {}) };
}

function askUser(agent: Agent, question: string, command?: string): object | null {
  if (agent === 'cursor') return { permission: 'ask', user_message: question };
  if (agent === 'copilot') return { permissionDecision: 'ask', permissionDecisionReason: question };
  const decide = (permissionDecision: string, permissionDecisionReason: string) => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason },
  });
  if (agent === 'claude') return decide('ask', question);
  // Codex cannot show a question. An edited check loses its approval anyway; approving is left to the user.
  if (!command) return null;
  return decide('deny', `${question}\n\nOnly the user can do this. Show them the check in plain words, and ask them to run this in their own terminal, in the project folder:\n${command}`);
}

/** Our answer in the agent's own format, or null to say nothing. `alreadyTold`: the agent has heard about this problem. */
export function writeAnswer(agent: Agent, answer: HookAnswer, alreadyTold = false): object | null {
  if (!answer) return null;
  if (answer.do === 'send back') return sendBack(agent, answer.reason, answer.summary);
  if (answer.do === 'ask user') return askUser(agent, answer.question, answer.command);
  if (SHOWS_MESSAGES[agent]) return { systemMessage: answer.summary };
  // No way to show a line ourselves. A pass can stay silent, but anything else must reach the user.
  return answer.passed || alreadyTold ? null : sendBack(agent, `${RELAY}\n${answer.summary}`);
}

export function parseAgent(name: string | undefined): Agent {
  const agent = AGENTS.find((known) => known === (name ?? 'claude'));
  if (!agent) throw new Error(`Unknown agent "${name}".`);
  return agent;
}

/** True for a message we wrote ourselves: some agents report it back to us as if the user had typed it. */
export const isOurOwnMessage = (prompt = ''): boolean =>
  [`${NAME} tested the running app`, `${NAME} could not check the app`, RELAY].some((start) => prompt.startsWith(start));
