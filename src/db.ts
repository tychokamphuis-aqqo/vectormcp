import { Client } from "pg";

export type Db = Client;

export async function makeDb(): Promise<Db> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Missing DATABASE_URL");
  const pg = new Client({ connectionString: url });
  await pg.connect();
  return pg;
}
