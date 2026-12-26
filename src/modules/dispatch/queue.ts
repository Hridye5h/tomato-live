import { Queue, Worker } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import { createRedis } from '../../redis/client.js';
import type { Dispatcher, DispatchJobs } from './service.js';

const CONCURRENCY = 10;
/** Lets the database clock pass the deadline before the timer job looks at it. */
const TIMER_MARGIN_MS = 100;

type JobData = { id: string };

/** The Redis queue that makes dispatch prompt. Postgres stays the source of truth, so no job is precious. */
export function createDispatchQueue(redisUrl: string, logger: FastifyBaseLogger, name = 'dispatch') {
  const onError = (err: Error) => logger.error({ err }, 'dispatch queue error');
  const connection = createRedis(redisUrl, onError);
  const queue = new Queue<JobData>(name, { connection, defaultJobOptions: { removeOnComplete: true, removeOnFail: true } });
  queue.on('error', onError);

  // Requests do not wait for Redis, and do not fail with it.
  const add = (job: 'offer' | 'expire', id: string, delay = 0) => {
    queue.add(job, { id }, { delay }).catch(onError);
  };
  const jobs: DispatchJobs = {
    offer: (orderId) => add('offer', orderId),
    expire: (offerId, delayMs) => add('expire', offerId, delayMs + TIMER_MARGIN_MS),
  };

  return {
    jobs,
    /** Starts processing jobs. Returns a function that finishes the current ones and stops. */
    startWorker(dispatcher: Dispatcher): () => Promise<void> {
      const workerConnection = createRedis(redisUrl, onError, { blocking: true });
      const worker = new Worker<JobData>(
        name,
        async (job) => {
          if (job.name === 'expire') await dispatcher.expire(job.data.id);
          else await dispatcher.offerNext(job.data.id);
        },
        { connection: workerConnection, concurrency: CONCURRENCY },
      );
      worker.on('error', onError);
      worker.on('failed', (job, err) => logger.error({ err, job: job?.name, id: job?.data.id }, 'dispatch job failed'));
      return async () => {
        await worker.close();
        workerConnection.disconnect();
      };
    },
    async close(): Promise<void> {
      await queue.close();
      connection.disconnect();
    },
  };
}
