export { CaptureAdapter } from "./capture-adapter.js";
export { DAEMON_NOTICE_CODE, NoticeCode, outboundText, type SpokenPurpose } from "./outbound.js";
export { InMemoryChannelRegistry } from "./registry.js";
export { isVisibleTool, ToolFamily, toolFamilyOf, toolLabelOf } from "./tool-labels.js";
export {
  buildQuotedTextBlock,
  buildQuotedTextBlocks,
  buildWebContextBlocks,
  isTaintedQuote,
  isTypedOwnerWebBatch,
  planQuoteInclusion,
  WEB_QUOTE_ITEM_CHARS,
  WEB_QUOTE_TOTAL_CHARS,
  type WebContext,
  type WebContextBlocks,
  type WebTurnFile,
  type WebTurnInput,
  webBatchHasDossiers,
} from "./web-context.js";
export {
  type GateCardEvent,
  submitCodeToGate,
  WebGate,
  type WebGateHost,
  type WebGateOptions,
  WebGateReason,
  type WebGateSource,
} from "./web-gate.js";
export {
  bindWebChannelHost,
  liveWebChannelHost,
  PRESENCE_STALE_MS,
  type WebChannelHost,
  WebTurn,
  type WebTurnDeps,
  type WebTurnPipeline,
} from "./web-turn.js";
export { WhatsAppAdapter, type WhatsAppAdapterDeps } from "./whatsapp-adapter.js";
