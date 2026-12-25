import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TencentIlinkTransport } from '@cindy/wechat-ilink';

vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(options.signal.reason);
        return;
      }
      const timer = globalThis.setTimeout(() => resolve(value), ms);
      options?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(options.signal!.reason);
      }, { once: true });
    }),
}));

import type { DbClient } from '../../../localDb/client/DbClient';
import { WechatIM } from '../WechatIM';
import { deps, fakeDb, host } from './wechatFixtures';

const IDLE_TIMEOUT_MS = 30_000;
const RECOVERY_LIMIT_MS = 45_000;

type Download = (signal: AbortSignal) => Response | Promise<Response>;
type Commit = { messages: Array<{ platformMessageId: string; payloadJson: string }> };

const rejectOnAbort = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});
const noResponse: Download = (signal) => rejectOnAbort(signal);
const stalledBody: Download = (signal) => {
  signal.throwIfAborted();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(16));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  }));
};
const missing: Download = () => new Response(null, { status: 404 });

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const message = (id: number, item: object) => ({
  message_id: id, from_user_id: 'owner', to_user_id: 'wechat-bot', context_token: `context-${id}`,
  create_time_ms: id, item_list: [item],
});
const attachment = message(1, {
  type: 4,
  file_item: {
    file_name: 'report.txt',
    media: { encrypt_query_param: 'synthetic', aes_key: Buffer.alloc(16, 1).toString('base64') },
  },
});
const stop = message(2, { type: 1, text_item: { text: '/stop' } });

function setup(download: Download, batches: object[][]) {
  const credentials = {
    bindingEpoch: 'epoch', botToken: 'test-token', ilinkBotId: 'wechat-bot',
    userId: 'owner', baseUrl: 'https://ilinkai.weixin.qq.com', boundAt: 1,
  };
  const commits: Commit[] = [];
  const downloads = vi.fn(download);
  const stopActiveTurn = vi.fn(async () => undefined);
  const transport = new TencentIlinkTransport({
    baseUrl: credentials.baseUrl,
    token: credentials.botToken,
    botAgent: 'Cindy/test',
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/c2c/download') return downloads(init!.signal!);
      if (!url.pathname.endsWith('/getupdates')) return Response.json({ ret: 0 });
      const position = Number(JSON.parse(String(init?.body)).get_updates_buf);
      const msgs = batches[position];
      return msgs
        ? Response.json({ ret: 0, get_updates_buf: String(position + 1), msgs })
        : rejectOnAbort(init!.signal!);
    },
  });
  const im = new WechatIM(deps({
    host: host({
      secretRead: (name) => name === 'wechat_data_key_v1'
        ? Buffer.alloc(32, 3).toString('base64')
        : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null,
    }),
    getDbClient: () => fakeDb({
      queryOne: vi.fn(async (sql: string) => sql.includes('FROM wechat_sync_state')
        ? { bindingEpoch: 'epoch', cursor: '0' }
        : sql.includes('COUNT(*)') ? { count: 0 } : undefined) as DbClient['queryOne'],
      query: vi.fn(async () => []),
      tx: vi.fn(async (name: string, args: never) => {
        if (name !== 'wechatCommitPollBatch') return null;
        commits.push(args);
        return { committed: true, insertedTaskIds: [], rejectedTaskIds: [] };
      }) as DbClient['tx'],
    }),
    createTransport: () => transport,
    now: () => Date.now(),
  }));
  im.attachTurnRuntime({
    publishExpiry: vi.fn(),
    repo: { findActiveSession: () => ({ id: 'session-1' }) },
    runner: { stopActiveTurn },
  } as never);
  return { im, commits, downloads, stopActiveTurn };
}

describe('WeChat channel while an attachment download hangs', () => {
  it.each<[string, Download, object[][]]>([
    ['fails outright, /stop in the next poll', missing, [[attachment], [stop]]],
    ['never responds, /stop in the next poll', noResponse, [[attachment], [stop]]],
    ['stalls midway, /stop in the next poll', stalledBody, [[attachment], [stop]]],
    ['stalls midway, /stop in the same poll', stalledBody, [[attachment, stop]]],
  ])('still receives messages and stops the task: download %s', async (_name, download, batches) => {
    const { im, commits, downloads, stopActiveTurn } = setup(download, batches);
    try {
      await im.init();
      await vi.advanceTimersByTimeAsync(RECOVERY_LIMIT_MS);

      expect(downloads).toHaveBeenCalled();
      const received = commits.flatMap((commit) => commit.messages);
      expect({
        received: received.map((item) => item.platformMessageId),
        stops: stopActiveTurn.mock.calls,
      }).toEqual({
        received: ['message:1', 'message:2'],
        stops: [[{ botContextId: 'wechat-bot', userId: 'owner' }]],
      });
      expect(JSON.parse(received[0]!.payloadJson).unsupportedMedia).toEqual(['file:download-failed']);
    } finally {
      await im.dispose();
    }
  });

  it('holds /stop until the idle timeout and handles it afterwards', async () => {
    const { im, downloads, stopActiveTurn } = setup(
      (signal) => downloads.mock.calls.length === 1 ? noResponse(signal) : missing(signal),
      [[attachment], [stop]],
    );
    try {
      await im.init();
      await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS - 1_000);
      expect(downloads).toHaveBeenCalledTimes(1);
      expect(stopActiveTurn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(downloads).toHaveBeenCalledTimes(2);
      expect(stopActiveTurn).toHaveBeenCalledTimes(1);
    } finally {
      await im.dispose();
    }
  });

  it.each<[string, Download]>([
    ['waiting for a response', noResponse],
    ['reading the body', stalledBody],
  ])('aborts without retrying when the channel closes while %s', async (_name, download) => {
    const signals: AbortSignal[] = [];
    const { im, commits, downloads } = setup((signal) => {
      signals.push(signal);
      return download(signal);
    }, [[attachment], [stop]]);
    try {
      await im.init();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(signals.map((signal) => signal.aborted)).toEqual([false]);
      await im.dispose();
      expect(signals.map((signal) => signal.aborted)).toEqual([true]);
      await vi.advanceTimersByTimeAsync(RECOVERY_LIMIT_MS);
      expect(downloads).toHaveBeenCalledTimes(1);
      expect(commits).toEqual([]);
    } finally {
      await im.dispose();
    }
  });
});
