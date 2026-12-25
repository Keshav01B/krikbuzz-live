import { config } from './config.js';
import { startServer } from './server.js';

const app = await startServer();
console.log(`Krikbuzz Live on port ${app.port} (${config.databaseUrl ? 'Postgres' : 'local PGlite'}, ${config.redisUrl ? 'Redis' : 'single instance'}, AI: ${app.llm.names.join(', ') || 'off, using fallbacks'})`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { app.stop().finally(() => process.exit(0)); });
process.on('unhandledRejection', (e) => console.error('unhandled', e));
