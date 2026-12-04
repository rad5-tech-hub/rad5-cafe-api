import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import { env } from './env.js';
import {
  LEGACY_WORKSPACE_ID,
  WORKSPACE_CONFIG_COLLECTION,
  WORKSPACE_CONFIG_DOC,
  isValidWorkspaceId,
  registerLiveWorkspaceResolver,
  resolveCollectionName,
} from './workspace.js';

function getServiceAccount(): admin.ServiceAccount {
  if (env.firebase.serviceAccountJson) {
    const parsed = JSON.parse(env.firebase.serviceAccountJson);
    return {
      projectId: parsed.project_id,
      privateKey: parsed.private_key,
      clientEmail: parsed.client_email,
    };
  }

  return {
    projectId: env.firebase.projectId,
    privateKey: env.firebase.privateKey,
    clientEmail: env.firebase.clientEmail,
  };
}

function initFirebase(): admin.app.App {
  if (admin.apps.length > 0) {
    return admin.apps[0]!;
  }

  const serviceAccount = getServiceAccount();

  const app = admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: serviceAccount.projectId,
  });

  return app;
}

const app = initFirebase();
const dbId = env.firebase.databaseId;
const dbInstance = dbId === '(default)' ? admin.firestore(app) : getFirestore(app, dbId);
dbInstance.settings({ ignoreUndefinedProperties: true });

registerLiveWorkspaceResolver(async () => {
  const doc = await dbInstance
    .collection(WORKSPACE_CONFIG_COLLECTION)
    .doc(WORKSPACE_CONFIG_DOC)
    .get();
  const activeId = doc.exists ? (doc.data()?.activeWorkspaceId as string | undefined) : undefined;
  return isValidWorkspaceId(activeId) ? activeId : LEGACY_WORKSPACE_ID;
});

export const db = new Proxy(dbInstance, {
  get(target, prop, receiver) {
    if (prop === 'collection') {
      return (collectionPath: string) => target.collection(resolveCollectionName(collectionPath));
    }
    const value = Reflect.get(target, prop, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
export const auth = admin.auth(app);
export const storage = admin.storage(app);
export const FieldValue = admin.firestore.FieldValue;
export const Timestamp = admin.firestore.Timestamp;
export const AggregateField = admin.firestore.AggregateField;

export default admin;
