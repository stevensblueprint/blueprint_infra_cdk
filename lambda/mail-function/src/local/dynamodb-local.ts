import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CreateTableCommand, DynamoDBClient, ListTablesCommand } from "@aws-sdk/client-dynamodb";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dir = path.join(root, ".local/dynamodb");

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

export interface LocalDynamo {
  endpoint: string;
  client: DynamoDBClient;
  stop(): void;
}

/** Starts an in-memory DynamoDB Local on a free loopback port, telemetry off. Run scripts/fetch-dynamodb-local.sh first. */
export async function startDynamoLocal(): Promise<LocalDynamo> {
  if (!existsSync(path.join(dir, "DynamoDBLocal.jar"))) {
    throw new Error("DynamoDB Local is missing: run lambda/mail-function/scripts/fetch-dynamodb-local.sh");
  }
  const port = await freePort();
  const proc: ChildProcess = spawn(
    "java",
    // Telemetry is on by default in DynamoDB Local 2.x; both the flag and the variable turn it off, so
    // nothing but the loopback API traffic leaves the process.
    ["-Djava.library.path=./DynamoDBLocal_lib", "-jar", "DynamoDBLocal.jar", "-inMemory", "-disableTelemetry", "-port", String(port)],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, DDB_LOCAL_TELEMETRY: "0" } },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("DynamoDB Local did not start")), 20000);
    proc.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("CorsParams")) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on("exit", (code) => reject(new Error(`DynamoDB Local exited (${code})`)));
  });
  const endpoint = `http://127.0.0.1:${port}`;
  const client = new DynamoDBClient({
    endpoint,
    region: "us-east-1",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });
  for (let i = 0; ; i++) {
    try {
      await client.send(new ListTablesCommand({}));
      break;
    } catch (err) {
      if (i > 100) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return { endpoint, client, stop: () => proc.kill() };
}

export interface TableIndex {
  indexName: string;
  partitionKey: string;
  sortKey: string;
}

/** The table's global secondary indexes, from table-indexes.json (shared with the CDK construct's test). */
export function tableIndexes(): TableIndex[] {
  return (JSON.parse(readFileSync(path.join(root, "table-indexes.json"), "utf8")) as { indexes: TableIndex[] }).indexes;
}

/** Whether DynamoDB Local can start here: the jar is downloaded and `java` runs. */
export function dynamoLocalAvailable(): boolean {
  if (!existsSync(path.join(dir, "DynamoDBLocal.jar"))) return false;
  return spawnSync("java", ["-version"], { stdio: "ignore" }).status === 0;
}

/** Same key schema as the table in lib/constructs/mail-construct.ts. */
export async function createMailTable(client: DynamoDBClient, name: string): Promise<void> {
  const indexes = tableIndexes();
  const attributes = [...new Set(["pk", "sk", ...indexes.flatMap((i) => [i.partitionKey, i.sortKey])])];
  await client.send(
    new CreateTableCommand({
      TableName: name,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: attributes.map((AttributeName) => ({ AttributeName, AttributeType: "S" as const })),
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      GlobalSecondaryIndexes: indexes.map((i) => ({
        IndexName: i.indexName,
        KeySchema: [
          { AttributeName: i.partitionKey, KeyType: "HASH" as const },
          { AttributeName: i.sortKey, KeyType: "RANGE" as const },
        ],
        Projection: { ProjectionType: "ALL" as const },
      })),
    }),
  );
}
