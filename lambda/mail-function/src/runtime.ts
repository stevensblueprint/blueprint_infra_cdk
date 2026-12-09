import { S3BlobStore } from "./blobs.js";
import { loadConfig, type AppConfig } from "./config.js";
import { errorInfo, logger } from "./log.js";
import { MailService } from "./service.js";
import { DynamoMailStore } from "./dynamo-store.js";
import type { MailStore } from "./store.js";
import { regionFromEnv, SesTransport } from "./transport.js";

export interface Runtime {
  config: AppConfig;
  store: MailStore;
  service: MailService;
}

let cached: Promise<Runtime> | undefined;

/** One instance per Lambda container. */
export function runtime(): Promise<Runtime> {
  cached ??= (async () => {
    const config = loadConfig();
    const store = new DynamoMailStore(config.tableName);
    const service = new MailService({ config, store, blobs: new S3BlobStore(), transport: new SesTransport(config.sesConfigurationSet, regionFromEnv()) });
    return { config, store, service };
  })();
  cached.catch((err: unknown) => {
    // Usually configuration (a ZodError from loadConfig): the name is enough to look at the variables.
    logger.error("mail runtime failed to start", { error: errorInfo(err) });
    cached = undefined;
  });
  return cached;
}
