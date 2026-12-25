import { setTimeout as sleep } from 'node:timers/promises';
import { pino } from 'pino';
import { expect, test } from 'vitest';
import { startLoop } from '../../src/shared/loop.js';

const logger = pino({ level: 'silent' });

test('keeps going after a failure, never overlaps, and stop waits for the current run', async () => {
  let running = 0;
  let mostAtOnce = 0;
  let finished = 0;
  const stop = startLoop('test', 1, logger, async () => {
    mostAtOnce = Math.max(mostAtOnce, ++running);
    await sleep(15);
    running--;
    finished++;
    if (finished === 1) throw new Error('first run fails');
  });

  while (finished < 3) await sleep(1);
  while (running === 0) await sleep(1);
  await stop();
  expect(running).toBe(0);
  expect(mostAtOnce).toBe(1);

  const total = finished;
  await sleep(40);
  expect(finished).toBe(total);
});
