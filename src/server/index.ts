import { pathToFileURL } from "node:url";
import { createTossServer } from "./app.js";
import { loadConfig } from "./config.js";

export async function start(): Promise<void> {
  const config = loadConfig();
  const app = createTossServer(config);

  await new Promise<void>((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(config.port, config.host, () => resolve());
  });

  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  console.log(`Toss listening on http://${config.host}:${port}`);

  const shutdown = async () => {
    await app.close();
    process.exitCode = 0;
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const entryUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined;
if (entryUrl === import.meta.url) {
  start().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
