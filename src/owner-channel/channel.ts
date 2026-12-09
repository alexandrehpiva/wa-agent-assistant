/**
 * Owner channel wired to the assistant runtime: joins the broker and the socket server and starts and stops them
 * together, like the vault bridge (`bind(ports | null)`). The socket only exists while there is a channel to the owner.
 */
import { OwnerChannelBroker, type OwnerChannelBrokerOptions, type OwnerChannelPorts } from "./broker.js";
import { OwnerChannelServer } from "./server.js";

export interface OwnerChannelOptions extends OwnerChannelBrokerOptions {
  socketPath: string;
}

export class OwnerChannel {
  readonly broker: OwnerChannelBroker;
  readonly server: OwnerChannelServer;

  constructor(options: OwnerChannelOptions) {
    const { socketPath, ...brokerOptions } = options;
    this.broker = new OwnerChannelBroker(brokerOptions);
    this.server = new OwnerChannelServer({
      socketPath,
      broker: this.broker,
      ...(options.logger ? { logger: options.logger } : {}),
    });
  }

  /** The assistant runtime came up (or stopped, with `null`). Stopping closes the requests, tells the providers and removes the socket. */
  bind(ports: OwnerChannelPorts | null): void {
    this.broker.bind(ports);
    if (ports === null) return void this.server.stop();
    void this.server.start();
  }
}
