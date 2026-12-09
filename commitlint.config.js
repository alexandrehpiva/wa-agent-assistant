// Tool signatures and co-author trailers do not belong in commit messages or PR titles.
const SIGNATURE =
  /(co-authored-by\s*:)|((generated|created|written|built|made|co-created)\s+(with|by)\s+\[?(claude|chatgpt|copilot|cursor|gemini|codex))|(claude\.com\/claude-code)|(\u{1F916})/iu;

export default {
  extends: ["@commitlint/config-conventional"],
  plugins: [
    {
      rules: {
        "no-tool-signature": (parsed) => {
          const text = parsed.raw ?? "";
          return [
            !SIGNATURE.test(text),
            "the message must not carry a tool signature, a robot emoji or a Co-Authored-By trailer",
          ];
        },
      },
    },
  ],
  rules: {
    "subject-case": [2, "never", ["start-case", "pascal-case", "upper-case"]],
    "header-max-length": [2, "always", 100],
    "no-tool-signature": [2, "always"],
  },
};
