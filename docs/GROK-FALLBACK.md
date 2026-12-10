# Grok as a last resort when no Claude account has credit

This note studies how the assistant can keep answering when every Claude account is at its usage limit or logged out, by sending the turn to Grok through a 9router. It records what the product already offers, what was measured on a real 9router, the options compared, the recommendation, what was built behind a flag that is off by default, and how the owner turns it on and off.

Nothing here changes the default behavior. With the new fields absent, the queue behaves exactly as before.

## 1. What the product already offers

| Piece                | Where                                                                                 | What it gives the fallback                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ninerouter` backend | `src/policy/assistant-config-schema.ts` (`ninerouterBackend`)                         | `claude` stays the only harness. It runs with the assistant profile and only inference goes to a 9router (`baseUrl`, `model`).                                                                                            |
| Provider             | `src/agent/providers/ninerouter-provider.ts`                                          | Sets `ANTHROPIC_BASE_URL` to the daemon relay, a per-run token, the model for every alias, and a config folder with no OAuth login in it.                                                                                 |
| Relay                | `src/agent/providers/gateway-relay.ts`                                                | Keeps the long-lived 9router key out of the child. Forwards only `POST /v1/messages` and `count_tokens`. Maps 429, 401/403 and 5xx to structured failures and sets `x-should-retry: false` so the queue moves on at once. |
| Capabilities         | `GATEWAY_DEFAULT_CAPABILITIES` in `src/core/model-provider.ts`, `gatewayCapabilities` | Conservative default: folded system prompt, translated tool use, no parallel tools, no images, no Anthropic server tools, no cost reported. The entry may declare more.                                                   |
| Description          | `src/agent/providers/provider-description.ts`                                         | One place the doctor, `/usage` and the notices read capabilities and login hints from.                                                                                                                                    |
| Task classes         | `BackendQueue.eligible` in `src/agent/backends/queue.ts`                              | `dev-session` runs only on the `~/.claude` entry. `assistant-turn` and `aux-no-tools` go to the entries that list them in `classes`.                                                                                      |
| Groups               | `servesGroup` in `src/agent/backends/router.ts`                                       | A group turn only goes to an entry whose capabilities declare `anthropicServerTools`.                                                                                                                                     |
| Images               | `refusesImages` in the same file                                                      | A turn with an image skips an entry that declares `images: false`.                                                                                                                                                        |
| Order                | `BackendRouter.route`                                                                 | Walks the queue in order and moves on only on a usage limit, a missing login or an unavailable provider, and only before any tool ran in the turn.                                                                        |
| Cost                 | `ClaudeHarnessBackend.run`                                                            | A provider that does not report cost contributes 0 to the daily cap.                                                                                                                                                      |
| Gate                 | `src/agent/human-gate/config-diff.ts`                                                 | A new `ninerouter` entry, or raising `images` or `anthropicServerTools`, is a loosening and asks for the authenticator code.                                                                                              |
| Switch notice        | `noticeBackendSwitch` in `src/agent/pipeline.ts`                                      | When the main conversation is answered by a different entry, the owner gets one notice that says which and why.                                                                                                           |

Permissions do not depend on the provider. The launch profile (`--allowedTools`, the permission prompt tool `wa-perm`, `--strict-mcp-config`, settings, the `wa` MCP server) is built from the request, and the provider only replaces `--model` and removes `--fallback-model` (`withProviderModel`). The same profile therefore reaches Grok. A test compares the argv of a Claude run and a Grok run and requires them to be equal apart from the model.

## 2. Gaps found

Reading the router against the goal "Grok only when every Claude account is out" showed four gaps in the existing `ninerouter` entry:

1. **Order.** An entry listed first, or an entry in the middle of the queue, answers before Claude. Even listed last it runs before a Claude account that is reserved by another holder or waiting for its recheck, because the router moves those two groups to the end of the order.
2. **No wait.** A Claude account blocked until two minutes from now is skipped immediately and the next entry answers.
3. **Sticky conversation.** A resumed main conversation stays on the entry that owns it. After Grok answered once, the next turn would keep going to Grok even with Claude back.
4. **Silent skip.** When the 9router key is missing, the entry is skipped and the owner only learns it from the doctor.

## 3. What was measured

Measured on 2026-12-09 against the local 9router (`http://127.0.0.1:20128`, `com.9router.autostart`), `claude` 2.1.339.

| Check                                                                                                                                          | Result                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/models`                                                                                                                               | 200 without a key, 153 models.                                                                                                                                                                                                                                                                          |
| Grok models                                                                                                                                    | `bzl/grok-4.3` and `bzl/grok-4.20`: context 256000, max output 64000, tools yes, vision yes, reasoning yes, search yes, pdf no.                                                                                                                                                                         |
| Combos                                                                                                                                         | `nim-combo` (vision, pdf, tools, search), `nim-combo-2`, `nim-judge` (vision, tools). None is Grok.                                                                                                                                                                                                     |
| Price per 1M tokens                                                                                                                            | Not reported. The listing has only `capabilities`, `context_length`, `id`, `max_completion_tokens`, `object`, `owned_by`.                                                                                                                                                                               |
| `POST /v1/messages` without a key                                                                                                              | 401 `invalid_api_key` in 0.36 s.                                                                                                                                                                                                                                                                        |
| Isolated `claude -p` (temporary `CLAUDE_CONFIG_DIR`, `ANTHROPIC_BASE_URL` at the 9router, invalid token, model `bzl/grok-4.3`, `Read` allowed) | `system/init` arrives, the call reaches the 9router, the answer is `authentication_failed`, and `claude` retries eight times in 90 s. This is the case `x-should-retry: false` in the relay exists for. `claude` also prints `unrecognized_model` for a non-Anthropic model name; it is only a warning. |

Not measured: a real inference. The Keychain item the product reads (`wa-agent-assistant.9router`, account `owner`) does not exist on this Mac, and neither does `wa-agent-kit.9router`. The 9router rejects an unauthenticated inference. The key was not taken from the 9router's own database because the task allowed only the Keychain entry the product uses. So the following are still unverified with a real Grok: tool_use translation (a `Read` round trip), an image turn, streaming behavior, the real `wa` and `wa-perm` MCP flow, latency per turn and cost. The product tests cover the harness side with a fake claude and a fake gateway, not the model side.

To close this gap once: run `wa 9router key set` on the Mac (the owner types the key), then run the three probes in section 8.

## 4. Options

|                              | 1. `ninerouter` entry as last of the queue                                                                                                                                    | 2. cca router with a Grok backend                                                                                                     | 3. Grok direct in the assistant (old kit)                                                                          | 4. Degraded mode, text only            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| What it is                   | Existing backend kind, plus a last-resort role                                                                                                                                | The `com.claude-accounts.router` forwarder gains a second destination, the assistant points `ANTHROPIC_BASE_URL` at it                | `grok-build` provider of the old kit: Cursor's agent API over HTTP/2 with protobuf, translated to the Messages API | No tools, the owner is told            |
| Harness                      | `claude` with the same profile                                                                                                                                                | `claude` with the same profile                                                                                                        | `claude` through a local translator                                                                                | None (daemon calls a text endpoint)    |
| Permissions                  | Same argv, same `wa-perm`                                                                                                                                                     | Same, if the profile is kept                                                                                                          | Same, if the profile is kept                                                                                       | No tools, so none to grant             |
| Tools (`wa`, `wa-perm`)      | Native Messages API tools, translated by the 9router                                                                                                                          | Same translation, in a second hop                                                                                                     | Translated by our own code                                                                                         | None                                   |
| Images, files                | Only if the entry declares `images`; the 9router lists vision for Grok and no pdf                                                                                             | Same                                                                                                                                  | Placeholder text in the old kit                                                                                    | None                                   |
| Format                       | Same stream, same reply path                                                                                                                                                  | Same                                                                                                                                  | Same                                                                                                               | Text only                              |
| Key                          | Keychain, behind the relay, the child never sees it                                                                                                                           | A second place that holds the key                                                                                                     | Cursor access token read from the Keychain                                                                         | Keychain                               |
| Security risk                | A weaker model reads third-party messages with the same tools. Content leaves to the 9router upstream. Mitigated by identical permissions, human approvals and the code gate. | Same, plus the cca router stops being "a fixed Anthropic destination", which is its stated safety property (`ANTHROPIC_UPSTREAM_URL`) | Same, plus a reverse-engineered private API that can break without notice and may breach the provider's terms      | Lowest: nothing to inject into         |
| Cost                         | The 9router bill for the Grok model; not counted in the daily cap (`reportsCost: false`)                                                                                      | Same                                                                                                                                  | Cursor plan usage                                                                                                  | Same as option 1 for text              |
| Effort                       | Small: this branch                                                                                                                                                            | Large: another repository, new routing and a decision rule                                                                            | Large: the old kit code was removed from the product on purpose                                                    | Already exists in part (`openai-http`) |
| Reversible                   | Remove the entry or the flag                                                                                                                                                  | Uninstall the route                                                                                                                   | Delete the provider                                                                                                | Remove the entry                       |
| Fidelity to "same as Claude" | Highest of the four                                                                                                                                                           | Same as 1 but with more moving parts                                                                                                  | Same, with more fragility                                                                                          | Lowest                                 |

Notes on option 2. The cca router today has one route (`anthropic`), one fixed upstream, and it only observes plan limits; it never switches provider. It is owned by another repository, and the assistant strips `ANTHROPIC_BASE_URL` from its own launches, so the assistant does not go through it. Adding Grok there duplicates what `GatewayRelay` already does and gives up the property that nothing in a request chooses the destination.

Notes on option 4. The `openai-http` entry and the owner relay while limited (`relayWhileLimited`) already give a text-only path. It is worth keeping as the floor when the fallback itself is out.

## 5. Recommendation

Use option 1: a `ninerouter` entry for a Grok model, marked as a last resort, at the end of `assistant.backends`. It keeps one harness, one launch profile and one permission model, reuses the relay that keeps the key away from the child, and needs only a small router change. Keep it behind `lastResort: true` and an explicit entry in the owner's config, so nothing changes until the owner adds it and approves it with the authenticator code. Declare `images: true` only after an image turn was verified with the real Grok, and leave groups off: a group turn depends on Anthropic server tools and the restricted group profile, which Grok does not provide. Dev sessions stay on `~/.claude`. Treat option 4 as the floor when the fallback is also unavailable.

The privacy cost is real and is the owner's call: while the fallback answers, the content of the turn (including messages from third parties that the assistant reads) goes to the 9router upstream and to the Grok provider, not to Anthropic. That is why the entry is gated by the code and announced in every switch notice.

## 6. What was built (flag off by default)

All of it is in `assistant.backends[]` entries of `kind: "ninerouter"`:

| Field                   | Default | Effect                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lastResort`            | `false` | When `true`, the entry goes after every other entry, pending and reserved ones included, whatever its position in the file.                                                                                                                                                                                                                                                           |
| `lastResortWaitMinutes` | `15`    | The entry only answers when every other entry serving the class is out: blocked by a usage limit that returns at least this many minutes from now, or with no reset time given, or without a login, or already unavailable in this turn. A Claude account that is free, or that comes back sooner, keeps it idle and the owner gets the usual usage-limit notice with the reset time. |

Rules that come with the role:

- The schema refuses a last-resort entry that is the only one serving a class, and refuses the field on any other kind (strict object).
- The limiter (`BackendQueue.classBlock`) counts a last-resort entry only while it is open, so the existing "come back at HH:MM" notice and the hold between runs keep working when Claude returns soon.
- A main conversation does not stay on a last-resort entry. When a Claude account is back, the next turn goes to it with the restart prompt the router already uses for any account change, and the notice says "I am answering from the account claude-1 again". A resumed conversation that is not the main one and lives on the entry keeps running there, since it has nowhere else to go.
- `dev-session` is unchanged (only `~/.claude`). Groups and images are refused by the existing checks unless the entry declares the capability.
- The launch profile is the request's. Nothing in the provider can add permission or tools.
- Missing key: the entry is skipped, a `needs_login` block is recorded, nothing fatal happens, and the usage-limit notice adds "The last-resort fallback grok (9router) could not answer either: it is not logged in: run `wa 9router key set`." The doctor shows the same.
- Gate: turning `lastResort` off on an entry that already existed is a loosening (it would answer before Claude comes back) and asks for the code. Turning it on, or changing the wait, does not.
- Notice when Grok answers (first turn after a switch): "This reply came from the account grok: the account claude-1 hit its plan usage limit and comes back at HH:MM. This turn used 9router with the model bzl/grok-4.3, in the same harness as Claude and with the same tools. This is the last-resort fallback: it only answers while every Claude account is out, under the same permissions and approvals, and it does not read images or serve groups unless declared. I go back to Claude on the next message once an account is available."
- Doctor: `wa doctor` adds a line `Assistant last-resort fallback <id>` with the state (armed or not, how many other entries are out, whether it would answer now, what it does not serve).

Tests: `tests/agent/backends/last-resort.test.ts` (router, runner and fake claude), `tests/agent/pipeline/last-resort.test.ts` (owner notices), plus additions to the schema, gate and doctor tests.

## 7. How the owner turns it on and off

1. Store the 9router key (the owner types it, it never goes in the chat or in the config):

   ```bash
   wa 9router key set
   ```

2. Add the entry at the end of `assistant.backends` in `~/.wa-agent/config.json`. Pick the model with `curl -s http://127.0.0.1:20128/v1/models` (the Grok ids are `bzl/grok-4.3` and `bzl/grok-4.20`):

   ```json
   {
     "id": "grok",
     "kind": "ninerouter",
     "model": "bzl/grok-4.3",
     "lastResort": true,
     "lastResortWaitMinutes": 15
   }
   ```

3. Reload the daemon (`kill -HUP <pid>` from `wa daemon status`, or `wa daemon restart`). Adding a gateway entry is a loosening: the assistant asks for the authenticator code on WhatsApp, and until the owner answers, the approved queue stays.

4. Check with `wa doctor`: the line `Assistant last-resort fallback grok` must say `armed`.

To turn it off, remove the entry (this tightens and needs no code) or keep it and remove the key with `wa 9router key remove`; the entry is then skipped with a warning. Setting `"lastResort": false` makes it an ordinary queue member and asks for the code, because it would then run before Claude accounts that come back soon.

## 8. Probes to run once with the real key

These were not run (see section 3). Run them in a temporary `CLAUDE_CONFIG_DIR`, never in an account folder of the owner, with the key read from the Keychain into the environment of a child process and never printed:

1. A `Read` of a temporary file with `claude -p --allowedTools Read`, through a `GatewayRelay` session, to confirm tool_use translation.
2. The same with a 100 by 100 PNG, with `capabilities.images: true`, to decide whether to declare images.
3. A turn that asks for two tools in one message, to confirm `parallelToolCalls: false` is right.

Record the latency and the token counts the 9router reports for each, then decide whether to raise `images` (a loosening that asks for the code).

## 9. Residual risks

- A weaker model with the same tools is more exposed to prompt injection from the messages the assistant reads. The defenses that do not depend on the model stay in force (approval through `wa-perm`, the code gate, the taint tracking of third-party content), but the model's own resistance is lower. This was not measured here.
- The daily cost cap does not count the fallback. The 9router bill is the limit; watch it.
- `lastResortWaitMinutes` is a trade: lower means Grok answers sooner and more often, higher means more "come back at" notices while Claude is out for a short while.
- The state of a Claude account is only as good as the block that was recorded. A wrong attribution of a usage limit between folders of different accounts (the cause of the earlier incident, fixed elsewhere) would make the fallback open or stay shut wrongly.
