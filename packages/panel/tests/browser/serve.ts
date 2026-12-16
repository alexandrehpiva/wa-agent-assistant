/** Starts the isolated panel with invented data and waits, so a browser can be pointed at it by hand. */
import { startBrowserWorld } from "./world.js";

const world = await startBrowserWorld();
process.stdout.write(`${world.loginUrl}\n`);
const stop = async () => {
  await world.stop();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
setInterval(() => undefined, 60_000);
