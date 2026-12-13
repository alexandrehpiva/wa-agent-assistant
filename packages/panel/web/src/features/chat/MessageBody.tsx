/**
 * The text of a message. For now it is plain text with the line breaks kept (the style does it); the safe Markdown of
 * the next phase replaces this one component, so no other part of the screen decides how a message is drawn.
 */
export function MessageBody({ text }: { text: string }) {
  return <p className="chat-body">{text}</p>;
}
