import { afLogger, RAMLock } from "adminforth";
import type { KeyValueAdapter } from "adminforth";
import { AdapterOptions } from "./types.js";
import { Level } from 'level';
import path from 'node:path';

const DEFAULT_COLLECTION = 'default_collection';
// setTimeout fires right away when the delay doesn't fit into 32 bits (~24.8 days)
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export default class LevelDBKeyValueAdapter implements KeyValueAdapter {
  // one lock per collection: set and the removal of an expired key must not overlap
  private lock = new RAMLock();
  options: AdapterOptions;
  private dbs: Map<string, Level> = new Map();
  private static registeredDbPaths: string[] = [];
  // one timer per key, a new write replaces the timer of the old one
  private expirationTimers: Map<string, NodeJS.Timeout> = new Map();

  constructor(options: AdapterOptions) {
    this.options = options;
    if (LevelDBKeyValueAdapter.registeredDbPaths.includes(this.options.dbPath)) {
      throw new Error(`Database path "${this.options.dbPath}" is already registered.
        Seems like you are trying to use the same database path for multiple instances of LevelDBKeyValueAdapter.
        If you want to use the same database path for multiple instances, then you should use a single instance of LevelDBKeyValueAdapter and share it across your application.
        For example:
        const levelDbAdapter = new LevelDBKeyValueAdapter({ dbPath: 'path/to/db' });
        //instance 1
        new StorageAdapter({... keyValueAdapter: levelDbAdapter });
        //instance 2
        new StorageAdapter({... keyValueAdapter: levelDbAdapter });
      `);
    }
    LevelDBKeyValueAdapter.registeredDbPaths.push(this.options.dbPath);
  }

  // Each collection lives in its own LevelDB. The collection-less database is
  // stored directly at `dbPath`, while every named collection gets its own
  // subdirectory, e.g. `dbPath/dev` and `dbPath/live`. Connections are opened
  // lazily and cached so a collection is opened at most once.
  protected getDb(collection?: string): Level {
    const collectionKey = collection || DEFAULT_COLLECTION;
    let db = this.dbs.get(collectionKey);
    if (!db) {
      const dbPath = collection
        ? path.join(this.options.dbPath, collection)
        : this.options.dbPath;
      db = new Level(dbPath, this.options.dbOptions || {});
      db.open().catch((e) => {
        afLogger.error(`LevelDB store ${dbPath} did not open, only one process can use it at a time: ${e.cause ?? e}`);
        // a store that failed to open stays closed, so a new one is made for the next call
        setTimeout(() => this.dbs.delete(collectionKey), 1000).unref();
      });
      this.dbs.set(collectionKey, db);
    }
    return db;
  }

  async set(key, value, expiresInSeconds?, collection?: string) {
    const db = this.getDb(collection);
    let dataToSave: { value: any; expireAt?: number } = { value: value };
    if (expiresInSeconds) {
      const expireAt = Date.now() + (expiresInSeconds * 1000);
      dataToSave.expireAt = expireAt;
    }
    await this.lock.run(collection || DEFAULT_COLLECTION, () => db.put(key, JSON.stringify(dataToSave)));

    this.clearExpiration(key, collection);
    const delayMs = (expiresInSeconds || 0) * 1000;
    // a longer-living key is deleted by get or listByPrefix once it is expired
    if (!delayMs || delayMs > MAX_TIMEOUT_MS) return;
    const timerKey = this.getTimerKey(key, collection);
    this.expirationTimers.set(timerKey, setTimeout(async () => {
      this.expirationTimers.delete(timerKey);
      // get deletes the key only when it is expired: it may have been set again with a later expiration
      await this.get(key, collection).catch(() => null);
      // a bit later than expireAt, because get keeps a key in the millisecond it expires
    }, Math.min(delayMs + 10, MAX_TIMEOUT_MS)).unref());
  }

  private getTimerKey(key: string, collection?: string): string {
    return JSON.stringify([collection || '', key]);
  }

  private clearExpiration(key: string, collection?: string) {
    const timerKey = this.getTimerKey(key, collection);
    clearTimeout(this.expirationTimers.get(timerKey));
    this.expirationTimers.delete(timerKey);
  }

  private async read(key: string, collection?: string): Promise<{ value: any; expired: boolean } | null> {
    const value = key == null ? null : await this.getDb(collection).get(key);
    if (value === undefined || value === null) return null;
    const parsed = JSON.parse(value);
    return { value: parsed.value, expired: Boolean(parsed.expireAt && Date.now() > parsed.expireAt) };
  }

  async get(key, collection?: string) {
    let record = await this.read(key, collection);
    if (record?.expired) {
      await this.lock.run(collection || DEFAULT_COLLECTION, async () => {
        // read again: set may have stored a new value in the meantime
        record = await this.read(key, collection);
        if (record?.expired) {
          await this.getDb(collection).del(key).catch(() => null);
          record = null;
        }
      });
    }
    return record ? record.value : null;
  }

  async delete(key, collection?: string) {
    const db = this.getDb(collection);
    await db.del(key);
    this.clearExpiration(key, collection);
  }

  async listByPrefix(prefix: string, limit?: number, collection?: string): Promise<Record<string, string>[]> {
    if (typeof limit === 'number' && limit <= 0) return [];

    const db = this.getDb(collection);
    const results: Record<string, string>[] = [];
    const upperBound = `${prefix}\u{10FFFF}`;

    for await (const [key, value] of db.iterator({ gte: prefix, lt: upperBound })) {
      const parsed = JSON.parse(String(value));
      if (parsed.expireAt && Date.now() > parsed.expireAt) {
        await this.get(String(key), collection); // deletes the key when it is still expired
        continue;
      }

      results.push({ [String(key)]: String(parsed.value) });
      if (results.length >= limit) break;
    }

    return results;
  }
}
