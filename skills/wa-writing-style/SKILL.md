---

name: wa-writing-style
description: How to write on WhatsApp in the owner's voice, learned over time from their corrections. A hook reminds the agent right before any WhatsApp send (wa send, wa reply, wa edit, wa notify, wa draft create, and the wa_send_text, wa_send_media, wa_send_poll, wa_edit_message, wa_create_draft and wa_agent_notify tools). Use when about to send or draft a WhatsApp message, when the owner says "too long", "too formal", "stop writing like that", "write it like I would", or when asked to change how messages are written.
---

# wa-writing-style

**Short, natural, one ask at a time: write the message the owner would have written, and learn from every correction.**

## What it does

- A `PreToolUse` hook watches for sends through the `wa` MCP server or CLI and adds a reminder to the agent's context **before** the message leaves. It stays quiet for other tools and does not repeat for the same session within 10 minutes.
- The reminder has two parts: the starting rules in [`assets/default-rules.md`](assets/default-rules.md) (generic and editable), then the rules learned from the owner's corrections, most relevant first, within a size cap. Learned rules win over the starting rules.
- Corrections are stored in `learned/` next to the skill. That folder is **git-ignored** and holds the owner's own words, so it never reaches a repository. The script refuses to write if the folder is not ignored.

## Before writing in the owner's name

Whenever you write to someone on the owner's behalf, do these two things first. The hook repeats them, but they apply even where no hook runs.

1. **Read the conversation.** Open the latest messages of that chat (`wa_list_messages`, or `wa messages <chat>`) and see what the owner already said, what was already promised and what was already answered. Never repeat or contradict it. If the owner just wrote "let me check", do not answer as if you were making the promise for the first time.
2. **Do not sound like an assistant.** Mirror the length and manner of the owner's own recent messages: short, informal, answering only what was asked. No preamble, no recap of the question, no list of what you are about to do, no list of possibilities, no closings such as "let me know if you need anything else", no explanatory sentences.

A typical miss, with made-up names. The owner told Sam "let me check and get back to you". The agent then wrote Sam a paragraph promising to look into it, listing three things it might check and offering help afterwards. What the owner would have sent, if anything: "still on it, will tell you by tonight".

## Where this skill ends

| Holds                                                                              | Lives in                                                                 | Not here                                          |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------- |
| How to write on WhatsApp, and what the owner's style corrections taught            | this skill (`learned/`)                                                  |                                                   |
| Facts about the owner, people, projects, preferences about content                 | the assistant's long-term memory (`wa memory`, or your own agent memory) | a rule like "Maria prefers voice notes" is memory |
| Standing conduct rules with triggers ("always confirm before sending to a client") | your directives or instructions file                                     | a rule like "ask before sending" is conduct       |

If a correction is about style (length, tone, format, structure, what to leave out), it is recorded here. If it is a fact or a conduct rule, put it where it belongs and do not duplicate it here.

## Recording a correction

When the owner says how a message should have been written, after fixing the message:

1. Write one imperative line (the rule) and keep their words (the literal). Add a few keywords as `triggers` if the rule only applies to some messages.
2. Run, with the path the reminder printed:

```bash
node "<skill dir>/scripts/style.mjs" add --json - <<'JSON'
{"literal": "too long, say it in two lines", "rule": "Keep status updates to two lines.", "triggers": ["status", "update"]}
JSON
```

3. Tell the owner in one line what you recorded and that `retire <id>` undoes it.

Other commands: `status`, `list [--all]`, `retire <id>`, `remind [--text "..."]`. Secrets, phone numbers and e-mail addresses are replaced with `[omitted]` before anything is written. A rule that is not about style is not recorded.

To use your own starting rules, copy `assets/default-rules.md` to `learned/defaults.md` and edit it; updates never touch that copy.

## Limits by harness

- **Claude Code:** full support. The hook fires before the send and the reminder reaches the model. It works for sessions started after the hook was installed (`wa install`).
- **The daemon's own assistant (`wa agent`):** its runs start with `--setting-sources ""`, so no user hook runs there. It follows its built-in writing rule; this skill's learned rules are not injected into it. A group assistant can read this file as an ordinary skill entry.
- **Cursor and other harnesses:** no equivalent pre-send hook is installed. Read the skill, or run `style.mjs remind`, before sending.

## Configuration

| Name            | Default                     | If missing                 |
| --------------- | --------------------------- | -------------------------- |
| `WA_STYLE_HOME` | `learned/` beside the skill | the default folder is used |

Nothing turns the hook off silently. To remove it, run `wa uninstall`; the learned rules stay on disk.
