# Spec: subjects panel

Status: approved for v1.

Note: this spec records the original requirements. The panel now lives in `packages/panel` of the wa-agent-assistant repository (see ADR 0004 of that repository), so R10 and AC-14 describe the first delivery, when it was a separate repository.

Summary of the problem: the single chat with the assistant receives many unrelated messages about different topics, and one topic can span two or more coding sessions. The assistant should map the status of each topic, link each message or resource to its topic, show everything in a local panel ordered by the date of the latest update, let the assistant render pages of its own there, mark a pending item as done when it is resolved (hiding it from the list while keeping it viewable), and send a message to the assistant from the panel.

## Objective

The account owner, who receives many unrelated things in the single chat he keeps with his WhatsApp assistant (his own requests, the assistant's answers, reports and questions from coding sessions, watch alerts, approval and code requests), opens a local web panel and sees that traffic organised by subject, with the current status of each subject and what still needs him, so he can act on it (resolve, or talk to the assistant) without scrolling the chat.

## Who and how far

- Users: the owner of a WhatsApp Agent Assistant install, on the same computer as the daemon. One owner, one account. Volume: hundreds of messages a day in the self chat; dozens of subjects alive at once.
- The owner's goal: a single place to see what is going on per subject and what is pending, and a way to act from there.
- Reach: any install of the assistant with the daemon socket available; nothing in the product names the owner's clients, groups, people or sessions. Subjects, names and sessions are data produced at run time.
- The examples in this document (a client name, a person's first name, a group question waiting for an answer) are examples only.
- Language of the interface and of the summaries: configurable, default pt-BR.

## Requirements

- R1. Identify subjects in the self-chat traffic and name them (the product says "Assuntos" instead of "temas").
- R2. Link every message, resource or pending item to a subject; a subject can involve more than one coding session.
- R3. Keep a status for each subject.
- R4. Store this in a database (non-relational accepted, served in Docker).
- R5. Local web panel, good-looking and dynamic, where the assistant can also render content of its own.
- R6. Active subjects ordered by the most recent update.
- R7. Inside a subject, a list in descending date order of what happened and what is pending.
- R8. Resolving a pending item marks it done and hides it; done items stay viewable.
- R9. Send a message to the assistant from the panel.
- R10. Built as an adapter/extension of the assistant in its own repository, named after it.

## Acceptance criteria

- AC-1 (R1, R2). Given new messages in the owner's self chat, when the panel ingests them, then each message becomes an event linked to an existing subject or to a newly created subject with a short title, chosen by the AI classifier; an event the classifier cannot place stays visible under "Sem assunto".
- AC-2 (R2). Given a message that mentions a coding session (name and code), when it is classified, then the session is recorded on the event and added to the subject's session list without duplicates; a subject can list several sessions.
- AC-3 (R3). Given a classified batch, when the classifier reports a new status for a subject, then the subject's status text and last activity time are updated.
- AC-4 (R7, R8). Given a message that asks the owner to act, when it is classified as pending, then the event carries an open pending item and the subject's open count goes up; given a later message that settles it, when the classifier says so, then the item is marked done by the classifier.
- AC-5 (R4). Given `wa-panel db up`, then a MongoDB container of the panel's own compose project starts bound to 127.0.0.1 with generated credentials and its own volume, and the panel stores subjects, events, views, outgoing messages and the ingest cursor there.
- AC-6 (R6). Given several open subjects, when the owner opens the panel, then they are listed by last activity, newest first, each with its status text, open pending count and time of the last activity; closed subjects are reachable by a filter.
- AC-7 (R7). Given a subject, when the owner opens it, then he sees the open pending items first and the timeline of events, both newest first, and can read the original message of an event on demand.
- AC-8 (R8). Given an open pending item, when the owner clicks "Resolver", then it is marked done, disappears from the open list in every open panel tab without reload, and appears when "Mostrar concluídas" is on; it can be reopened.
- AC-9 (R9). Given the composer in the panel, when the owner sends a text (optionally inside a subject), then the daemon receives it as an owner request, the panel records it as an event of that subject, and the outcome (accepted or the reason it was refused) is shown.
  The box never locks while the message travels: the text shows at once as "Enviando" and the box is free for the next one. The panel asks the daemon (`agentSimulate` with `wait: false`) to answer when the request is admitted, not when the run ends, so the HTTP answer is fast; the reply comes later by the channel. When the send fails, the text and the pending chips return to the box (the draft too) with a plain error and "Tentar de novo".
- AC-10 (R5). Given a view (markdown or HTML) published with the agent token, when the owner opens it, then markdown renders without raw HTML and HTML renders inside a sandboxed frame that cannot reach the panel's API or cookies.
- AC-11 (R5). Given any change (new event, resolution, new view), when it is written, then open panel tabs update within a few seconds through the live stream.
- AC-12 (security). Given the server, then it listens only on 127.0.0.1; requests without the owner cookie or the agent token are refused; requests with a foreign Host or Origin are refused; the agent token cannot send messages to the assistant.
- AC-13 (robustness). Given the daemon is down or WhatsApp disconnected, when the panel runs, then the panel keeps serving stored data, shows the ingest state, and resumes from the saved cursor without losing or duplicating events.
- AC-14 (R10). Given the assistant repository, when the panel adapter module is added (separate branch), then the assistant's own model can list subjects, post events or pending items, resolve them and publish views through MCP tools, which fail closed with a clear message when the panel is not installed.

- AC-15 (R3, R7, R8). The assistant must always know the state of the panel and keep it up to date, whether an item was resolved in the panel or by a text message, including when the context changed or the situation reversed. Given open pending items, when a batch arrives, then the classifier, which sees the open items, the items finished in the last 48 hours and the latest events of the subjects involved, can close an item that was settled (including one opened and settled in the same batch), reopen one that is pending again and retitle one whose missing piece changed; given no new messages, then a review of all open items runs every 30 minutes and after 10 quiet minutes when a batch came in since the last review (both configurable), does not run when nothing is open, and a failing review does not stop the ingestion; given an item the classifier closed, then the panel shows "Resolvida automaticamente" with "Reabrir", while an item closed by the owner still reads "por você"; given a change that points at an unknown or stale target, then it is dropped and counted, and an item the owner closed in the panel meanwhile is left as he left it.
- AC-16 (security, ADR 0005). Given no `remoteHosts`, then the panel behaves as in AC-12; given a configured `host[:port]`, then exactly it is accepted in `Host` and as `https://` `Origin`; given a link from `wa-panel open --print --once`, then it signs in once, within 30 minutes, and never carries the owner token.

## Out of scope (v1)

- Sending anything to third parties; the panel never writes to other chats.
- Copying message bodies into the panel database.
- Multiple accounts, remote access, mobile layout beyond a usable narrow view.
- Running the panel as a launchd service by default (command provided; installing it is the owner's decision).
- Making the panel request visible as a WhatsApp message (needs a new daemon route; proposed for v2).

## Assumptions (reversible)

- S-1: "Assunto" is the name for "tema". If the owner prefers another word, only the UI catalog changes.
- S-2: The self chat is the source of truth for what reached the owner. If the owner wants other chats ingested, the follower takes a list of chats.
- S-3: `agentSimulate` is an acceptable v1 way to send a request as the owner. If not, the daemon gets a dedicated route (assistant change, needs a release).
- S-4: Classification runs on the owner's Claude subscription through `claude -p` with a small model by default. The model and command are configuration.
- AC-17 (security, ADR 0005). Given `tailnetOwnerLogins` empty, then `/auth/tailnet` always answers 401; given a listed login, then only a request on a configured remote Host, by https, with that login in `Tailscale-User-Login`, receives the session cookie, and a loopback Host, another login, a missing header or plain http get 401; given a browser that does not return the cookie, then the flow ends on an explanation page after at most three requests, never in a redirect loop.
