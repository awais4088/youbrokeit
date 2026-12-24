# YouBrokeIt

**Your AI says "done". We check what it broke, and send it back to fix it.**

You say what must keep working, in plain words. After every change your coding agent makes, YouBrokeIt tries those things in a real browser. If one broke, the agent is sent back to fix it.

- **Local and free.** No account, no server, and nothing is sent anywhere by YouBrokeIt.
- **No AI while checking.** Checks are saved steps that are simply replayed.
- **Quiet.** One line when all is well, nothing at all when no code changed.
- **Says when it doesn't know.** If something could not be checked, it says "not checked", not "passed".

> **Early beta.** Use it with test data only: checks create real records, and in a broken app a check that clicks "Delete" could delete the wrong one. So far it is tested on Linux only. It has run in real Claude Code sessions, and an earlier build in Codex. Copilot CLI and Cursor are tested only with simulated sessions. Please [report problems](https://github.com/awais4088/youbrokeit/issues).

## Install

Needs Node 22 or newer and Google Chrome.

| Agent | Install |
|---|---|
| Claude Code | `/plugin marketplace add awais4088/youbrokeit`, then `/plugin install youbrokeit@youbrokeit` |
| Codex | `codex plugin marketplace add awais4088/youbrokeit`, then `codex plugin add youbrokeit@youbrokeit`. Open Codex and trust the hooks in `/hooks` |
| Copilot CLI | `copilot plugin install awais4088/youbrokeit` |
| Cursor | `git clone https://github.com/awais4088/youbrokeit ~/.cursor/plugins/local/youbrokeit`, then reload the window |

Run commands that start with `codex` or `copilot` in a normal terminal, and those that start with `/` inside the agent. **Then start a new session:** one that was already open doesn't have it.

Then ask your agent to use the YouBrokeIt setup skill (`/youbrokeit:setup` in Claude Code).

What differs between them:

| | Sent back to fix | Shows "5 checks passed" | Approving a check |
|---|---|---|---|
| Claude Code | yes | yes | asks you |
| Codex | yes | yes | you run one command yourself |
| Copilot CLI | yes | no, silent when all is well | asks you |
| Cursor | yes | no, silent when all is well | asks you |

## How it works

1. The setup skill finds your app's local address and asks what must keep working.
2. The agent writes each one as a small check in `.youbrokeit/checks/`, and you approve it.
3. When the agent finishes a change, the checks run. A failure is tried a second time, more patiently, before it counts.
4. The agent is sent back at most three times. After that, you decide.

A check also fails when the right words are on the page but something behind them is not right: the server answered with an error, a save failed, the page went blank, or the words can't be seen.

If an approved check is edited, it is reported as "needs approval" and does not count as passed until you approve it again. Claude Code also asks you before the edit. An approval only counts for exactly what you were shown.

## Limits

- Web apps running on your own computer only. Other addresses are refused.
- Checks create real records, so use a development database and a test account.
- Sign-in with Google, captchas, emailed codes and real payments can't be checked.
- It checks only what you listed. A pass does not mean the rest of the app works.
- The app must run in development mode, so that it picks up edits. If it takes more than about 2 seconds to start answering with new code, a check may still see the old code.
- A check stops before opening a page that is not on your computer. But if your local app itself talks to a live database or service, so do the checks.
- A check can't choose a file, drag things, look inside an embedded page (iframe) or scroll a list that loads more as you go. It can't tell whether a box is ticked, unless the page shows it in words.
- It reads the page, it doesn't judge how it looks. Something covered by another element still counts as seen.
- If an element's name contains a number that changes ("Inbox (3)"), the check needs a different way to find it.
- If a change adds a second button with the same name, the check can't tell which one you meant. It fails, and says why.
- If the app works only every other time, the check passes, and says "only on the second try".
- `see "Saved"` is also true for "Not saved". Pick words that only appear when it worked.
- A save that fails with a server error counts as broken, even one people wouldn't notice, such as usage statistics sent to your own server.
- In a second copy of the project (a git worktree), set the checks up again: they test the address in the settings, which may belong to the first copy.
- A check can't pick "the Delete button in the row of X". Checks that delete are safe only if the button's own name says what it deletes. Point your app at test data, never at data you need.
- Code outside the project's repository is noticed only if the agent is opened in the folder that directly holds both parts, such as `frontend` and `backend`.
- In a very large repository (hundreds of thousands of files), noticing changes takes a few seconds.
- The background browser uses roughly 250 MB of memory, and closes after 10 quiet minutes.
- If your app limits sign-ins, raise that limit locally: each run signs in again.
- Approval makes tampering visible. It is not a security barrier against software running as you.

## Commands

`youbrokeit help` lists them. Your agent can run them for you.

## Working on YouBrokeIt

```
npm install
npm run build      # writes dist/, which is committed because plugins are installed without a build
npm run typecheck
npm test
```

[COVERAGE.md](COVERAGE.md) lists what can go wrong, and which test or limit covers it.

| File | Job |
|---|---|
| `src/hooks.ts` | the three moments an agent calls us |
| `src/agents.ts` | the only place that knows how agents differ |
| `src/runner.ts` | runs checks: one sign-in, in parallel, one retry |
| `src/steps.ts` | what each step does in the browser |
| `src/seen.ts` | whether a person would see something on the page |
| `src/stay-local.ts` | keeps every page and new tab on this computer |
| `src/watch.ts` | errors and unanswered requests behind the page |
| `src/daemon.ts` | keeps one browser open between runs |
| `src/tree.ts` | notices whether the code changed |
| `src/approvals.ts` | remembers exactly what you approved |
| `src/project.ts` | finds which projects a session concerns, and their files |
| `src/validate.ts` | the check format and its rules |

## License

MIT. The copy of Playwright in `dist/vendor` is under the Apache License 2.0; its license and notices are included there.
