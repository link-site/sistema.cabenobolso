import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  User,
} from 'firebase/auth';
import { initializeFirestore } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

// Initialize Firebase App singleton
const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

// Initialize Firebase Auth
export const auth = getAuth(app);

// Google Workspace OAuth scopes (synchronized with OAuth setup)
export const SCOPES = ['https://www.googleapis.com/auth/drive'];

// Configure Google Auth Provider (reusing singleton Firebase app)
export const googleProvider = new GoogleAuthProvider();
SCOPES.forEach((scope) => googleProvider.addScope(scope));
googleProvider.setCustomParameters({
  prompt: 'select_account',
  include_granted_scopes: 'true',
});

export function createDriveGoogleProvider(forceConsent = false): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  SCOPES.forEach((scope) => provider.addScope(scope));
  provider.setCustomParameters({
    prompt: forceConsent ? 'consent select_account' : 'select_account',
    include_granted_scopes: 'true',
  });
  return provider;
}

// Initialize Firestore with specific Database ID (fallback preserves provisioned database after OAuth config refresh)
const firestoreDatabaseId =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  'ai-studio-sistemacabenobol-ade2f6af-8ec7-4801-bd03-6f371499052e';

export const db = initializeFirestore(
  app,
  {
    experimentalForceLongPolling: true,
  },
  firestoreDatabaseId
);

export { signInWithPopup, signOut, onAuthStateChanged };
export type { User };
