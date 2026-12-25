import { createCipheriv, createHash, randomBytes } from "node:crypto";

import type { FetchLike } from "./apiClient.js";
import { isRetryableHttpStatus, WechatIlinkError } from "./errors.js";
import {
  aes128EcbPaddedSize,
  decryptAes128Ecb,
  encryptAes128Ecb,
} from "./mediaCrypto.js";
import type { WechatMediaRef, WechatUploadSource } from "./types.js";

export const WECHAT_MEDIA_MAX_BYTES = 5 * 1024 * 1024;
const WECHAT_MEDIA_CIPHERTEXT_MAX_BYTES = WECHAT_MEDIA_MAX_BYTES + 16;
const WECHAT_MEDIA_IDLE_TIMEOUT_MS = 30_000;
const WECHAT_MEDIA_TOTAL_TIMEOUT_MS = 180_000;
const CDN_FALLBACK_ORIGIN = "https://novac2c.cdn.weixin.qq.com";

function isTencentMediaUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    (url.port === "" || url.port === "443") &&
    (url.hostname === "weixin.qq.com" ||
      url.hostname.endsWith(".weixin.qq.com"))
  );
}

function requireTencentMediaUrl(raw: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WechatIlinkError(
      "PROTOCOL_ERROR",
      `${label} is not a valid URL.`,
      false,
    );
  }
  if (!isTencentMediaUrl(url)) {
    throw new WechatIlinkError(
      "PROTOCOL_ERROR",
      `${label} must be a credential-free Tencent HTTPS URL.`,
      false,
    );
  }
  return url;
}

function downloadUrlFor(ref: WechatMediaRef): URL {
  if (ref.downloadUrl) {
    return requireTencentMediaUrl(ref.downloadUrl, "iLink media download URL");
  }
  if (!ref.encryptedQuery?.trim()) {
    throw new WechatIlinkError(
      "PROTOCOL_ERROR",
      "iLink media omitted its download reference.",
      false,
    );
  }
  const url = new URL("/c2c/download", CDN_FALLBACK_ORIGIN);
  url.searchParams.set("encrypted_query_param", ref.encryptedQuery);
  return url;
}

function parseAesKey(ref: WechatMediaRef): Buffer {
  if (ref.aesKeyHex && /^[0-9a-fA-F]{32}$/.test(ref.aesKeyHex)) {
    return Buffer.from(ref.aesKeyHex, "hex");
  }
  if (!ref.aesKeyBase64) {
    throw new WechatIlinkError(
      "PROTOCOL_ERROR",
      "iLink media omitted its AES key.",
      false,
    );
  }
  const decoded = Buffer.from(ref.aesKeyBase64, "base64");
  if (decoded.byteLength === 16) return decoded;
  if (
    decoded.byteLength === 32 &&
    /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))
  ) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new WechatIlinkError(
    "PROTOCOL_ERROR",
    "iLink media AES key has an invalid encoding.",
    false,
  );
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  aborted: Promise<never>,
  onChunk: () => void,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new WechatIlinkError(
      "BAD_RESPONSE",
      "iLink media exceeded the size limit.",
      false,
    );
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      onChunk();
      total += value.byteLength;
      if (total > maxBytes) {
        throw new WechatIlinkError(
          "BAD_RESPONSE",
          "iLink media exceeded the size limit.",
          false,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

function mediaTimeoutError(message: string): WechatIlinkError {
  return new WechatIlinkError("TIMEOUT", message, true);
}

async function fetchEncryptedMedia(
  url: URL,
  fetchImpl: FetchLike,
  signal: AbortSignal,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      { once: true },
    );
  });
  aborted.catch(() => undefined);
  const abortFromCaller = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abortFromCaller, { once: true });
  const totalTimer = setTimeout(
    () =>
      controller.abort(
        mediaTimeoutError("iLink media download exceeded its time limit."),
      ),
    WECHAT_MEDIA_TOTAL_TIMEOUT_MS,
  );
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () =>
        controller.abort(
          mediaTimeoutError("iLink media download stopped receiving data."),
        ),
      WECHAT_MEDIA_IDLE_TIMEOUT_MS,
    );
  };
  let request: Promise<Response> | undefined;
  try {
    resetIdleTimer();
    request = fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    const response = await Promise.race([request, aborted]);
    resetIdleTimer();
    if (!response.ok || response.status < 200 || response.status >= 300) {
      throw new WechatIlinkError(
        "HTTP_ERROR",
        `iLink media download failed with HTTP ${response.status}.`,
        isRetryableHttpStatus(response.status),
      );
    }
    const encrypted = await readBoundedBytes(
      response,
      WECHAT_MEDIA_CIPHERTEXT_MAX_BYTES,
      aborted,
      resetIdleTimer,
    );
    controller.signal.throwIfAborted();
    return encrypted;
  } catch (error) {
    const failure = signal.aborted
      ? signal.reason
      : controller.signal.aborted
        ? controller.signal.reason
        : error;
    void request
      ?.then((response) => {
        const cancelled = response.body?.cancel(failure);
        controller.abort(failure);
        return cancelled;
      })
      .catch(() => undefined);
    throw failure;
  } finally {
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
    signal.removeEventListener("abort", abortFromCaller);
  }
}

export async function downloadWechatMedia(
  ref: WechatMediaRef,
  fetchImpl: FetchLike,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const encrypted = await fetchEncryptedMedia(
    downloadUrlFor(ref),
    fetchImpl,
    signal,
  );
  let plaintext: Uint8Array;
  try {
    plaintext = decryptAes128Ecb(encrypted, parseAesKey(ref));
  } catch (error) {
    throw new WechatIlinkError(
      "PROTOCOL_ERROR",
      "iLink media decryption failed.",
      false,
      { cause: error },
    );
  }
  if (
    plaintext.byteLength === 0 ||
    plaintext.byteLength > WECHAT_MEDIA_MAX_BYTES ||
    (ref.kind === "file" &&
      ref.byteLength !== undefined &&
      plaintext.byteLength !== ref.byteLength)
  ) {
    throw new WechatIlinkError(
      "PROTOCOL_ERROR",
      "iLink media plaintext size did not match its metadata.",
      false,
    );
  }
  if (
    ref.md5Hex &&
    createHash("md5").update(plaintext).digest("hex") !==
      ref.md5Hex.toLowerCase()
  ) {
    throw new WechatIlinkError(
      "PROTOCOL_ERROR",
      "iLink media checksum did not match its metadata.",
      false,
    );
  }
  return plaintext;
}

export interface PreparedWechatUpload {
  aesKey: Buffer;
  aesKeyHex: string;
  ciphertext: Uint8Array;
  fileKey: string;
  md5Hex: string;
}

export function prepareWechatUpload(bytes: Uint8Array): PreparedWechatUpload {
  if (bytes.byteLength === 0) {
    throw new WechatIlinkError(
      "PROTOCOL_ERROR",
      "WeChat outbound media must be non-empty.",
      false,
    );
  }
  const aesKey = randomBytes(16);
  return {
    aesKey,
    aesKeyHex: aesKey.toString("hex"),
    ciphertext: encryptAes128Ecb(bytes, aesKey),
    fileKey: randomBytes(16).toString("hex"),
    md5Hex: createHash("md5").update(bytes).digest("hex"),
  };
}

export async function prepareWechatStream(
  source: WechatUploadSource,
  signal: AbortSignal,
) {
  const hash = createHash("md5");
  let size = 0;
  for await (const chunk of source.chunks()) {
    signal.throwIfAborted();
    hash.update(chunk);
    size += chunk.byteLength;
  }
  if (!size || size !== source.byteLength) {
    throw new WechatIlinkError("PROTOCOL_ERROR", "Invalid upload size.", false);
  }
  const md5Hex = hash.digest("hex");
  const aesKey = randomBytes(16);
  const cipher = createCipheriv("aes-128-ecb", aesKey, null);
  const verify = createHash("md5");
  const iterator = source.chunks()[Symbol.asyncIterator]();
  let sent = 0;
  let complete = false;
  const ciphertext = new ReadableStream<Uint8Array>({
    async pull(controller) {
      signal.throwIfAborted();
      const next = await iterator.next();
      if (next.done) {
        if (sent !== size || verify.digest("hex") !== md5Hex) {
          throw new WechatIlinkError("PROTOCOL_ERROR", "Upload changed.", false);
        }
        controller.enqueue(cipher.final());
        controller.close();
        complete = true;
        return;
      }
      sent += next.value.byteLength;
      if (sent > size) {
        throw new WechatIlinkError("PROTOCOL_ERROR", "Upload changed.", false);
      }
      verify.update(next.value);
      controller.enqueue(cipher.update(next.value));
    },
    async cancel() {
      await iterator.return?.();
    },
  }, { highWaterMark: 0 });
  return {
    aesKeyHex: aesKey.toString("hex"),
    fileKey: randomBytes(16).toString("hex"),
    md5Hex,
    ciphertext,
    assertComplete() {
      if (!complete) {
        throw new WechatIlinkError("BAD_RESPONSE", "Incomplete upload.", false);
      }
    },
  };
}

export function expectedWechatCiphertextSize(bytes: number): number {
  return aes128EcbPaddedSize(bytes);
}

export async function uploadWechatCiphertext(
  args: {
    uploadFullUrl?: string;
    uploadParam?: string;
    fileKey: string;
    ciphertext: Uint8Array | ReadableStream<Uint8Array>;
    encryptedSize: number;
  },
  fetchImpl: FetchLike,
  signal: AbortSignal,
): Promise<string> {
  const rawUrl = args.uploadFullUrl?.trim();
  let url: URL;
  if (rawUrl) {
    url = requireTencentMediaUrl(rawUrl, "iLink media upload URL");
  } else if (args.uploadParam?.trim()) {
    url = new URL("/c2c/upload", CDN_FALLBACK_ORIGIN);
    url.searchParams.set("encrypted_query_param", args.uploadParam);
    url.searchParams.set("filekey", args.fileKey);
  } else {
    throw new WechatIlinkError(
      "BAD_RESPONSE",
      "iLink omitted its media upload URL.",
      true,
    );
  }
  const streaming = !(args.ciphertext instanceof Uint8Array);
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      ...(streaming ? { "Content-Length": String(args.encryptedSize) } : {}),
    },
    body: args.ciphertext instanceof Uint8Array
      ? Buffer.from(args.ciphertext)
      : args.ciphertext,
    ...(streaming ? { duplex: "half" } : {}),
    redirect: "manual",
    signal,
  });
  if (!response.ok || response.status !== 200) {
    throw new WechatIlinkError(
      response.status === 413 ? "WECHAT_FILE_TOO_LARGE" : "HTTP_ERROR",
      `iLink media upload failed with HTTP ${response.status}.`,
      isRetryableHttpStatus(response.status),
    );
  }
  const downloadParam = response.headers.get("x-encrypted-param")?.trim();
  if (!downloadParam) {
    throw new WechatIlinkError(
      "BAD_RESPONSE",
      "iLink media upload omitted x-encrypted-param.",
      true,
    );
  }
  return downloadParam;
}
