/**
 * Block tags the daemon puts in the assistant prompt, and their neutralization. Third-party, model or stored text
 * (memory, topics) goes through `neutralize` before entering a block, so it cannot open or close a daemon tag.
 * It lives in the core so memory and the agent share the same list.
 */
const OWN_TAGS =
  "owner_request|owner_message|owner_messages|owner_recent_messages|voice_transcript|forwarded_context|forwarded_message|owner_memory|owner_names|owner_vocabulary|recent_chat|recent_history|earlier_history|conversation_summary|previous_summary|conversation_log|other_channel_requests|screen_subject|referenced_pending|daemon_request|attached_files|daemon_state|conversation_state|conversation_topics|quoted_message|quoted_chain|pending_question|open_session_questions|watch_context|watch_job|group_task|group_schedules|untrusted_[a-z_]+";
const TAG_PATTERN = new RegExp(`<(/?)(${OWN_TAGS})`, "gi");

/** Removes control characters (except newline and tab) and breaks block tags with a zero-width space. */
export function neutralize(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const control =
      code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
    if (!control) out += char;
  }
  return out.replace(TAG_PATTERN, "<\u200B$1$2");
}
