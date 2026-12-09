/**
 * Fake human presence: the test decides the answer to each dialog and sees what was asked.
 * Never opens a real dialog.
 */
import type { HumanPresencePort } from "../../src/core/agent-ports.js";

type Answer = Awaited<ReturnType<HumanPresencePort["confirm"]>>;
type Request = Parameters<HumanPresencePort["confirm"]>[0];

export class FakeHumanPresence implements HumanPresencePort {
  readonly requests: Request[] = [];
  private readonly queue: Answer[] = [];

  /** `fallback` applies when the queue runs out (default: denied, like the dialog's default button). */
  constructor(private readonly fallback: Answer = "denied") {}

  /** Queues the next answers. */
  answer(...answers: Answer[]): this {
    this.queue.push(...answers);
    return this;
  }

  async confirm(req: Request): Promise<Answer> {
    this.requests.push(req);
    return this.queue.shift() ?? this.fallback;
  }
}
