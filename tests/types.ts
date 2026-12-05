import type {Reference} from 'firebase-admin/database';
import NodeFire, {
  type CacheManager, type CachePin, type CacheStats, type ChildNodeFireOf,
  type InterceptOperationsCallback, type OnDisconnect, type OperationDescriptor,
  type OperationInterceptorTrigger
} from '../src';

type Equal<Left, Right> =
  (<T>() => T extends Left ? 1 : 2) extends
  (<T>() => T extends Right ? 1 : 2) ? true : false;
type Expect<T extends true> = T;
type GetResult<T extends {get: (...args: any[]) => Promise<unknown>}> =
  Awaited<ReturnType<T['get']>>;

interface User {
  displayName: string;
  loginCount: number;
}

interface Organization {
  name: string;
  users: {$: User};
}

interface Database {
  organizations: {$: Organization};
  settings: {featureEnabled: boolean};
}

declare const reference: Reference;
const untyped = new NodeFire(reference);
void untyped.get({timeout: 1000, cache: false, debugPermissionDenied: false});
untyped.on('value', snap => snap.val(), undefined, undefined, {debugPermissionDenied: false});
void untyped.set({value: 1}, {timeout: 1000, debugPermissionDenied: false});
void untyped.update({value: 1}, {timeout: 1000, debugPermissionDenied: false});
void untyped.remove({timeout: 1000, debugPermissionDenied: false});
void untyped.push({value: 1}, {timeout: 1000, debugPermissionDenied: false});
void untyped.transaction(value => value, {
  timeout: 1000, debugPermissionDenied: false, prefetchValue: false, detectStuck: 5
});
const cacheManager: CacheManager = {
  selectCapacityVictim(oldestFirst) {
    for (const pin of oldestFirst) return pin;
  },
  onAccess(prefix, path, isHit) {const unusedHit: boolean = isHit;},
  onDispose(pin: CachePin, reason) {
    const unusedKey: string = pin.key;
  }
};
NodeFire.setCacheManager(cacheManager);
NodeFire.setCacheManager();
declare const idlePin: CachePin;
const unusedRemoved: boolean = NodeFire.evictCachePin(idlePin);
const unusedCacheStats: CacheStats = NodeFire.getCacheStats();
const unusedCacheCount: number = unusedCacheStats.count;
const unusedCacheMaxSize: number = unusedCacheStats.maxSize;
const unusedCacheHits: number = unusedCacheStats.hits;
const unusedCacheMisses: number = unusedCacheStats.misses;
const unusedCacheHitRate: number = unusedCacheStats.hitRate;
NodeFire.resetCacheStats();
const beforeTrigger: OperationInterceptorTrigger = 'before';
const afterTrigger: OperationInterceptorTrigger = 'after';
const interceptor: InterceptOperationsCallback = async (op, options) => {
  const descriptor: OperationDescriptor = op;
  const unusedDuration: number | undefined = descriptor.duration;
  const unusedStartTime: number | undefined = descriptor.startTime;
  const unusedError: unknown = descriptor.error;
  const unusedTries: number | undefined = descriptor.transaction?.tries;
  options.extra = true;
  await Promise.resolve([unusedDuration, unusedStartTime, unusedError, unusedTries]);
};
NodeFire.interceptOperations(interceptor, beforeTrigger);
NodeFire.interceptOperations(interceptor, afterTrigger);
NodeFire.interceptOperations(interceptor);
type UntypedParentResult = Expect<
  Equal<GetResult<NonNullable<typeof untyped.parent>>, unknown>
>;
const db = new NodeFire<Database>(reference);
const unusedTypedAsUntyped: NodeFire = db;
const unusedUntypedAsTyped: NodeFire<Database> = untyped;

const user = db.child('organizations/:organization/users/:user');
const unusedDisconnect: OnDisconnect<{displayName: string | null; loginCount: number | null}> =
  user.onDisconnect();
void unusedDisconnect.set({displayName: 'Ada', loginCount: 1}, {timeout: 1000});
void unusedDisconnect.set(null);
void unusedDisconnect.set({extra: true}, {unchecked: true});
void unusedDisconnect.update({loginCount: null});
void unusedDisconnect.remove();
void unusedDisconnect.cancel({timeout: 1000});
void user.root.onDisconnect().update({'settings/featureEnabled': false});
// @ts-expect-error Disconnect set requires the same complete write shape as ordinary set.
void user.onDisconnect().set({loginCount: 1});
// @ts-expect-error Query filters do not change the underlying write shape.
void user.orderByKey().onDisconnect().update({loginCount: '1'});
const dbWithTimestamps = new NodeFire<Database, [
  ['loginCount', number, {'.sv': string}]
]>(reference);
void dbWithTimestamps.child('organizations/:organization/users/:user/loginCount')
  .onDisconnect().set(NodeFire.SERVER_TIMESTAMP);
void user.set({unexpectedField: true}, {unchecked: true, debugPermissionDenied: false});
// @ts-expect-error Permission diagnostics do not bypass schema checking.
void user.set({unexpectedField: true}, {debugPermissionDenied: false});
type UserResult = Expect<Equal<GetResult<typeof user>, User | null>>;
const unusedTransaction = user.transaction(value => value);
type TransactionResult = Expect<Equal<
  Awaited<typeof unusedTransaction>,
  User | null | undefined
>>;
const unusedTransactionOutcome: 'commit' | 'error' | 'skip' | undefined =
  unusedTransaction.transaction.outcome;
type InferredUser = Expect<Equal<
  typeof user extends NodeFire<
    infer Current, infer unusedRules, infer unusedWrite
  > ? Current : never,
  User
>>;
type UsersRef = NonNullable<typeof user.parent>;
type UsersResult = Expect<Equal<GetResult<UsersRef>, Organization['users'] | null>>;
type OrganizationRef = NonNullable<UsersRef['parent']>;
type OrganizationResult = Expect<Equal<GetResult<OrganizationRef>, Organization | null>>;
type OrganizationsRef = NonNullable<OrganizationRef['parent']>;
type OrganizationsResult = Expect<
  Equal<GetResult<OrganizationsRef>, Database['organizations'] | null>
>;
type DatabaseRef = NonNullable<OrganizationsRef['parent']>;
type DatabaseResult = Expect<Equal<GetResult<DatabaseRef>, Database | null>>;
type RootParent = Expect<Equal<DatabaseRef['parent'], null>>;

type RootResult = Expect<Equal<GetResult<typeof user.root>, Database | null>>;
type NavigatedRootParent = Expect<Equal<(typeof user.root)['parent'], null>>;
const unusedSettings = user.root.child('settings');
type SettingsResult = Expect<
  Equal<GetResult<typeof unusedSettings>, Database['settings'] | null>
>;

void user.root.set({
  organizations: {
    $: {name: 'Acme', users: {$: {displayName: 'Ada', loginCount: 1}}}
  },
  settings: {featureEnabled: true}
});
void user.parent?.set({$: {displayName: 'Ada', loginCount: 1}});
// @ts-expect-error The root reference must use the database write type, not the child write type.
void user.root.set({displayName: 'Ada', loginCount: 1});
// @ts-expect-error The parent reference must use the users write type, not the organization type.
void user.parent?.set({name: 'Acme', users: {$: {displayName: 'Ada', loginCount: 1}}});

const unusedChainedUser = db
  .child('organizations/:organization')
  .child('users/:user');
type ChainedParentResult = Expect<
  Equal<GetResult<NonNullable<typeof unusedChainedUser.parent>>, Organization['users'] | null>
>;
type ChainedGrandparentResult = Expect<
  Equal<
    GetResult<NonNullable<NonNullable<typeof unusedChainedUser.parent>['parent']>>,
    Organization | null
  >
>;

const unusedQueriedUser = user.orderByKey().limitToFirst(1).ref.scope({organization: 'acme'});
type QueryParentResult = Expect<
  Equal<GetResult<NonNullable<typeof unusedQueriedUser.parent>>, Organization['users'] | null>
>;
type QueryRootResult = Expect<Equal<GetResult<typeof unusedQueriedUser.root>, Database | null>>;

declare const runtimePath: string;
const unusedDynamicRef = db.child(runtimePath);
type DynamicResult = Expect<Equal<GetResult<typeof unusedDynamicRef>, unknown>>;
type DynamicParentResult = Expect<
  Equal<GetResult<NonNullable<typeof unusedDynamicRef.parent>>, unknown>
>;
type DynamicRootResult = Expect<Equal<GetResult<typeof unusedDynamicRef.root>, Database | null>>;

const users = db.child('organizations/:organization/users');
type RecreatedUsers = typeof users extends NodeFire<
  infer Current, infer Rules, infer WriteCurrent
> ? NodeFire<Current, Rules, WriteCurrent> : never;
type CompatibleRecreatedUsers = Expect<typeof users extends RecreatedUsers ? true : false>;
const unusedPushedUser = users.push({displayName: 'Ada', loginCount: 1});
type PushedUserRef = Awaited<typeof unusedPushedUser>;
type PushedUserResult = Expect<Equal<GetResult<PushedUserRef>, User | null>>;
type PushedParentResult = Expect<
  Equal<GetResult<NonNullable<PushedUserRef['parent']>>, Organization['users'] | null>
>;
type PushedRootResult = Expect<Equal<GetResult<PushedUserRef['root']>, Database | null>>;

function childAtRuntimeKey<Node extends NodeFire<any, readonly any[], any>>(
  node: Node,
  key: string
): ChildNodeFireOf<Node, '$'> {
  return node.child<'$'>(key);
}

const organizations = db.child('organizations');
const unusedOrganization = childAtRuntimeKey(organizations, 'acme');

type RuntimeOrganizationResult = Expect<
  Equal<GetResult<typeof unusedOrganization>, Organization | null>
>;

type RuntimeOrganizationParentResult = Expect<
  Equal<
    GetResult<NonNullable<typeof unusedOrganization.parent>>,
    Database['organizations'] | null
  >
>;

// Ensure the aliases above are checked even when noUnusedLocals is enabled.
export type NavigationTypeTests = [
  UntypedParentResult,
  UserResult,
  TransactionResult,
  InferredUser,
  UsersResult,
  OrganizationResult,
  OrganizationsResult,
  DatabaseResult,
  RootParent,
  RootResult,
  NavigatedRootParent,
  SettingsResult,
  ChainedParentResult,
  ChainedGrandparentResult,
  QueryParentResult,
  QueryRootResult,
  DynamicResult,
  DynamicParentResult,
  DynamicRootResult,
  CompatibleRecreatedUsers,
  PushedUserResult,
  PushedParentResult,
  PushedRootResult,
  RuntimeOrganizationResult,
  RuntimeOrganizationParentResult
];
