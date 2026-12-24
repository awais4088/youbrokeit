---
name: setup
description: Set up or change YouBrokeIt checks, which make sure important things in a web app still work after every AI change. Use when the user wants to protect a feature, add, change or remove a check, or asks why a check failed.
---

# YouBrokeIt setup

The user names what must keep working. You turn each sentence into a small browser check, and they approve it. After that the checks run by themselves whenever you finish a change.

Talk to the user in plain words. They may not write code: say "a customer can place an order", never "selector" or "assertion".

## Running the commands

This needs Node 22 or newer (`node --version`) and Google Chrome. If either is missing, tell the user what to install and stop there.

If `youbrokeit` is not found as a command, run `node <plugin folder>/bin/youbrokeit` instead. The plugin folder is two levels above the folder this file is in. The commands open a browser and keep records in the user's home folder, so in an agent with a sandbox they need permission to run outside it. Ask for that; don't work around it.

## Steps

1. **Find the app's address.** Work out how the dev server starts and which port it uses. It must run in development mode, so it picks up edits. If it is not running, ask before starting it.
2. **Set up**, in the project folder: `youbrokeit init http://localhost:<port>`
3. **Ask what would really hurt if it broke.** Suggest 3 to 5 things from what the app does. Fewer, important checks beat many small ones.
4. **If the app has sign-in,** ask for a test account for local use only, never a real one. Have the user put `EMAIL=...` and `PASSWORD=...` in `.youbrokeit/.env` themselves. Then add `login` to `.youbrokeit/config.json`, and make one check with `"loggedOut": true` that covers signing in. End `login` by seeing something shown on every signed-in page, such as the account menu: apps often return people to the page they last visited.
5. **Look before writing:** `youbrokeit inspect /some/path` lists what is really on a page. Use those exact names.
6. **Write** `.youbrokeit/checks/<short-name>.json`, then run `youbrokeit try <short-name>` until it passes. If the app itself is broken, tell the user instead of bending the check. If it prints "Weak check", improve the check: as written, it can't notice a break. `--show` lets the user watch it.
7. **Approve:** run `youbrokeit approve <short-name>`, as a command of its own with nothing else in it. This asks the user, or, in agents that can't show a question, tells you to have the user run it. Never look for a way around that.

## A check

```json
{
  "must": "A customer can add a product to the cart",
  "steps": [
    { "open": "/products" },
    { "click": "Add to cart" },
    { "see": "1 item in your cart" }
  ]
}
```

| Step | Meaning |
|---|---|
| `{ "open": "/path" }` | go to a page (always the first step) |
| `{ "click": "Save" }` | click a button, link, tab or checkbox by its exact name; add `"confirm": true` if the browser asks "are you sure?" |
| `{ "fill": "Email", "with": "{{EMAIL}}" }` | type into the field with this exact label or hint |
| `{ "select": "Country", "option": "Kenya" }` | choose from a dropdown |
| `{ "press": "Enter" }` | press a key |
| `{ "see": "Saved" }` | this text appears; add `"value": "..."` to check what a field contains |
| `{ "not-see": "Draft" }` | this text goes away (needs a `see` first) |
| `{ "at": "/dashboard" }` | the page address is this; a `?query` or `#part` counts only if you write it |

When a plain name matches several things, be specific: `{ "role": "button", "name": "Save", "nth": 2 }`. You can also find by `label`, `placeholder`, `text` or `testid`.

**Deleting and changing things.** If the app is broken, a check can end up looking at the wrong record, and a plain "Delete" would then delete the user's own. So a check may click a button that deletes or changes a record only if the button's own name contains `{{unique}}`, such as `{ "click": "Delete Task {{unique}}" }`. If the button has no such name, tell the user, and offer to give it one (`aria-label="Delete Task 1"`, which also helps blind people), or leave that step out. Never use `nth` or a `testid` that every row has for this. Leave what the check made where it is; that is harmless in test data.

Text must match whole words: "Paid" is not found in "Unpaid". It must also be visible, not only typed into a field.

`{{NAME}}` comes from `.youbrokeit/.env`. `{{unique}}` is new on every run: use it for anything the check creates, such as `"Task {{unique}}"`.

## Good checks

- End by seeing the **result**, not just the button: after adding a task, open the list again and see that task.
- Pick words that can't also mean failure: "Saved" is found in "Not saved" too.
- See something that was **not on the page before** the click. If "Orders" is already in the menu, seeing "Orders" proves nothing.
- When checking that something is gone, first see something from the same list, so the list has certainly loaded.
- For anything that is saved, open the page again and look for it there. Some apps show a new item before it is really saved.
- Avoid text that changes by itself, such as dates, counts or AI answers.
- Each check stands alone. They run at the same time and in any order.
- Clean up what a check creates when the app makes that easy.
- Don't trigger real emails, payments or paid AI calls. First make sure the local app uses a development database and development services, not live ones.

## When a check fails after a change

Fix the app, not the check. If the user wanted the behaviour to change, explain which check no longer fits, and update it only once they agree. They will be asked to approve it again.
