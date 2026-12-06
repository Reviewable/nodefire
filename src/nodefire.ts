import {
  enableLogging, Database, DataSnapshot, EventType, Query, Reference
} from 'firebase-admin/database';
import {setTimeout, Timeout} from 'safe-timers';
import _ from 'lodash';
import {LRUCache} from 'lru-cache';
import firebaseChildrenKeys from 'firebase-childrenkeys';
import {Simulator} from 'firefight';

// Give conditional types a single inference site for NodeFire's public generic parameters.
declare const NODE_FIRE_TYPES: unique symbol;
interface NodeFireTypeCarrier {
  readonly [NODE_FIRE_TYPES]: readonly [
    unknown,
    readonly WriteSpecialRule<any, any, any>[],
    unknown
  ];
}

type AnyNodeFire = NodeFire<any, any, any>;

export interface OperationDescriptor {
  readonly ref: AnyNodeFire;
  readonly method: string;
  readonly args: any[];
  /** `performance.now()` when the Firebase operation started, if it was attempted. */
  readonly startTime?: number;
  /** Firebase operation duration in milliseconds, if attempted. */
  readonly duration?: number;
  /** The operation error, if any.  Only present after completion. */
  readonly error?: Error;
  /** Transaction metadata, only present for transactions after completion. */
  readonly transaction?: TransactionMetadata;
}

export type InterceptOperationsCallback = (
  op: OperationDescriptor,
  options: any
) => Promise<void> | void;

export type OperationInterceptorTrigger = 'before' | 'after';

export type PrimitiveValue = string | number | boolean | null;
export interface Info {
  connected: boolean;
  serverTimeOffset: number;
}
export type NormalizedValue<T> =
  T extends readonly (infer U)[] ? Partial<Record<number, NormalizedValue<NonNullable<U>>>> :
  T extends object ? {[K in keyof T]: NormalizedValue<T[K]>} :
  T;
export type ReadValue<T> = Exclude<NormalizedValue<T>, undefined>;

export interface CacheStats {
  /** The current number of values pinned in the cache. */
  count: number;
  /** The maximum number of values that can be pinned in the cache, or zero if it is disabled. */
  maxSize: number;
  /** The number of cache attempts satisfied by the requested path or one of its ancestors. */
  hits: number;
  /** The number of cache attempts with no cached requested path or ancestor. */
  misses: number;
  /** `hits / (hits + misses)`, or zero if there have been no attempts. */
  hitRate: number;
  /** Estimated Firebase view data bytes across the outermost measured pins in each scope. */
  estimatedSize: number;
  /** Share of estimated bytes measured since their pin's last value event, in the range 0–1.
   *  Null when the total estimate is zero.
   */
  freshSizeFraction: number | null;
  /** Pins without a measurement yet, including those covered by an ancestor. */
  pendingSizeCount: number;
}

/** Identity of one residency. Re-admitting the same scoped key creates a different pin. */
export interface CachePin {
  readonly key: string;
}

/** Optional hooks for the process-wide pin cache. The cache is read-only inside a callback. */
export interface CacheManager {
  /** isHit includes both exact and ancestor pins, as in getCacheStats(). */
  onAccess?(keyPrefix: string, path: string, isHit: boolean): void;
  /** A filtered or cache:false read may use a covering pin. */
  onReadThrough?(query: Query): void;
  /** The listener is NodeFire's callback identity after registration (suitable as a weak key). */
  onAdmit?(pin: CachePin, path: string, listener: object): void;
  /** Return a current pin to evict, or undefined to defer to the LRU. Consume the iterable
   *  synchronously. A shadow policy records its choice and returns undefined.
   */
  selectCapacityVictim?(oldestFirst: Iterable<CachePin>): CachePin | undefined;
  onDispose?(pin: CachePin, reason: LRUCache.DisposeReason): void;
}

interface CacheEntry {
  pin?: CachePin;
  capacityEviction?: boolean;
  ref: Reference | Query;
  onValue: (snap: DataSnapshot) => void;
  active: boolean;
  revision: number;
  estimatedBytes: number | undefined;
  fresh: boolean;
}

interface RawValueSize {
  entries: number;
  containers: number;
  scalars: number;
  numbers: number;
  stringBytes: number;
}

type MeasurableSnapshot = DataSnapshot & {
  valWithSize?(): {value: unknown; size: RawValueSize};
  rawSize?(): RawValueSize;
};

let cache: LRUCache<string, CacheEntry> | null;
let cacheManager: CacheManager | undefined;
let cacheManagerCallbackDepth = 0;
let cacheHits = 0, cacheMisses = 0;
const serverTimeOffsets = {}, serverDisconnects = {}, simulators = {};
const operationInterceptors: Record<OperationInterceptorTrigger, InterceptOperationsCallback[]> = {
  before: [], after: []
};
const SERVER_TIMESTAMP = Object.freeze({'.sv': 'timestamp'});

export interface Scope {
  [key: string]: any;
}

export interface NodeFireError extends Error {
  cause?: unknown;
  interceptorError?: unknown;
  timeout?: number;
  firebase?: {
    ref: string;
    /** The original operation reference. Omitted from enumerated diagnostics. */
    readonly $ref: AnyNodeFire;
    method: string;
    args: any[];
    auth: unknown;
    code?: string;
    timeout?: number;
    permissionTrace?: unknown;
  };
}

export interface TransactionMetadata {
  outcome?: 'commit' | 'error' | 'skip';
  tries?: number;
  /** Prefetch duration in milliseconds, if prefetching was attempted. */
  prefetchDuration?: number;
  /** Firebase transaction duration, excluding prefetch; absent if no transaction was attempted. */
  duration?: number;
  /** End-to-end elapsed milliseconds, available after the transaction settles. */
  totalDuration?: number;
  /** Cumulative measurements of the caller's update function, excluding normalization. */
  callback?: {
    count: number;
    duration: number;
    /** Main thread CPU milliseconds, when supported by the Node.js runtime. */
    cpuDuration?: number;
  };
}

export interface OperationOptions {
  timeout?: number;
  /** Set to false to skip permission diagnostics for expected rejections. Defaults to true. */
  debugPermissionDenied?: boolean;
}

export interface OnDisconnectOptions {
  /** Time limit in milliseconds for acknowledgment. Timing out does not cancel the request. */
  timeout?: number;
}

/** Registers or cancels writes for a Firebase connection. Promises acknowledge the request. */
export interface OnDisconnect<WriteRoot> {
  /** Replace the value at this location on disconnect. Pass null to delete it. */
  set(value: WriteRoot | null, options?: OnDisconnectOptions): Promise<void>;
  /** Skip TypeScript write-shape checking. Firebase validation still applies. */
  set(value: unknown, options: OnDisconnectOptions & {unchecked: true}): Promise<void>;
  /** Update only the supplied keys or relative paths on disconnect. */
  update(value: UpdateShape<WriteRoot>, options?: OnDisconnectOptions): Promise<void>;
  /** Delete the value at this location on disconnect. */
  remove(options?: OnDisconnectOptions): Promise<void>;
  /** Cancel pending disconnect writes at this location and its descendants. */
  cancel(options?: OnDisconnectOptions): Promise<void>;
}

export interface TransactionPromise<T> extends Promise<T> {
  transaction: TransactionMetadata;
}

declare module '@firebase/database-types' {
  interface Reference {
    // Added to Reference by firecrypt; use instead of the raw firebaseChildrenKeys call when
    // present.
    childrenKeys?: (options: any) => Promise<string[]>;

    // Not documented in firebase-admin, so TypeScript thinks it's not there (but it is).
    database: Database;
  }
}


/**
 * A wrapper around a Firebase Admin reference, and the main entry point to the module.  You can
 * pretty much use this class as you would use the Firebase class.  The major difference is that
 * each NodeFire object has a scope dictionary associated with it that's used to interpolate any
 * path used in a call.
 *
 * Every method that returns a promise also accepts an options object as the last argument.  One
 * standard option is `timeout`, which will cause an operation to time out after the given number of
 * milliseconds.  Other operation-specific options are described in their respective doc comments.
 */
export default class NodeFire<
  Root = any,
  WriteSpecialRules extends readonly WriteSpecialRule<any, any, any>[] =
  IsAny<Root> extends true ? any : [],
  WriteRoot = IsAny<Root> extends true ? any : WriteShape<Root, WriteSpecialRules>
> {
  declare readonly [NODE_FIRE_TYPES]: readonly [Root, WriteSpecialRules, WriteRoot];

  /**
   * Flag that indicates whether to log transactions and the number of tries needed.
   */
  static LOG_TRANSACTIONS = false;
  $ref: Reference | Query;
  $scope: Scope;
  private _path?: string;

  /**
   * Creates a new NodeFire wrapper around a raw Firebase Admin reference.
   *
   * @param ref A fully authenticated Firebase Admin reference or query.
   * @param scope Optional dictionary that will be used for interpolating paths.
   */
  constructor(ref: Reference | Query, scope?: Scope) {
    if (!_.isFunction(ref?.ref?.transaction)) {
      throw new Error(
        `Expected first argument passed to NodeFire constructor to be a Firebase Database reference,
        but got "${ref}".`
      );
    }
    this.$scope = scope || {};
    this.$ref = ref;
    this._path = undefined;  // initialized lazily

    trackTimeOffset(this);
    trackDisconnect(this);
  }

  /**
   * Returns a placeholder value for auto-populating the current timestamp (time since the Unix
   * epoch, in milliseconds) as determined by the Firebase servers.
   * @return {Object} A timestamp placeholder value.
   */
  static get SERVER_TIMESTAMP(): {'.sv': string} {
    return SERVER_TIMESTAMP;
  }

  /**
   * Returns the database instance corresponding to this reference.
   * @return {Database} The database instance corresponding to this reference.
   */
  get database(): Database {
    return this.$ref.ref.database as Database;
  }

  /**
   * Returns the last part of this reference's path. The key of a root reference is `null`.
   * @return {string|null} The last part this reference's path.
   */
  get key(): string | null {
    return this.$ref.ref.key;
  }

  /**
   * Returns just the path component of the reference's URL.
   * @return {string} The path component of the Firebase URL wrapped by this NodeFire object.
   */
  get path(): string {
    if (!this._path) {
      this._path =
        decodeURIComponent(this.$ref.toString()).slice(this.$ref.ref.root.toString().length - 1);
    }
    return this._path;
  }

  /**
   * Returns a NodeFire reference at the same location as this query or reference.
   * @return A NodeFire reference at the same location as this query or reference.
   */
  get ref(): NoInfer<SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>> {
    if (this.$ref.isEqual(this.$ref.ref)) {
      return this as unknown as SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>;
    }
    return new NodeFire(this.$ref.ref, this.$scope) as SameNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }

  /**
   * Returns a NodeFire reference to the root of the database.
   * @return {NodeFire} The root reference of the database.
   */
  get root(): NoInfer<RootNodeFire<this, Root, WriteSpecialRules, WriteRoot>> {
    if (this.$ref.isEqual(this.$ref.ref.root)) {
      return this as unknown as RootNodeFire<this, Root, WriteSpecialRules, WriteRoot>;
    }
    return new NodeFire(this.$ref.ref.root, this.$scope) as RootNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }

  /**
   * Returns a NodeFire reference to the parent location of this reference. The parent of a root
   * reference is `null`.
   * @return {NodeFire|null} The parent location of this reference.
   */
  get parent(): NoInfer<ParentNodeFire<this, Root, WriteSpecialRules, WriteRoot>> | null {
    if (this.$ref.ref.parent === null) return null;
    // The type-only Parents chain mirrors the reference path built by child() and push().
    return new NodeFire(this.$ref.ref.parent, this.$scope) as ParentNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }

  /**
   * Interpolates variables into a template string based on the object's scope (passed into the
   * constructor, if any) and the optional scope argument.  Characters forbidden by Firebase are
   * escaped into a "\xx" hex format.
   *
   * @param  template The template string to interpolate.  You can refer to scope variables
   *     using both ":varName" and "{varName}" notations, with the latter also accepting
   *     dot-separated child attributes like "{varName.child1.child2}".
   * @param  scope Optional bindings to add to the ones carried by this NodeFire object.
   *     This scope takes precedence if a key is present in both.
   * @return {string} The interpolated string
   */
  interpolate(template: string, scope?: Scope): string {
    const filledScope = scope ? _.assign(_.clone(this.$scope), scope) : this.$scope;
    return template.replace(/:([a-z-_]+)|\{(.+?)\}/gi, (match, v1, v2) => {
      const v = (v1 || v2);
      const parts = v.split('.');
      let value = filledScope;
      for (let i = 0; i < parts.length; i++) {
        value = value[parts[i]];
        if (_.isNil(value)) {
          throw new Error(
            `Missing or null variable "${v}" when expanding NodeFire path "${template}"`);
        }
      }
      return NodeFire.escape(value as unknown as string);
    });
  }

  /**
   * Assign one object's properties into another, interpolating the top-level keys in this ref's
   * scope.
   * @param target The target object to assign into.
   * @param source The source object to assign from.
   * @returns The target object.
   */
  assign<T1 extends object, T2 extends object>(
    target: T1, source: T2
  ): T1 & {[key: string]: T2[keyof T2]} {
    return _.assign(target, _.mapKeys(source, (value, key) => this.interpolate(key)));
  }

  // TODO: add user/password-related methods

  /**
   * Returns a JSON-serializable representation of this object.
   * @return {Object} A JSON-serializable representation of this object.
   */
  toJSON(): object {
    return this.$ref.toJSON();
  }

  /**
   * Returns whether or not this NodeFire instance is equivalent to the provided NodeFire instance.
   * @param {Nodefire} otherRef Another NodeFire instance against which to compare.
   * @return {boolean}
   */
  isEqual(otherRef: AnyNodeFire): boolean {
    return this.$ref.isEqual(otherRef.$ref);
  }

  /**
   * Stringifies the wrapped reference.
   * @return {string} The Firebase URL wrapped by this NodeFire object.
   */
  toString(): string {
    return decodeURIComponent(this.$ref.toString());
  }

  /**
   * Creates a new NodeFire object on the same reference, but with an extended interpolation scope.
   * @param  scope A dictionary of interpolation variables that will be added to (and take
   *     precedence over) the one carried by this NodeFire object.
   * @return A new NodeFire object with the same reference and new scope.
   */
  scope(scope: Scope): NoInfer<SameNodeFireOf<this>> {
    return new NodeFire(
      this.$ref, _.assign(_.clone(this.$scope), scope)
    ) as SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>;
  }

  /**
   * Creates a new NodeFire object on a child of this one, and optionally an augmented scope.
   * @param path The path to the desired child, relative to this reference.  The path will
   *     be interpolated using this object's scope and the additional scope provided.  For the
   *     syntax see the interpolate() method.
   * @param scope Optional additional scope that will add to (and override) this object's
   *     scope.
   * @return {NodeFire} A new NodeFire object on the child reference, and with the augmented scope.
   */
  child<P extends string>(path: P & ReadPathInput<Root, P>, scope?: Scope):
    NoInfer<ChildNodeFireOf<this, P>>;

  child<TypePaths extends string>(path: string, scope?: Scope):
    NoInfer<ChildNodeFireOf<this, TypePaths>>;

  child(path: string, scope: Scope = {}): AnyNodeFire {
    const child = this.scope(scope);
    return new NodeFire(this.$ref.ref.child(child.interpolate(path)), child.$scope);
  }

  /**
   * Creates a new NodeFire object on a child of this one, without interpolating the path.  Useful
   * when the path may contain interpolation syntax that must be disregarded, and you've already
   * manually escaped it.
   * @param path The path to the desired child, relative to this reference.  The path will not be
   *     interpolated and must already be escaped, if necessary.
   * @returns {NodeFire} A new NodeFire object on the child reference.
   */
  childRaw<P extends string>(path: P & ReadPathInput<Root, P>): NoInfer<ChildNodeFireOf<this, P>>;

  childRaw(path: string): AnyNodeFire {
    return new NodeFire(this.$ref.ref.child(path as string), _.clone(this.$scope));
  }

  /**
   * Gets this reference's current value from Firebase, and inserts it into the cache if a
   * maxCacheSize was set and the `cache` option is not false.
   * @param {Object} [options] Optional operation settings.
   * @param {number} [options.timeout] Operation timeout in milliseconds. Disabled by default.
   * @param {boolean} [options.debugPermissionDenied=true] Set to false to skip diagnostics enabled
   *     by enablePermissionDebugging().
   * @param {boolean} [options.cache=true] Keep the value pinned and updated in the cache if
   *     caching is enabled. Set to false to skip adding this reference to the cache.
   * @return A promise that is resolved to the reference's value, or rejected with an
   *     error.  The value returned is normalized, meaning arrays are converted to objects.
   */
  get(options?: OperationOptions & {cache?: boolean}): Promise<ReadValue<Root> | null> {
    if (options?.cache !== false) assertCacheMutable();  // Pinning runs after the interceptors.
    return invoke(
      {ref: this, method: 'get', args: []}, options,
      (opts: {cache?: boolean}) => {
        if (cache && opts.cache === false) cacheManager?.onReadThrough?.(this.$ref);
        const entry = opts.cache === false ? undefined : this._pin(true);
        if (!entry || entry.fresh) {
          return this.$ref.once('value').then(snap => getNormalValue<Root>(snap));
        }
        // Capture the revision at delivery. Another event can arrive before the promise resolves.
        let revision: number | undefined;
        return this.$ref.once('value', () => {revision = entry.revision;}).then(snap => {
          if (!entry.active || entry.fresh || !revision || entry.revision !== revision) {
            return getNormalValue<Root>(snap);
          }
          const measured = (snap as MeasurableSnapshot).valWithSize?.();
          const value = measured ? measured.value : snap.val();
          entry.estimatedBytes = measured ? estimateViewBytes(measured.size) :
            estimatePlainViewBytes(value);
          entry.fresh = true;
          return getNormalRawValue(value as Root);
        });
      }
    );
  }

  /**
   * Adds this reference (if it's not a query) to the cache (if maxCacheSize set) and counts a cache
   * hit or miss.
   */
  cache(): void {
    assertCacheMutable();
    this._pin(false);
  }

  private _pin(deferFirstMeasurement: boolean): CacheEntry | undefined {
    if (!cache) return;
    if (!this.$ref.isEqual(this.$ref.ref)) {
      if (deferFirstMeasurement) cacheManager?.onReadThrough?.(this.$ref);
      return;  // don't cache queries
    }
    const keyPrefix = getCacheKeyPrefix(this);
    const path = this.path;
    const key = keyPrefix + path;
    let isHit = false;
    let cachedPath = path;
    while (true) {
      // Probe ancestors without changing their LRU recency.
      if (cache.has(keyPrefix + cachedPath)) {
        cacheHits++;
        isHit = true;
        break;
      }
      if (cachedPath === '/') break;
      cachedPath = cachedPath.slice(0, cachedPath.lastIndexOf('/')) || '/';
    }
    if (!isHit) cacheMisses++;
    cacheManager?.onAccess?.(keyPrefix, path, isHit);
    if (isHit && cachedPath === path) {
      // Refresh recency without adding another listener.
      return cache.get(key);
    }
    const entry = createCacheEntry(this.$ref, deferFirstMeasurement);
    if (cacheManager?.selectCapacityVictim && cache.size === cache.max) {
      const oldestFirst = oldestCachePins(cache);
      const victim = cacheManager.selectCapacityVictim(oldestFirst);
      oldestFirst.return();
      if (victim) removeCachePin(victim, true);
    }
    cache.set(key, entry);
    // A disconnect delivered during disposal can already have trimmed the incoming pin.
    if (!entry.active) return;
    try {
      entry.ref.on('value', entry.onValue, () => {
        if (entry.active) cache!.delete(key);
      });
    } catch (error) {
      if (entry.active) cache.delete(key);
      throw error;
    }
    if (entry.active) {
      cacheManager?.onAdmit?.(getCachePin(entry, key), path, entry.onValue);
    }
    return entry;
  }

  /**
   * Removes this reference from the cache (if maxCacheSize is set).
   * @return True if the reference was cached, false otherwise.
   */
  uncache(): undefined | boolean {
    assertCacheMutable();
    if (!cache) return;
    const key = getCacheKeyPrefix(this) + this.path;
    if (!cache.has(key)) return false;
    cache.delete(key);
    return true;
  }

  /**
   * Sets the value at this reference.
   * @param value The value to set.
   * @param {Object} [options] Optional operation settings.
   * @param {number} [options.timeout] Operation timeout in milliseconds. Disabled by default.
   * @param {boolean} [options.debugPermissionDenied=true] Set to false to skip diagnostics enabled
   *     by enablePermissionDebugging().
   * @param {boolean} [options.unchecked=false] Skip TypeScript write-shape checking for this
   *     value. Firebase validation still applies.
   * @returns {Promise<void>} A promise that is resolved when the value has been set,
   * or rejected with an error.
   */
  set(value: WriteRoot | null, options?: OperationOptions): Promise<void>;
  set(value: unknown, options: OperationOptions & {unchecked: true}): Promise<void>;
  set(
    value: unknown,
    options: OperationOptions & {unchecked?: boolean} = {}
  ): Promise<void> {
    return invoke(
      {ref: this, method: 'set', args: [value]}, options,
      (opts: any) => this.$ref.ref.set(value)
    );
  }

  /**
   * Updates a value at this reference, setting only the top-level keys supplied and leaving any
   * other ones as-is.
   * @param  {Object} value The value to update the reference with.
   * @param {Object} [options] Optional operation settings.
   * @param {number} [options.timeout] Operation timeout in milliseconds. Disabled by default.
   * @param {boolean} [options.debugPermissionDenied=true] Set to false to skip diagnostics enabled
   *     by enablePermissionDebugging().
   * @return {Promise<void>} A promise that is resolved when the value has been updated,
   * or rejected with an error.
   */
  update(
    value: UpdateShape<WriteRoot>, options?: OperationOptions
  ): Promise<void> {
    if (_.isPlainObject(value) && _.isEmpty(value)) return Promise.resolve();
    return invoke(
      {ref: this, method: 'update', args: [value]}, options,
      (opts: any) => this.$ref.ref.update(value)
    );
  }

  /**
   * Removes this reference from the Firebase.
   * @param {Object} [options] Optional operation settings.
   * @param {number} [options.timeout] Operation timeout in milliseconds. Disabled by default.
   * @param {boolean} [options.debugPermissionDenied=true] Set to false to skip diagnostics enabled
   *     by enablePermissionDebugging().
   * @return {Promise} A promise that is resolved when the value has been removed, or rejected with
   *     an error.
   */
  remove(options?: OperationOptions): Promise<any> {
    return invoke(
      {ref: this, method: 'remove', args: []}, options,
      (opts: any) => this.$ref.ref.remove()
    );
  }

  /**
   * Returns a handle for scheduling writes when Firebase detects a disconnect. Operations target
   * the underlying reference, ignoring any query filters, and resolve when Firebase acknowledges
   * the request. Register again after reconnecting to schedule another disconnect write.
   */
  onDisconnect(): OnDisconnect<WriteRoot> {
    let handle: ReturnType<Reference['onDisconnect']> | undefined;
    // Acquire the SDK or Firecrypt handle inside invoke so synchronous failures reject the promise.
    const getHandle = () => handle ??= this.$ref.ref.onDisconnect();
    return {
      set: (value: unknown, options?: OnDisconnectOptions) => invoke(
        {ref: this, method: 'onDisconnect.set', args: [value]}, options,
        () => getHandle().set(value)
      ),
      update: (value, options) => invoke(
        {ref: this, method: 'onDisconnect.update', args: [value]}, options,
        () => getHandle().update(value)
      ),
      remove: options => invoke(
        {ref: this, method: 'onDisconnect.remove', args: []}, options, () => getHandle().remove()
      ),
      cancel: options => invoke(
        {ref: this, method: 'onDisconnect.cancel', args: []}, options, () => getHandle().cancel()
      )
    };
  }

  /**
   * Pushes a value as a new child of this reference, with a new unique key.  Note that if you just
   * want to generate a new unique key you can call newKey() directly.
   * @param value The value to push.
   * @param {Object} [options] Optional operation settings.
   * @param {number} [options.timeout] Operation timeout in milliseconds. Disabled by default.
   * @param {boolean} [options.debugPermissionDenied=true] Set to false to skip diagnostics enabled
   *     by enablePermissionDebugging().
   * @return A promise that is resolved to a new NodeFire object that refers to the newly
   *     pushed value (with the same scope as this object), or rejected with an error.
   */
  push(
    value: PushValue<WriteRoot> | null, options?: OperationOptions
  ): Promise<NoInfer<PushedNodeFire<this, Root, WriteSpecialRules, WriteRoot>>> {
    if (_.isNil(value)) {
      return Promise.resolve(
        new NodeFire(this.$ref.ref.push(), this.$scope) as unknown as PushedNodeFire<
          this, Root, WriteSpecialRules, WriteRoot
        >
      );
    }
    return invoke({ref: this, method: 'push', args: [value]}, options, (opts: any) => {
      const ref = this.$ref.ref.push(value);
      return ref.then(() => new NodeFire(ref, this.$scope) as unknown as PushedNodeFire<
        this, Root, WriteSpecialRules, WriteRoot
      >);
    });
  }

  /**
   * Runs a transaction at this reference.  The transaction is not applied locally first, since
   * this would be incompatible with a promise's complete-once semantics.
   *
   * Firebase may call the update function repeatedly with unchanged input while recomputing
   * queued transactions. Callback invocations are not limited; Firebase controls its own server
   * retry limit. Use timeout to bound the whole operation, including automatic restarts.
   *
   * @param  updateFunction A function that takes the current value at this
   *     reference and returns the new value to replace it with.  Return undefined to abort the
   *     transaction, and null to remove the reference.  Be prepared for this function to be called
   *     multiple times in case of contention.
   * @param {Object} [options] Optional transaction settings.
   * @param {number} [options.timeout] Transaction timeout in milliseconds, including prefetch.
   *     Disabled by default.
   * @param {boolean} [options.debugPermissionDenied=true] Set to false to skip diagnostics
   *     enabled by enablePermissionDebugging(), including for prefetch failures.
   * @param {number} [options.detectStuck] Deprecated and ignored.
   * @param {boolean} [options.prefetchValue=true] Fetch and keep pinned the value referenced
   *     by the transaction while the transaction is in progress.
   * @return {Promise} A promise that is resolved with the (normalized) committed value if the
   *     transaction committed or with undefined if it aborted, or rejected with an error.
   */
  transaction<T extends WriteRoot | null | undefined>(
    updateFunction: (value: ReadValue<Root> | null) => T,
    options?: OperationOptions & {
      /** @deprecated Ignored; repeated callback inputs do not indicate transaction failure. */
      detectStuck?: number,
      prefetchValue?: boolean
    }
  ): TransactionPromise<ReadValue<Root> | null | undefined> {
    if (options?.prefetchValue !== false) assertCacheMutable();
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;  // easier than using => functions or binding explicitly
    options = options ?? {};
    let tries = 0, result: any;
    const startTime = performance.now();
    let transactionStartTime: number | undefined;
    const callback: NonNullable<TransactionMetadata['callback']> = {count: 0, duration: 0};
    const metadata: TransactionMetadata = {callback};

    type OperationResult = ReadValue<Root> | null | undefined;
    const op: OperationDescriptor = {ref: this, method: 'transaction', args: [updateFunction]};

    const promise = runOperationInterceptors('before', op, options).then(() => {
      const prefetch = options!.prefetchValue ?? true;
      function fillMetadata(outcome: NonNullable<TransactionMetadata['outcome']>) {
        if (metadata.outcome) return;
        const endTime = performance.now();
        metadata.outcome = outcome;
        metadata.tries = tries;
        if (prefetch) {
          metadata.prefetchDuration = (transactionStartTime ?? endTime) - startTime;
        }
        if (transactionStartTime !== undefined) metadata.duration = endTime - transactionStartTime;
      }

      const operationPromise = new Promise<OperationResult>((resolve, reject) => {
        const wrappedRejectNoResult = wrapReject(
          self, 'transaction', [], reject, options!.debugPermissionDenied);
        let wrappedReject = wrappedRejectNoResult;
        let aborted = false, settled = false;

        function wrappedUpdateFunction(value: Root | null) {
          try {
            wrappedReject = wrappedRejectNoResult;
            if (aborted) return;  // transaction otherwise aborted and promise settled, just stop
            tries++;
            const normalizedValue = getNormalRawValue(value);
            // Don't modify errors originating from the update function itself,
            // they are not Firebase errors.
            wrappedReject = reject;
            const cpuStart = process.threadCpuUsage?.();
            const callbackStart = performance.now();
            callback.count++;
            try {
              result = updateFunction(normalizedValue);
            } finally {
              callback.duration += performance.now() - callbackStart;
              if (cpuStart) {
                const {user, system} = process.threadCpuUsage(cpuStart);
                callback.cpuDuration = (callback.cpuDuration ?? 0) + (user + system) / 1000;
              }
            }
            wrappedReject = wrapReject(
              self, 'transaction', [result], reject, options!.debugPermissionDenied);
            return result;
          } catch (e) {
            // Firebase propagates exceptions thrown by the update function to the top level.  So
            // catch them here instead, reject the promise, and abort the transaction by returning
            // undefined.  The callback will then try to resolve the promise (seeing an uncommitted
            // transaction with no error) but it'll be a no-op.
            fillMetadata('error');
            wrappedReject(e);
          }
        }

        let onceTxn, timeout: Timeout;
        function txn() {
          if (aborted) return;
          transactionStartTime ??= performance.now();
          try {
            self.$ref.ref.transaction(wrappedUpdateFunction, (error, committed, snap) => {
              if (error && (error.message === 'set' || error.message === 'disconnect')) {
                txn();
                return;
              }
              settled = true;
              if (timeout) timeout.clear();
              if (onceTxn) self.$ref.off('value', onceTxn);
              fillMetadata(error ? 'error' : (committed ? 'commit' : 'skip'));
              if (NodeFire.LOG_TRANSACTIONS) {
                console.log(JSON.stringify({txn: {
                  tries, path: self.toString().replace(/https:\/\/[^/]*/, ''),
                  outcome: metadata.outcome, value: result
                }}));
              }
              if (error) {
                wrappedReject(error);
              } else if (committed) {
                resolve(getNormalValue<Root>(snap!));
              } else {
                resolve(undefined);
              }
            }, false).catch(noopCallback);
          } catch (e) {
            wrappedReject(e);
          }
        }
        if (options?.timeout) {
          timeout = setTimeout(() => {
            if (settled) return;
            aborted = true;
            if (onceTxn) self.$ref.off('value', onceTxn);
            fillMetadata('error');
            wrappedReject(_.assign(new Error('timeout'), {options, op}));
          }, options.timeout);
        }
        if (prefetch) {
          // Prefetch the data and keep it "live" during the transaction, to avoid running the
          // (potentially expensive) transaction code 2 or 3 times while waiting for authoritative
          // data from the server.  Also pull it into the cache to speed future transactions at
          // this ref.
          const entry = self._pin(true);
          onceTxn = _.once((snap: DataSnapshot) => {
            if (entry?.active && entry.revision && !entry.fresh) {
              measureCacheEntry(entry, snap, entry.revision);
            }
            txn();
          });
          self.$ref.on('value', onceTxn, error => {
            fillMetadata('error');
            wrappedRejectNoResult(error);
          });
        } else {
          txn();
        }
      });
      return operationPromise.then(
        async value => {
          await interceptCompletedOperation(
            op, options!, transactionStartTime, undefined, undefined, metadata);
          return value;
        },
        async error => {
          try {
            await interceptCompletedOperation(
              op, options!, transactionStartTime, error, undefined, metadata);
          } catch (interceptorError) {
            attachInterceptorError(error, interceptorError);
          }
          throw error;
        }
      );
    }).finally(() => {
      metadata.totalDuration = performance.now() - startTime;
    });
    return _.assign(promise, {transaction: metadata});
  }

  /**
   * Registers a listener for an event on this reference.  Works the same as the Firebase method
   * except that the snapshot passed into the callback will be wrapped such that:
   *   1) The val() method will return a normalized method (like NodeFire.get() does).
   *   2) The ref() method will return a NodeFire reference, with the same scope as the reference
   *      on which on() was called.
   *   3) The child() method takes an optional extra scope parameter, just like NodeFire.child().
   * @param callback
   * @param cancelCallback
   * @param context
   * @param {Object} [options] Optional listener settings, passed after context.
   * @param {boolean} [options.debugPermissionDenied=true] Set to false to skip diagnostics
   *     enabled by enablePermissionDebugging() when the listener is cancelled.
   */
  on(
    eventType: EventType,
    callback: (a: Snapshot<Root>, b?: string) => any,
    cancelCallback?: ((a: Error) => any), context?: object,
    options: Pick<OperationOptions, 'debugPermissionDenied'> = {}
  ): (a: Snapshot<Root>, b?: string) => any {
    cancelCallback = wrapReject(this, 'on', [], cancelCallback, options.debugPermissionDenied);
    this.$ref.on(
      eventType, captureCallback(this, eventType, callback), cancelCallback, context);
    return callback;
  }

  /**
   * Unregisters a listener.  Works the same as the Firebase method.
   */
  off(
    eventType?: EventType,
    callback?: (a: Snapshot<Root>, b?: string) => any,
    context?: object
  ): void {
    this.$ref.off(eventType, callback && popCallback(this, eventType, callback), context);
  }

  /**
   * Generates a unique string that can be used as a key in Firebase.
   * @return {string} A unique string that satisfies Firebase's key syntax constraints.
   */
  newKey(): string {
    return this.$ref.ref.push().key!;
  }

  /**
   * Returns the current timestamp after adjusting for the Firebase-computed server time offset.
   * @return {number} The current time in integer milliseconds since the epoch.
   */
  get now(): number {
    return new Date().getTime() + serverTimeOffsets[this.database.app.name];
  }

  /**
   * Fetches the keys of the current reference's children without also fetching all the contents,
   * using the Firebase REST API.
   *
   * @param {Object} options Fetch settings; all properties are optional.
   * @param {number} [options.maxTries=1] Maximum number of fetch attempts for transient errors.
   * @param {number} [options.retryInterval=1000] Delay between retries in milliseconds.
   * @param {number} [options.timeout] Maximum milliseconds for all fetch attempts and retry
   *     delays. Disabled by default.
   * @return {Promise<string[]>} A promise that resolves to an array of key strings.
   */
  childrenKeys(
    options: {maxTries?: number, retryInterval?: number, timeout?: number}
  ): Promise<string[]> {
    return this.$ref.ref.childrenKeys ?
      this.$ref.ref.childrenKeys(options) :
      firebaseChildrenKeys(this.$ref, options);
  }

  /**
   * Turns Firebase low-level connection logging on or off.
   * @param {boolean} enable Whether to enable or disable logging.
   */
  static enableFirebaseLogging(enable: boolean): void {
    enableLogging(enable);
  }

  /**
   * Turns debugging of permission denied errors on and off for the database this ref is attached
   * to.  When turned on, permission denied errors will have an additional permissionTrace property
   * with a human-readable description of which security rules failed.  There's no performance
   * penalty to turning this on until a permission actually gets denied.
   * @param {string} legacySecret A legacy database secret, needed to access the old API that allows
   *     simulating request with debug feedback.  Pass a falsy value to turn off debugging.
   */
  enablePermissionDebugging(legacySecret: string | null): void {
    const databaseKey = getCacheKeyPrefix(this);
    if (legacySecret) {
      if (!simulators[databaseKey]) {
        const authOverride = (this.database.app.options as any).databaseAuthVariableOverride;
        if (!authOverride || !(authOverride as any).uid) {
          throw new Error(
            'You must initialize your database with a databaseAuthVariableOverride that includes ' +
            'a uid');
        }
        simulators[databaseKey] = new Simulator(this.database, legacySecret);
      }
    } else {
      delete simulators[databaseKey];
    }
  }

  /**
   * Adds an intercepting callback before or after all NodeFire database operations.  A before
   * callback can modify the operation's options or block it while performing other work.  An after
   * callback receives the same operation descriptor decorated with completion details.
   * @param callback
   *     The callback to invoke.  It will be passed two arguments: an operation descriptor and an
   *     options object.  The descriptor is read-only but before callbacks can modify the options.
   *     The callback can return any value (which will be ignored) or a promise, to block the
   *     operation from advancing past this trigger (but not other interceptors) until it settles.
   *     If an after callback fails after a successful operation, its error is propagated to the
   *     caller.  If the operation also failed, its original error is preserved and the callback
   *     error is attached to it.
   * @param trigger Whether to invoke the callback before or after operations.  Defaults to before.
   */
  static interceptOperations(
    callback: InterceptOperationsCallback,
    trigger: OperationInterceptorTrigger = 'before'
  ): void {
    const interceptors = operationInterceptors[trigger];
    if (!interceptors) {
      throw new Error('Operation interceptor trigger must be \'before\' or \'after\'');
    }
    interceptors.push(callback);
  }

  /**
   * Install a cache manager, or pass no manager to detach it. Registration starts with
   * subsequent activity. Returning undefined from capacity selection leaves eviction to the LRU.
   */
  static setCacheManager(manager?: CacheManager): void {
    assertCacheMutable();
    if (!manager) {
      cacheManager = undefined;
      return;
    }
    const registration: CacheManager = {
      onAccess: guard(manager.onAccess), onReadThrough: guard(manager.onReadThrough),
      onAdmit: guard(manager.onAdmit), selectCapacityVictim: guard(manager.selectCapacityVictim),
      onDispose: guard(manager.onDispose)
    };
    function guard<Args extends unknown[], Result>(method?: (...args: Args) => Result) {
      if (!method) return;
      return (...args: Args) => {
        cacheManagerCallbackDepth++;
        try {
          const result = method.apply(manager, args);
          const thenable = result as PromiseLike<unknown> | undefined;
          if (_.isFunction(thenable?.then)) {
            void Promise.resolve(thenable).catch(detach);
            return;
          }
          return result;
        } catch {
          detach();
        } finally {
          cacheManagerCallbackDepth--;
        }
      };
    }
    function detach() {
      if (cacheManager === registration) cacheManager = undefined;
    }
    cacheManager = registration;
  }

  /** Evict this residency if it is still current. Call outside cache manager callbacks. */
  static evictCachePin(pin: CachePin): boolean {
    assertCacheMutable();
    return removeCachePin(pin, false);
  }

  /**
   * Sets the maximum number of values to keep pinned and updated in the cache.  The cache is not
   * used unless you set a non-zero maximum.  Setting a new size clears the cache.
   * @param {number} max The maximum number of values to keep pinned in the cache.
   */
  static setCacheSize(max: number): void {
    assertCacheMutable();
    if (cache) cache.clear();
    if (max) {
      cache = new LRUCache({
        max,
        dispose(entry) {
          entry.active = false;
          entry.ref.off('value', entry.onValue);
        },
        disposeAfter(entry, key, reason) {
          // Report the removal once the LRU has updated its residents.
          cacheManager?.onDispose?.(
            getCachePin(entry, key), entry.capacityEviction ? 'evict' : reason);
        }
      });
    } else {
      cache = null;
    }
  }

  /**
   * Gets the current number of values pinned in the cache.
   * @return {number} The current size of the cache.
   * @deprecated Use `getCacheStats().count` instead.
   */
  static getCacheCount(): number {
    return cache?.size ?? 0;
  }

  /**
   * Gets the current cache statistics.
   * @return The current cache size and maximum, as well as its hit and miss counts and hit rate.
   */
  static getCacheStats(): CacheStats {
    let estimatedSize = 0, freshBytes = 0, pendingSizeCount = 0;
    // lodash does not enumerate the LRU's cache entries.
    // eslint-disable-next-line lodash/prefer-lodash-method
    cache?.forEach((entry, key) => {
      if (entry.estimatedBytes === undefined) {
        pendingSizeCount++;
        return;
      }
      // Use a measured ancestor's estimate for the entire subtree. A pending ancestor
      // has no estimate of its own yet, so any measured descendants still contribute.
      const rootKeyLength = key.lastIndexOf('\0') + 2;
      while (key.length > rootKeyLength) {
        key = key.slice(0, Math.max(rootKeyLength, key.lastIndexOf('/')));
        if (cache!.peek(key)?.estimatedBytes !== undefined) return;
      }
      estimatedSize += entry.estimatedBytes;
      if (entry.fresh) freshBytes += entry.estimatedBytes;
    });
    return {
      count: cache?.size ?? 0,
      maxSize: cache?.max ?? 0,
      hits: cacheHits,
      misses: cacheMisses,
      hitRate: NodeFire.getCacheHitRate(),
      estimatedSize,
      freshSizeFraction: estimatedSize ? freshBytes / estimatedSize : null,
      pendingSizeCount
    };
  }

  /**
   * Gets the current cache hit rate.
   * @return {number} The cache's current hit rate.
   * @deprecated Use `getCacheStats().hitRate` instead.
   */
  static getCacheHitRate(): number {
    return (cacheHits || cacheMisses) ? cacheHits / (cacheHits + cacheMisses) : 0;
  }

  /**
   * Resets the cache's hit and miss counters back to zero.
   */
  static resetCacheStats(): void {
    assertCacheMutable();
    cacheHits = cacheMisses = 0;
  }

  /**
   * Resets the cache's hit rate counters back to zero.
   * @deprecated Use `resetCacheStats()` instead.
   */
  static resetCacheHitRate(): void {
    NodeFire.resetCacheStats();
  }

  /**
   * Escapes a string to make it an acceptable Firebase key.
   * @param {string} key The proposed key to escape.
   * @return {string} The escaped key.
   */
  static escape(key: string): string {
    // eslint-disable-next-line no-control-regex
    return key.toString().replace(/[\x00-\x1f\\.$#[\]\x7f/]/g, char => {
      return '\\' + _.padStart(char.charCodeAt(0).toString(16), 2, '0');
    });
  }

  /**
   * Unescapes a previously escaped (or interpolated) key.
   * @param {string} key The key to unescape.
   * @return {string} The original unescaped key.
   */
  static unescape(key: string): string {
    return key.toString().replace(/\\[0-9a-f]{2}/gi, code => {
      return String.fromCharCode(parseInt(code.slice(1), 16));
    });
  }

  orderByChild(
    path: string
  ): NoInfer<SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>> {
    return new NodeFire(this.$ref.orderByChild(path), this.$scope) as SameNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }

  equalTo(
    value: PrimitiveValue
  ): NoInfer<SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>> {
    return new NodeFire(this.$ref.equalTo(value), this.$scope) as SameNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }

  limitToFirst(
    limit: number
  ): NoInfer<SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>> {
    return new NodeFire(this.$ref.limitToFirst(limit), this.$scope) as SameNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }

  limitToLast(
    limit: number
  ): NoInfer<SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>> {
    return new NodeFire(this.$ref.limitToLast(limit), this.$scope) as SameNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }

  startAt(
    value: PrimitiveValue, key?: string
  ): NoInfer<SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>> {
    return new NodeFire(this.$ref.startAt(value, key), this.$scope) as SameNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }

  endAt(
    value: PrimitiveValue, key?: string
  ): NoInfer<SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>> {
    return new NodeFire(this.$ref.endAt(value, key), this.$scope) as SameNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }

  orderByKey(): NoInfer<SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>> {
    return new NodeFire(this.$ref.orderByKey(), this.$scope) as SameNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }

  orderByValue(): NoInfer<SameNodeFire<this, Root, WriteSpecialRules, WriteRoot>> {
    return new NodeFire(this.$ref.orderByValue(), this.$scope) as SameNodeFire<
      this, Root, WriteSpecialRules, WriteRoot
    >;
  }
}


/**
  A wrapper around a Firebase DataSnapshot.  Works just like a Firebase snapshot, except that
  ref returns a NodeFire instance, val() normalizes the value, and child() takes an optional
  refining scope.
 */
export class Snapshot<Root> {
  $snap: DataSnapshot;
  $nodeFire: AnyNodeFire;
  constructor(snap: DataSnapshot, nodeFire: AnyNodeFire) {
    this.$snap = snap;
    this.$nodeFire = nodeFire;
  }

  get key(): string | null {
    return this.$snap.key;
  }

  get ref(): AnyNodeFire {
    return new NodeFire(this.$snap.ref, this.$nodeFire.$scope);
  }

  val(): ReadValue<Root> | null {
    return getNormalValue<Root>(this.$snap);
  }

  child<P extends string>(
    path: P & ReadPathInput<Root, P>, scope: Scope
  ): Snapshot<ReadResultFor<Root, P>> {
    const childNodeFire = this.$nodeFire.scope(scope);
    return new Snapshot(this.$snap.child(childNodeFire.interpolate(path as string)), childNodeFire);
  }

  forEach(callback: (snapshot: Snapshot<any>) => any): any {
    // eslint-disable-next-line lodash/prefer-lodash-method
    this.$snap.forEach(child => {
      return callback(new Snapshot(child, this.$nodeFire));
    });
  }
}

/* Snapshot methods that work the same. */
delegateSnapshot('toJSON');
delegateSnapshot('exists');
delegateSnapshot('hasChild');
delegateSnapshot('hasChildren');
delegateSnapshot('numChildren');


// Placeholder allowing this type to be named before fully defining it.
type NodeFireCallback = any;

interface NodeFireCallbacks {
  [key: string]: NodeFireCallback;
}

// We get a little tricky (using & to merge types) to allow attaching a property to a function.
type CapturableCallback<T> =
  ((a: Snapshot<T>, b?: string) => any) &
  {$nodeFireCallbacks?: NodeFireCallbacks};

// We need to wrap the user's callback so that we can wrap each snapshot, but must keep track of the
// wrapper function in case the user calls off().  We don't reuse wrappers so that the number of
// wrappers is equal to the number of on()s for that callback, and we can safely pop one with each
// call to off().
function captureCallback<T>(
  nodeFire: AnyNodeFire,
  eventType: EventType,
  callback: CapturableCallback<T>,
): (a: DataSnapshot, b?: string) => any {
  const key = eventType + '::' + nodeFire.toString();
  callback.$nodeFireCallbacks = callback.$nodeFireCallbacks || {};
  callback.$nodeFireCallbacks[key] = callback.$nodeFireCallbacks[key] || [];
  const nodeFireCallback = function(snap, previousChildKey) {
    // eslint-disable-next-line no-invalid-this
    runGenerator(callback.call(this, new Snapshot(snap, nodeFire), previousChildKey));
  };
  callback.$nodeFireCallbacks[key].push(nodeFireCallback);
  return nodeFireCallback;
}

function popCallback<T>(
  nodeFire: AnyNodeFire, eventType: EventType | undefined,
  callback: CapturableCallback<T>
): NodeFireCallback {
  const key = eventType + '::' + nodeFire.toString();
  return callback.$nodeFireCallbacks![key].pop();
}

function runGenerator(o) {
  let promise;
  if (o instanceof Promise) {
    promise = o;
  } else if (
    o && _.isFunction(o.next) && _.isFunction(o.throw) && (Promise as any).co
  ) {
    promise = (Promise as any).co(o);
  }
  if (promise) promise.catch(error => {throw error;});
}


function delegateSnapshot(method) {
  Snapshot.prototype[method] = function(...args) {
    return this.$snap[method](...args);
  };
}

function wrapReject(
  nodefire: AnyNodeFire, method, args: any[], reject, debugPermissionDenied = true
) {
  if (!reject) return reject;
  return function(error) {
    handleError(error, {ref: nodefire, method, args}, reject, debugPermissionDenied);
  };
}

function noopCallback() {/* empty */}

function assertCacheMutable(): void {
  if (cacheManagerCallbackDepth) {
    throw new Error('Cannot modify the cache from a cache manager callback');
  }
}

// A retained pin contains only its scoped key. It cannot keep a listener or snapshot alive.
function getCachePin(entry: CacheEntry, key: string): CachePin {
  return entry.pin ??= Object.freeze({key});
}

function removeCachePin(pin: CachePin, forCapacity: boolean): boolean {
  if (!cache) return false;
  const entry = cache.peek(pin.key);
  if (!entry || entry.pin !== pin) return false;
  entry.capacityEviction = forCapacity;
  return cache.delete(pin.key);
}

function *oldestCachePins(entries: LRUCache<string, CacheEntry>): Generator<CachePin, void> {
  for (const key of entries.rkeys()) yield getCachePin(entries.peek(key)!, key);
}

function getCacheKeyPrefix(ref: AnyNodeFire): string {
  return ref.database.app.name + '\0' + ref.$ref.ref.root.toString() + '\0';
}

function trackTimeOffset(ref, recover = false) {
  const appName = ref.database.app.name;
  if (!recover) {
    if (appName in serverTimeOffsets) return;
    serverTimeOffsets[appName] = 0;
  }
  ref.root.child('.info/serverTimeOffset').on('value', snap => {
    serverTimeOffsets[appName] = snap.val();
  }, _.bind(trackTimeOffset, ref, true));
}

function trackDisconnect(ref, recover = false) {
  const databaseKey = getCacheKeyPrefix(ref);
  if (!recover && serverDisconnects[databaseKey]) return;
  serverDisconnects[databaseKey] = true;
  ref.root.child('.info/connected').on('value', snap => {
    if (!snap.val()) trimCache(ref);
  }, _.bind(trackDisconnect, ref, true));
}

function trimCache(ref) {
  if (!cache) return;
  const prefix = getCacheKeyPrefix(ref);
  // eslint-disable-next-line lodash/prefer-lodash-method
  cache.forEach((value, key) => {
    if (_.startsWith(key, prefix)) cache!.delete(key);
  });
}

function createCacheEntry(ref: Reference | Query, deferFirstMeasurement: boolean): CacheEntry {
  const entry: CacheEntry = {
    ref, active: true, revision: 0, estimatedBytes: undefined, fresh: false,
    onValue(snap) {
      if (!entry.active) return;
      entry.fresh = false;
      const revision = ++entry.revision;
      if (entry.estimatedBytes !== undefined) return;
      const measure = () => {
        if (!entry.active || entry.estimatedBytes !== undefined) return;
        measureCacheEntry(entry, snap, revision);
      };
      if (deferFirstMeasurement) {
        // Give a read or transaction prefetch for the same value a chance to record its size.
        setImmediate(measure);
      } else {
        measure();
      }
    }
  };
  return entry;
}

function measureCacheEntry(entry: CacheEntry, snap: MeasurableSnapshot, revision: number): void {
  try {
    const size = snap.rawSize?.();
    entry.estimatedBytes = size ? estimateViewBytes(size) : estimatePlainViewBytes(snap.val());
    entry.fresh = entry.revision === revision;
  } catch {
    // Older FireCrypt snapshots may need a key even to estimate size. Keep the last estimate.
  }
}

function estimateViewBytes(size: RawValueSize): number {
  // Calibrated against Firebase's LLRB nodes, children maps, scalar nodes and retained strings.
  return 64 * size.entries + 96 * size.containers + 48 * size.scalars +
    14.3 * size.numbers + 0.65 * size.stringBytes;
}

function estimatePlainViewBytes(value: unknown): number {
  if (value === null) return 0;
  switch (typeof value) {
    case 'object': {
      let childrenBytes = 0;
      // Skip holes in Firebase's sparse arrays.
      // eslint-disable-next-line lodash/prefer-lodash-method
      for (const key of Object.keys(value)) {
        const bytes = estimatePlainViewBytes(value[key]);
        if (bytes) childrenBytes += 64 + bytes;
      }
      return childrenBytes ? 96 + childrenBytes : 0;
    }
    case 'string': return 48 + 0.65 * Math.ceil((16 + value.length) / 8) * 8;
    case 'number': return 48 + 14.3;
    case 'boolean': return 48;
    default: return 0;
  }
}

function getNormalValue<T>(snap: DataSnapshot): ReadValue<T> | null {
  return getNormalRawValue<T>(snap.val());
}

function getNormalRawValue<T>(value: T): ReadValue<T> {
  if (_.isArray(value)) {
    const normalValue = {};
    _.forEach(value, (item, key) => {
      if (!_.isNil(item)) {
        normalValue[key] = getNormalRawValue(item);
      }
    });
    value = normalValue as T;
  } else if (_.isObject(value)) {
    _.forEach(value, (item, key) => {
      value[key] = getNormalRawValue(item);
    });
  }
  return value as ReadValue<T>;
}

function invoke(op, options: OperationOptions = {}, fn) {
  options = options ?? {};
  return runOperationInterceptors('before', op, options).then(() => {
    const startTime = performance.now();
    const promises: Promise<void>[] = [];
    let timeout: Timeout | undefined, settled = false;
    if (options.timeout) {
      promises.push(new Promise((resolve, reject) => {
        timeout = setTimeout(() => {
          if (!settled) reject(_.assign(new Error('timeout'), {options, op}));
        }, options.timeout!);
      }));
    }
    promises.push(Promise.resolve().then(() => fn(options)).then(result => {
      settled = true;
      if (timeout) timeout.clear();
      return result;
    }));
    let endTime = startTime;
    const promise = Promise.race(promises).then(
      value => {
        endTime = performance.now();
        return value;
      },
      e => {
        endTime = performance.now();
        settled = true;
        if (timeout) timeout.clear();
        if (e.message === 'timeout') e.timeout = options.timeout;
        return handleError(e, op, Promise.reject.bind(Promise), options.debugPermissionDenied);
      }
    );
    return promise.then(
      async value => {
        await interceptCompletedOperation(op, options, startTime, undefined, endTime);
        return value;
      },
      async error => {
        try {
          await interceptCompletedOperation(op, options, startTime, error, endTime);
        } catch (interceptorError) {
          attachInterceptorError(error, interceptorError);
        }
        throw error;
      }
    );
  });
}

async function interceptCompletedOperation(
  op: OperationDescriptor,
  options: any,
  startTime?: number,
  error?: Error,
  endTime = performance.now(),
  transaction?: TransactionMetadata
) {
  const timing = startTime === undefined ? {} : {
    startTime,
    duration: transaction?.duration ?? endTime - startTime
  };
  _.assign(op, {
    ...timing,
    ...error && {error},
    ...transaction && {transaction}
  });
  await runOperationInterceptors('after', op, options);
}

function runOperationInterceptors(
  trigger: OperationInterceptorTrigger,
  op: OperationDescriptor,
  options: any
): Promise<void> {
  const promises = _.map(
    operationInterceptors[trigger],
    interceptor => Promise.resolve().then(() => interceptor(op, options))
  );
  return Promise.allSettled(promises).then(results => {
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  });
}

function attachInterceptorError(error: NodeFireError, interceptorError: unknown) {
  if (error.cause === undefined) error.cause = interceptorError;
  else error.interceptorError = interceptorError;
}

function handleError(error, op, callback, debugPermissionDenied = true) {
  const args: any[] = _.map(
    op.args, arg => _.isFunction(arg) ? `<function${arg.name ? ' ' + arg.name : ''}>` : arg);
  const auth = ((op.ref as Reference).database.app.options as any).databaseAuthVariableOverride;

  error.firebase = {
    ref: op.ref.toString(), method: op.method, args, auth,
    code: _.toLower(error.code || error.message) || undefined
  };
  Object.defineProperty(error.firebase, '$ref', {value: op.ref});
  if (error.message === 'timeout' && error.timeout) {
    error.firebase.timeout = error.timeout;
    delete error.timeout;
  }
  if (!error.code) error.code = error.message;
  error.message = 'Firebase: ' + error.message;
  const simulator = simulators[getCacheKeyPrefix(op.ref)];
  // Firefight cannot simulate Firebase's connection-scoped onDisconnect requests.
  if (!debugPermissionDenied || !simulator || _.startsWith(op.method, 'onDisconnect.') ||
      !simulator.isPermissionDenied(error)) {
    return callback(error);
  }
  const method = op.method === 'get' ? 'once' : op.method;
  return simulator.auth(auth)[method](op.ref, op.args[0]).then(explanation => {
    error.firebase.permissionTrace = explanation;
    return callback(error);
  });
}


/** Split "a/b/c" -> ["a","b","c"] */
type Split<S extends string> =
  S extends `${infer A}/${infer B}` ? (A extends '' ? Split<B> : [A, ...Split<B>]) :
  S extends '' ? [] :
  [S];

/** Normalize a single segment:
 *  ":foo" -> "$"
 *  "{foo.bar}" -> "$"
 */
type NormSeg<S extends string> =
  S extends `:${string}` ? '$' :
  S extends `{${string}}` ? '$' :
  S;

/** Map normalization across segments */
type NormalizeParts<P extends readonly string[]> =
  P extends [infer H extends string, ...infer R extends string[]] ?
    [NormSeg<H>, ...NormalizeParts<R>] : [];

/** Resolve a (normalized) path against a nested schema */
type Resolve<T, Parts extends readonly string[]> =
  Parts extends [infer H extends string, ...infer R extends string[]] ?
    (H extends keyof NonNullable<T> ? Resolve<NonNullable<T>[H], R> : never) : T;


/** Final: resolve Path from Root */
type DataTypeFrom<Root, Path extends string> = Resolve<Root, NormalizeParts<Split<Path>>>;

/** Branded error type */
declare const PATH_ERROR_BRAND: unique symbol;
type PathError<Message extends string> = {
  readonly [PATH_ERROR_BRAND]: Message;
};

/** Show normalized parts in error messages (as "a/b/$/c") */
type JoinParts<P extends readonly string[]> =
  P extends [] ? '' :
  P extends [infer H extends string] ? H :
  P extends [infer H extends string, ...infer R extends string[]] ? `${H}/${JoinParts<R>}` :
  string;

/** Turn a failed lookup into a branded error */
type BrandedLookup<Root, P extends string> =
  P extends `/${string}` ?
    PathError<`Path must not start with "/": "${P}"`> :
  [DataTypeFrom<Root, P>] extends [never] ?
    PathError<`Unknown path: "${P}" (normalized: "${JoinParts<NormalizeParts<Split<P>>>}")`> :
    DataTypeFrom<Root, P>;

/** Restrict literal path arguments while leaving widened strings alone */
type PathInput<Root, P extends string> =
  string extends P ? P :
  P extends any ? (
    P extends `/${string}` ?
      PathError<`Path must not start with "/": "${P}"`> :
    [DataTypeFrom<Root, P>] extends [never] ?
      PathError<`Unknown path: "${P}" (normalized: "${JoinParts<NormalizeParts<Split<P>>>}")`> :
      P
  ) :
  never;

type ReadRootWithInfo<Root> =
  Root extends object ?
    Omit<Root, '.info'> & {'.info'?: Info} :
    Root;

type ReadResultFor<Root, P extends string> = ResultFor<ReadRootWithInfo<Root>, P>;
type ReadPathInput<Root, P extends string> = PathInput<ReadRootWithInfo<Root>, P>;

type ResultFor<Root, P extends string> =
  string extends P ?
    // If P is a widened string (i.e., just `string`), allow and return unknown
    unknown :
    // If P is a literal (or union of literals), be strict and use branded error on failure
    BrandedLookup<Root, P>;

interface UnknownParent {
  readonly unknownParent: true;
}
type NodeFireParents =
  null |
  UnknownParent |
  readonly [readRoot: unknown, writeRoot: unknown, parents: NodeFireParents];

type IsAny<T> = 0 extends (1 & T) ? true : false;
type DefaultParents<Root> = IsAny<Root> extends true ? UnknownParent : null;

declare const NAVIGATION: unique symbol;
interface NodeFireNavigation<
  DatabaseRoot,
  WriteDatabaseRoot,
  Parents extends NodeFireParents
> {
  readonly [NAVIGATION]: readonly [DatabaseRoot, WriteDatabaseRoot, Parents];
}

type NavigatedNodeFire<
  Root,
  WriteSpecialRules extends readonly WriteSpecialRule<any, any, any>[],
  WriteRoot,
  DatabaseRoot,
  WriteDatabaseRoot,
  Parents extends NodeFireParents
> = NodeFire<Root, WriteSpecialRules, WriteRoot> &
  NodeFireNavigation<DatabaseRoot, WriteDatabaseRoot, Parents>;

type NavigationStateFor<This, Root, WriteRoot> =
  This extends NodeFireNavigation<
    infer DatabaseRoot,
    infer WriteDatabaseRoot,
    infer Parents
  > ?
    readonly [DatabaseRoot, WriteDatabaseRoot, Parents] :
    readonly [Root, WriteRoot, DefaultParents<Root>];

type SameNodeFire<
  This,
  Root,
  WriteSpecialRules extends readonly WriteSpecialRule<any, any, any>[],
  WriteRoot
> = This extends NodeFireNavigation<
  infer DatabaseRoot,
  infer WriteDatabaseRoot,
  infer Parents
> ?
  NavigatedNodeFire<
    Root, WriteSpecialRules, WriteRoot,
    DatabaseRoot, WriteDatabaseRoot, Parents
  > :
  NodeFire<Root, WriteSpecialRules, WriteRoot>;

export type SameNodeFireOf<
  This extends NodeFireTypeCarrier
> = SameNodeFire<
  This,
  This[typeof NODE_FIRE_TYPES][0],
  This[typeof NODE_FIRE_TYPES][1],
  This[typeof NODE_FIRE_TYPES][2]
>;

type RootNodeFire<
  This,
  Root,
  WriteSpecialRules extends readonly WriteSpecialRule<any, any, any>[],
  WriteRoot
> = NavigationStateFor<This, Root, WriteRoot> extends readonly [
  infer DatabaseRoot,
  infer WriteDatabaseRoot,
  NodeFireParents
] ?
  NavigatedNodeFire<
    DatabaseRoot, WriteSpecialRules, WriteDatabaseRoot,
    DatabaseRoot, WriteDatabaseRoot, null
  > :
  never;

type ChildParents<
  Root,
  WriteRoot,
  P extends string,
  Parents extends NodeFireParents
> = string extends P ?
  UnknownParent :
  BuildChildParents<Root, WriteRoot, NormalizeParts<Split<P>>, Parents>;

type BuildChildParents<
  Root,
  WriteRoot,
  Parts extends readonly string[],
  Parents extends NodeFireParents
> = Parts extends readonly [
  infer Head extends string,
  ...infer Tail extends string[]
] ?
  BuildChildParents<
    ReadResultFor<Root, Head>, ResultFor<WriteRoot, Head>, Tail,
    readonly [Root, WriteRoot, Parents]
  > :
  Parents;

type ParentNodeFire<
  This,
  Root,
  WriteSpecialRules extends readonly WriteSpecialRule<any, any, any>[],
  WriteRoot
> = NavigationStateFor<This, Root, WriteRoot> extends readonly [
  infer DatabaseRoot,
  infer WriteDatabaseRoot,
  infer Parents extends NodeFireParents
] ?
  ParentNodeFireFromState<
    WriteSpecialRules, DatabaseRoot, WriteDatabaseRoot, Parents
  > :
  never;

type ParentNodeFireFromState<
  WriteSpecialRules extends readonly WriteSpecialRule<any, any, any>[],
  DatabaseRoot,
  WriteDatabaseRoot,
  Parents extends NodeFireParents
> = Parents extends UnknownParent ?
  NavigatedNodeFire<
    unknown, WriteSpecialRules, unknown,
    DatabaseRoot, WriteDatabaseRoot, UnknownParent
  > :
  Parents extends readonly [
    infer ParentRoot,
    infer ParentWriteRoot,
    infer Grandparents extends NodeFireParents
  ] ?
  NavigatedNodeFire<
    ParentRoot, WriteSpecialRules, ParentWriteRoot,
    DatabaseRoot, WriteDatabaseRoot, Grandparents
  > :
  never;

type ChildNodeFire<
  This,
  Root,
  WriteSpecialRules extends readonly WriteSpecialRule<any, any, any>[],
  WriteRoot,
  P extends string
> = NavigationStateFor<This, Root, WriteRoot> extends readonly [
  infer DatabaseRoot,
  infer WriteDatabaseRoot,
  infer Parents extends NodeFireParents
] ?
  NavigatedNodeFire<
    ReadResultFor<Root, P>, WriteSpecialRules, ResultFor<WriteRoot, P>,
    DatabaseRoot, WriteDatabaseRoot, ChildParents<Root, WriteRoot, P, Parents>
  > :
  never;

export type ChildNodeFireOf<
  This extends NodeFireTypeCarrier,
  P extends string
> = ChildNodeFire<
  This,
  This[typeof NODE_FIRE_TYPES][0],
  This[typeof NODE_FIRE_TYPES][1],
  This[typeof NODE_FIRE_TYPES][2],
  P
>;

type PushedNodeFire<
  This,
  Root,
  WriteSpecialRules extends readonly WriteSpecialRule<any, any, any>[],
  WriteRoot
> = NavigationStateFor<This, Root, WriteRoot> extends readonly [
  infer DatabaseRoot,
  infer WriteDatabaseRoot,
  infer Parents extends NodeFireParents
] ?
  NavigatedNodeFire<
    PushValue<Root>, WriteSpecialRules, PushValue<WriteRoot>,
    DatabaseRoot, WriteDatabaseRoot, readonly [Root, WriteRoot, Parents]
  > :
  never;

type WriteSpecialRule<
  KeyPattern extends string = string,
  BaseType = unknown,
  SpecialValue = unknown
> = readonly [keyPattern: KeyPattern, baseType: BaseType, specialValue: SpecialValue];

type RuleSpecialForKey<
  T, Key extends string,
  Rules extends readonly WriteSpecialRule<any, any, any>[]
> =
  Rules extends readonly [
    infer Head extends WriteSpecialRule<any, any, any>,
    ...infer Tail extends readonly WriteSpecialRule<any, any, any>[]
  ] ?
  Head extends WriteSpecialRule<infer Pattern, infer BaseType, infer SpecialValue> ?
  (
    Key extends Pattern ?
    ([Extract<T, BaseType>] extends [never] ? never : SpecialValue) :
    never
  ) | RuleSpecialForKey<T, Key, Tail> :
  RuleSpecialForKey<T, Key, Tail> :
  never;

type NoUndefined<T> = Exclude<T, undefined>;

type WriteShape<
  T,
  Rules extends readonly WriteSpecialRule<any, any, any>[] = []
> =
  NoUndefined<T> extends readonly (infer U)[] ?
  ReadonlyArray<WriteShape<NoUndefined<U>, Rules> | null> :
  T extends object ? {
    [K in keyof T]:
    K extends string ?
    WriteShape<NoUndefined<T[K]> | RuleSpecialForKey<NoUndefined<T[K]>, K, Rules>, Rules> | null :
    WriteShape<NoUndefined<T[K]>, Rules> | null;
  } :
  NoUndefined<T>;

type PushValue<T> = NonNullable<T> extends {[key: string]: infer Child} ? Child : T;
type StrictPartial<T> = {[K in keyof T]?: NoUndefined<T[K]>};
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type UpdateShape<T> = StrictPartial<T> & {[path: string]: {} | null};
