import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  applicationDefault,
  cert,
  getApp,
  getApps,
  initializeApp,
  type App,
} from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

interface AppletConfigMetadata {
  readonly projectId?: string;
  readonly firestoreDatabaseId?: string;
}

function loadAppletMetadata(): AppletConfigMetadata {
  try {
    const raw = readFileSync(resolve(process.cwd(), 'firebase-applet-config.json'), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object') {
      return parsed as AppletConfigMetadata;
    }
    return {};
  } catch {
    return {};
  }
}

function getOrInitializeAdminApp(): { readonly app: App; readonly databaseId?: string } {
  const metadata = loadAppletMetadata();
  const projectId =
    process.env.FIREBASE_PROJECT_ID?.trim() || metadata.projectId?.trim() || '';
  const databaseId =
    process.env.FIRESTORE_DATABASE_ID?.trim() || metadata.firestoreDatabaseId?.trim();

  if (getApps().length > 0) {
    return { app: getApp(), databaseId };
  }

  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKeyRaw = process.env.FIREBASE_PRIVATE_KEY?.trim();
  const adcPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();

  if ((clientEmail && !privateKeyRaw) || (!clientEmail && privateKeyRaw)) {
    throw new Error('Incomplete Firebase Admin service account environment configuration.');
  }

  if (clientEmail && privateKeyRaw) {
    if (!projectId) {
      throw new Error('Missing FIREBASE_PROJECT_ID for Firebase Admin initialization.');
    }
    const app = initializeApp({
      credential: cert({
        projectId,
        clientEmail,
        privateKey: privateKeyRaw.replace(/\\n/g, '\n'),
      }),
      projectId,
    });
    return { app, databaseId };
  }

  if (adcPath) {
    if (!projectId) {
      throw new Error('Missing FIREBASE_PROJECT_ID for ADC initialization.');
    }
    const app = initializeApp({
      credential: applicationDefault(),
      projectId,
    });
    return { app, databaseId };
  }

  throw new Error('Firebase Admin credentials unavailable in server environment.');
}

export function getAdminFirestore(): Firestore {
  const { app, databaseId } = getOrInitializeAdminApp();
  if (databaseId && databaseId !== '(default)') {
    return getFirestore(app, databaseId);
  }
  return getFirestore(app);
}
