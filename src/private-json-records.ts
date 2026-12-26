import { createHash } from "node:crypto";
import { isProxy } from "node:util/types";
import { gzipSync, gunzipSync } from "node:zlib";

/** Structural Azure Blob subset. The host supplies a private authenticated container. */
export interface PrivateJsonContainerPort {
  listBlobsFlat?(options: { prefix: string; abortSignal: AbortSignal }): {
    byPage(settings: { maxPageSize: number; continuationToken?: string }): AsyncIterable<{
      segment: { blobItems: readonly { name: string; properties: { etag?: string } }[] };
      continuationToken?: string;
    }>;
  };
  getBlockBlobClient(name: string): {
    uploadData(bytes: Uint8Array, options: {
      abortSignal: AbortSignal;
      conditions: { ifNoneMatch?: string; ifMatch?: string };
      blobHTTPHeaders: { blobContentType: string; blobCacheControl: string };
    }): Promise<{ etag?: string }>;
    download(offset: number, count: undefined, options: { abortSignal: AbortSignal }): Promise<{
      /** Azure declares a broader stream shape; validate async iteration before reading. */
      readableStreamBody?: unknown;
      contentLength?: number;
      contentType?: string;
      etag?: string;
    }>;
    delete(options: { abortSignal: AbortSignal; conditions: { ifMatch: string } }): Promise<unknown>;
  };
}

/** Private storage errors deliberately exclude provider diagnostics and narrative data. */
export class PrivateJsonRecordError extends Error {
  constructor(readonly code: "invalid" | "limit" | "integrity" | "collision" | "unavailable" | "aborted" | "timeout") {
    super("Private record operation failed.");
    this.name = "PrivateJsonRecordError";
  }
}

/** A verified value and its conditional-write token. Neither grants authorization. */
export interface PrivateJsonRecord<T> { readonly value: T; readonly etag: string; readonly digest: string }

/** Server-only bounded JSON storage; never expose this object directly to a browser. */
export interface PrivateJsonRecordStore<T> {
  read(id: string, signal?: AbortSignal): Promise<PrivateJsonRecord<T> | null>;
  create(id: string, value: T, signal?: AbortSignal): Promise<PrivateJsonRecord<T>>;
  compareAndSwap(id: string, expectedEtag: string | null, value: T, signal?: AbortSignal): Promise<PrivateJsonRecord<T> | null>;
  remove(id: string, expectedEtag: string, signal?: AbortSignal): Promise<boolean>;
  listPage(options: { maxItems: number; continuationToken?: string }, signal?: AbortSignal): Promise<{
    items: readonly { id: string; etag: string }[]; continuationToken?: string;
  }>;
}

const contentType = "application/vnd.plasius.private-json-v1";
const tokenPattern = /^[a-z0-9][a-z0-9-]{0,127}$/;
function token(value: unknown): asserts value is string {
  if (typeof value !== "string" || !tokenPattern.test(value)) throw new PrivateJsonRecordError("invalid");
}
function etag(value: unknown): value is string {
  return typeof value === "string" && /^"[^"\r\n]{1,1022}"$/.test(value);
}
function listedEtag(value: unknown): string {
  // Azure's XML list body omits the header quotes for its hexadecimal ETag.
  // Restore the exact strong header token, never a wildcard or an ETag list.
  if (typeof value === "string" && /^0x[0-9a-f]{1,64}$/i.test(value)) return `"${value}"`;
  if (etag(value)) return value;
  throw new PrivateJsonRecordError("integrity");
}
function bound(value: number, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new PrivateJsonRecordError("invalid");
  return value;
}
function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }

// Canonical plain JSON only: no getters, proxies, toJSON hooks or non-finite numbers.
function encode(value: unknown, maxBytes: number): string {
  let members = 0;
  let used = 0;
  const seen = new Set<object>();
  function visit(v: unknown, depth: number): string {
    if (++members > 20_000 || depth > 32) throw new PrivateJsonRecordError("limit");
    let result: string;
    if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) result = JSON.stringify(v);
    else if (typeof v === "string") {
      if (Buffer.byteLength(v) > maxBytes) throw new PrivateJsonRecordError("limit");
      result = JSON.stringify(v);
    }
    else if (typeof v === "object" && v !== null && !isProxy(v) && !seen.has(v)) {
      if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) throw new PrivateJsonRecordError("invalid");
      seen.add(v);
      const descriptors = Object.getOwnPropertyDescriptors(v);
      const keys = Object.keys(v);
      if (keys.length > 20_000) throw new PrivateJsonRecordError("limit");
      if (Object.getOwnPropertySymbols(v).length || keys.some((k) => !("value" in descriptors[k]))) throw new PrivateJsonRecordError("invalid");
      if (Array.isArray(v)) {
        if (keys.length !== v.length || keys.some((k, i) => k !== String(i))) throw new PrivateJsonRecordError("invalid");
        result = `[${keys.map((k) => visit(descriptors[k].value, depth + 1)).join(",")}]`;
      } else {
        result = `{${keys.sort().map((k) => `${visit(k, depth + 1)}:${visit(descriptors[k].value, depth + 1)}`).join(",")}}`;
      }
      seen.delete(v);
      // Children already charged; charge only structure here.
      used += keys.length === 0 ? 2 : Array.isArray(v) ? keys.length + 1 : keys.length * 2 + 1;
      if (used > maxBytes) throw new PrivateJsonRecordError("limit");
      return result;
    } else throw new PrivateJsonRecordError("invalid");
    used += Buffer.byteLength(result);
    if (used > maxBytes) throw new PrivateJsonRecordError("limit");
    return result;
  }
  const text = visit(value, 0);
  if (Buffer.byteLength(text) > maxBytes) throw new PrivateJsonRecordError("limit");
  return text;
}

function status(error: unknown, number: number, codes: readonly string[]) {
  if (!error || typeof error !== "object") return false;
  const e = error as { statusCode?: unknown; code?: unknown };
  return e.statusCode === number && codes.includes(String(e.code));
}
function condition(error: unknown) {
  return status(error, 412, ["ConditionNotMet"]) || status(error, 409, ["BlobAlreadyExists"]);
}

/**
 * Creates a private scope, independently of the existing PII-free packet API.
 * The host MUST authorize scope selection and enforce TLS, private containers,
 * least-privilege credentials, encryption at rest and retention/erasure policy.
 * Timeouts have uncertain write outcomes: retry the same immutable ID/content
 * or reconcile a conditional head; never assume a timed-out write did not land.
 */
export function createPrivateJsonRecordStore<T>(options: {
  container: PrivateJsonContainerPort;
  namespace: string;
  scope: string;
  collection: string;
  validate(value: unknown): boolean;
  maxRecordBytes?: number;
  timeoutMs?: number;
  compression?: "none" | "gzip";
}): PrivateJsonRecordStore<T> {
  for (const value of [options.namespace, options.scope, options.collection]) token(value);
  const maxBytes = bound(options.maxRecordBytes ?? 256 * 1024, 1024, 16 * 1024 * 1024);
  const timeoutMs = bound(options.timeoutMs ?? 10_000, 1, 300_000);
  if (options.compression !== undefined && !["none", "gzip"].includes(options.compression)) throw new PrivateJsonRecordError("invalid");
  const prefix = `private-json/v1/${options.namespace}/${options.scope}/${options.collection}/`;
  const identity = `${options.namespace}/${options.scope}/${options.collection}`;
  function validate(value: unknown) {
    try { if (options.validate(value) === true) return; } catch { /* Never expose schema diagnostics. */ }
    throw new PrivateJsonRecordError("invalid");
  }
  function payload(id: string, value: T) {
    const text = encode(value, maxBytes);
    validate(JSON.parse(text));
    const hash = digest(text);
    const json = Buffer.from(JSON.stringify({ version: 1, identity, id, digest: hash, value: JSON.parse(text) }));
    const compressed = options.compression === "gzip";
    const body = compressed ? gzipSync(json) : json;
    return { body, hash, value: JSON.parse(text) as T, type: `${contentType}+${compressed ? "gzip" : "json"}` };
  }
  async function operation<R>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<R>): Promise<R> {
    if (signal?.aborted) throw new PrivateJsonRecordError("aborted");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let abort: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => { controller.abort(); reject(new PrivateJsonRecordError("aborted")); };
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => { controller.abort(); reject(new PrivateJsonRecordError("timeout")); }, timeoutMs);
    });
    try { return await Promise.race([work(controller.signal), cancelled]); }
    catch (e) { if (e instanceof PrivateJsonRecordError) throw e; throw new PrivateJsonRecordError("unavailable"); }
    finally { clearTimeout(timer!); signal?.removeEventListener("abort", abort!); }
  }
  async function read(id: string, signal: AbortSignal): Promise<PrivateJsonRecord<T> | null> {
    let result;
    try { result = await options.container.getBlockBlobClient(prefix + id).download(0, undefined, { abortSignal: signal }); }
    catch (e) { if (status(e, 404, ["BlobNotFound"])) return null; throw e; }
    const maxWireBytes = maxBytes + 4096;
    const stream = result.readableStreamBody;
    if (!etag(result.etag) || !stream || typeof stream !== "object" || typeof (stream as AsyncIterable<unknown>)[Symbol.asyncIterator] !== "function" || !Number.isSafeInteger(result.contentLength) || result.contentLength! < 0 || result.contentLength! > maxWireBytes) throw new PrivateJsonRecordError("integrity");
    const chunks: Uint8Array[] = [];
    let size = 0;
    let count = 0;
    for await (const chunk of stream as AsyncIterable<unknown>) {
      if (signal.aborted) throw new PrivateJsonRecordError("aborted");
      if (!(chunk instanceof Uint8Array) || ++count > 65_536) throw new PrivateJsonRecordError("limit");
      chunks.push(chunk);
      size += chunk.byteLength;
      if (size > maxWireBytes) throw new PrivateJsonRecordError("limit");
    }
    const wire = Buffer.concat(chunks);
    if (wire.length !== result.contentLength) throw new PrivateJsonRecordError("integrity");
    try {
      const json = result.contentType === `${contentType}+gzip` ? gunzipSync(wire, { maxOutputLength: maxWireBytes }) : wire;
      if (![`${contentType}+gzip`, `${contentType}+json`].includes(result.contentType ?? "")) throw new Error();
      const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json));
      if (record.version !== 1 || record.identity !== identity || record.id !== id || Object.keys(record).sort().join() !== "digest,id,identity,value,version") throw new Error();
      if (digest(encode(record.value, maxBytes)) !== record.digest) throw new Error();
      validate(record.value);
      return { value: record.value as T, digest: record.digest, etag: result.etag };
    } catch { throw new PrivateJsonRecordError("integrity"); }
  }
  async function write(id: string, expected: string | null, value: T, signal: AbortSignal) {
    const data = payload(id, value);
    try {
      const response = await options.container.getBlockBlobClient(prefix + id).uploadData(data.body, {
        abortSignal: signal, conditions: expected === null ? { ifNoneMatch: "*" } : { ifMatch: expected },
        blobHTTPHeaders: { blobContentType: data.type, blobCacheControl: "private, no-store" },
      });
      if (!etag(response.etag)) throw new PrivateJsonRecordError("integrity");
      return { value: data.value, etag: response.etag, digest: data.hash };
    } catch (e) { if (condition(e)) return null; throw e; }
  }
  return {
    async listPage(settings, signal) {
      const maxItems = bound(settings.maxItems, 1, 1000);
      if (settings.continuationToken !== undefined && (typeof settings.continuationToken !== "string" || Buffer.byteLength(settings.continuationToken) > 4096)) throw new PrivateJsonRecordError("invalid");
      return operation(signal, async (s) => {
        if (!options.container.listBlobsFlat) throw new PrivateJsonRecordError("invalid");
        for await (const page of options.container.listBlobsFlat({ prefix, abortSignal: s }).byPage({ maxPageSize: maxItems, continuationToken: settings.continuationToken })) {
          if (!page.segment || !Array.isArray(page.segment.blobItems) || page.segment.blobItems.length > maxItems || page.continuationToken !== undefined && (typeof page.continuationToken !== "string" || Buffer.byteLength(page.continuationToken) > 4096)) throw new PrivateJsonRecordError("integrity");
          const items = page.segment.blobItems.map((item) => {
            if (typeof item.name !== "string" || !item.name.startsWith(prefix)) throw new PrivateJsonRecordError("integrity");
            const id = item.name.slice(prefix.length); token(id);
            return { id, etag: listedEtag(item.properties?.etag) };
          });
          return { items, continuationToken: page.continuationToken || undefined };
        }
        return { items: [] };
      });
    },
    async read(id, signal) { token(id); return operation(signal, (s) => read(id, s)); },
    async create(id, value, signal) {
      token(id);
      return operation(signal, async (s) => {
        const result = await write(id, null, value, s);
        if (result) return result;
        const existing = await read(id, s);
        if (!existing || existing.digest !== payload(id, value).hash) throw new PrivateJsonRecordError("collision");
        return existing;
      });
    },
    async compareAndSwap(id, expectedEtag, value, signal) {
      token(id);
      if (expectedEtag !== null && !etag(expectedEtag)) throw new PrivateJsonRecordError("invalid");
      return operation(signal, (s) => write(id, expectedEtag, value, s));
    },
    async remove(id, expectedEtag, valueSignal) {
      token(id);
      if (!etag(expectedEtag)) throw new PrivateJsonRecordError("invalid");
      return operation(valueSignal, async (s) => {
        try { await options.container.getBlockBlobClient(prefix + id).delete({ abortSignal: s, conditions: { ifMatch: expectedEtag } }); return true; }
        catch (e) { if (condition(e) || status(e, 404, ["BlobNotFound"])) return false; throw e; }
      });
    },
  };
}
