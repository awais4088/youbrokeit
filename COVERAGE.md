# What can go wrong, and what covers it

Every line ends as **test** (automated, in `test/`), **limit** (told to users in the README) or **not tested**.

## 1. Says "passed" while something is broken
| Case | Covered by |
|---|---|
| Error page that contains the expected words, reached by opening, clicking or submitting | test: breaks |
| Item shown before it is saved, and the save fails | test: breaks |
| Page goes blank or crashes just after the words appear | test: breaks |
| Words found inside other words or numbers | test: breaks |
| "It is gone" judged before the list has loaded | test: breaks |
| Part of the words hidden, such as only the price | test: breaks |
| Text that is see-through, folded away, off the screen or only typed in a field | test: breaks |
| Same `#` address opened again without really reloading | test: breaks |
| "Are you sure?" no longer asked | test: breaks |
| Part of a sliding form that people can't get to | test: breaks |
| Item taken back when the server refuses it | test: breaks |
| Error screen that replaces a page which already looked right | test: breaks |
| Message left only for screen readers | test: breaks |
| "Saved" found in "Not saved" | limit |
| Dev server's error screen on top of the app | test: breaks |
| Check that would pass whatever happens | warned while writing it, test: breaks |
| Something covered by another element | limit |
| Works only every other time | passes, and says so; limit |

## 2. Says "broken" while the app works
| Case | Covered by |
|---|---|
| Slow answers, stalls, expired sessions | test: youbrokeit |
| Server restarts during a run | test: false-alarms |
| Harmless edits: second link, required mark, icon name, new kind of dropdown | test: false-alarms |
| New tabs, streams, hanging pictures, restyled checkboxes | test: false-alarms |
| Login kept in the tab, one session per person | test: false-alarms |
| Page or button still changing: fading, loading, empty for a moment | test: false-alarms |
| Text far down in a fixed area that scrolls, menus that stick out of a box | test: false-alarms |
| A second working button with the same name | limit, and the message says so |
| Files, drag and drop, iframes, endless lists, ticked boxes, numbers in names | limit |
| Server that answers a plain error 500 while it restarts | not tested, looks the same as a real break |

## 3. Says nothing
| Case | Covered by |
|---|---|
| Any code file, settings file, deleted or moved file, linked folder, repository inside another | test: changes |
| Agent opened above or next to the app | test: never-silent, changes |
| Frontend and backend in separate repositories | test: changes, partly a limit |
| Second copy of the project (git worktree) | limit |
| Interrupted turn, new session, app not running | test: never-silent, changes |
| Checks folder deleted, unreadable folder, our own errors | test: never-silent, changes |
| Two sessions editing the same project at once | not tested: one may be told about the other's change |

## 4. Protects something the user didn't approve
| Case | Covered by |
|---|---|
| Check edited after approval, or between question and approval | test: safety, youbrokeit |
| Approval hidden in a variable, over several lines, or together with other commands | test: safety |
| Agent that can't show a question | test: safety |
| Software running as the user changes our records on purpose | limit |

## 5. Harms something
| Case | Covered by |
|---|---|
| App leads to a site elsewhere, by redirect, link, form or script, in the same or a new tab | test: safety |
| Password in an address, page text or error | test: youbrokeit, never-silent |
| Local app that uses a live database | limit |
| Uses or deletes the wrong record | limit: no way to say "in the row of X"; setup guide allows only buttons that name the record |
| Looking at a page while writing a check | test: safety |

## 6. Too slow
| Case | Covered by |
|---|---|
| Time limit reached, browser hangs | test: never-silent |
| Hundreds of thousands of files | limit |

## 7. Setup and agents
| Case | Covered by |
|---|---|
| Old Node, missing Chrome, wrong address, broken settings | test: youbrokeit, validate (missing Chrome checked by hand) |
| Answers in each agent's own format | test: agents |
| Real session in Claude Code and Codex | checked by hand |
| Real session in Cursor and Copilot CLI | not tested |
| Mac and Windows | not tested |
