import React from 'react';
import { AlertCircle, RefreshCw, Inbox, Loader2 } from 'lucide-react';

interface QueryErrorBannerProps {
  title?: string;
  error: unknown;
  onRetry?: () => void;
  compact?: boolean;
}

export const QueryErrorBanner: React.FC<QueryErrorBannerProps> = ({
  title = 'Failed to load data from server',
  error,
  onRetry,
  compact = false,
}) => {
  const message = error instanceof Error ? error.message : String(error || 'Unexpected API error');

  if (compact) {
    return (
      <div className="h-full min-h-[160px] flex flex-col items-center justify-center text-center p-4 rounded-xl bg-rose-950/20 border border-rose-500/30 space-y-2">
        <AlertCircle className="w-6 h-6 text-rose-400" />
        <p className="text-xs font-semibold text-rose-200">{title}</p>
        <p className="text-[11px] text-rose-300/80 max-w-sm break-words">{message}</p>
        {onRetry && (
          <button
            onClick={onRetry}
            className="mt-1 px-3 py-1 rounded-lg bg-rose-600/80 hover:bg-rose-500 text-white text-xs font-semibold flex items-center space-x-1.5 transition"
          >
            <RefreshCw className="w-3 h-3" />
            <span>Retry</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="p-4 rounded-xl bg-rose-950/30 border border-rose-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div className="flex items-start space-x-3">
        <AlertCircle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
        <div>
          <p className="text-xs font-bold text-rose-200">{title}</p>
          <p className="text-xs text-rose-300/80 mt-0.5 break-words">{message}</p>
        </div>
      </div>
      {onRetry && (
        <button
          onClick={onRetry}
          className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold flex items-center space-x-1.5 shrink-0 transition"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Retry</span>
        </button>
      )}
    </div>
  );
};

export const EmptyPanel: React.FC<{ message?: string; subtext?: string }> = ({
  message = 'No records available.',
  subtext = 'Add records to get started.',
}) => (
  <div className="h-full min-h-[140px] flex flex-col items-center justify-center text-center p-4 text-slate-400 space-y-1.5">
    <Inbox className="w-6 h-6 text-slate-600" />
    <p className="text-xs font-semibold text-slate-300">{message}</p>
    <p className="text-[11px] text-slate-500">{subtext}</p>
  </div>
);

export const LoadingPanel: React.FC<{ message?: string }> = ({ message = 'Loading...' }) => (
  <div className="h-full min-h-[140px] flex flex-col items-center justify-center text-center p-4 text-slate-400 space-y-2">
    <Loader2 className="w-5 h-5 text-cyan-400 animate-spin" />
    <p className="text-xs">{message}</p>
  </div>
);
