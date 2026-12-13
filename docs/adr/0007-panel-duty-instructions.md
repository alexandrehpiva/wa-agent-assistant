# ADR 0007: Keeping the panel up to date is a standing duty in the assistant's instructions

Status: Accepted.

## Context

Since the panel adapter exists, the duty to keep the panel current lives only inside the `<subjects_panel>` block that is added to a turn: "when the owner says something is resolved or changed, update the panel". The block is omitted when the panel does not answer, and the instruction disappears with it. Nothing measures whether the assistant did it. Work sessions that use the WhatsApp MCP server and the future web chat do not get the instruction at all.

A second problem sits next to it. Any call to a panel tool marks the turn as tainted, because the panel can return summaries of third-party messages. A tainted turn loses automatic approval of simple actions and makes the next message start a new session. If the assistant updates the panel in most turns, the conversation would restart almost every time.

## Options considered

1. Keep the instruction in the block only. Simple, and it fails exactly when the panel is down or a different entry point is used.
2. Put the duty in the fixed instructions only. It survives rotation, but not other entry points, and gives no live state.
3. Layers, each covering a different path, plus a measurement.

For taint: keep marking every panel tool (safe, but conversations restart), or stop marking the write tools, whose responses carry only identifiers and state, and keep marking the read tools.

## Decision

Four layers:

1. A section in the fixed instructions (`--append-system-prompt`): what the panel is, when to update it (a pending item created or resolved, a change of direction, a new subject), when to reorganize (folders, merges), and how (read and compare first, build a batch with a preview, apply with a reason, tell the owner what was done and how to undo it; when unsure, propose instead of forcing). Compaction and session rotation do not touch system instructions.
2. The panel block in every turn, as today. When the panel does not answer, it becomes one line ("panel unavailable now; record what changes when it returns") instead of disappearing.
3. A paragraph in the instructions the WhatsApp MCP server hands to any client session that uses it.
4. The channel instruction pack (ADR 0005), adapted: in the web chat, the subject open on screen is the default context.

Measurement: each turn records whether it called a panel write tool; when the panel classifier processes the same messages it records the corrections it had to make that the turn could have done (resolve or open a pending item, change a status). The health screen shows both numbers per week. The initial target is corrections in fewer than 10% of the turns that changed something.

Taint: panel write tools stop marking the turn as tainted; panel read tools keep doing so. The write tools of the panel return only identifiers, states and change ids, never text that came from third parties, and a test asserts that for every write tool. This is a security rule change and was approved explicitly.

## Consequences

- The duty is present when the panel is down, in work sessions and in the web chat.
- Conversations no longer restart because the assistant used the panel to write.
- The list of tools that leave a turn clean grows by the panel write tools, and the test that guards the list must keep each response free of third-party text; adding a field with free text to a write response is a breaking change to this decision.
- The fixed instructions grow, and because changing them rotates the session, the first deploy rotates every conversation once.
- The measurement is indicative: a correction by the classifier can have other causes, and it is not used to block anything.
