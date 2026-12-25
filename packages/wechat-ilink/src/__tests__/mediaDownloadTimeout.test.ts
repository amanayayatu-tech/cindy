import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  asWechatIlinkError,
  downloadWechatMedia,
  encryptAes128Ecb,
  type WechatMediaRef,
} from "../index.js";

const IDLE_MS = 30_000;
const TOTAL_MS = 180_000;
const key = Buffer.alloc(16, 7);
const plaintext = Buffer.from("synthetic attachment content");
const encrypted = encryptAes128Ecb(plaintext, key);
const ref: WechatMediaRef = {
  kind: "file",
  encryptedQuery: "synthetic",
  aesKeyHex: key.toString("hex"),
};

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

function start(
  reply: (signal: AbortSignal) => Response | Promise<Response>,
  external = new AbortController(),
) {
  let requestSignal: AbortSignal | undefined;
  const removeListener = vi.spyOn(external.signal, "removeEventListener");
  const addListener = vi.spyOn(external.signal, "addEventListener");
  const fetch = vi.fn(async (_input: string | URL, init?: RequestInit) => {
    requestSignal = init!.signal!;
    return reply(requestSignal);
  });
  const settled = vi.fn();
  const done = downloadWechatMedia(ref, fetch, external.signal).then(
    (value) => settled({ value: Buffer.from(value) }),
    (error: unknown) => settled({ error }),
  );
  return {
    done,
    external,
    fetch,
    settled,
    requestAborted: () => requestSignal?.aborted,
    outcome: () => settled.mock.calls[0]?.[0] as { value?: Buffer; error?: unknown },
    expectReleased() {
      expect(vi.getTimerCount()).toBe(0);
      expect(removeListener.mock.calls.map(([type, listener]) => [type, listener])).toEqual(
        addListener.mock.calls.map(([type, listener]) => [type, listener]),
      );
    },
  };
}

function body(options: { chunks?: Uint8Array[]; everyMs?: number } = {}) {
  const cancel = vi.fn();
  let interval: ReturnType<typeof setInterval> | undefined;
  const chunks = [...(options.chunks ?? [])];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (!options.everyMs) {
        for (const chunk of chunks) controller.enqueue(chunk);
        return;
      }
      interval = setInterval(() => {
        controller.enqueue(chunks.shift() ?? new Uint8Array(1));
        if (options.chunks && chunks.length === 0) {
          clearInterval(interval);
          controller.close();
        }
      }, options.everyMs);
    },
    cancel(reason) {
      clearInterval(interval);
      cancel(reason);
    },
  });
  return { stream, cancel };
}

const never = () => new Promise<Response>(() => undefined);
const timeout = { code: "TIMEOUT", retryable: true };

describe("WeChat media download time limits", () => {
  it("aborts the request when no response arrives for 30 seconds", async () => {
    const run = start(never);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(run.settled).not.toHaveBeenCalled();
    expect(run.requestAborted()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.outcome().error).toMatchObject(timeout);
    expect(run.requestAborted()).toBe(true);
    run.expectReleased();
  });

  it("cancels a body that stalls for 30 seconds after its last chunk", async () => {
    const { stream, cancel } = body({ chunks: [new Uint8Array(16)] });
    const run = start(() => new Response(stream));
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(run.settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.outcome().error).toMatchObject(timeout);
    expect(run.requestAborted()).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    run.expectReleased();
  });

  it("completes a slow download whose chunks keep arriving within 30 seconds", async () => {
    const chunks = [encrypted.subarray(0, 8), encrypted.subarray(8, 20), encrypted.subarray(20)];
    const run = start(() => new Response(body({ chunks, everyMs: IDLE_MS - 1 }).stream));
    await vi.advanceTimersByTimeAsync(3 * (IDLE_MS - 1));
    expect(run.outcome()).toEqual({ value: plaintext });
    run.expectReleased();
  });

  it("stops an endless trickle at three minutes", async () => {
    const { stream, cancel } = body({ everyMs: 7_000 });
    const run = start(() => new Response(stream));
    await vi.advanceTimersByTimeAsync(TOTAL_MS - 1);
    expect(run.settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.outcome().error).toMatchObject(timeout);
    expect(run.requestAborted()).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    run.expectReleased();
  });

  it.each([
    ["waiting for a response", never],
    ["reading the body", () => new Response(body({ chunks: [new Uint8Array(16)] }).stream)],
  ])("stops at once with the caller's reason while %s", async (_name, reply) => {
    const run = start(reply);
    await vi.advanceTimersByTimeAsync(1_000);
    const reason = new DOMException("channel closed", "AbortError");
    run.external.abort(reason);
    await run.done;
    expect(Date.now()).toBe(1_000);
    expect(run.outcome().error).toBe(reason);
    expect(asWechatIlinkError(run.outcome().error).code).toBe("ABORTED");
    expect(run.requestAborted()).toBe(true);
    expect(run.fetch).toHaveBeenCalledTimes(1);
    run.expectReleased();
  });

  it("does not send a request when the caller has already stopped", async () => {
    const external = new AbortController();
    external.abort();
    const run = start(never, external);
    await run.done;
    expect(run.outcome().error).toBe(external.signal.reason);
    expect(run.fetch).not.toHaveBeenCalled();
    run.expectReleased();
  });

  it("cancels a response that arrives after the timeout", async () => {
    const { stream, cancel } = body();
    let respond!: (response: Response) => void;
    const run = start(() => new Promise((resolve) => { respond = resolve; }));
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(run.outcome().error).toMatchObject(timeout);
    respond(new Response(stream));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an HTTP error", { status: 503 }, { code: "HTTP_ERROR", retryable: true }],
    [
      "an oversized declaration",
      { headers: { "content-length": "99999999" } },
      { code: "BAD_RESPONSE", retryable: false },
    ],
  ])("releases the response body after %s", async (_name, init, expected) => {
    const { stream, cancel } = body();
    const run = start(() => new Response(stream, init));
    await run.done;
    await vi.advanceTimersByTimeAsync(0);
    expect(run.outcome().error).toMatchObject(expected);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(run.requestAborted()).toBe(true);
    run.expectReleased();
  });
});
