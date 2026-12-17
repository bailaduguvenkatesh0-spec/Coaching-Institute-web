// ─────────────────────────────────────────────────────────────────────────────
// DemoBanner — shown when backend is unreachable or Read-Only Demo Mode is active
// ─────────────────────────────────────────────────────────────────────────────
import React, { useState, useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  isBackendUnreachable,
  isDemoModeActive,
  enableDemoMode,
  disableDemoMode,
  checkBackendHealth,
  subscribeStatusChange,
} from '../../lib/api.js';
import { AlertTriangle, RefreshCw, Sparkles, Wifi } from 'lucide-react';

export const DemoBanner: React.FC = () => {
  const queryClient = useQueryClient();
  const [offline, setOffline] = useState(isBackendUnreachable());
  const [demoActive, setDemoActive] = useState(isDemoModeActive());
  const [waking, setWaking] = useState(false);
  const [wakeMsg, setWakeMsg] = useState('');

  useEffect(() => {
    const sync = () => {
      setOffline(isBackendUnreachable());
      setDemoActive(isDemoModeActive());
    };
    sync();
    const unsub = subscribeStatusChange(sync);
    const id = setInterval(sync, 5000);
    return () => {
      unsub();
      clearInterval(id);
    };
  }, []);

  if (!offline && !demoActive) return null;

  const wakeUpBackend = async () => {
    setWaking(true);
    setWakeMsg('Checking backend & database health…');
    try {
      const result = await checkBackendHealth();
      if (result.ok && result.databaseConnected) {
        disableDemoMode();
        setWakeMsg('PostgreSQL backend connected! Refreshing live data…');
        await queryClient.invalidateQueries();
        setTimeout(() => setWakeMsg(''), 2500);
      } else if (result.ok) {
        setWakeMsg('API responded, but database is not connected yet. Check DATABASE_URL / migrations.');
      } else {
        setWakeMsg(result.error || 'Still warming up — please wait ~30 s and try again.');
      }
    } catch {
      setWakeMsg('Still warming up — please wait ~30 s and try again.');
    } finally {
      setWaking(false);
    }
  };

  return (
    <div
      className={`w-full border-b px-4 py-2 flex flex-col sm:flex-row items-center gap-2 text-xs z-50 ${
        demoActive
          ? 'bg-cyan-500/10 border-cyan-500/30 text-cyan-200'
          : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
      }`}
    >
      <div className="flex items-center gap-2 flex-1">
        {demoActive ? (
          <Sparkles className="w-4 h-4 shrink-0 text-cyan-400" />
        ) : (
          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
        )}
        <span>
          {demoActive ? (
            <>
              <strong>Read-Only Demo Mode Active</strong> — Displaying clearly labelled sample data. Writes are disabled until reconnected to the live PostgreSQL API.
            </>
          ) : (
            <>
              <strong>Backend Offline</strong> — Unable to reach live PostgreSQL API. Render free tier may be waking up. Production writes are blocked to prevent data loss.
            </>
          )}
        </span>
      </div>
      <div className="flex items-center flex-wrap gap-2 shrink-0">
        {wakeMsg && <span className="text-amber-300 text-[11px]">{wakeMsg}</span>}
        <button
          onClick={wakeUpBackend}
          disabled={waking}
          className="flex items-center gap-1 px-3 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 font-semibold transition disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${waking ? 'animate-spin' : ''}`} />
          <span>{demoActive ? 'Reconnect Live API' : 'Wake Up Backend'}</span>
        </button>
        {!demoActive ? (
          <button
            onClick={() => {
              enableDemoMode();
              queryClient.invalidateQueries();
            }}
            className="flex items-center gap-1 px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-semibold transition"
          >
            <Sparkles className="w-3 h-3 text-cyan-400" />
            <span>Explore Read-Only Demo</span>
          </button>
        ) : (
          <button
            onClick={() => {
              disableDemoMode();
              queryClient.invalidateQueries();
            }}
            className="flex items-center gap-1 px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-semibold transition"
          >
            <Wifi className="w-3 h-3 text-emerald-400" />
            <span>Exit Demo Mode</span>
          </button>
        )}
      </div>
    </div>
  );
};

