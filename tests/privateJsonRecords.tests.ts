import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createPrivateJsonRecordStore, type PrivateJsonContainerPort } from "../src/private-json-records.js";

function fixture(options: Record<string, unknown> = {}) {
  const blobs = new Map<string, { bytes: Uint8Array; etag: string; contentType: string }>();
  let serial = 0;
  let failure: unknown;
  const container: PrivateJsonContainerPort = {
    getBlockBlobClient: (path) => ({
      uploadData: async (bytes, opts) => {
        if (failure) throw failure;
        const old = blobs.get(path);
        if ((opts.conditions.ifNoneMatch && old) || (opts.conditions.ifMatch && old?.etag !== opts.conditions.ifMatch))
          throw Object.assign(new Error("private provider diagnostic"), { statusCode: 412, code: "ConditionNotMet" });
        const etag = `"${++serial}"`;
        blobs.set(path, { bytes, etag, contentType: opts.blobHTTPHeaders.blobContentType });
        return { etag };
      },
      download: async () => {
        if (failure) throw failure;
        const value = blobs.get(path);
        if (!value) throw Object.assign(new Error("private provider diagnostic"), { statusCode: 404, code: "BlobNotFound" });
        return { contentLength: value.bytes.byteLength, contentType: value.contentType, etag: value.etag,
          readableStreamBody: (async function* () { yield value.bytes; })() };
      },
      delete: async (opts) => {
        if (failure) throw failure;
        if (blobs.get(path)?.etag !== opts.conditions.ifMatch) throw Object.assign(new Error("private provider diagnostic"), { statusCode: 412, code: "ConditionNotMet" });
        blobs.delete(path);
      },
    }),
  };
  const store = createPrivateJsonRecordStore({ container, namespace: "fixture", scope: "actor-1", collection: "history", validate: (v) => typeof v === "object" && v !== null, ...options });
  return { store, blobs, container, fail: (v: unknown) => { failure = v; } };
}

describe("private JSON records", () => {
  it("accepts the actual Azure SDK ContainerClient in strict TypeScript", () => {
    const require = createRequire(import.meta.url);
    execFileSync(process.execPath, [require.resolve("typescript/lib/tsc.js"), "--noEmit", "--strict", "--skipLibCheck", "--types", "node", "--module", "NodeNext", "--target", "ES2022", "--ignoreConfig", "tests/fixtures/private-json-azure-contract.mts"], { stdio: ["ignore", "pipe", "pipe"] });
  }, 30_000);
  it("retains exact narrative content, scopes paths, and reconciles immutable replay", async () => {
    const { store, blobs } = fixture();
    const value = { text: "An invented conversation.\n  Keep whitespace.", nested: [1, false, null] };
    const first = await store.create("turn-1", value);
    expect(first.value).toEqual(value);
    expect((await store.create("turn-1", { nested: value.nested, text: value.text })).etag).toBe(first.etag);
    expect(blobs.size).toBe(1);
    expect([...blobs.keys()][0]).toBe("private-json/v1/fixture/actor-1/history/turn-1");
    await expect(store.create("turn-1", { text: "different" })).rejects.toMatchObject({ code: "collision" });
    expect((await store.read("turn-1"))?.value).toEqual(value);
    expect(await store.read("missing")).toBeNull();
  });
  it("uses ETag conditions for mutable heads and deletion", async () => {
    const { store } = fixture();
    const first = await store.compareAndSwap("head", null, { revision: 1 });
    expect(await store.compareAndSwap("head", null, { revision: 2 })).toBeNull();
    const next = await store.compareAndSwap("head", first!.etag, { revision: 2 });
    expect(await store.compareAndSwap("head", first!.etag, { revision: 3 })).toBeNull();
    expect(await store.remove("head", first!.etag)).toBe(false);
    expect(await store.remove("head", next!.etag)).toBe(true);
    expect(await store.read("head")).toBeNull();
  });
  it("rejects wildcard revision tokens and accepts exact byte-boundary JSON", async () => {
    const { store } = fixture({ maxRecordBytes: 1024, validate: () => true });
    const first = await store.compareAndSwap("head", null, { revision: 1 });
    for (const etag of ["*", " * ", "\r\n*\r\n", '"one", "two"', '"one", *', "unquoted"]) {
      await expect(store.compareAndSwap("head", etag, { revision: 2 })).rejects.toMatchObject({ code: "invalid" });
      await expect(store.remove("head", etag)).rejects.toMatchObject({ code: "invalid" });
    }
    expect((await store.read("head"))?.etag).toBe(first?.etag);
    await expect(store.create("array", Array(400).fill(0))).resolves.toBeTruthy();
    const object = { x: "a".repeat(1016) }; // Exactly1,024 UTF-8 JSON bytes.
    expect(Buffer.byteLength(JSON.stringify(object))).toBe(1024);
    await expect(store.create("exact", object)).resolves.toBeTruthy();
    await expect(store.create("over", { x: object.x + "a" })).rejects.toMatchObject({ code: "limit" });
  });
  it("rejects content tampering and copied scope envelopes", async () => {
    const { store, blobs } = fixture();
    await store.create("turn-1", { text: "original" });
    const blob = [...blobs.values()][0]!;
    blob.bytes = Buffer.from(Buffer.from(blob.bytes).toString().replace("original", "tampered"));
    await expect(store.read("turn-1")).rejects.toMatchObject({ code: "integrity" });
    await store.create("turn-2", { text: "source" });
    blobs.set("private-json/v1/fixture/actor-1/history/turn-3", [...blobs.values()][1]!);
    await expect(store.read("turn-3")).rejects.toMatchObject({ code: "integrity" });
  });
  it("bounds payloads, schema, paths, JSON structure and decompression", async () => {
    const { store } = fixture({ maxRecordBytes: 1024 });
    await expect(store.create("x", { text: "x".repeat(2000) })).rejects.toMatchObject({ code: "limit" });
    await expect(store.create("../x", {})).rejects.toMatchObject({ code: "invalid" });
    await expect(store.create("x", "wrong schema")).rejects.toMatchObject({ code: "invalid" });
    await expect(store.create("x", { get secret() { throw Error("private"); } })).rejects.toMatchObject({ code: "invalid" });
    await expect(store.create("x", { n: Infinity })).rejects.toMatchObject({ code: "invalid" });
    const cycle: Record<string, unknown> = {}; cycle.cycle = cycle;
    await expect(store.create("x", cycle)).rejects.toMatchObject({ code: "invalid" });
    const zipped = fixture({ compression: "gzip", maxRecordBytes: 1024 });
    await zipped.store.create("z", { text: "x".repeat(200) });
    expect((await zipped.store.read("z"))?.value).toEqual({ text: "x".repeat(200) });
    expect(() => fixture({ timeoutMs: 0 })).toThrow();
    expect(() => fixture({ scope: "../escape" })).toThrow();
  });
  it("redacts provider/schema errors and honours aborts and deadlines", async () => {
    const f = fixture();
    f.fail(new Error("private endpoint and credential diagnostic"));
    await expect(f.store.read("x")).rejects.toMatchObject({ code: "unavailable", message: "Private record operation failed." });
    const abort = new AbortController(); abort.abort();
    await expect(f.store.read("x", abort.signal)).rejects.toMatchObject({ code: "aborted" });
    const slow = fixture({ timeoutMs: 10 });
    slow.container.getBlockBlobClient = () => ({ download: () => new Promise(() => {}), uploadData: () => new Promise(() => {}), delete: () => new Promise(() => {}) });
    await expect(slow.store.read("x")).rejects.toMatchObject({ code: "timeout" });
    const throwing = fixture({ validate: () => { throw Error("sensitive schema error"); } });
    await expect(throwing.store.create("x", {})).rejects.toMatchObject({ code: "invalid" });
  });
  it("reconciles a committed write whose acknowledgement was lost", async () => {
    const f = fixture();
    const original = f.container.getBlockBlobClient.bind(f.container);
    let loseAck = true;
    f.container.getBlockBlobClient = (name) => {
      const client = original(name);
      return { ...client, uploadData: async (bytes, options) => {
        const result = await client.uploadData(bytes, options);
        if (loseAck) { loseAck = false; throw Error("transport closed after commit"); }
        return result;
      } };
    };
    await expect(f.store.create("retry", { text: "unchanged" })).rejects.toMatchObject({ code: "unavailable" });
    expect((await f.store.create("retry", { text: "unchanged" })).value).toEqual({ text: "unchanged" });
    expect(f.blobs.size).toBe(1);
  });
  it("checks transfer framing, codec and cancellation during an active read", async () => {
    for (const mutation of ["length", "length-missing", "length-negative", "length-large", "type", "type-missing", "gzip", "json", "etag", "stream", "stream-null", "stream-string"] as const) {
      const f = fixture();
      await f.store.create("x", { value: "safe" });
      const old = f.container.getBlockBlobClient.bind(f.container);
      f.container.getBlockBlobClient = (name) => {
        const client = old(name);
        return { ...client, download: async (...args) => {
          const record = await client.download(...args);
          if (mutation === "length") return { ...record, contentLength: record.contentLength! + 1 };
          if (mutation === "length-missing") return { ...record, contentLength: undefined };
          if (mutation === "length-negative") return { ...record, contentLength: -1 };
          if (mutation === "length-large") return { ...record, contentLength: 1024 * 1024 };
          if (mutation === "type") return { ...record, contentType: "text/html" };
          if (mutation === "type-missing") return { ...record, contentType: undefined };
          if (mutation === "gzip") return { ...record, contentType: "application/vnd.plasius.private-json-v1+gzip" };
          if (mutation === "json") { const bytes = Buffer.from("not json"); return { ...record, contentLength: bytes.length, readableStreamBody: (async function* () { yield bytes; })() }; }
          if (mutation === "stream") return { ...record, readableStreamBody: { on() {} } };
          if (mutation === "stream-null") return { ...record, readableStreamBody: null };
          if (mutation === "stream-string") return { ...record, readableStreamBody: "not a byte stream" };
          return { ...record, etag: undefined };
        } };
      };
      await expect(f.store.read("x")).rejects.toMatchObject({ code: "integrity" });
    }
    const f = fixture();
    f.container.getBlockBlobClient = () => ({ download: () => new Promise(() => {}), uploadData: () => new Promise(() => {}), delete: () => new Promise(() => {}) });
    const controller = new AbortController();
    const pending = f.store.read("x", controller.signal); controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });
  it("lists only one bounded page inside the exact private scope for erasure/reconciliation", async () => {
    const f = fixture();
    await f.store.create("one", {}); await f.store.create("two", {});
    let requests = 0;
    f.container.listBlobsFlat = ({ prefix }) => ({ byPage: async function* (settings) {
      requests++;
      const entries = [...f.blobs].filter(([name]) => name.startsWith(prefix));
      yield { segment: { blobItems: entries.slice(0, settings.maxPageSize).map(([name, b]) => ({ name, properties: { etag: b.etag } })) }, continuationToken: "next" };
      requests++; throw Error("must not fetch the second page");
    } });
    expect(await f.store.listPage({ maxItems: 1 })).toMatchObject({ items: [{ id: "one" }], continuationToken: "next" });
    expect(requests).toBe(1);
    await expect(f.store.listPage({ maxItems: 0 })).rejects.toMatchObject({ code: "invalid" });
    await expect(f.store.listPage({ maxItems: 1, continuationToken: "x".repeat(4097) })).rejects.toMatchObject({ code: "invalid" });
    f.container.listBlobsFlat = () => ({ byPage: async function* () { yield { segment: { blobItems: [{ name: "other/scope", properties: { etag: "etag" } }] } }; } });
    await expect(f.store.listPage({ maxItems: 1 })).rejects.toMatchObject({ code: "integrity" });
  });
  it("normalizes the Azure XML-list unquoted hexadecimal ETag for exact conditional deletion", async () => {
    const f = fixture();
    await f.store.create("one", {});
    const blob = [...f.blobs.values()][0]!; blob.etag = '"0x1ABCD"';
    f.container.listBlobsFlat = () => ({ byPage: async function* () { yield { segment: { blobItems: [{ name: [...f.blobs.keys()][0]!, properties: { etag: "0x1ABCD" } }] } }; } });
    const page = await f.store.listPage({ maxItems: 10 });
    expect(page.items[0]!.etag).toBe(blob.etag);
    expect(await f.store.remove("one", page.items[0]!.etag)).toBe(true);
  });
  it("rejects malformed provider listings and write acknowledgements without weakening revision checks", async () => {
    const f = fixture();
    await expect(f.store.listPage({ maxItems: 1 })).rejects.toMatchObject({ code: "invalid" });
    for (const value of [undefined, "*", '"one", "two"', "invalid", "x".repeat(1025)]) {
      f.container.listBlobsFlat = () => ({ byPage: async function* () { yield { segment: { blobItems: [{ name: "private-json/v1/fixture/actor-1/history/x", properties: { etag: value } }] } }; } });
      await expect(f.store.listPage({ maxItems: 1 })).rejects.toMatchObject({ code: "integrity" });
    }
    for (const name of [undefined, 42, {}, "other-scope/x"]) {
      f.container.listBlobsFlat = () => ({ byPage: async function* () { yield { segment: { blobItems: [{ name: name as string, properties: { etag: '"one"' } }] } }; } });
      await expect(f.store.listPage({ maxItems: 1 })).rejects.toMatchObject({ code: "integrity" });
    }
    f.container.listBlobsFlat = () => ({ byPage: async function* () { yield { segment: { blobItems: [{ name: "private-json/v1/fixture/actor-1/history/x", properties: undefined as unknown as { etag: string } }] } }; } });
    await expect(f.store.listPage({ maxItems: 1 })).rejects.toMatchObject({ code: "integrity" });
    f.container.listBlobsFlat = () => ({ byPage: async function* () { yield { segment: { blobItems: [] }, continuationToken: "x".repeat(4097) }; } });
    await expect(f.store.listPage({ maxItems: 1 })).rejects.toMatchObject({ code: "integrity" });
    f.container.getBlockBlobClient = () => ({ uploadData: async () => ({}), download: () => new Promise(() => {}), delete: async () => { throw Error("private provider details"); } });
    await expect(f.store.create("x", {})).rejects.toMatchObject({ code: "integrity" });
    await expect(f.store.remove("x", '"one"')).rejects.toMatchObject({ code: "unavailable" });
  });
});
