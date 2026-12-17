import React, { createContext, useContext, useState, useEffect } from 'react';
import { fetchApi, isDemoModeActive, enableDemoMode, disableDemoMode } from '../lib/api.js';

export interface User {
  id: string;
  email: string;
  name: string;
  role:
    | 'ADMIN'
    | 'MANAGER'
    | 'COUNSELLOR'
    | 'ADMISSIONS_COUNSELLOR'
    | 'ACADEMIC_COORDINATOR'
    | 'FACULTY'
    | 'TEACHER'
    | 'ACCOUNTANT'
    | 'STUDENT'
    | 'PARENT';
}

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  login: (email: string, password?: string) => Promise<void>;
  logout: () => Promise<void>;
  quickLoginAs: (role: 'ADMIN' | 'COUNSELLOR' | 'COORDINATOR' | 'TEACHER') => Promise<void>;
  enterDemoMode: (email?: string) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    // Verify active session with backend; never trust stale localStorage on 401/403
    fetchApi<{ success: boolean; user: User }>('/api/auth/me')
      .then((res) => {
        if (res.user) setUser(res.user);
      })
      .catch((err: any) => {
        if (err?.status === 401 || err?.status === 403) {
          localStorage.removeItem('teamb_token');
          localStorage.removeItem('teamb_user');
          setUser(null);
          return;
        }
        if (isDemoModeActive()) {
          const saved = localStorage.getItem('teamb_user');
          if (saved) {
            try {
              setUser(JSON.parse(saved));
            } catch {}
          }
        }
      })
      .finally(() => setIsLoading(false));
  }, []);

  const enterDemoMode = (email = 'admin@teamb.edu') => {
    const demoAccounts: Record<string, { role: User['role']; name: string }> = {
      'admin@teamb.edu': { role: 'ADMIN', name: 'Dr. Vikram Sharma (Director)' },
      'counsellor.priya@teamb.edu': { role: 'ADMISSIONS_COUNSELLOR', name: 'Priya Sen (Lead Counsellor)' },
      'counsellor.arjun@teamb.edu': { role: 'ADMISSIONS_COUNSELLOR', name: 'Arjun Mehta (Counsellor)' },
      'counsellor.neha@teamb.edu': { role: 'ADMISSIONS_COUNSELLOR', name: 'Neha Gupta (Counsellor)' },
      'coordinator.rahul@teamb.edu': { role: 'ACADEMIC_COORDINATOR', name: 'Rahul Nair (Academic Head)' },
      'teacher.anita@teamb.edu': { role: 'TEACHER', name: 'Anita Desai (Senior Physics Faculty)' },
    };
    const normalized = email.toLowerCase().trim();
    const demoUser = demoAccounts[normalized] || demoAccounts['admin@teamb.edu'];
    const fallbackUser: User = {
      id: `demo-${demoUser.role.toLowerCase()}`,
      email: normalized,
      name: demoUser.name,
      role: demoUser.role,
    };
    enableDemoMode();
    setUser(fallbackUser);
    localStorage.setItem('teamb_user', JSON.stringify(fallbackUser));
    localStorage.setItem('teamb_token', 'demo-offline-token');
  };

  const login = async (email: string, password = 'Password123!') => {
    setIsLoading(true);
    try {
      // Logging in against live backend disables offline read-only demo mode
      const res = await fetchApi<{ success: boolean; user: User; token: string }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      if (!isDemoModeActive() && res.token !== 'demo-offline-token') {
        disableDemoMode();
      }
      setUser(res.user);
      if (res.token) localStorage.setItem('teamb_token', res.token);
      localStorage.setItem('teamb_user', JSON.stringify(res.user));
    } finally {
      setIsLoading(false);
    }
  };

  const logout = async () => {
    try {
      await fetchApi('/api/auth/logout', { method: 'POST' });
    } catch {}
    setUser(null);
    localStorage.removeItem('teamb_token');
    localStorage.removeItem('teamb_user');
  };

  const quickLoginAs = async (role: 'ADMIN' | 'COUNSELLOR' | 'COORDINATOR' | 'TEACHER') => {
    const creds = {
      ADMIN: { email: 'admin@teamb.edu', password: 'AdminPass123!' },
      COUNSELLOR: { email: 'counsellor.priya@teamb.edu', password: 'Counsellor123!' },
      COORDINATOR: { email: 'coordinator.rahul@teamb.edu', password: 'Coordinator123!' },
      TEACHER: { email: 'teacher.anita@teamb.edu', password: 'Teacher123!' },
    }[role];

    await login(creds.email, creds.password);
  };

  return (
    <AuthContext.Provider value={{ user, isLoading, login, logout, quickLoginAs, enterDemoMode }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
};
