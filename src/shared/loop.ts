import type { FastifyBaseLogger } from 'fastify';

/**
 * Repeats `work`, waiting `everyMs` after each run finishes, so slow runs never overlap.
 * A failure is logged and the loop goes on. Returns a function that stops it and waits for the current run.
 */
export function startLoop(name: string, everyMs: number, logger: FastifyBaseLogger, work: () => Promise<unknown>): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> = Promise.resolve();

  const schedule = () => {
    timer = setTimeout(() => {
      current = work()
        .then(() => undefined)
        .catch((err: unknown) => logger.error({ err, loop: name }, 'background loop failed'))
        .finally(() => {
          if (!stopped) schedule();
        });
    }, everyMs);
  };
  schedule();

  return async () => {
    stopped = true;
    clearTimeout(timer);
    await current;
  };
}
