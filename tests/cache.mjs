import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import _ from 'lodash';

import NodeFireModule from '../built/index.js';

const {default: NodeFire} = NodeFireModule;
let appCounter = 0;

class FakeReference {
  constructor(
    path = '/',
    appName = `cache-test-${++appCounter}`,
    databaseName = appName,
    valueListenerAdds = new Map(),
    connectedCallbacks = [],
    databaseRoot = `https://${databaseName}.test`,
    events = {callbacks: new Map(), snapshots: new Map()}
  ) {
    this.path = path;
    this.databaseName = databaseName;
    this.databaseRoot = databaseRoot;
    this.events = events;
    this.valueListenerAdds = valueListenerAdds;
    this.connectedCallbacks = connectedCallbacks;
    this.database = {app: {name: appName, options: {}}};
  }

  get key() {
    return this.path === '/' ? null : this.path.slice(this.path.lastIndexOf('/') + 1);
  }

  get parent() {
    if (this.path === '/') return null;
    const path = this.path.slice(0, this.path.lastIndexOf('/')) || '/';
    return new FakeReference(
      path, this.database.app.name, this.databaseName,
      this.valueListenerAdds, this.connectedCallbacks, this.databaseRoot, this.events
    );
  }

  get ref() {
    return this;
  }

  get root() {
    return new FakeReference(
      '/', this.database.app.name, this.databaseName,
      this.valueListenerAdds, this.connectedCallbacks, this.databaseRoot, this.events
    );
  }

  child(childPath) {
    const path = this.path === '/' ? `/${childPath}` : `${this.path}/${childPath}`;
    return new FakeReference(
      path, this.database.app.name, this.databaseName,
      this.valueListenerAdds, this.connectedCallbacks, this.databaseRoot, this.events
    );
  }

  isEqual(other) {
    return (
      this.database.app.name === other.database.app.name &&
      this.databaseName === other.databaseName &&
      this.databaseRoot === other.databaseRoot &&
      this.path === other.path
    );
  }

  off(event, callback) {
    if (event === 'value') this.events.callbacks.get(this.path)?.delete(callback);
  }

  on(event, callback, cancel) {
    // eslint-disable-next-line lodash/prefer-lodash-method
    if (event === 'value' && !this.path.startsWith('/.info/')) {
      this.valueListenerAdds.set(this.path, (this.valueListenerAdds.get(this.path) || 0) + 1);
      const callbacks = this.events.callbacks.get(this.path) || new Map();
      callbacks.set(callback, cancel);
      this.events.callbacks.set(this.path, callbacks);
      if (this.events.snapshots.has(this.path)) callback(this.events.snapshots.get(this.path));
    }
    if (this.path === '/.info/serverTimeOffset') {
      // eslint-disable-next-line lodash/prefer-constant
      callback({val: () => 0});
    }
    if (this.path === '/.info/connected') {
      this.connectedCallbacks.push(callback);
      // eslint-disable-next-line lodash/prefer-constant
      callback({val: () => true});
    }
  }

  once(event, callback) {
    const snap = this.events.snapshots.get(this.path);
    callback?.(snap);
    this.events.afterOnce?.();
    return Promise.resolve(snap);
  }

  emit(path, snap) {
    this.events.snapshots.set(path, snap);
    for (const callback of this.events.callbacks.get(path)?.keys() ?? []) callback(snap);
  }

  emitConnected(value) {
    for (const callback of this.connectedCallbacks) callback({val: () => value});
  }

  toString() {
    return this.databaseRoot + this.path;
  }

  transaction(update, complete) {
    const result = update(this.events.snapshots.get(this.path).val());
    complete(null, result !== undefined, {val: () => result});
    return Promise.resolve();
  }
}

function snapshot(value) {
  return {val: () => _.cloneDeep(value)};
}

function getSizeStats() {
  const {estimatedSize, freshSizeFraction, pendingSizeCount} = NodeFire.getCacheStats();
  return {estimatedSize, freshSizeFraction, pendingSizeCount};
}

afterEach(() => {
  NodeFire.setCacheManager();
  NodeFire.setCacheSize(0);
  NodeFire.resetCacheStats();
});

test('reports pin hits and evicts the capacity victim chosen by the manager', async () => {
  const raw = new FakeReference();
  const root = new NodeFire(raw);
  const a = root.childRaw('a'), b = root.childRaw('b'), c = root.childRaw('c');
  for (const path of ['/a', '/b']) raw.emit(path, snapshot(1));
  const query = _.create(a.$ref);
  Object.defineProperty(query, 'ref', {value: a.$ref});
  query.isEqual = other => query === other;
  const filtered = new NodeFire(query);

  const events = [];
  NodeFire.setCacheSize(2);
  NodeFire.setCacheManager({
    onAccess(prefix, path, isHit) {events.push({type: 'access', key: prefix + path, isHit});},
    onReadThrough(ref) {events.push({type: 'readThrough', query: ref});},
    onAdmit(pin, path, listener) {events.push({type: 'admit', pin, path, listener});},
    selectCapacityVictim(oldestFirst) {
      const pins = [...oldestFirst];
      events.push({type: 'capacity', pins});
      return pins[1];  // Deliberately choose the newer pin.
    },
    onDispose(pin, reason) {events.push({type: 'dispose', pin, reason});}
  });
  a.cache();
  await b.transaction(() => undefined);
  assert.equal(await a.get(), 1);  // A becomes newest through the ordinary cache hit.
  assert.equal(await a.get({cache: false}), 1);
  filtered.cache();  // Explicit pinning of queries is a no-op.
  assert.equal(await filtered.get(), 1);
  c.cache();
  assert.deepEqual(_.map(events, 'type'), [
    'access', 'admit', 'access', 'admit', 'access', 'readThrough', 'readThrough',
    'access', 'capacity', 'dispose', 'admit'
  ]);
  const [firstUse, first, , second, , uncached, queryRead, , capacity, victim] = events;
  assert.deepEqual(_.map(_.filter(events, {type: 'access'}), 'isHit'), [false, false, true, false]);
  assert.deepEqual(first.pin, {key: firstUse.key});
  assert.equal(second.listener, raw.events.callbacks.get('/b').keys().next().value);
  assert.equal(uncached.query, a.$ref);
  assert.equal(queryRead.query, query);
  assert.equal(capacity.pins[0], second.pin);
  assert.equal(victim.pin, first.pin);
  assert.equal(victim.reason, 'evict');
  assert.equal(raw.events.callbacks.get('/a').size, 0);
  assert.equal(raw.events.callbacks.get('/b').size, 1);
  assert.equal(a.uncache(), false);
  assert.equal(NodeFire.evictCachePin(second.pin), true);
  assert.deepEqual(events.at(-1), {type: 'dispose', pin: second.pin, reason: 'delete'});

  b.cache();
  const replacement = events.at(-1).pin;
  assert.equal(replacement.key, second.pin.key);
  assert.notEqual(replacement, second.pin);
  assert.equal(NodeFire.evictCachePin(second.pin), false);
  assert.equal(raw.events.callbacks.get('/b').size, 1);
  const count = events.length;
  NodeFire.setCacheManager();
  c.cache();
  assert.equal(events.length, count);
});

test('a failing capacity policy leaves eviction and listener removal intact', () => {
  const raw = new FakeReference();
  const root = new NodeFire(raw);
  NodeFire.setCacheSize(1);
  root.childRaw('a').cache();
  const events = [];
  NodeFire.setCacheManager({
    onAccess() {events.push('access');},
    selectCapacityVictim() {events.push('capacity'); throw Error('policy failure');},
    onDispose() {events.push('dispose');}
  });
  root.childRaw('b').cache();
  assert.deepEqual(events, ['access', 'capacity']);
  assert.equal(raw.events.callbacks.get('/a').size, 0);
  assert.equal(raw.events.callbacks.get('/b').size, 1);
  assert.equal(root.childRaw('b').uncache(), true);
  assert.deepEqual(events, ['access', 'capacity']);
});

test('closing a capacity decision releases its iterator and supports deferring to the LRU', () => {
  const root = new NodeFire(new FakeReference());
  NodeFire.setCacheSize(2);
  root.childRaw('a').cache();
  root.childRaw('b').cache();
  let candidates, oldest, victim;
  NodeFire.setCacheManager({
    selectCapacityVictim(oldestFirst) {
      candidates = oldestFirst[Symbol.iterator]();
      oldest = candidates.next().value;
    },
    onDispose(pin, reason) {victim = {pin, reason};}
  });
  root.childRaw('c').cache();
  assert.equal(candidates.next().done, true);
  assert.ok(_.endsWith(oldest.key, '/a'));
  assert.equal(victim.pin, oldest);
  assert.equal(victim.reason, 'evict');
});

test('an exact hit keeps its listener when onAccess tries to evict its pin', async () => {
  const raw = new FakeReference();
  const ref = new NodeFire(raw).childRaw('value');
  raw.emit('/value', snapshot(1));
  const pins = [];
  let hits = 0;
  NodeFire.setCacheSize(1);
  NodeFire.setCacheManager({
    onAdmit(pin) {pins.push(pin);},
    onAccess(prefix, path, isHit) {
      if (!isHit) return;
      assert.throws(() => NodeFire.evictCachePin(pins[0]), /cache manager callback/);
      hits++;
    }
  });
  ref.cache();
  ref.cache();
  assert.equal(await ref.get(), 1);
  assert.equal(hits, 2);
  assert.equal(pins.length, 1);
  assert.equal(raw.valueListenerAdds.get('/value'), 1);
  assert.equal(raw.events.callbacks.get('/value').size, 1);
});

test('capacity selection visits every candidate in order despite attempted mutations', () => {
  const raw = new FakeReference();
  const root = new NodeFire(raw);
  NodeFire.setCacheSize(3);
  for (const path of ['a', 'b', 'c']) root.childRaw(path).cache();
  const seen = [], disposed = [];
  NodeFire.setCacheManager({
    selectCapacityVictim(oldestFirst) {
      let newest;
      for (const pin of oldestFirst) {
        if (!seen.length) {
          assert.throws(() => NodeFire.evictCachePin(pin), /cache manager callback/);
          assert.throws(() => root.childRaw('b').uncache(), /cache manager callback/);
          assert.throws(() => root.childRaw('b').cache(), /cache manager callback/);
        }
        seen.push(pin.key.slice(-2));
        newest = pin;
      }
      return newest;
    },
    onDispose(pin, reason) {disposed.push([pin.key.slice(-2), reason]);}
  });
  root.childRaw('d').cache();
  assert.deepEqual(seen, ['/a', '/b', '/c']);
  assert.deepEqual(disposed, [['/c', 'evict']]);
  const listeners = _.map(['a', 'b', 'c', 'd'], path => raw.events.callbacks.get('/' + path).size);
  assert.deepEqual(listeners, [1, 1, 0, 1]);
});

test('callbacks reject cache changes before scheduling reads or transaction prefetch', async () => {
  const raw = new FakeReference();
  const ref = new NodeFire(raw).childRaw('value');
  raw.emit('/value', snapshot(1));
  NodeFire.setCacheSize(1);
  let count, read, transaction;
  NodeFire.setCacheManager({
    onAdmit() {
      assert.throws(() => NodeFire.setCacheSize(0), /cache manager callback/);
      assert.throws(() => NodeFire.setCacheManager({}), /cache manager callback/);
      assert.throws(() => NodeFire.setCacheManager(), /cache manager callback/);
      assert.throws(() => NodeFire.resetCacheStats(), /cache manager callback/);
      assert.throws(() => ref.get(), /cache manager callback/);
      assert.throws(() => ref.transaction(() => undefined), /cache manager callback/);
      count = NodeFire.getCacheStats().count;
      read = ref.get({cache: false});
      transaction = ref.transaction(value => value, {prefetchValue: false});
    }
  });
  ref.cache();
  assert.equal(count, 1);
  assert.equal(await read, 1);
  assert.equal(await transaction, 1);
  assert.equal(NodeFire.getCacheStats().hits, 0);
  assert.equal(raw.valueListenerAdds.get('/value'), 1);
});

test('resizing or disabling the cache cannot orphan a listener from onDispose', () => {
  for (const size of [2, 0]) {
    const raw = new FakeReference();
    const root = new NodeFire(raw);
    NodeFire.setCacheSize(1);
    root.childRaw('primary').cache();
    let disposals = 0;
    NodeFire.setCacheManager({
      onDispose() {
        disposals++;
        root.childRaw('fallback').cache();  // An uncaught violation detaches this manager.
      }
    });
    NodeFire.setCacheSize(size);
    assert.equal(disposals, 1);
    assert.equal(NodeFire.getCacheStats().maxSize, size);
    assert.equal(NodeFire.getCacheCount(), 0);
    assert.equal(raw.events.callbacks.get('/primary').size, 0);
    assert.equal(raw.valueListenerAdds.has('/fallback'), false);
  }
});

test('a stale capacity decision falls back to the LRU', () => {
  const raw = new FakeReference();
  const root = new NodeFire(raw);
  const pins = new Map(), disposed = [];
  NodeFire.setCacheSize(2);
  NodeFire.setCacheManager({
    onAdmit(pin, path) {pins.set(path, pin);},
    selectCapacityVictim() {return disposed[0]?.[0];},  // Nominate the first removed pin.
    onDispose(pin, reason) {disposed.push([pin, reason]);}
  });
  const a = root.childRaw('a');
  a.cache();
  const stale = pins.get('/a');
  a.uncache();
  root.childRaw('b').cache();
  a.cache();
  root.childRaw('c').cache();
  assert.deepEqual(disposed, [[stale, 'delete'], [pins.get('/b'), 'evict']]);
  assert.equal(raw.events.callbacks.get('/a').size, 1);
  assert.equal(NodeFire.evictCachePin({key: stale.key}), false);
  assert.equal(NodeFire.evictCachePin(pins.get('/a')), true);
  assert.equal(NodeFire.getCacheCount(), 1);
});

test('a fulfilled thenable leaves the cache manager installed', async () => {
  NodeFire.setCacheSize(1);
  const ref = new NodeFire(new FakeReference()).childRaw('value');
  const hits = [];
  NodeFire.setCacheManager({
    onAccess(prefix, path, hit) {
      hits.push(hit);
      return {then(resolve) {resolve();}};
    }
  });
  ref.cache();
  await nextTurn();
  ref.cache();
  assert.deepEqual(hits, [false, true]);
});

test('a late rejection leaves a replacement cache manager installed', async () => {
  NodeFire.setCacheSize(1);
  const ref = new NodeFire(new FakeReference()).childRaw('value');
  const old = Promise.withResolvers();
  NodeFire.setCacheManager({onAccess: () => old.promise});
  ref.cache();
  const events = [];
  NodeFire.setCacheManager({onAccess: () => {events.push('access');}});
  old.reject(Error('late failure'));
  await nextTurn();
  ref.cache();
  assert.deepEqual(events, ['access']);
});

test('counts a cached ancestor as a cache hit', () => {
  NodeFire.setCacheSize(10);
  const root = new NodeFire(new FakeReference());
  const descendant = root.childRaw('parent/child/grandchild');
  const hits = [];
  NodeFire.setCacheManager({onAccess(prefix, path, isHit) {hits.push(isHit);}});

  root.childRaw('parent').cache();
  descendant.cache();
  assert.deepEqual(hits, [false, true]);

  assert.deepEqual(NodeFire.getCacheStats(), {
    count: 2,
    maxSize: 10,
    hits: 1,
    misses: 1,
    hitRate: 0.5,
    estimatedSize: 0,
    freshSizeFraction: null,
    pendingSizeCount: 2
  });

  assert.equal(descendant.uncache(), true);
  NodeFire.resetCacheStats();
  assert.deepEqual(NodeFire.getCacheStats(), {
    count: 1,
    maxSize: 10,
    hits: 0,
    misses: 0,
    hitRate: 0,
    estimatedSize: 0,
    freshSizeFraction: null,
    pendingSizeCount: 1
  });
});

test('counts the cached root as a cache hit for descendants', () => {
  NodeFire.setCacheSize(10);
  const root = new NodeFire(new FakeReference());

  assert.equal(root.path, '/');
  root.cache();
  root.childRaw('child/grandchild').cache();

  assert.deepEqual(NodeFire.getCacheStats(), {
    count: 2,
    maxSize: 10,
    hits: 1,
    misses: 1,
    hitRate: 0.5,
    estimatedSize: 0,
    freshSizeFraction: null,
    pendingSizeCount: 2
  });
});

test('scopes ancestor cache hits to the database instance', () => {
  NodeFire.setCacheSize(10);
  const firstRoot = new NodeFire(new FakeReference('/', 'shared-app', 'first-database'));
  const secondRoot = new NodeFire(new FakeReference('/', 'shared-app', 'second-database'));

  firstRoot.childRaw('parent').cache();
  secondRoot.childRaw('parent/child').cache();

  assert.deepEqual(NodeFire.getCacheStats(), {
    count: 2,
    maxSize: 10,
    hits: 0,
    misses: 2,
    hitRate: 0,
    estimatedSize: 0,
    freshSizeFraction: null,
    pendingSizeCount: 2
  });
});

test('counts unrelated paths as cache misses', () => {
  NodeFire.setCacheSize(10);
  const root = new NodeFire(new FakeReference());

  root.childRaw('one').cache();
  root.childRaw('two').cache();

  assert.deepEqual(NodeFire.getCacheStats(), {
    count: 2,
    maxSize: 10,
    hits: 0,
    misses: 2,
    hitRate: 0,
    estimatedSize: 0,
    freshSizeFraction: null,
    pendingSizeCount: 2
  });
});

test('keeps deprecated cache methods callable without a receiver', () => {
  NodeFire.setCacheSize(10);
  const root = new NodeFire(new FakeReference());
  root.cache();
  root.cache();

  const getCacheCount = NodeFire.getCacheCount;
  const getCacheHitRate = NodeFire.getCacheHitRate;
  const resetCacheHitRate = NodeFire.resetCacheHitRate;

  assert.equal(getCacheCount(), 1);
  assert.equal(getCacheHitRate(), 0.5);
  resetCacheHitRate();
  assert.deepEqual(NodeFire.getCacheStats(), {
    count: 1,
    maxSize: 10,
    hits: 0,
    misses: 0,
    hitRate: 0,
    estimatedSize: 0,
    freshSizeFraction: null,
    pendingSizeCount: 1
  });
});

test('counts raw Firebase data and weights freshness by bytes', async () => {
  NodeFire.setCacheSize(10);
  const reference = new FakeReference();
  const root = new NodeFire(reference);
  const first = root.childRaw('first');
  const second = root.childRaw('second');
  first.cache();
  second.cache();
  assert.deepEqual(getSizeStats(), {
    estimatedSize: 0, freshSizeFraction: null, pendingSizeCount: 2
  });
  reference.emit('/first', snapshot(null));
  assert.deepEqual(getSizeStats(), {
    estimatedSize: 0, freshSizeFraction: null, pendingSizeCount: 1
  });
  reference.emit('/first', snapshot({value: 'ignored until read'}));
  reference.emit('/second', snapshot(false));
  let estimates = getSizeStats();
  assert.equal(estimates.estimatedSize, 48);
  assert.equal(estimates.freshSizeFraction, 1);

  const value = [null, false, 0, ''];
  reference.emit('/first', snapshot(value));
  assert.deepEqual(await first.get(), {1: false, 2: 0, 3: ''});
  const expectedBytes = 96 + 3 * (64 + 48) + 14.3 + 0.65 * 16;
  estimates = getSizeStats();
  assert.ok(Math.abs(estimates.estimatedSize - expectedBytes - 48) < 1e-9);
  assert.equal(estimates.freshSizeFraction, 1);

  reference.emit('/first', {val() {assert.fail('Updates should leave the old size stale');}});
  estimates = getSizeStats();
  assert.ok(Math.abs(estimates.estimatedSize - expectedBytes - 48) < 1e-9);
  assert.ok(Math.abs(estimates.freshSizeFraction - 48 / (expectedBytes + 48)) < 1e-9);
});

test('measures a FireCrypt read once and preserves falsy values', async () => {
  NodeFire.setCacheSize(10);
  const reference = new FakeReference();
  const root = new NodeFire(reference);
  for (const [index, value] of [false, 0, '', null].entries()) {
    const path = `value${index}`;
    let measured = 0;
    const size = {entries: 0, containers: 0, scalars: 1, numbers: 0, stringBytes: 40};
    reference.emit('/' + path, {
      valWithSize() {measured++; return {value, size};},
      val() {return value;},
      rawSize() {assert.fail('The first size should come from get()');}
    });
    assert.equal(await root.childRaw(path).get(), value);
    assert.equal(await root.childRaw(path).get(), value);
    assert.equal(measured, 1);
  }
  await nextTurn();
  assert.equal(getSizeStats().estimatedSize, 4 * (48 + 0.65 * 40));
});

test('default transaction prefetch measures the raw snapshot once', async () => {
  NodeFire.setCacheSize(10);
  const reference = new FakeReference();
  const ref = new NodeFire(reference).childRaw('value');
  let rawMeasures = 0;
  reference.emit('/value', {
    val: _.constant(2),
    rawSize() {
      rawMeasures++;
      return {entries: 0, containers: 0, scalars: 1, numbers: 0, stringBytes: 24};
    }
  });
  assert.equal(await ref.transaction(value => value + 1), 3);
  await nextTurn();
  assert.equal(rawMeasures, 1);
  assert.equal(getSizeStats().estimatedSize, 48 + 0.65 * 24);
});

test('failed size measurements never escape a cache callback', async () => {
  NodeFire.setCacheSize(10);
  const reference = new FakeReference();
  const root = new NodeFire(reference);
  const error = _.assign(new Error('missing decryption key'), {firecrypt: 'NO_KEY'});
  const unreadable = {val() {throw error;}};
  reference.emit('/read', unreadable);
  reference.emit('/pin', unreadable);
  root.childRaw('pin').cache();
  const ref = root.childRaw('read');
  await assert.rejects(ref.get(), failure => failure === error && failure.firecrypt === 'NO_KEY');
  await nextTurn();
  assert.equal(getSizeStats().pendingSizeCount, 2);
  reference.emit('/read', snapshot(false));
  assert.equal(await ref.get(), false);
  assert.equal(getSizeStats().estimatedSize, 48);
  assert.equal(getSizeStats().pendingSizeCount, 1);
  // A standalone pin recovers on a later event without a caller reading it.
  reference.emit('/pin', snapshot(true));
  assert.deepEqual(getSizeStats(), {
    estimatedSize: 96, freshSizeFraction: 1, pendingSizeCount: 0
  });
});

test('a failed size probe does not interrupt transaction prefetch', async () => {
  NodeFire.setCacheSize(10);
  const reference = new FakeReference();
  const ref = new NodeFire(reference).childRaw('value');
  reference.emit('/value', {
    val: _.constant(2),
    rawSize() {throw new Error('measurement unavailable');}
  });
  assert.equal(await ref.transaction(value => value + 1), 3);
  await nextTurn();
  assert.equal(getSizeStats().pendingSizeCount, 1);
});

test('a read racing a listener update cannot make its older estimate fresh', async () => {
  NodeFire.setCacheSize(10);
  const reference = new FakeReference();
  const ref = new NodeFire(reference).childRaw('value');
  reference.emit('/value', snapshot(''));
  reference.events.afterOnce = () => reference.emit('/value', snapshot(false));
  assert.equal(await ref.get(), '');
  await nextTurn();
  assert.deepEqual(getSizeStats(), {
    estimatedSize: 48 + 0.65 * 16, freshSizeFraction: 0, pendingSizeCount: 0
  });
  delete reference.events.afterOnce;
  assert.equal(await ref.get(), false);
  assert.deepEqual(getSizeStats(), {
    estimatedSize: 48, freshSizeFraction: 1, pendingSizeCount: 0
  });
});

test('only measured ancestors in the same database and access scope cover descendants', () => {
  NodeFire.setCacheSize(10);
  const reference = new FakeReference();
  const otherAccess = new FakeReference('/', 'authed-app', reference.databaseName);
  const root = new NodeFire(reference);
  const otherRoot = new NodeFire(otherAccess);
  root.childRaw('parent').cache();
  root.childRaw('parent/value').cache();
  otherRoot.childRaw('parent/value').cache();
  reference.emit('/parent/value', snapshot(false));
  otherAccess.emit('/parent/value', snapshot(false));
  assert.deepEqual(getSizeStats(), {
    estimatedSize: 96, freshSizeFraction: 1, pendingSizeCount: 1
  });
  reference.emit('/parent', snapshot({value: false}));
  const bytes = 96 + 64 + 48 + 48;
  assert.deepEqual(getSizeStats(), {
    estimatedSize: bytes, freshSizeFraction: 1, pendingSizeCount: 0
  });
  reference.emit('/parent', snapshot({value: true}));
  assert.equal(getSizeStats().freshSizeFraction, 48 / bytes);
  root.childRaw('parent').uncache();
  assert.deepEqual(getSizeStats(), {
    estimatedSize: 96, freshSizeFraction: 1, pendingSizeCount: 0
  });
});

test('eviction, reinsertion, and disconnect ignore old value and cancel callbacks', async () => {
  NodeFire.setCacheSize(1);
  const reference = new FakeReference();
  const root = new NodeFire(reference);
  const ref = root.childRaw('value');
  ref.cache();
  const [[oldValue, oldCancel]] = reference.events.callbacks.get('/value');
  const oldSnap = {val() {assert.fail('An evicted listener tried to read the old snapshot');}};
  root.childRaw('evicts').cache();
  ref.cache();
  oldValue(oldSnap);
  oldCancel();
  assert.equal(NodeFire.getCacheCount(), 1);
  const [[currentValue, currentCancel]] = reference.events.callbacks.get('/value');
  reference.emitConnected(false);
  currentValue(oldSnap);
  currentCancel();
  await nextTurn();
  assert.equal(NodeFire.getCacheCount(), 0);
  assert.deepEqual(getSizeStats(), {
    estimatedSize: 0, freshSizeFraction: null, pendingSizeCount: 0
  });
});

test('refreshes direct hits without adding duplicate value listeners', () => {
  NodeFire.setCacheSize(2);
  const reference = new FakeReference();
  const root = new NodeFire(reference);
  const first = root.childRaw('first');
  const second = root.childRaw('second');

  first.cache();
  second.cache();
  first.cache();
  root.childRaw('third').cache();

  assert.equal(reference.valueListenerAdds.get('/first'), 1);
  assert.equal(second.uncache(), false);
  assert.equal(first.uncache(), true);
});

test('does not refresh ancestor recency while checking for indirect hits', () => {
  NodeFire.setCacheSize(2);
  const root = new NodeFire(new FakeReference());
  const ancestor = root.childRaw('parent');
  const other = root.childRaw('other');
  const descendant = root.childRaw('parent/child');

  ancestor.cache();
  other.cache();
  descendant.cache();

  assert.equal(ancestor.uncache(), false);
  assert.equal(other.uncache(), true);
  assert.equal(descendant.uncache(), true);
});

test('disconnect trims every pin for its database when onDispose tries to release the next', () => {
  NodeFire.setCacheSize(10);
  const raw = new FakeReference('/', 'disconnect-app', 'first-database');
  const otherRaw = new FakeReference('/', 'disconnect-app', 'second-database');
  const root = new NodeFire(raw), other = new NodeFire(otherRaw).childRaw('b');
  const pins = new Map(), disposed = [];
  other.cache();
  NodeFire.setCacheManager({
    onAdmit(pin, path) {pins.set(path, pin);},
    onDispose(pin) {
      if (pin === pins.get('/c')) {
        assert.throws(() => NodeFire.evictCachePin(pins.get('/b')), /cache manager callback/);
      }
      disposed.push(pin.key.slice(-2));
    }
  });
  for (const path of ['a', 'b', 'c']) root.childRaw(path).cache();
  raw.emitConnected(false);
  assert.deepEqual(disposed, ['/c', '/b', '/a']);
  for (const path of disposed) assert.equal(raw.events.callbacks.get(path).size, 0);
  assert.equal(NodeFire.getCacheCount(), 1);
  assert.equal(otherRaw.events.callbacks.get('/b').size, 1);
  otherRaw.emitConnected(false);
  assert.equal(otherRaw.events.callbacks.get('/b').size, 0);
  assert.equal(NodeFire.getCacheCount(), 0);
});

test('does not trim a database whose identity extends another database identity', () => {
  NodeFire.setCacheSize(10);
  const firstReference = new FakeReference(
    '/', 'prefix-app', 'first-database', new Map(), [],
    'https://emulator.test/?ns=foo'
  );
  const secondReference = new FakeReference(
    '/', 'prefix-app', 'second-database', new Map(), [],
    'https://emulator.test/?ns=foobar'
  );
  const first = new NodeFire(firstReference).childRaw('value');
  const second = new NodeFire(secondReference).childRaw('value');

  first.cache();
  second.cache();
  firstReference.emitConnected(false);

  assert.equal(first.uncache(), false);
  assert.equal(second.uncache(), true);
});
