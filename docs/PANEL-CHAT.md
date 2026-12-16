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
- **What reaches the bell and the push.** Only what needs you in particular. The assistant decides, answer by answer, and says so with a structured mark, not with words: before it writes an answer or sends a file that needs you, it calls `wa_chat_flag_attention` (`reason`: one short line, shown in the notification). An answer without the mark stays in the chat only, with no bell and no push, which is almost every answer. Requests for your yes and for the code always notify, because they wait for an action. A pending item notifies only when the assistant opened it with `pendingAttention` (a field of `wa_panel_post`); what a session reports along the way stays in the chat. The bell and the push read the same mark, so they never disagree, and a message stored before the mark existed does not notify. The assistant can also notify you directly, with no message behind it or pointing at one (see [Direct notifications](#direct-notifications)). The assistant's persona says when to mark (a decision only you can make, an error, a risk or a deadline, something blocked waiting for you, the final result of long work you asked for) and when not to (ordinary answers, progress, confirmations, session chatter). The tool changes nothing outside your own panel and is refused outside a panel chat turn.
- **Authenticator code.** A request for the code that opens while a chat turn runs shows a code field in the chat. The code is checked at once and forgotten: it is never stored, logged or shown to the model.
- **Stop.** Stop in the chat cancels the chat's own turn only. A turn running for WhatsApp keeps going. `/cancel` on WhatsApp still cancels everything.
- **Queue.** One turn runs at a time across both channels. A chat message sent while a WhatsApp turn runs waits behind it and the chat shows its place in the line.
- **Quotes.** A message can quote up to 20 earlier messages of the chat (`replyToIds`, in the order you chose; the older single `replyToId` still works and counts as one). One quote reaches the prompt as the `<quoted_message>` block. Several reach it as one `<quoted_messages>` block with every item numbered, its author (you or the assistant), its trust mark (your own text; verified; or untrusted data when the turn that wrote it read third-party content), its full text and its files. Up to 60,000 characters of text are shared among the items (each item up to 20,000); a longer item is shortened with the marker that says how to read the rest, and a closing line says how many items were shortened and which. No quote is dropped. A tainted answer among the quotes taints the run.
- **Screen context.** The subject open on the screen and the pending items you point at while typing go to the turn as context. The assistant gets the panel's own titles for the pending items, not the text the browser sent.

- **Your words count as yours.** What you type in the signed-in panel chat is treated like what you type in your own WhatsApp chat for the actions that hand your words on: leaving a note in a session's box (and moving it), scheduling or changing a routine, retiring a session, and asking for a daemon restart (which still needs the code, and is refused for a tainted run). The rule is structural, decided by the daemon from the request, never from words: the turn counts as yours only when **every** request in it is typed text (a file or photo you attach with it does not change that: what goes to the session is your stored typed text, never the model's). A turn with a recording, a pending item you pointed at (its dossier holds third-party text) or a quote of an answer that read third-party text (one such quote among several is enough) is an ordinary chat turn without the owner role, and those actions answer `not_owner_chat`. Earlier panel messages can be passed on by id like earlier WhatsApp messages: the daemon verifies the id against the chat's own store (role `owner`, no attachment, admitted as a request), never against text from the model, so an invented id is refused. **Not included:** anything that loosens a policy (it keeps asking for the authenticator code, in the chat or on WhatsApp), asking for a bypass grant, creating a watch, and answering the group-send card by free text; those stay with WhatsApp.

## The message box on the subject screens

The box fixed at the bottom of a subject screen ("Mensagem ao assistente sobre ...") sends a request to the same assistant, with the subject and the pending items you pointed at as context. It does not wait for the assistant: the message shows at once as "Enviando", the box is cleared and free, and you can send another while the first is processed. The panel asks the daemon to answer as soon as the request is admitted (the `wait: false` option of `agentSimulate`; the CLI and tests keep waiting for the whole run). If the send fails or is refused, the text and the pending chips go back into the box with the reason in plain words and a "Tentar de novo" button; nothing typed is lost.

## Direct notifications

The assistant can notify you on purpose, apart from any answer, with `wa_panel_notify` (`text`: one short line, up to 240 characters; `title`: optional, up to 80; `messageId`: optional). It exists for what needs your special attention and nothing else: the persona says so, and the server caps it.

- **With no message.** The notification opens the chat when you tap it. **With a message** (`messageId` of a message of this chat, checked to exist; an unknown id is refused as `not_found` and nothing is created) it opens that message, highlighted, like any other notification of the bell.
- **Bell and push.** The panel server stores each notification under a stable id (collection `notifications`, kept 14 days). Every open tab and device learns of it through the live stream (a `notification` change notice) and reads the list from `GET /api/notifications` (owner only); a device that opens later lists what it missed, unread and silent, and an id it already has is never listed twice. The push goes out under the same rules as the others: only when no panel window is in front of you, once per id, only while fresh. The default title is "O assistente pede sua atenção"; a title the assistant gave replaces it.
- **Limits.** At most 3 notifications per minute are accepted; one more is refused with `rate_limited` (the assistant is told the limit and when to try again, and keeps the rest for the chat). The same title, text and message inside 10 minutes is the same notification: the answer says `duplicate: true` and nothing new goes out.
- **Who may.** The assistant and the work sessions that use the `wa` MCP server (the `full` and `assistant` profiles) through `POST /api/agent/notifications` with the agent token; you read them (the owner cookie). It is tier T0 (it only alerts you on your own panel and devices) and it is not tied to a chat turn, so a routine or a session can use it too.
- **Not a reply.** It writes nothing in the chat: the assistant still answers you in the channel you are talking on.

## Urgent requests

What waits for you and expires is urgent. On WhatsApp your own chat is a chat with yourself, so those requests never notify you there; the daemon mirrors them to the panel (`POST /api/agent/owner-requests`, agent token, tier T0: it only alerts you) and the panel shows each one with its deadline:

- **What is mirrored.** Tool approvals and "are you sure?" asks, group-send cards, authenticator-code requests (settings, drafts, restart, unlock), owner-channel and vault code requests, session questions (`wa notify --kind question`), and the watch, Teams-reply, open-add, resend, late-messages, undo and unlock-confirmation cards. A request of the panel chat itself is urgent too.
- **What the panel does.** Tapping a notification (or the banner) opens that request in the panel with its full context (see "Detail and decision" below). The mirror itself only alerts; every decision goes through the daemon's own gates.
- **What is urgent.** The strong alert (red banner, alarm sound, long vibration, push that stays on screen) is only for what expires soon: a send, an approval or an authenticator code (always), and any other request (a session question, a card) when 60 minutes or less are left (`STRONG_ALERT_WINDOW_MS` and `isStrongAlert` in `packages/contracts/src/panel/notifications.ts`, one rule for the panel and for the push of the server). A request with more time left (a session question lasts a day) is an ordinary unread notification in the bell, with its deadline and a discreet accent, a chime and an ordinary push; it becomes urgent in the banner when it enters the last hour. It is never lost: the bell, the detail page and "Entendi" are the same.
- **The banner.** By default one line under the top bar: how many wait and the shortest deadline, with "Ver os pedidos". Opened, it lists them soonest first (the first in evidence) inside a height of its own (at most 42% of the screen, 340 px) that scrolls inside, each with "Abrir" and, for a request of WhatsApp, "Entendi". "Abrir" opens the detail and folds the banner. On the detail page of a notification it shrinks to a single line ("N pedidos esperando resposta" and "Ver na lista"), so it never covers what is being read.
- **Push and sound.** Urgent pushes use high urgency, stay until you act (`requireInteraction`), vibrate long and say the deadline. A browser cannot play a custom sound from a push, so a panel window that is open but hidden plays a stronger alarm (synthesized in the page); ordinary messages keep the short chime. When the request is answered, expires or is cancelled, a quiet push with the same tag replaces the urgent one and closes by itself.
- **Closing.** The daemon tells the panel when each request ends (answered, expired, cancelled); the panel also expires it at the deadline on its own. At most 30 stay open; they do not count against the 3 notifications per minute.
- **Off.** There is no setting: it works only when the panel is installed (the daemon reads `agent.json`).

## Detail and decision

Each urgent request opens in a window with what you need to decide, built by the daemon from its own record (never from the panel): what it is, who asked (the assistant, or a work session by its name), to whom or where it goes, the exact text or caption, the files by name and size, what happens if you approve and if you deny, what the daemon does not know, and warnings (the text came from third-party content, the request came from a session, a redaction). What someone else wrote is marked as untrusted data.

- **Approve or deny.** For a tool approval and a group-send card the window has Approve and Deny. They call the same check as answering on WhatsApp (pending, not expired, same gates), then the daemon sends a short notice to your own chat and the request leaves the list. A late "yes" on WhatsApp does nothing.
- **Code requests.** For an authenticator-code request (settings, drafts, restart, unlock) you type the six digits in the window; they go once to the authenticator gate, with its usual attempt limit and lockout, and are never stored or shown again. There is no Deny: the request ends by itself.
- **Adjust with the assistant.** "Ajustar com o assistente" attaches the request to a chat message (`ownerRequestKey` of `chatSend`; the message shows a chip with its title). The assistant gets the request's detail as data, reads your words, cancels the original with `wa_owner_request_cancel` (only the one you attached, only while it is open) and opens a new request with the adjusted text, which asks you again. The requester is told by the daemon to wait; nothing original is sent. An unknown key is refused as `not_found`, a kind that cannot be adjusted as `not_decidable`.
- **Ended requests.** A request that ended in the last hour (the last 50, in memory) still opens read-only as `ended`; you can still adjust it, in which case the assistant opens a new one without cancelling anything.
- **Not decidable in the panel.** Session questions, owner-channel and vault code requests, and the watch, Teams-reply, open-add, resend, late-messages, undo and unlock-confirmation cards show their line and say they are answered on WhatsApp. A session question can still be taken to the assistant.
- **Direct notifications** may carry a `detail` (up to 4000 characters, written by the assistant and not verified) with the full context, shown when you open the notification.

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

## Quotes in a note for a session

When you pass a panel chat message on to a work session (the same rule as above), the daemon attaches the full text of what that message quoted: every quote of `replyTos` in the order you chose, then what they quote (up to the same depth and count as the prompt), each message once. It is read from the chat's own store, with no model, in the daemon block of the note, before the session's last notice, so a short answer such as "yes, now" reaches the session together with the message it answers. Each item says who wrote it (you, the assistant, or a session or daemon report); an assistant reply of a turn that read third-party text, or a session report, is marked as data, and secrets are redacted as in WhatsApp. The assistant's confirmation says that the quoted message went along only when it did. A quote that is no longer stored is named as such and the chain stops there.
