import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AGENTS, isOurOwnMessage, parseAgent, readInput, writeAnswer } from '../src/agents.ts';

const broken = { do: 'send back', reason: 'YouBrokeIt tested it', summary: 'S' } as const;
const passed = { do: 'tell user', summary: 'S', passed: true } as const;
const unsure = { do: 'tell user', summary: 'S', passed: false } as const;
const approval = { do: 'ask user', question: 'Protect?', command: 'youbrokeit approve a' } as const;

test('every agent is sent back in its own format', () => {
  assert.deepEqual(writeAnswer('claude', broken), { decision: 'block', reason: 'YouBrokeIt tested it', systemMessage: 'S' });
  assert.deepEqual(writeAnswer('codex', broken), { decision: 'block', reason: 'YouBrokeIt tested it', systemMessage: 'S' });
  assert.deepEqual(writeAnswer('copilot', broken), { decision: 'block', reason: 'YouBrokeIt tested it' });
  assert.deepEqual(writeAnswer('cursor', broken), { followup_message: 'YouBrokeIt tested it' });
});

test('a result that is not a pass always reaches the user, once', () => {
  assert.deepEqual(writeAnswer('claude', unsure), { systemMessage: 'S' });
  const relayed = writeAnswer('cursor', unsure) as { followup_message: string };
  assert.match(relayed.followup_message, /S$/);
  assert.ok(isOurOwnMessage(relayed.followup_message), 'must not count as a new message from the user');
  assert.equal((writeAnswer('copilot', unsure) as { decision: string }).decision, 'block');
  assert.equal(writeAnswer('cursor', unsure, true), null);
  assert.equal(writeAnswer('cursor', passed), null);
});

test('no agent can approve a check without the user', () => {
  assert.match(JSON.stringify(writeAnswer('claude', approval)), /"permissionDecision":"ask"/);
  assert.match(JSON.stringify(writeAnswer('copilot', approval)), /"permissionDecision":"ask"/);
  assert.match(JSON.stringify(writeAnswer('cursor', approval)), /"permission":"ask"/);
  assert.match(JSON.stringify(writeAnswer('codex', approval)), /"permissionDecision":"deny".*youbrokeit approve a/);
});

test('reads each agent\'s spelling', () => {
  const cursor = readInput({ conversation_id: 'c', workspace_roots: ['/app'], command: 'ls', status: 'aborted' });
  assert.deepEqual([cursor.sessionId, cursor.folders.at(-1), cursor.command, cursor.interrupted], ['c', '/app', 'ls', true]);
  const patch = readInput({ tool_name: 'apply_patch', tool_input: { command: 'youbrokeit approve a' } });
  assert.equal(patch.command, undefined);
  assert.throws(() => parseAgent('other'), /Unknown agent/);
});

test('each agent has a manifest that points at its own hooks', () => {
  const folders = { claude: '.claude-plugin', codex: '.codex-plugin', copilot: '.plugin', cursor: '.cursor-plugin' };
  for (const agent of AGENTS) {
    const manifest = JSON.parse(readFileSync(`${folders[agent]}/plugin.json`, 'utf8'));
    const file = manifest.hooks ?? './hooks/hooks.json';
    assert.ok(existsSync(file), file);
    if (agent !== 'claude') assert.match(readFileSync(file, 'utf8'), new RegExp(`hook stop ${agent}"`));
  }
});
