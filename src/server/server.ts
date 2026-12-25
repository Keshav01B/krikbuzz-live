import { createServer } from 'node:http';
import { Llm } from './ai/llm.js';
import { createApp } from './app.js';
import { seedAdmin } from './auth.js';
import { openBus, type Bus } from './bus.js';
import { config } from './config.js';
import { openDb, type Db } from './db.js';
import { Hub } from './hub.js';
import { Live } from './live.js';
import { Matches } from './matches.js';
import { Push } from './push.js';

export interface Options { db?: Db; bus?: Bus; llm?: Llm; clock?: boolean; port?: number }

/** Wires everything together. Tests call this with an in-memory database and the clock off. */
export async function startServer(o: Options = {}) {
  const db = o.db ?? (await openDb(config.databaseUrl));
  const bus = o.bus ?? openBus(config.redisUrl);
  const llm = o.llm ?? new Llm(db);
  const matches = new Matches(db);
  await matches.seedDemo();
  await seedAdmin(db);
  const push = new Push(db);
  await push.init();
  const hub = new Hub(matches, bus);
  const live = new Live(db, matches, bus, hub, llm, push);
  const server = createServer(createApp({ db, matches, live, hub, bus, llm, push }));
  hub.attach(server);
  await new Promise<void>((done) => server.listen(o.port ?? config.port, done));
  if (o.clock !== false) live.start();

  return {
    db, bus, llm, matches, hub, live, port: (server.address() as { port: number }).port,
    async stop() {
      live.stop();
      hub.close();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      if (!o.bus) await bus.close();
      if (!o.db) await db.close();
    },
  };
}
