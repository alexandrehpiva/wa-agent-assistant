import { type Db, MongoClient } from "mongodb";

export const DATABASE_NAME = "wa_panel";

export interface MongoConnection {
  client: MongoClient;
  db: Db;
  close(): Promise<void>;
}

/** Connects and checks the server answers, so a missing container fails at startup with a clear error. */
export async function connectMongo(
  url: string,
  databaseName: string = DATABASE_NAME,
): Promise<MongoConnection> {
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    await client.db("admin").command({ ping: 1 });
  } catch (error) {
    await client.close().catch(() => undefined);
    throw new Error("Cannot reach MongoDB. Is the container running? Try: wa-panel db up", { cause: error });
  }
  return { client, db: client.db(databaseName), close: () => client.close() };
}
