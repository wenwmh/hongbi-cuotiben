import { describe, expect, it } from 'vitest';
import {
  answerStudent,
  createAnswerRow,
  retryRequestOn429,
  UploadQueueController,
  runClassAnswerUploadQueue,
} from './classAnswerUploadQueue';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('全班答卷受控并发队列', () => {
  it('并发上限为 3，单行失败不影响其余学生', async () => {
    let active = 0;
    let maxActive = 0;
    const items = ['甲', '乙', '丙', '丁', '戊', '己'];
    const result = await runClassAnswerUploadQueue(
      items,
      async (item) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await wait(12);
        active -= 1;
        if (item === '丙') throw new Error('单份失败');
      },
      { concurrency: 9 },
    );
    expect(maxActive).toBe(3);
    expect(result.succeeded).toEqual(['甲', '乙', '丁', '戊', '己']);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].item).toBe('丙');
    expect(result.cancelled).toEqual([]);
  });

  it('暂停只停止派发新组，继续后不重跑已完成项', async () => {
    const controller = new UploadQueueController();
    const completed: string[] = [];
    controller.pause();
    const running = runClassAnswerUploadQueue(
      ['甲', '乙', '丙'],
      async (item) => {
        completed.push(item);
      },
      { concurrency: 2, controller },
    );
    await wait(0);
    expect(completed).toEqual([]);
    controller.resume();
    const result = await running;
    expect(completed).toEqual(['甲', '乙', '丙']);
    expect(result.succeeded).toEqual(['甲', '乙', '丙']);
    expect(result.failed).toEqual([]);
  });

  it('运行中暂停时已在途请求先完成，但不再派发下一组', async () => {
    const controller = new UploadQueueController();
    const started: string[] = [];
    const finished: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = runClassAnswerUploadQueue(
      ['甲', '乙', '丙', '丁'],
      async (item) => {
        started.push(item);
        await gate;
        finished.push(item);
      },
      { concurrency: 2, controller },
    );
    await wait(0);
    expect(started).toEqual(['甲', '乙']);
    controller.pause();
    release();
    await wait(10);
    expect(finished).toEqual(['甲', '乙']);
    expect(started).toEqual(['甲', '乙']);
    controller.resume();
    const result = await running;
    expect(started).toEqual(['甲', '乙', '丙', '丁']);
    expect(result.succeeded).toEqual(['甲', '乙', '丙', '丁']);
  });

  it('HTTP 429 指数退避重试，其他失败不连累剩余组', async () => {
    const delays: number[] = [];
    const retries: number[] = [];
    let limitedAttempts = 0;
    const result = await runClassAnswerUploadQueue(
      ['限流学生', '普通失败学生', '正常学生'],
      async (item) => {
        if (item === '限流学生') {
          limitedAttempts += 1;
          if (limitedAttempts <= 2) throw { status: 429, message: 'too many requests' };
          return;
        }
        if (item === '普通失败学生') throw { status: 503, message: '暂时不可用' };
      },
      {
        concurrency: 3,
        retry429: {
          maxRetries: 3,
          baseDelayMs: 10,
          maxDelayMs: 100,
          sleep: async (delayMs) => {
            delays.push(delayMs);
          },
        },
        onRetry: (_item, _index, retry) => {
          retries.push(retry);
        },
      },
    );
    expect(limitedAttempts).toBe(3);
    expect(delays).toEqual([10, 20]);
    expect(retries).toEqual([1, 2]);
    expect(result.succeeded.sort()).toEqual(['正常学生', '限流学生'].sort());
    expect(result.failed.map(({ item }) => item)).toEqual(['普通失败学生']);
  });

  it.each(['单请求', '并发队列'])('%s 的 429 退避取服务端提示与指数延迟的较大值并封顶', async (mode) => {
    const hints = [80, 5, -10, Infinity, NaN, '900', 10_000];
    const delays: number[] = [];
    const options = {
      baseDelayMs: 10,
      maxDelayMs: 800,
      maxRetries: hints.length,
      sleep: async (delayMs: number) => { delays.push(delayMs); },
    };
    const request = async () => {
      if (hints.length) throw { status: 429, retryAfterMs: hints.shift() };
    };
    if (mode === '单请求') {
      await retryRequestOn429(request, options);
    } else {
      const result = await runClassAnswerUploadQueue(['小明'], request, { retry429: options });
      expect(result.succeeded).toEqual(['小明']);
    }
    expect(delays).toEqual([80, 20, 40, 80, 160, 320, 800]);
  });

  it('HTTP 429 超过重试上限后标记该组失败，其他组继续完成', async () => {
    let limitedAttempts = 0;
    const result = await runClassAnswerUploadQueue(
      ['一直被限流', '正常学生'],
      async (item) => {
        if (item === '一直被限流') {
          limitedAttempts += 1;
          throw { status: 429, message: 'too many requests' };
        }
      },
      {
        concurrency: 2,
        retry429: {
          maxRetries: 2,
          baseDelayMs: 5,
          sleep: async () => {},
        },
      },
    );
    expect(limitedAttempts).toBe(3);
    expect(result.succeeded).toEqual(['正常学生']);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].item).toBe('一直被限流');
  });

  it('单请求 429 重放同样按退避复用原调用，不吞掉非限流错误', async () => {
    const delays: number[] = [];
    let calls = 0;
    const value = await retryRequestOn429(
      async () => {
        calls += 1;
        if (calls < 3) throw { status: 429 };
        return 'ok';
      },
      {
        baseDelayMs: 25,
        sleep: async (delayMs) => {
          delays.push(delayMs);
        },
      },
    );
    expect(value).toBe('ok');
    expect(calls).toBe(3);
    expect(delays).toEqual([25, 50]);
    await expect(
      retryRequestOn429(async () => {
        throw { status: 503 };
      }),
    ).rejects.toEqual({ status: 503 });
  });

  it('失败项按原对象与稳定 requestId 逐组重放，不重发已成功组', async () => {
    const requests = new Map<string, Readonly<{ requestId: string; files: readonly string[] }>>([
      ['甲', Object.freeze({ requestId: 'req-a', files: Object.freeze(['a.jpg']) })],
      ['乙', Object.freeze({ requestId: 'req-b', files: Object.freeze(['b.jpg']) })],
    ]);
    let firstAttempt = true;
    const seenRequestIds: string[] = [];
    const result = await runClassAnswerUploadQueue(
      ['甲', '乙'],
      async (student) => {
        const request = requests.get(student)!;
        seenRequestIds.push(request.requestId);
        if (firstAttempt && student === '甲') throw new Error('响应丢失');
      },
    );
    expect(result.succeeded).toEqual(['乙']);
    expect(result.failed).toHaveLength(1);
    firstAttempt = false;
    const replay = await runClassAnswerUploadQueue(
      result.failed.map(({ item }) => item),
      async (student) => {
        const request = requests.get(student)!;
        seenRequestIds.push(request.requestId);
        expect(request).toBe(requests.get('甲'));
      },
    );
    expect(replay.succeeded).toEqual(['甲']);
    expect(seenRequestIds).toEqual(['req-a', 'req-b', 'req-a']);
  });

  it('多页学生保留整组 File[]，模糊姓名绝不自动绑定', () => {
    const pages = ['1.jpg', '2.jpg', '3.jpg'].map(
      (name) => new File([new Uint8Array([0xff, 0xd8, 0xff])], name, { type: 'image/jpeg' }),
    );
    const row = createAnswerRow(pages, 1, { sourceName: '刘子涵' });
    expect(row.files).toEqual(pages);
    expect(answerStudent(row, [{ id: 's1', username: '刘梓涵' }], 'c1')).toBeUndefined();
    expect(answerStudent(row, [{ id: 's1', username: '刘子涵' }], 'c1')).toMatchObject({
      id: 's1',
    });
  });
});
