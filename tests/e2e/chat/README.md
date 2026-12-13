# End-to-end harness of the panel chat

These tests boot the **real** assistant (daemon, runtime, pipeline, web channel, SQLite, socket) in the test process and the **real** panel server over a test Mongo database, then use the panel the way a browser does: log in with the owner token, read `/api/stream` as SSE and call `/api/chat/*`.

Only the model and WhatsApp are replaced:

- `fake-claude.mjs` is a standalone executable that speaks the `stream-json` protocol of `claude` (partial messages, tool calls, an approval request, a daemon call as the run). Each test writes its script with `stack.claude.setScenario(...)`; every spawn is recorded and readable with `stack.claude.spawns()`.
- WhatsApp is the repository's `FakeDriver`: `stack.typeOnPhone(...)` is the owner typing, `stack.phoneTexts()` is what the owner would read.

## Files

| File                    | Role                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `stack.ts`              | `startStack` (the assistant) and `startPanel` (the panel), plus shared helpers                            |
| `panel-client.ts`       | `PanelClient` (the JSON routes), `ChatStream` (the SSE reader, can be cut and resumed), `buildScreenText` |
| `fake-claude.mjs`       | The fake model                                                                                            |
| `parity.e2e.test.ts`    | AC-C-02, AC-C-25 and the pending items a message points at                                                |
| `stream.e2e.test.ts`    | AC-C-05, 15, 16, 20, 21, 23 and the scope of Stop                                                         |
| `approvals.e2e.test.ts` | AC-C-17, 18, 19                                                                                           |
| `security.e2e.test.ts`  | AC-C-07, 14, 24 and turning the chat on                                                                   |
| `files.e2e.test.ts`     | AC-C-29 to 34, 40 to 42: upload, files in the turn, download and link, refused type, quote, pins          |

## Running

```sh
pnpm exec vitest run tests/e2e/chat
```

It needs the Mongo of the panel's tests (`docker compose` project `wa-agent-panel-dev-server`, port 27047). Each test file uses its own database name and drops it. Nothing touches the real state directories or the real containers.

## Rules of the harness

- The assistant's SQLite file is read only after `stack.stop()`. The daemon runs in this process with its own SQLite build; a second connection to a live file would release its file locks.
- Waits are on facts (an event seen, a row stored), never on a fixed pause. The two long tests of AC-C-19 do wait in real time, because the shortest fallback a configuration may have is 15 s. The default of 60 s is covered by the fake-clock tests of the web channel.
- The authenticator code is derived from the test seed, as the app would. A test that checks the code is written nowhere searches for it between non-digits.

## Not covered here

The real `claude` and the real Grok, a real WhatsApp, a real browser and a real phone are not part of this harness.
