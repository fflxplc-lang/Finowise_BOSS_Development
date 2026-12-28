import React from 'react';
import type { CapabilityState } from '../api/types';

const BADGE_STYLES: Record<CapabilityState, string> = {
  LIVE: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  MOCK: 'bg-amber-100 text-amber-900 border-amber-300',
  CONNECTING: 'bg-sky-100 text-sky-800 border-sky-200',
  DEGRADED: 'bg-orange-100 text-orange-800 border-orange-200',
  UNAVAILABLE: 'bg-slate-200 text-slate-700 border-slate-300',
  NOT_AVAILABLE: 'bg-slate-200 text-slate-600 border-slate-300',
  NOT_VERIFIED: 'bg-slate-100 text-slate-700 border-slate-300',
  BLOCKED: 'bg-red-100 text-red-800 border-red-200',
  ERROR: 'bg-red-100 text-red-800 border-red-200',
};

export function StatusBadge({
  status,
  label,
}: {
  status: CapabilityState;
  label?: string;
}) {
  const cls = BADGE_STYLES[status] || BADGE_STYLES.UNAVAILABLE;
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold tracking-wide border uppercase ${cls}`}
    >
      <span
        className={`w-1.5 h-1.5 rounded-full ${
          status === 'LIVE'
            ? 'bg-emerald-500 animate-pulse'
            : status === 'MOCK'
            ? 'bg-amber-500'
            : status === 'CONNECTING'
            ? 'bg-sky-500 animate-pulse'
            : status === 'ERROR' || status === 'BLOCKED'
            ? 'bg-red-500'
            : 'bg-slate-400'
        }`}
      />
      <span>{label || status}</span>
    </span>
  );
}
