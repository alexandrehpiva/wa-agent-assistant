/** The only file that talks to the `web-push` library: encryption (RFC 8291), the VAPID signature and the HTTPS call. */
import type { PushSubscriptionBody } from "@wa-agent/contracts";
import { generateVAPIDKeys, sendNotification, WebPushError } from "web-push";
import {
  PushSendError,
  type PushSendOptions,
  type PushTransport,
  type VapidKeyStore,
} from "../contracts/push.js";

export function generateVapidPair(): { publicKey: string; privateKey: string } {
  return generateVAPIDKeys();
}

export function createWebPushTransport(vapid: VapidKeyStore): PushTransport {
  return {
    async send(subscription: PushSubscriptionBody, payload: string, options: PushSendOptions) {
      const keys = await vapid.load();
      try {
        await sendNotification(subscription, payload, {
          vapidDetails: { subject: keys.subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
          TTL: options.ttlSeconds,
          urgency: options.urgency,
          timeout: options.timeoutMs,
        });
      } catch (error) {
        // Only the status travels on: the message of the library can quote the endpoint.
        throw new PushSendError(error instanceof WebPushError ? error.statusCode : null, "push send failed");
      }
    },
  };
}
