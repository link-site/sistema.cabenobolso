import React, { createContext, useContext, useEffect, useState } from 'react';
import {
  auth,
  googleProvider,
  createDriveGoogleProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  User,
  db,
} from '../lib/firebase';
import { GoogleAuthProvider } from 'firebase/auth';
import { doc, setDoc } from 'firebase/firestore';

// Cached strictly in memory (never stored in localStorage or sessionStorage)
let cachedGoogleAccessToken: string | null = null;

interface AuthContextType {
  user: User | null;
  loading: boolean;
  error: string | null;
  googleAccessToken: string | null;
  isConnectingDrive: boolean;
  signInWithGoogle: () => Promise<void>;
  connectGoogleDrive: (forceConsent?: boolean) => Promise<string | null>;
  clearGoogleAccessToken: () => void;
  logout: () => Promise<void>;
  clearError: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [googleAccessToken, setGoogleAccessToken] = useState<string | null>(cachedGoogleAccessToken);
  const [isConnectingDrive, setIsConnectingDrive] = useState<boolean>(false);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      setUser(currentUser);
      if (currentUser) {
        try {
          // Sync or create user profile document in Firestore
          const userDocRef = doc(db, 'users', currentUser.uid);
          await setDoc(
            userDocRef,
            {
              uid: currentUser.uid,
              email: currentUser.email || '',
              displayName: currentUser.displayName || 'Usuário',
              photoURL: currentUser.photoURL || '',
              lastLoginAt: new Date().toISOString(),
            },
            { merge: true }
          );
        } catch (err) {
          console.warn('Could not sync user profile to Firestore:', err);
        }
      } else {
        cachedGoogleAccessToken = null;
        setGoogleAccessToken(null);
      }
      setLoading(false);
    });

    return () => unsubscribe();
  }, []);

  const signInWithGoogle = async () => {
    setError(null);
    setLoading(true);
    try {
      const result = await signInWithPopup(auth, googleProvider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      if (credential?.accessToken) {
        cachedGoogleAccessToken = credential.accessToken;
        setGoogleAccessToken(credential.accessToken);
      }
    } catch (err: any) {
      console.error('Google Sign-In Error:', err);
      if (err?.code === 'auth/unauthorized-domain') {
        setError('auth/unauthorized-domain');
      } else if (err?.code === 'auth/popup-closed-by-user') {
        setError('O login com Google foi cancelado antes de concluir.');
      } else if (err?.code === 'auth/popup-blocked') {
        setError('A janela pop-up do Google foi bloqueada pelo navegador. Permita pop-ups para fazer login.');
      } else if (err?.code === 'auth/cancelled-popup-request') {
        setError('Solicitação anterior cancelada. Tente novamente.');
      } else {
        setError(err?.message || 'Falha ao autenticar com o Google. Tente novamente.');
      }
    } finally {
      setLoading(false);
    }
  };

  const connectGoogleDrive = async (forceConsent = false): Promise<string | null> => {
    setIsConnectingDrive(true);
    try {
      const provider = createDriveGoogleProvider(forceConsent);
      const result = await signInWithPopup(auth, provider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      const token = credential?.accessToken || null;
      if (!token) {
        throw new Error('Não foi possível obter acesso ao Google Drive. Tente conectar novamente.');
      }
      cachedGoogleAccessToken = token;
      setGoogleAccessToken(token);
      return token;
    } finally {
      setIsConnectingDrive(false);
    }
  };

  const clearGoogleAccessToken = () => {
    cachedGoogleAccessToken = null;
    setGoogleAccessToken(null);
  };

  const logout = async () => {
    setError(null);
    try {
      await signOut(auth);
      cachedGoogleAccessToken = null;
      setGoogleAccessToken(null);
    } catch (err: any) {
      console.error('Sign-Out Error:', err);
      setError('Erro ao sair da conta.');
    }
  };

  const clearError = () => setError(null);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        error,
        googleAccessToken,
        isConnectingDrive,
        signInWithGoogle,
        connectGoogleDrive,
        clearGoogleAccessToken,
        logout,
        clearError,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
