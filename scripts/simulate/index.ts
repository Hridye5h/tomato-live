import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { describe } from './client.js';
import { simulate, type SimulationResult } from './run.js';

/** What the brief says a rider's phone does. */
const PING_SECONDS = 5;

const HELP = `Plays customers, restaurants and moving riders against a running server, then checks what it did.

  npm run simulate -- [options]

  --url <url>           Server to test (default http://localhost:3000)
  --orders <n>          Orders to place (default 200)
  --riders <n>          Moving riders (default 100)
  --window <seconds>    Time over which orders are placed (default 120)
  --settle <seconds>    Longest wait for the last deliveries (default 180)
  --capacity <n>        Orders a rider can carry (default 2)
  --leg <seconds>       Average ride to the restaurant, and to the customer (default 15)
  --ignore <0-1>        Share of offers left unanswered, then accepted too late (default 0.03)
  --decline <0-1>       Share of offers declined (default 0.05)
  --database-url <url>  Also check scripts/invariants.sql in the server's database

The server needs EVAL_HOOKS_ENABLED=true and MOCK_PAYMENTS_ENABLED=true.
Exits with 1 if anything went wrong.`;

const text = { type: 'string' } as const;
const { values } = parseArgs({
  options: {
    url: text, orders: text, riders: text, window: text, settle: text, capacity: text, leg: text, ignore: text, decline: text,
    'database-url': text, help: { type: 'boolean', short: 'h' },
  },
});
if (values.help) {
  console.log(HELP);
  process.exit(0);
}

const share = z.coerce.number().min(0).max(1);
const parsed = z
  .object({
    url: z.url({ protocol: /^https?$/ }).default('http://localhost:3000').transform((url) => url.replace(/\/+$/, '')),
    orders: z.coerce.number().int().min(1).max(5_000).default(200),
    riders: z.coerce.number().int().min(1).max(500).default(100),
    window: z.coerce.number().min(0).default(120),
    settle: z.coerce.number().min(1).default(180),
    capacity: z.coerce.number().int().min(1).max(10).default(2),
    leg: z.coerce.number().positive().default(15),
    ignore: share.default(0.03),
    decline: share.default(0.05),
    'database-url': z.string().optional(),
  })
  .safeParse(values);
if (!parsed.success) {
  console.error(parsed.error.issues.map((i) => `--${i.path.join('.')}: ${i.message}`).join('\n'), `\n\n${HELP}`);
  process.exit(2);
}
const options = parsed.data;

const interrupted = new AbortController();
process.once('SIGINT', () => {
  console.log('Stopping. Press Ctrl+C again to quit without tidying up.');
  interrupted.abort();
});

console.log(`${options.orders} orders over ${options.window}s and ${options.riders} riders against ${options.url}`);
let result: SimulationResult;
try {
  result = await simulate({
    baseUrl: options.url,
    orders: options.orders,
    riders: options.riders,
    windowSeconds: options.window,
    settleSeconds: options.settle,
    riderCapacity: options.capacity,
    legSeconds: options.leg,
    pingSeconds: PING_SECONDS,
    ignoreRate: options.ignore,
    declineRate: options.decline,
    signal: interrupted.signal,
    onProgress: (line) => console.log(line),
  });
} catch (error) {
  console.error(`Could not run: ${describe(error)}`);
  process.exit(1);
}

const problems = [...result.violations];
if (result.serverErrors > 0) problems.push(`Server errors: ${result.serverErrors} responses with a 5xx status`);
const database = options['database-url'] ? await inspectDatabase(options['database-url'], result.orderIds) : null;
if (database) problems.push(...database.broken.map((row) => `Broken invariant: ${JSON.stringify(row)}`));

const times = (sorted: number[]) => {
  const at = (share: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!);
  return sorted.length === 0 ? 'no data' : `median ${at(0.5)} ms, 95% within ${at(0.95)} ms, slowest ${at(1)} ms`;
};
const count = (prefix: string) => result.violations.filter((v) => v.startsWith(prefix)).length;
const refusals = Object.entries(result.refusals).map(([name, n]) => `${n} × ${name}`).join(', ');

console.log(`
Delivered             ${result.delivered} of ${options.orders} in ${Math.round(result.seconds)}s
Double assignments    ${count('Double assignment')}
Over-capacity riders  ${count('Over capacity')}
Late accepts          ${count('Late accept')} let through, ${result.lateAcceptsRefused} refused
Duplicate orders      ${count('Duplicate order')} from ${result.repeatedOrders} double presses
Offers passed on      ${result.ignoredOffers} ignored, ${result.declinedOffers} declined
Live tracking         ${result.streams.sawDelivery} of ${options.orders} customers saw the delivery; ${result.streams.peakOpen} streams at once, ${result.streams.reconnects} reconnects
Server errors (5xx)   ${result.serverErrors}
Lost requests         ${result.lostRequests}
Refused requests      ${refusals || 'none'}

Ready to accepted     ${times(result.readyToAcceptedMs)} (includes the riders' own thinking time)
Ping to customer      ${times(result.pingToCustomerMs)}
Requests              ${result.latencyMs.length}: ${times(result.latencyMs)}`);
if (database) console.log(`Ready to first offer  ${times(database.readyToOfferMs)} (from the database)\nInvariants            ${database.broken.length} broken rows`);

if (problems.length > 0) {
  const shown = problems.slice(0, 20);
  console.error(`\nFAILED with ${problems.length} problems:\n${shown.map((p) => `  ${p}`).join('\n')}`);
  if (problems.length > shown.length) console.error(`  and ${problems.length - shown.length} more`);
  process.exit(1);
}
console.log('\nPASSED');
process.exit(0); // idle connections would keep the process alive for a few more seconds

async function inspectDatabase(connectionString: string, orderIds: string[]) {
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    const sql = await readFile(new URL('../invariants.sql', import.meta.url), 'utf8');
    const results = (await db.query(sql)) as unknown as pg.QueryResult[];
    const { rows } = await db.query<{ ms: number }>(
      `SELECT (extract(epoch FROM min(f.created_at) - o.ready_at) * 1000)::float8 AS ms
         FROM orders o JOIN offers f ON f.order_id = o.id WHERE o.id = ANY($1) GROUP BY o.id ORDER BY ms`,
      [orderIds],
    );
    return { broken: results.flatMap((r) => r.rows as unknown[]), readyToOfferMs: rows.map((r) => r.ms) };
  } finally {
    await db.end();
  }
}
