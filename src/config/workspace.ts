import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request, Response, NextFunction } from 'express';

export type WorkspaceId = string;

export const LEGACY_WORKSPACE_ID = 'ws1';
export const WORKSPACES_COLLECTION = 'workspaces';
export const WORKSPACE_CONFIG_COLLECTION = 'workspace_config';
export const WORKSPACE_CONFIG_DOC = 'active';

/**
 * Collections shared across workspaces: user/admin accounts, real customer
 * wallet balances, product catalog & categories, workspace metadata, PIN
 * change approvals, user notifications, global counters, app version config,
 * and Paystack idempotency ledgers.
 *
 * Every other collection (orders, receipts, expenses, stock_history,
 * stock_balance_outs, inventory_alerts, audit_logs, transactions, transfers)
 * is isolated per workspace:
 *   - ws1 (Legacy): untouched original collection name
 *   - any other workspace id (e.g. ws2, ws3): prefixed with `<wsId>_`
 */
const SHARED_COLLECTIONS = new Set<string>([
  'users',
  'wallets',
  'products',
  'categories',
  'workspaces',
  'workspace_config',
  'pin_change_requests',
  'user_notifications',
  'app_versions',
  'counters',
  'pendingTokenPurchases',
  'appliedPayments',
  'webhook_payloads',
]);

interface WorkspaceStore {
  id: WorkspaceId;
}

const workspaceStorage = new AsyncLocalStorage<WorkspaceStore>();

// Short-lived cache for the live customer workspace ID so every request
// doesn't hit Firestore. Invalidated immediately on admin mutations.
let cachedLiveWorkspaceId: WorkspaceId = LEGACY_WORKSPACE_ID;
let cacheExpiresAt = 0;
let liveWorkspaceResolver: (() => Promise<WorkspaceId>) | null = null;

export function registerLiveWorkspaceResolver(resolver: () => Promise<WorkspaceId>): void {
  liveWorkspaceResolver = resolver;
}

export function setCachedLiveWorkspaceId(id: WorkspaceId): void {
  cachedLiveWorkspaceId = id;
  cacheExpiresAt = Date.now() + 15_000;
}

export function invalidateLiveWorkspaceCache(): void {
  cacheExpiresAt = 0;
}

export async function getLiveWorkspaceId(): Promise<WorkspaceId> {
  if (Date.now() < cacheExpiresAt) {
    return cachedLiveWorkspaceId;
  }
  if (liveWorkspaceResolver) {
    try {
      const resolved = await liveWorkspaceResolver();
      setCachedLiveWorkspaceId(resolved);
      return resolved;
    } catch {
      return cachedLiveWorkspaceId;
    }
  }
  return cachedLiveWorkspaceId;
}

export function isValidWorkspaceId(raw: unknown): raw is WorkspaceId {
  return typeof raw === 'string' && /^[a-z0-9_]{2,32}$/.test(raw.trim().toLowerCase());
}

export function parseWorkspaceId(raw: unknown, fallback: WorkspaceId): WorkspaceId {
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (isValidWorkspaceId(normalized)) {
      return normalized;
    }
  }
  return fallback;
}

export function getActiveWorkspace(): WorkspaceId {
  return workspaceStorage.getStore()?.id ?? cachedLiveWorkspaceId;
}

export function setActiveWorkspace(id: WorkspaceId): void {
  const store = workspaceStorage.getStore();
  if (store) {
    store.id = id;
  }
}

export function resolveCollectionName(collectionPath: string): string {
  const workspace = getActiveWorkspace();
  if (workspace === LEGACY_WORKSPACE_ID) {
    return collectionPath;
  }

  // Handle nested paths like "orders/123/sub" by inspecting the root collection segment.
  const slashIdx = collectionPath.indexOf('/');
  const rootCollection = slashIdx === -1 ? collectionPath : collectionPath.slice(0, slashIdx);

  if (SHARED_COLLECTIONS.has(rootCollection) || rootCollection.startsWith(`${workspace}_`)) {
    return collectionPath;
  }

  return `${workspace}_${collectionPath}`;
}

export function workspaceMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const headerVal = req.headers['x-workspace-id'] ?? req.query.workspace;
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;

  getLiveWorkspaceId()
    .then((liveId) => {
      const id = raw ? parseWorkspaceId(raw, liveId) : liveId;
      workspaceStorage.run({ id }, () => next());
    })
    .catch(() => {
      const id = raw ? parseWorkspaceId(raw, cachedLiveWorkspaceId) : cachedLiveWorkspaceId;
      workspaceStorage.run({ id }, () => next());
    });
}
