# Panel chat: turning it on and operating it

The panel chat is a second conversation with the assistant, in the panel's browser screen, next to WhatsApp. It is the same assistant: same persona, same tools, same approvals, same limits. It is **off by default**.

Related documents: [ASSISTANT.md](ASSISTANT.md), [CONFIGURATION.md](CONFIGURATION.md), [SECURITY-MODEL.md](SECURITY-MODEL.md), [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Turning it on

Enabling the chat loosens what can reach the assistant, so it needs the authenticator app code. Run it from a terminal:

```sh
wa agent web-channel enable
```

The command asks for the 6-digit code at a hidden prompt. When the code is right it writes the setting, restarts the assistant (a few seconds; a turn in progress is cut) and answers `enabled`. Without a terminal (a script, a Claude Code session) the code is requested from you on WhatsApp instead: your own chat receives the request, stating that the panel chat will be turned on and that it came from a command without a terminal, and the command waits up to 10 minutes for the code. The same rules as `wa policy set` apply: one pending code request at a time, at most three such requests per hour, and a request you deny or let expire is not asked again for 24 hours. A wrong or expired code changes nothing. The terminal path is unchanged.

Check the state at any time:

```sh
wa agent web-channel status
```

## Turning it off

```sh
wa agent web-channel disable
```

Turning it off is the stricter direction: it asks for no code. The assistant restarts as well. While it is off, every chat route answers `channel_disabled` (HTTP 409), the panel shows the chat as unavailable, and the assistant writes **no** row for the web conversation. WhatsApp is not affected in either state.

Editing `assistant.webChannel.enabled` in `config.json` by hand takes effect the next time the assistant starts; use the command above so the code check and the restart happen together.

## What the chat does differently from WhatsApp

- **Live text.** The answer appears as it is written. A connection that drops resumes where it stopped (no text lost or repeated).
- **Approvals.** A tool call that needs your approval shows up as a card with buttons. The same card also goes to WhatsApp when no chat tab is open, and after `assistant.webChannel.approvalFallbackSec` seconds without an answer when one is (default 60; `null` = never). Answering on either side settles it for both, once.
- **What reaches the bell and the push.** Only what needs you in particular. The assistant decides, answer by answer, and says so with a structured mark, not with words: before it writes an answer or sends a file that needs you, it calls `wa_chat_flag_attention` (`reason`: one short line, shown in the notification). An answer without the mark stays in the chat only, with no bell and no push, which is almost every answer. Requests for your yes and for the code always notify, because they wait for an action. A pending item notifies only when the assistant opened it with `pendingAttention` (a field of `wa_panel_post`); what a session reports along the way stays in the chat. The bell and the push read the same mark, so they never disagree, and a message stored before the mark existed does not notify. The assistant's persona says when to mark (a decision only you can make, an error, a risk or a deadline, something blocked waiting for you, the final result of long work you asked for) and when not to (ordinary answers, progress, confirmations, session chatter). The tool changes nothing outside your own panel and is refused outside a panel chat turn.
- **Authenticator code.** A request for the code that opens while a chat turn runs shows a code field in the chat. The code is checked at once and forgotten: it is never stored, logged or shown to the model.
- **Stop.** Stop in the chat cancels the chat's own turn only. A turn running for WhatsApp keeps going. `/cancel` on WhatsApp still cancels everything.
- **Queue.** One turn runs at a time across both channels. A chat message sent while a WhatsApp turn runs waits behind it and the chat shows its place in the line.
- **Quotes.** A message can quote up to 20 earlier messages of the chat (`replyToIds`, in the order you chose; the older single `replyToId` still works and counts as one). One quote reaches the prompt as the `<quoted_message>` block. Several reach it as one `<quoted_messages>` block with every item numbered, its author (you or the assistant), its trust mark (your own text; verified; or untrusted data when the turn that wrote it read third-party content), its full text and its files. Up to 60,000 characters of text are shared among the items (each item up to 20,000); a longer item is shortened with the marker that says how to read the rest, and a closing line says how many items were shortened and which. No quote is dropped. A tainted answer among the quotes taints the run.
- **Screen context.** The subject open on the screen and the pending items you point at while typing go to the turn as context. The assistant gets the panel's own titles for the pending items, not the text the browser sent.

- **Your words count as yours.** What you type in the signed-in panel chat is treated like what you type in your own WhatsApp chat for the actions that hand your words on: leaving a note in a session's box (and moving it), scheduling or changing a routine, retiring a session, and asking for a daemon restart (which still needs the code, and is refused for a tainted run). The rule is structural, decided by the daemon from the request, never from words: the turn counts as yours only when **every** request in it is typed text (a file or photo you attach with it does not change that: what goes to the session is your stored typed text, never the model's). A turn with a recording, a pending item you pointed at (its dossier holds third-party text) or a quote of an answer that read third-party text (one such quote among several is enough) is an ordinary chat turn without the owner role, and those actions answer `not_owner_chat`. Earlier panel messages can be passed on by id like earlier WhatsApp messages: the daemon verifies the id against the chat's own store (role `owner`, no attachment, admitted as a request), never against text from the model, so an invented id is refused. **Not included:** anything that loosens a policy (it keeps asking for the authenticator code, in the chat or on WhatsApp), asking for a bypass grant, creating a watch, and answering the group-send card by free text; those stay with WhatsApp.

## Flags on messages

Any message of the chat (yours or the assistant's, including what a work session reports through it) can carry flags from a closed list of five: **Importante**, **Fazer depois**, **Decisão**, **Acompanhar** and **Resolvido**. The list is fixed (the owner cannot create flags yet); it is defined once in the contract (`CHAT_FLAGS` in `packages/contracts/src/chat/constants.ts`), and adding one is a line there plus its name in the panel's catalog.

- **Put and take off.** In the "Opções da mensagem" menu, "Marcar com flags" opens a window with one toggle per flag; a message can have several. The flags show under the text of the message as a shape and the name (star, clock, diamond, circle, check), never colour alone.
- **Filter.** "Filtrar por flag" in the chat menu (the three dots) lists the messages of the whole conversation, not only the loaded ones, that carry the chosen flag, newest first. Tapping one closes the window and goes to the message, highlighting it, like a pinned message. "Limpar filtro" clears the choice.
- **Where it lives.** The assistant stores the flags in its database (`channel_messages.flags_json`), so they survive a reload and show on every device. A flag put on one screen reaches the other open screens through the `message.flagged` event. The routes are owner-only: `PUT` and `DELETE /api/chat/messages/:id/flags/:flag` and `GET /api/chat/flagged?flag=`; a flag outside the list is refused as `invalid_input`.
- **Not in this release.** Creating or renaming flags, filtering by more than one flag at once, and flagging the quiet system lines (the "assistant started over" marker has no menu).

## Settings

The related keys, with defaults and limits, are in [CONFIGURATION.md](CONFIGURATION.md): `webChannel.enabled`, `webChannel.approvalFallbackSec`, `webChannel.maxImageMb`, `webChannel.maxDocumentMb`, `webChannel.fileQuotaGb`, `webChannel.fileWarnPercent`, `webChannel.skillDirs`. The Settings screen of the panel shows the switch but does not change it.

## When something is wrong

| What you see                                                       | Likely cause                                                | What to do                                                              |
| ------------------------------------------------------------------ | ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| The chat screen says it is unavailable                             | The chat is off                                             | `wa agent web-channel enable`                                           |
| The chat says it has no connection to the assistant                | The assistant is stopped or restarting                      | `wa status`, then wait for the restart; the screen reconnects by itself |
| `enable` was refused for too many code requests or a recent denial | Too many WhatsApp code requests, or you denied the same one | Wait, or run it in a terminal window                                    |
| A card was answered on WhatsApp and the chat still shows it open   | The tab is offline                                          | The card updates when the tab reconnects                                |

## Testing it

The end-to-end harness in `tests/e2e/chat/` boots the real assistant and the real panel with a fake `claude`. It runs with `pnpm test` (it needs the test database of the panel). See its README.

## Quotes that quote

A quoted message that quoted others brings them to the prompt as a cascade: link 2 is what the owner's messages quote, link 3 what those quote, nothing deeper, at most 20 extra messages, each once. Cascade items carry `cascade_depth` and `cited_by` in the `<quoted_messages>` block and are background, not the owner's choice.

## Quotes in the prompt: whole or by reference, never cut

What the owner chose enters whole while it fits (8,000 characters each, 24,000 together, the shortest first). A longer text and every cascade item enter as a `<quoted_message_ref>`: id, author, trust mark and size, no text and no excerpt. The assistant reads what it needs with two read-only tools, only in a turn of the chat:

- `wa_chat_get_message` (`messageId`, optional `offset` and `limit`): the whole text in pages; `nextOffset` says where the next page starts and is `null` at the end.
- `wa_chat_quote_chain` (`messageId`, optional `depth`, `limit`): the quotes of a message as references (id, author, time, size, trust, who cites it), never a text.

`wa_chat_flag_attention` (`reason`, up to 120 characters) is the third tool of the chat: it marks the answers and files the same turn delivers afterwards as worth a notification (what was already delivered stays as it was).

Both `wa_chat_get_message` and `wa_chat_quote_chain` return the trust mark of the message; reading one that is not clean taints the run. A reply of the assistant quotes the owner's message it answers when the conversation moved on during the turn.

The same two rules hold on WhatsApp, with the tools it already had: a quoted text or a quote-chain hop above 8,000 characters (or past 24,000 for the chain) enters as a reference to read with `wa_read_message`, and a reply quotes the owner's message when he wrote again while the turn worked.
