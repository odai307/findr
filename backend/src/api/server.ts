import { openDatabase } from '../db/client.js';
import { loadConfig } from '../shared/config.js';
import { buildApp } from './app.js';

const config = loadConfig();
const database = await openDatabase(config.DATABASE_URL);

// Apply any new migrations before serving. Safe with one server (the free-tier setup); with
// several, run `pnpm db:migrate` as a release step instead and set MIGRATE_ON_START=false.
if (process.env.MIGRATE_ON_START !== 'false') await database.migrate();

const app = await buildApp({ config, db: database.db, backgroundJobs: true });

// Graceful shutdown: stop accepting requests, finish in-flight ones, then close the database.
let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'Shutting down');
    await app.close();
    await database.close();
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: config.HOST });
