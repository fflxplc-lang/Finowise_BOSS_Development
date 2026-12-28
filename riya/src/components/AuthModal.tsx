import React, { useState } from 'react';
import { Lock, Shield, X } from 'lucide-react';

interface AuthModalProps {
  isOpen: boolean;
  requires2fa: boolean;
  loading: boolean;
  error: string;
  onStep1: (username: string, password: string) => Promise<void>;
  onStep2: (code: string) => Promise<void>;
  onEnableDemoMode: () => void;
  onClose?: () => void;
}

export function AuthModal({
  isOpen,
  requires2fa,
  loading,
  error,
  onStep1,
  onStep2,
  onEnableDemoMode,
  onClose,
}: AuthModalProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (requires2fa) {
      await onStep2(code);
    } else {
      await onStep1(username, password);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-3xl max-w-md w-full p-8 shadow-2xl relative border border-slate-200">
        {onClose && (
          <button
            onClick={onClose}
            className="absolute top-5 right-5 p-1.5 hover:bg-slate-100 rounded-full text-slate-500 cursor-pointer"
            title="Close"
          >
            <X className="w-5 h-5" />
          </button>
        )}

        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-2xl bg-amber-400 flex items-center justify-center text-slate-900 shadow-sm">
            <Shield className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-bold text-slate-900">RIYA Security Sign In</h2>
            <p className="text-xs text-slate-500">
              {requires2fa
                ? 'Enter your 6-digit TOTP or emergency backup code'
                : 'Authenticate with your RIYA Admin / Analyst credentials'}
            </p>
          </div>
        </div>

        {error && (
          <div className="mb-4 px-3.5 py-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 font-medium">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {!requires2fa ? (
            <>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Username</label>
                <input
                  type="text"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Enter username"
                  autoComplete="username"
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm text-slate-900 outline-none focus:border-amber-500"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Password</label>
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter password"
                  autoComplete="current-password"
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm text-slate-900 outline-none focus:border-amber-500"
                />
              </div>
            </>
          ) : (
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                2FA Authenticator / Backup Code
              </label>
              <input
                type="text"
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="6-digit TOTP or backup code"
                className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm font-mono text-slate-900 outline-none focus:border-amber-500"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2.5 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 text-white rounded-xl text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <Lock className="w-3.5 h-3.5" />
            <span>{loading ? 'Verifying...' : requires2fa ? 'Verify 2FA & Connect' : 'Sign In'}</span>
          </button>
        </form>

        <div className="mt-5 pt-4 border-t border-slate-100 flex items-center justify-between">
          <span className="text-[11px] text-slate-400">No backend credentials?</span>
          <button
            type="button"
            onClick={onEnableDemoMode}
            className="text-xs font-semibold text-amber-700 hover:text-amber-900 cursor-pointer"
          >
            Switch to Demo Mode (MOCK)
          </button>
        </div>
      </div>
    </div>
  );
}
