# Security policy

WhatsApp Agent Assistant gives AI agents access to a real person's WhatsApp account, so security reports are taken seriously and handled privately.

## Supported versions

| Version             | Supported                              |
| ------------------- | -------------------------------------- |
| Latest release      | Yes: security fixes land here          |
| Older releases      | No: upgrade to the latest release      |
| `main` (unreleased) | Best effort: fixes are made here first |

The project is pre-1.0, so only the most recent release line receives fixes.

## Reporting a vulnerability

Please **do not open a public issue, pull request or discussion** for a security problem.

Report it privately with GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. If that option is not available, open a public issue that says only "I have a security report" with no details, and a maintainer will arrange a private channel.

Include:

- what you found and the impact you expect;
- how to reproduce it (the smallest steps or a proof of concept);
- the version or commit, your OS and Node.js version;
- whether you plan to disclose publicly, and when.

Never attach your state directory (`~/.wa-agent` or `$WA_AGENT_HOME`), session credentials, message content or full phone numbers. Redact anything personal.

### What to expect

This is a volunteer-maintained project. These are targets, not guarantees:

| Step                                   | Target                            |
| -------------------------------------- | --------------------------------- |
| Acknowledge your report                | within 7 days                     |
| Initial assessment (severity, scope)   | within 14 days                    |
| Fix or mitigation for confirmed issues | as soon as practical, by severity |
| Public advisory and credit             | after a fix is released           |

We follow coordinated disclosure: please give us a reasonable chance to release a fix before publishing details. Credit is given in the advisory unless you prefer to stay anonymous.

## Scope

In scope:

- policy bypasses: sending or changing state beyond the configured mode, allowlist, group confirmation or rate limits;
- leaks of message content, credentials or phone numbers into logs, audit records or MCP results;
- escapes from `policy.mediaRoots` or reads and writes outside the state directory;
- unauthorized access to the daemon socket, the HTTP MCP transport or the human gate;
- prompt-injection paths that let received text trigger actions or loosen a boundary;
- weaknesses in the encryption of the local database or the handling of its key.

Out of scope:

- account bans or restrictions by WhatsApp: this is an unofficial client, see the README;
- vulnerabilities in WhatsApp itself or in Baileys: report those upstream;
- attacks that require the attacker to already run code as your operating-system user, which the model documents as a known limitation;
- findings that need an owner to loosen the policy on purpose (for example enabling `send` mode with a broad allowlist) and then act as intended.

## Threat model in short

- **Assets:** the linked WhatsApp session, stored messages and media, the policy that bounds what agents may do, and the audit log.
- **Trust boundary:** an agent that only talks to the MCP tools (`wa-mcp`) is untrusted. It cannot change the policy, link or unlink the device, set aliases, or by default confirm drafts. Those actions belong to the account owner, behind a human gate (an authenticator code or an optional native dialog).
- **Defaults are closed:** read-only mode, an empty allowlist, group sends held for the owner's confirmation, rate limits counted durably from the audit log, and dry-run support.
- **Third-party text is data:** messages from other people are exposed to the model only in `untrusted_*` fields and are never executed or interpreted by the daemon.
- **Known limitation:** an agent with a shell running as your OS user is not contained. It can read the files that user can read.

The full model, with the mode and action matrix, the actors, the human gate and the honest limitations, is in [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md).
