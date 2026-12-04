import { Router, Request, Response } from 'express';
import { db, Timestamp } from '../config/firebase.js';
import { authenticateAdmin } from '../middleware/adminAuth.js';
import {
  LEGACY_WORKSPACE_ID,
  WORKSPACES_COLLECTION,
  WORKSPACE_CONFIG_COLLECTION,
  WORKSPACE_CONFIG_DOC,
  getLiveWorkspaceId,
  setCachedLiveWorkspaceId,
} from '../config/workspace.js';

export interface WorkspaceRecord {
  id: string;
  name: string;
  description: string;
  isDefault?: boolean;
  createdBy?: string | null;
  createdAt?: any;
  updatedAt?: any;
}

const router = Router();

async function ensureLegacyWorkspace(): Promise<void> {
  const ref = db.collection(WORKSPACES_COLLECTION).doc(LEGACY_WORKSPACE_ID);
  const snap = await ref.get();
  if (!snap.exists) {
    await ref.set({
      id: LEGACY_WORKSPACE_ID,
      name: 'Workspace 1',
      description: 'Original café records',
      isDefault: true,
      createdBy: null,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
  }
}

async function listAllWorkspaces(): Promise<WorkspaceRecord[]> {
  await ensureLegacyWorkspace();
  const snap = await db.collection(WORKSPACES_COLLECTION).get();
  const list: WorkspaceRecord[] = snap.docs.map((doc) => {
    const data = doc.data();
    return {
      id: doc.id,
      name: data.name || doc.id,
      description: data.description || '',
      isDefault: !!data.isDefault || doc.id === LEGACY_WORKSPACE_ID,
      createdBy: data.createdBy || null,
      createdAt: data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : data.createdAt || null,
      updatedAt: data.updatedAt?.toDate ? data.updatedAt.toDate().toISOString() : data.updatedAt || null,
    };
  });

  // Sort: newest first, with ws1 at the end (or by createdAt desc)
  list.sort((a, b) => {
    if (a.id === LEGACY_WORKSPACE_ID) return 1;
    if (b.id === LEGACY_WORKSPACE_ID) return -1;
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });

  return list;
}

// GET /api/workspaces — list all workspaces and which one is live for customers
router.get('/', authenticateAdmin, async (_req: Request, res: Response) => {
  try {
    const [workspaces, activeWorkspaceId] = await Promise.all([
      listAllWorkspaces(),
      getLiveWorkspaceId(),
    ]);
    res.json({
      success: true,
      data: {
        workspaces,
        activeWorkspaceId,
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message || 'Failed to load workspaces' });
  }
});

// POST /api/workspaces — create a new named workspace
router.post('/', authenticateAdmin, async (req: Request, res: Response) => {
  try {
    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const rawDescription = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const setAsLive = req.body?.setAsLive !== false;

    if (!rawName || rawName.length < 2 || rawName.length > 48) {
      res.status(400).json({ success: false, message: 'Workspace name must be between 2 and 48 characters.' });
      return;
    }

    const existing = await listAllWorkspaces();
    const existingIds = new Set(existing.map((w) => w.id));

    // Pick next clean sequential ID (ws2, ws3, ws4...)
    let nextNum = 2;
    while (existingIds.has(`ws${nextNum}`)) {
      nextNum++;
    }
    const newId = `ws${nextNum}`;
    const now = Timestamp.now();

    const record: WorkspaceRecord = {
      id: newId,
      name: rawName,
      description: rawDescription || 'Fresh workspace',
      isDefault: false,
      createdBy: req.user?.email || req.user?.userId || null,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection(WORKSPACES_COLLECTION).doc(newId).set(record);

    let activeWorkspaceId = await getLiveWorkspaceId();
    if (setAsLive) {
      await db
        .collection(WORKSPACE_CONFIG_COLLECTION)
        .doc(WORKSPACE_CONFIG_DOC)
        .set({ activeWorkspaceId: newId, updatedAt: now, updatedBy: req.user?.email || req.user?.userId || null }, { merge: true });
      setCachedLiveWorkspaceId(newId);
      activeWorkspaceId = newId;
    }

    const workspaces = await listAllWorkspaces();
    res.status(201).json({
      success: true,
      message: `Workspace "${rawName}" created.`,
      data: {
        workspace: {
          ...record,
          createdAt: now.toDate().toISOString(),
          updatedAt: now.toDate().toISOString(),
        },
        workspaces,
        activeWorkspaceId,
      },
    });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message || 'Failed to create workspace' });
  }
});

// PUT /api/workspaces/:id — rename or update workspace description
router.put('/:id', authenticateAdmin, async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').trim().toLowerCase();
    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const rawDescription = typeof req.body?.description === 'string' ? req.body.description.trim() : undefined;

    if (!rawName || rawName.length < 2 || rawName.length > 48) {
      res.status(400).json({ success: false, message: 'Workspace name must be between 2 and 48 characters.' });
      return;
    }

    await ensureLegacyWorkspace();
    const ref = db.collection(WORKSPACES_COLLECTION).doc(id);
    const snap = await ref.get();
    if (!snap.exists) {
      res.status(404).json({ success: false, message: 'Workspace not found.' });
      return;
    }

    const update: Record<string, any> = {
      name: rawName,
      updatedAt: Timestamp.now(),
    };
    if (rawDescription !== undefined) {
      update.description = rawDescription;
    }

    await ref.update(update);
    const [workspaces, activeWorkspaceId] = await Promise.all([
      listAllWorkspaces(),
      getLiveWorkspaceId(),
    ]);

    res.json({
      success: true,
      message: 'Workspace updated.',
      data: { workspaces, activeWorkspaceId },
    });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message || 'Failed to update workspace' });
  }
});

// PUT /api/workspaces/:id/activate — set which workspace is live for customers
router.put('/:id/activate', authenticateAdmin, async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').trim().toLowerCase();
    await ensureLegacyWorkspace();
    const snap = await db.collection(WORKSPACES_COLLECTION).doc(id).get();
    if (!snap.exists) {
      res.status(404).json({ success: false, message: 'Workspace not found.' });
      return;
    }

    await db
      .collection(WORKSPACE_CONFIG_COLLECTION)
      .doc(WORKSPACE_CONFIG_DOC)
      .set(
        {
          activeWorkspaceId: id,
          updatedAt: Timestamp.now(),
          updatedBy: req.user?.email || req.user?.userId || null,
        },
        { merge: true }
      );
    setCachedLiveWorkspaceId(id);

    const workspaces = await listAllWorkspaces();
    res.json({
      success: true,
      message: `Workspace "${snap.data()?.name || id}" is now live for customers.`,
      data: { workspaces, activeWorkspaceId: id },
    });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message || 'Failed to activate workspace' });
  }
});

export default router;
