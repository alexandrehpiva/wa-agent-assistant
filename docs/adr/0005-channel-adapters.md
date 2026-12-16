# ADR 0005: Channels are adapters over one assistant core

Status: Accepted.

## Context

The assistant core (queue, prompt assembly, the Claude harness with its Grok fallback, tools, approvals, limits, memory) is written around WhatsApp in a few places: input requires "a message from me in my own chat", output calls the WhatsApp sender, approval cards quote a WhatsApp message id, and a partial detour for `wa agent simulate` captures replies into an array. A second way to talk to the assistant, a chat inside the panel, needs the same core with a different way in and out: Markdown instead of WhatsApp formatting, streaming text, buttons instead of "yes CODE", file cards, quoted messages.

Copying the pipeline for a second channel would double the maintenance of every safety rule. Putting web transport code inside the agent module would grow the core with transport and break the rule that modules are wired through the single descriptor list.

## Options considered

1. A second pipeline for the web channel. Fast to start, then two copies of every rule that drift.
2. The web channel inside the `agent` module. Fewer files, but the core grows with transport code.
3. A channel interface in `core`, WhatsApp behind it without behaviour change, and a new `web-channel` module that implements it and is wired by the daemon, the same way the group assistant and the panel module already reuse the core.

## Decision

Option 3.

```ts
interface ChannelAdapter {
  readonly id: ChannelId; // "whatsapp" | "web"
  readonly capabilities: {
    format: "whatsapp" | "markdown";
    maxPartChars: number | null; // 3000 on WhatsApp, none on web
    streaming: boolean;
    buttons: boolean;
    files: boolean;
    voiceOut: boolean;
  };
  deliver(item: OutboundItem): Promise<DeliveryReceipt>; // text | notice | card | file | voice
  onTurnEvent?(event: TurnEvent): void; // queued, started, delta, tool, approval, finished
  setActivity(state: "idle" | "working"): void;
  quoteOf?(ref: MessageRef): Promise<QuotedText | null>;
}
```

- The interface, `TurnEvent`, `OutboundItem` and `ConversationId` are types in `src/core/channel-ports.ts`. Input keeps `InboundCandidate`, whose `source` gains `"web"` and which gains `conversationId`.
- The WhatsApp adapter lives in `agent/channels/` because it reuses the reply sender, secret redaction, presence and cards that live there. A capture adapter (same folder) replaces the simulate detour. The WhatsApp behaviour does not change: the existing test suite passes with no expectation edited, and a parity test sends the same script through both channels with a fake Claude and compares tools, approvals and final texts.
- The `web-channel` module does not import `agent`. It talks to the pipeline through a port declared in `core` and bound by the daemon, as the panel module does. It owns the RPC routes of the chat, the adapter that publishes `TurnEvent`s to a numbered journal, the journal itself, and the instruction keys of the channel.
- What stays common: the same entry filters (authenticator code, card replies, commands), the same queue (one turn at a time, shared across channels), the same prompt assembler and harness, the same tools, the same approval service and codes, the same limits (shared across channels), the same quote block in the prompt.
- What each channel owns: how a message comes in, how output is formatted and delivered, typing or activity signals, how an approval is presented, how a quote is looked up.
- The web channel is off by default (`assistant.webChannel.enabled`, false). Turning it on is classified as loosening and asks for the authenticator code.
- Per-channel instructions are a section of the fixed instructions activated only in that channel's conversation. New chat features arrive as new keys of that section and new adapter capabilities, without touching the core.

## Consequences

- Channels cannot diverge on safety: a new rule lands once, in the core.
- The pipeline file, which is large, is refactored behind a suite that must stay green unchanged; the change is structural only, and an independent architecture review is part of the phase.
- A third channel later costs one adapter and one conversation kind.
- Text streaming depends on the harness exposing partial messages; when the backend does not, the web channel delivers whole blocks and everything else works.
- The architecture test matrix gains a line for `web-channel` (allowed: `core`, `policy`).
