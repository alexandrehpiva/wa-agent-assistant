# Browser check of the screen (AC-O-53)

The screen on a phone, in a real Chromium: touch, Pixel 7 viewport (412 x 915, 2.625 pixel ratio, Android user agent).
It is not part of `pnpm check` (it needs a browser and the test MongoDB); it has its own command.

## Run

```sh
pnpm --filter wa-agent-assistant-panel run test:browser
```

It builds the web UI (`vite build`), starts an isolated panel (real HTTP server and engine, fake assistant, invented data,
a database of its own on the test MongoDB at port 27047 that the panel tests already use, a free port), drives it with
`playwright-core` in headless mode, prints the result and stops everything. Exit code 0 means every check and every sweep
passed. It never touches the real panel, `~/.wa-agent-panel`, its MongoDB or the assistant.

Screenshots go to `$WA_PANEL_SHOTS` (default: a folder `wa-panel-browser-shots` in the system temp directory). They are
not committed.

| Variable           | Use                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WA_PANEL_SHOTS`   | Folder for the screenshots.                                                                                                                                                                 |
| `WA_PANEL_ONLY`    | Comma list of phases to run: `tour`, `reduced`, `actions`, `pending`, `install`, `chat`, `chat-rich`, `chat-history`, `sheet`, `requests` (default: all).                                   |
| `WA_PANEL_BROWSER` | Path of a Chromium or headless shell. Without it the script uses Playwright's own download and, if that is missing, the newest headless shell in Playwright's cache. Nothing is downloaded. |

To look at the same data by hand: `pnpm --filter wa-agent-assistant-panel run browser:serve` prints a login address
and keeps the isolated panel up until Ctrl+C.

## What it checks

1. `tour` (Pixel 7, 360 x 800 and desktop 1280 x 800): walks every state that a read-only visit reaches (list, menus,
   move, selection, folder form and edit and archive, subject edit, history of a subject and of a folder, merge choice
   and preview, subject screen, merged-subject link, suggestions, health, every Settings section), takes a screenshot of
   each, and sweeps it: no sideways scroll, every window and menu inside the visible area and scrolling when taller, text
   contrast (WCAG AA), and on the phones every visible interactive target at least 44 x 44 px (a checkbox counts with its
   label).
2. `reduced` (Pixel 7 with `prefers-reduced-motion: reduce`): across home, menu, window, notices, folder collapse,
   suggestions and Settings, no element declares an animation or a transition longer than 1 ms and the browser reports no
   running animation. Two controls prove the sweep can see motion: with motion allowed the notice declares an animation
   and the sweep finds some.
3. `actions` (Pixel 7, by touch only): collapse and expand a folder; move one subject and undo from the notice; move
   several into a new folder; create, edit, reorder, lock, unlock, archive (empty and with subjects), show archived and
   reactivate a folder; edit, lock, close and reopen a subject; history of a subject (reasons, undo one change) and of
   a folder; three notices that must not cover the end of the list, a menu or a window; the link of a merged subject;
   merge with preview, unchecking messages, apply and undo the whole set; suggestions (uncheck a step, apply, see what
   changed, reject, decided tab); Settings (usage, change a panel setting, a loosening change that opens the
   authenticator card, give up without typing any code, history, back). Each effect is read from the server, not only
   from the screen.

4. `pending` (Pixel 7, by touch): in the message box, the Pendência button lists the open items of the subject open
   (and of every subject, grouped, when none is open); a tap makes a chip; typing `#` opens the same list on the field
   and a tap chooses; sending hands the assistant a labelled block with the item, stores the reference and the item
   shows "Ligada a 1 mensagem sua". The open list and the chips are swept like every other state (44 px, contrast,
   fit).

5. `chat` (Pixel 7 by touch, plus desktop and dark): a second isolated panel connected to the fake assistant of the
   chat (`tests/helpers/chat-fake-assistant.ts`, a real daemon protocol on a temporary socket). Checks: without a chat
   channel there is no floating button, and none when the assistant turns the channel off; the button is 56 px at the
   bottom right and rises above the message box without covering it; the sheet opens, sends, shows the live text with
   its line breaks, a tool step and the final message, and announces the end of the answer once; an approval waits in
   the tray at the top and the button decides it; the authenticator code goes in a numeric one-time-code field outside
   the message box, a wrong code leaves the field empty and a right one closes the card, and no code is left in the page
   or the browser storage; Parar cancels; pulling the header down (real touch events) and the system back button close
   the sheet, the draft and the conversation stay, focus returns to the button; scrolled up, news are counted in
   "↓ N novas" and the button goes to the end; the button pulses while a turn runs and does not with reduced motion;
   the desktop side panel is 420 px, does not cover the list and Esc closes it. The states are swept like every other
   (44 px, contrast, fit) in light and dark.

6. `sheet` (Pixel 7 by touch, on the panel connected to the fake assistant): a tap on a pending item opens its sheet
   with the detail the assistant attached, the origin (with the WhatsApp text read on demand) and the history, all as
   plain text and marked "não conferido"; Tratar no chat closes the sheet and opens the chat with the item as a chip and
   the intent message in the box, and sending it hands the assistant the context of the item (read from the fake
   assistant's call); Marcar como feita asks first (cancelling changes nothing), then marks the item and offers
   Desfazer, which opens it again (each effect is read from the server); the list row shows both actions; in the
   timeline the original message of an event is highlighted ("Mensagem do evento") and its WhatsApp neighbours stay
   folded behind "Ver mensagens vizinhas", then show labeled and dimmed with softer colors (not opacity) so the text
   keeps its contrast. The states are swept like every other.

7. `chat-rich` (Pixel 7 by touch, plus a desktop context and one with reduced motion; its own panel and fake assistant
   with a history of 29 messages and a page of 20, so older messages have to be fetched): the assistant's Markdown
   is drawn safe (bold, heading, link in a new tab with `noopener noreferrer` and its domain, a `javascript:` link
   that is not a link, an external image replaced by a marker, an own image that loads, raw HTML and a script that
   never run, a wide table that scrolls under the finger without starting the quote gesture, a code block with
   highlighting and a copy button that reaches the clipboard); files (choose two, chips with state, send, cards with a
   thumbnail and a download that is an attachment, refusals by code, a 3600 x 2400 photo reduced in the browser to at
   most 2048 px and smaller than the original, the Arquivos menu with both tabs); voice (the Chromium fake
   microphone records, the bar shows the timer and the level, the note goes up through the same file route, the
   message carries it with no text, the transcript shows under the player that uses the inline link; the same from
   the subject's own message box, sent through the chat with the subject id); the drag-right gesture by real touch
   (follows from 40 px, caps at 72 px, icon full and one vibration past 56 px, release quotes and focuses the box,
   a short drag, a drag from the left edge and a vertical drag do nothing, `touch-action: pan-y`, no animation under
   reduced motion); the long press opens the options in a bottom sheet; the quoted excerpt goes to the original
   (fetched with `around`) and highlights it for a moment, and an original that is gone says so and stops being a
   button; three pins, the strip, a fourth refused with words, unpin; a report card opens the sandboxed frame; on the
   desktop the arrow, the menu, the arrows between messages, Enter, Esc (first the quote, then the chat), the copy
   actions and "Ver no assunto". The file and pin routes are the panel's real ones, talking to the fake assistant
   over its socket. The microphone flags (`--use-fake-device-for-media-stream`,
   `--use-fake-ui-for-media-stream`) are in `launch.ts`.

   `chat-history` (Pixel 7 by touch, plus a desktop context; its own panel and fake assistant with 131 messages, a
   stored rotation marker in the middle and a page of 50): the newest 50 show with the way to older ones; scrolling to
   the top loads the page before with `before` and `limit` 50 while the first message on screen stays where it was
   (followed frame by frame, drift at most 2 px); a finger drag to the top reads every page until "Início da conversa",
   with the rotation line between the right two messages; search finds a message that is not loaded, the hit opens it
   through `around`, highlights it and brings it on screen, and one tap returns to the newest messages; the summary
   window shows the text as written by the assistant, edits (the assistant holds the new text, marked as edited),
   asks before deleting and then shows the empty state; a new rotation adds "Conversa resumida" or "Nova conversa"
   at the end, after the message that came between; on the desktop the search works from the keyboard and Esc closes
   the summary window without closing the chat. The summary routes are the panel's real ones, talking to the fake assistant over its socket.

8. `install` (Pixel 7, a fresh context): the app is installable. Over `http://127.0.0.1`, which Chrome treats as a
   secure context like the HTTPS of the tailnet, the check reads `Page.getInstallabilityErrors` through the DevTools
   protocol and requires an empty list, reads the parsed manifest (`Page.getAppManifest`, no warning, standalone, three
   icons), and requires the service worker to be active at the root scope, to control the page after a reload, to keep
   no cache, and to leave `/api/` alone. Without a real HTTPS host this does not prove that the tailnet address passes
   (the certificate is Tailscale's); it proves the files and headers satisfy the criteria.

The last lines print how many targets and text blocks the sweeps looked at, so a sweep that sees nothing cannot pass
unnoticed.

## Owner requests (`requests` phase)

Seeds fictional requests (group send with attachments, approval, authenticator code, session question, plain notice, an already answered request) and walks the banner, the bell, the detail page of each, the confirmation with the code field (wrong code), "Ajustar com o assistente" (chip, `ownerRequestKey` reaching the fake daemon, chip back to the detail) and the ended state, at 390px and 1280px. It also seeds two more panels: thirty short requests (the banner is one line, opens inside a height of its own, folds to one line on the detail and is compact again on return) and 24 session questions with a day left plus one code in minutes (only the code is urgent; the questions wait in the bell with their deadline).
