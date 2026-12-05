import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, Firestore } from 'firebase-admin/firestore';

let db: Firestore | null = null;

export function getAdminFirestore(): Firestore {
  if (db) return db;

  if (getApps().length === 0) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
    if (!raw) {
      throw new Error(
        'FIREBASE_SERVICE_ACCOUNT_KEY não configurada. ' +
        'Adicione no painel da Vercel (Project Settings > Environment Variables) ' +
        'o JSON completo da chave de serviço do Firebase.'
      );
    }

    let credential: any;
    try {
      credential = JSON.parse(raw);
    } catch {
      throw new Error(
        'FIREBASE_SERVICE_ACCOUNT_KEY contém JSON inválido. ' +
        'Cole o conteúdo completo do arquivo .json gerado no Firebase Console.'
      );
    }

    initializeApp({ credential: cert(credential) });
  }

  db = getFirestore('ai-studio-sistemacabenobol-ade2f6af-8ec7-4801-bd03-6f371499052e');
  return db;
}
