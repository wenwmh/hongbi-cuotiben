import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { progressEvent } from '@hongbi/schema';
import type { ProgressEvent } from '@hongbi/schema';
import { channel } from './workflow.js';
import type { Dispatcher, Events, Job, Workflow } from './workflow.js';
const queueName = 'hongbi';
const anchorQueueName = 'hongbi-anchor';
const progressPrefix = (url: string) => 'hongbi:progress:' + options(url).db + ':';
const options = (s: string) => {
  const u = new URL(s);
  if (!['redis:', 'rediss:'].includes(u.protocol)) throw new Error('Invalid Redis URL');
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: Number(u.pathname.slice(1) || 0),
    tls: u.protocol === 'rediss:' ? {} : undefined,
  };
};
export class BullDispatcher implements Dispatcher {
  private queue: Queue<Job>;
  private anchorQueue: Queue<Job>;
  constructor(
    url: string,
    private readonly dedup = { keepLastIfActive: true },
  ) {
    const connection = { ...options(url), maxRetriesPerRequest: 1, commandTimeout: 5000 };
    this.queue = new Queue(queueName, { connection });
    this.anchorQueue = new Queue(anchorQueueName, { connection });
  }
  async enqueue(job: Job) {
    let dedupId = `${job.type}-${job.id}`;
    if (job.type === 'grade_submission' && job.runId) dedupId += '-' + job.runId;
    if (job.type === 'regrade_question' && job.requestId) dedupId += '-' + job.requestId;
    if (job.type === 'solve_anchor' && job.token) dedupId += '-' + job.token;
    const targetQueue = job.type === 'solve_anchor' ? this.anchorQueue : this.queue;
    await targetQueue.add(job.type, job, {
      deduplication: { id: dedupId, ...this.dedup },
      removeOnComplete: true,
      removeOnFail: { count: 50 },
    });
  }
  async isJobActive(job: Job): Promise<boolean> {
    const targetQueue = job.type === 'solve_anchor' ? this.anchorQueue : this.queue;
    const activeJobs = await targetQueue.getActive(0, 100);
    return activeJobs.some((active) => {
      const data = active.data;
      if (!data || data.type !== job.type || data.id !== job.id) return false;
      if (job.type === 'grade_submission' && data.type === 'grade_submission') {
        return (data.runId ?? null) === (job.runId ?? null);
      }
      if (job.type === 'regrade_question' && data.type === 'regrade_question') {
        return (data.requestId ?? null) === (job.requestId ?? null);
      }
      if (job.type === 'solve_anchor' && data.type === 'solve_anchor') {
        return (data.token ?? null) === (job.token ?? null);
      }
      return true;
    });
  }
  async close() {
    await Promise.all([this.queue.close(), this.anchorQueue.close()]);
  }
}
export function bullWorker(url: string, workflow: Workflow) {
  const connection = { ...options(url), maxRetriesPerRequest: null };
  // 独立隔离 solve_anchor 消费通道，杜绝并发批改占满主队列槽位等待队尾定锚任务时形成自死锁
  const mainWorker = new Worker<Job>(queueName, (j) => workflow.run(j.data), {
    connection,
    concurrency: 3,
  });
  const anchorWorker = new Worker<Job>(anchorQueueName, (j) => workflow.run(j.data), {
    connection,
    concurrency: 2,
  });
  for (const worker of [mainWorker, anchorWorker]) {
    worker.on('failed', (job, error) => {
      if (!job || job.attemptsMade < (job.opts.attempts ?? 1)) return;
      void workflow.failInterruptedJob(job.data, error.message).catch((err) => worker.emit('error', err));
    });
  }
  return {
    on(event: 'error', listener: (err: Error) => void) {
      mainWorker.on(event, listener);
      anchorWorker.on(event, listener);
    },
    async waitUntilReady() {
      await Promise.all([mainWorker.waitUntilReady(), anchorWorker.waitUntilReady()]);
    },
    async close() {
      await Promise.all([mainWorker.close(), anchorWorker.close()]);
    },
  };
}
export class RedisEvents implements Events {
  private writer: Redis;
  private reader: Redis;
  private readonly prefix: string;
  private handlers = new Map<
    string,
    { listeners: Set<(e: ProgressEvent) => void>; ready: Promise<unknown> }
  >();
  constructor(url: string) {
    this.prefix = progressPrefix(url);
    const config = { ...options(url), db: 0, maxRetriesPerRequest: 1, commandTimeout: 2500 };
    this.writer = new Redis(config);
    this.reader = new Redis(config);
    for (const r of [this.writer, this.reader]) r.on('error', () => {});
    this.reader.on('message', (key, json) => {
      try {
        const e = progressEvent.parse(JSON.parse(json));
        if (key !== this.prefix + channel(e)) return;
        for (const f of this.handlers.get(key)?.listeners ?? []) {
          try {
            f(e);
          } catch {}
        }
      } catch {
        /* Ignore malformed messages. */
      }
    });
  }
  async publish(e: ProgressEvent) {
    await this.writer.publish(this.prefix + channel(e), JSON.stringify(progressEvent.parse(e)));
  }
  async subscribe(id: string, f: (e: ProgressEvent) => void) {
    const k = this.prefix + id;
    let entry = this.handlers.get(k);
    if (!entry) {
      entry = { listeners: new Set(), ready: this.reader.subscribe(k) };
      this.handlers.set(k, entry);
    }
    const { listeners, ready } = entry;
    listeners.add(f);
    const unsub = () => {
      if (listeners.delete(f) && !listeners.size) {
        this.handlers.delete(k);
        void this.reader.unsubscribe(k).catch(() => {});
      }
    };
    try {
      await ready;
      return unsub;
    } catch (e) {
      unsub();
      throw e;
    }
  }
  close() {
    this.writer.disconnect();
    this.reader.disconnect();
    this.handlers.clear();
  }
}
