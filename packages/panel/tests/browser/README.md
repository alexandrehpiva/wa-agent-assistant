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
| `WA_PANEL_ONLY`    | Comma list of phases to run: `tour`, `reduced`, `actions`, `pending` (default: all).                                                                                                        |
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

The last lines print how many targets and text blocks the sweeps looked at, so a sweep that sees nothing cannot pass
unnoticed.
