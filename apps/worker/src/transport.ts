import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { progressEvent } from '@hongbi/schema';
import type { ProgressEvent } from '@hongbi/schema';
import { channel } from './workflow.js';
import type { Dispatcher, Events, Job, Workflow } from './workflow.js';
const queueName = 'tiji-v3';
const progressPrefix = (url: string) => 'tiji:v3:progress:' + options(url).db + ':';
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
  constructor(
    url: string,
    private readonly dedup = { keepLastIfActive: true },
  ) {
    this.queue = new Queue(queueName, {
      connection: { ...options(url), maxRetriesPerRequest: 1, commandTimeout: 5000 },
    });
  }
  async enqueue(job: Job) {
    const dedupId =
      job.type === 'regrade_question' && job.requestId
        ? `${job.type}-${job.id}-${job.requestId}`
        : job.type === 'solve_anchor' && job.token
          ? `${job.type}-${job.id}-${job.token}`
          : `${job.type}-${job.id}`;
    await this.queue.add(job.type, job, {
      deduplication: { id: dedupId, ...this.dedup },
      removeOnComplete: true,
      removeOnFail: { count: 50 },
    });
  }
  close() {
    return this.queue.close();
  }
}
export function bullWorker(url: string, workflow: Workflow) {
  return new Worker<Job>(queueName, (j) => workflow.run(j.data), {
    connection: { ...options(url), maxRetriesPerRequest: null },
    concurrency: 3,
  });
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
