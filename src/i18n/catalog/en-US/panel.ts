/** Namespace `panel`. Keys are camelCase paths; values are the exact English texts. */
export default {
  errors: {
    notInstalled:
      "The subjects panel is not installed on this computer, so nothing was read or written. It is an optional add-on (the wa-agent-assistant-panel repository); install it and run `wa-panel setup`, then try again.",
    badFile:
      "The subjects panel connection file is not valid, so nothing was read or written. Run `wa-panel setup` again to recreate it.",
    notLocal:
      "The subjects panel address is not on this computer (only http://127.0.0.1 or http://localhost is accepted), so nothing was read or written. Run `wa-panel setup` again to recreate the connection file.",
    unreachable:
      "The subjects panel did not respond, so nothing was read or written. Check that it is running and try again.",
    unexpected:
      "The subjects panel answered in a way this assistant does not understand, so the result was discarded. The panel may be a different version; update both.",
    said: "The subjects panel said: {message}",
  },
} as const;
