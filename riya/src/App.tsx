/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef, useEffect } from 'react';
import {
  Plus,
  Grid,
  MessageSquare,
  Users,
  Search,
  FileText,
  Home,
  Inbox,
  User,
  EyeOff,
  Folder,
  GitBranch,
  Mic,
  ArrowUp,
  ChevronDown,
  Clock,
  Trash2,
  Check,
  X,
  Bot,
  Settings,
  RefreshCw,
  Activity,
  Laptop,
  Shield,
  Terminal as TerminalIcon,
  Bell,
  Palette,
  Radio,
  ChevronLeft,
  ChevronRight,
  Code,
  Globe,
  CheckSquare,
  BarChart2,
  Wrench,
  LogOut,
  Lock,
  AlertTriangle,
  Paperclip,
  Smile,
} from 'lucide-react';
import { useRiyaDashboard } from './state/useRiyaDashboard';
import { StatusBadge } from './components/StatusBadge';
import { AuthModal } from './components/AuthModal';
import { AuthAttachmentView, RichMessageContent, ToolTraceAccordion } from './components/RichMessage';
import type {
  ChatAttachment,
  CitationItem,
  MatchedSkillItem,
  PipelineStageItem,
  ProgressStepItem,
  ToolTraceItem,
  VerificationSummary,
} from './api/types';

const QUICK_EMOJIS = ['😊', '👍', '🙏', '🔥', '🚀', '✅', '⚠️', '❌', '📊', '📈', '📉', '💡', '🤖', '🛠️', '🔍', '📁', '🎯', '⏳', '🧠', '💬', '⭐', '🎉', '❤️', '👀'];

export default function App() {
  const riya = useRiyaDashboard();

  const [activeNav, setActiveNav] = useState<'home' | 'sessions' | 'workspace' | 'users' | 'search' | 'files' | 'inbox'>('home');
  const [desktop, setDesktop] = useState('RIYA-HOST');
  const [workspace, setWorkspace] = useState('workspace');
  const [checkout, setCheckout] = useState('Current checkout');
  const [promptText, setPromptText] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedModel, setSelectedModel] = useState<
    'Default (RIYA Core)' | 'Gemini Live / REST' | 'IntelligenceEngine (Multi-Step)'
  >('Default (RIYA Core)');
  const [skillFilter, setSkillFilter] = useState<
    'all' | 'native_script' | 'openclaw_catalog' | 'agency' | 'custodian' | 'learned_rule' | 'dot_agents_workflow'
  >('all');
  const [showManifests, setShowManifests] = useState(false);
  const [isVoiceActive, setIsVoiceActive] = useState(false);
  const [showProfileMenu, setShowProfileMenu] = useState(false);
  const [showAuthModal, setShowAuthModal] = useState(false);

  // Terminal input state
  const [terminalCmd, setTerminalCmd] = useState('');

  // Settings view state
  const [showSettings, setShowSettings] = useState(false);
  const [activeSettingTab, setActiveSettingTab] = useState<string>('profile');
  const [settingsSearchQuery, setSettingsSearchQuery] = useState('');
  const [memCat, setMemCat] = useState('notes');
  const [memKey, setMemKey] = useState('');
  const [memVal, setMemVal] = useState('');
  const [memBusy, setMemBusy] = useState(false);
  const [memError, setMemError] = useState('');

  // Connect a device modal state
  const [showConnectDeviceModal, setShowConnectDeviceModal] = useState(false);
  const [setupType, setSetupType] = useState<'full' | 'limited' | 'device'>('full');

  // Multi-Tab Right Panel State in Active Session (Default: terminal)
  const [rightPanelTab, setRightPanelTab] = useState<
    'terminal' | 'activity' | 'tasks' | 'files' | 'agents' | 'browser' | 'tools' | 'monitor'
  >('terminal');
  const [leftPanelWidthPercent, setLeftPanelWidthPercent] = useState<number>(50);
  const [isDraggingSplitter, setIsDraggingSplitter] = useState<boolean>(false);
  const [isRightCollapsed, setIsRightCollapsed] = useState<boolean>(false);
  const [fullScreenPane, setFullScreenPane] = useState<'none' | 'left' | 'right'>('none');

  const [showDropdown, setShowDropdown] = useState<'desktop' | 'workspace' | 'checkout' | 'model' | null>(null);

  const menuRef = useRef<HTMLDivElement>(null);
  const splitterRef = useRef<HTMLDivElement>(null);

  const displayName = riya.authSession?.username || (riya.demoMode ? 'Demo User' : 'Guest');
  const isAuthenticated = Boolean(riya.authSession);

  // Prompt authentication modal automatically once auth check completes if not authenticated and not in Demo Mode
  useEffect(() => {
    if (riya.authChecked && !riya.authSession && !riya.demoMode) {
      setShowAuthModal(true);
    }
    if (riya.authSession) {
      setShowAuthModal(false);
    }
  }, [riya.authChecked, riya.authSession, riya.demoMode]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setShowProfileMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowSettings(false);
        setIsVoiceActive(false);
        setShowConnectDeviceModal(false);
        setFullScreenPane('none');
        setShowAuthModal(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Mouse move handler for resizable split pane
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDraggingSplitter) return;
      const totalWidth = window.innerWidth - 64;
      const newLeftPx = e.clientX - 64;
      const percentage = Math.min(Math.max((newLeftPx / totalWidth) * 100, 20), 80);
      setLeftPanelWidthPercent(percentage);
    };

    const handleMouseUp = () => {
      setIsDraggingSplitter(false);
    };

    if (isDraggingSplitter) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    }
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDraggingSplitter]);

  const resolvedChatMode: 'auto' | 'chat' | 'intelligence' =
    selectedModel === 'Gemini Live / REST'
      ? 'chat'
      : selectedModel === 'IntelligenceEngine (Multi-Step)'
      ? 'intelligence'
      : 'auto';

  const handleFilesSelected = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    if (!isAuthenticated && !riya.demoMode) {
      setShowAuthModal(true);
      return;
    }
    setUploadError('');
    setUploadingAttachment(true);
    try {
      const uploaded: ChatAttachment[] = [];
      for (const f of Array.from(files)) {
        const saved = await riya.uploadAttachment(f);
        uploaded.push(saved);
      }
      setPendingAttachments((prev) => [...prev, ...uploaded]);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploadingAttachment(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSendPrompt = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!promptText.trim() && pendingAttachments.length === 0) return;
    if (!isAuthenticated && !riya.demoMode) {
      setShowAuthModal(true);
      return;
    }
    const msg = promptText.trim() || '(Attached file)';
    const atts = pendingAttachments;
    setPromptText('');
    setPendingAttachments([]);
    setShowEmojiPicker(false);
    setUploadError('');
    await riya.sendMessage(msg, {
      desktop,
      workspace,
      checkout,
      sessionId: riya.activeSession?.session_id,
      mode: resolvedChatMode,
      attachments: atts.length > 0 ? atts : undefined,
    });
  };

  const deleteSession = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    await riya.deleteSessionById(id);
  };

  const overallModeStatus = riya.demoMode
    ? 'MOCK'
    : isAuthenticated
    ? riya.backendStatus
    : 'UNAVAILABLE';

  // IF SETTINGS VIEW IS OPEN
  if (showSettings) {
    return (
      <div className="flex h-screen w-screen overflow-hidden bg-white text-[#1F1F1F] font-sans antialiased">
        <aside className="w-80 flex flex-col justify-between border-r border-slate-200 bg-[#FAFAFA] select-none h-full">
          <div>
            <div className="p-6 pb-4 flex items-center justify-between border-b border-slate-100">
              <button
                onClick={() => setShowSettings(false)}
                className="flex items-center gap-2 text-xs font-semibold text-slate-700 hover:text-slate-900 transition-colors cursor-pointer"
              >
                <span>← Back to app</span>
              </button>
              <span className="px-2 py-0.5 bg-slate-200 text-slate-600 rounded text-[10px] font-mono font-semibold">ESC</span>
            </div>

            <div className="p-6 pb-2">
              <h2 className="text-xl font-bold tracking-tight text-slate-900 mb-4">Settings</h2>

              <div className="flex items-center justify-between px-3 py-2 bg-white border border-slate-200 rounded-xl mb-4 shadow-xs">
                <div className="flex items-center gap-2.5">
                  <div className="w-6 h-6 bg-amber-400 rounded-lg flex items-center justify-center">
                    <Bot className="w-4 h-4 text-slate-900" />
                  </div>
                  <span className="text-xs font-semibold text-slate-800">
                    {riya.systemStatus?.assistant_name || 'RIYA'}
                  </span>
                </div>
                <StatusBadge status={overallModeStatus} />
              </div>

              <div className="relative mb-4">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={settingsSearchQuery}
                  onChange={(e) => setSettingsSearchQuery(e.target.value)}
                  placeholder="Search settings..."
                  className="w-full pl-9 pr-3 py-2 bg-white border border-slate-200 rounded-xl text-xs text-slate-900 placeholder:text-slate-400 outline-none focus:border-slate-400 transition-colors"
                />
              </div>
            </div>

            <div className="px-4 space-y-6 overflow-y-auto max-h-[calc(100vh-280px)] pb-6">
              <div className="space-y-1">
                {[
                  { id: 'ask', label: 'Ask Riya', icon: Bot },
                  { id: 'profile', label: 'Profile', icon: User },
                  { id: 'memory', label: 'Long-Term Memory', icon: FileText },
                  { id: 'appearance', label: 'Appearance', icon: Palette },
                  { id: 'notifications', label: 'Notifications', icon: Bell },
                ].map((item) => {
                  const Icon = item.icon;
                  const active = activeSettingTab === item.id;
                  return (
                    <button
                      key={item.id}
                      onClick={() => setActiveSettingTab(item.id)}
                      className={`w-full flex items-center gap-3 px-3 py-2 rounded-xl text-xs font-medium transition-colors cursor-pointer ${
                        active ? 'bg-slate-900 text-white font-semibold' : 'text-slate-600 hover:bg-slate-200/60'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>

              <div>
                <h3 className="px-3 text-[10px] font-bold tracking-wider text-slate-400 uppercase mb-2">Connections</h3>
                <div className="space-y-1">
                  {[
                    { id: 'gateway', label: 'Gateway', icon: Radio },
                    { id: 'channels', label: 'Channels', icon: Grid },
                    { id: 'communications', label: 'Communications', icon: MessageSquare },
                    { id: 'talk', label: 'Talk', icon: Mic },
                    { id: 'devices', label: 'Devices', icon: Laptop },
                    { id: 'cloud', label: 'Cloud environments', icon: Folder },
                  ].map((item) => {
                    const Icon = item.icon;
                    const active = activeSettingTab === item.id;
                    return (
                      <button
                        key={item.id}
                        onClick={() => setActiveSettingTab(item.id)}
                        className={`w-full flex items-center gap-3 px-3 py-2 rounded-xl text-xs font-medium transition-colors cursor-pointer ${
                          active ? 'bg-slate-900 text-white font-semibold' : 'text-slate-600 hover:bg-slate-200/60'
                        }`}
                      >
                        <Icon className="w-4 h-4" />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          <div className="p-4 border-t border-slate-200 bg-[#F5F7F8] flex items-center justify-between text-[11px] text-slate-500 font-mono">
            <span>{riya.health?.version || '1.0.0-b1'}</span>
            <span className="truncate">{riya.systemStatus?.platform || 'RIYA Hybrid Runtime'}</span>
          </div>
        </aside>

        <main className="flex-1 overflow-y-auto p-12 bg-white">
          <div className="max-w-3xl mx-auto">
            <div className="flex items-center justify-between mb-8 pb-6 border-b border-slate-100">
              <div>
                <h1 className="text-3xl font-bold tracking-tight text-slate-900 capitalize">
                  {activeSettingTab.replace('-', ' ')}
                </h1>
                <p className="text-sm text-slate-500 mt-1">
                  Manage your {activeSettingTab} status and RIYA integration settings.
                </p>
              </div>
              <button
                onClick={() => {
                  void riya.refreshHealth();
                  void riya.refreshOperationalData();
                }}
                className="p-2.5 rounded-full hover:bg-slate-100 text-slate-500 cursor-pointer"
                title="Refresh from RIYA backend"
              >
                <RefreshCw className="w-5 h-5" />
              </button>
            </div>
            {activeSettingTab === 'profile' && (
              <div className="space-y-6">
                <div className="bg-slate-50 border border-slate-200 rounded-3xl p-8 text-center">
                  <div className="w-20 h-20 rounded-full bg-teal-800 text-white font-bold text-2xl flex items-center justify-center mx-auto mb-3">
                    {displayName[0]?.toUpperCase() || 'O'}
                  </div>
                  <h3 className="text-xl font-bold text-slate-900">{displayName}</h3>
                  <span className="px-3 py-1 bg-amber-100 text-amber-900 font-semibold text-xs rounded-full mt-1.5 inline-block">
                    {riya.authSession?.role || (riya.demoMode ? 'Demo Mode' : 'Unauthenticated')}
                  </span>
                </div>
                <div className="bg-white border border-slate-200 rounded-2xl p-6 space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">Demo Mode</span>
                    <button
                      onClick={() => riya.toggleDemoMode(!riya.demoMode)}
                      className={`px-3 py-1.5 rounded-lg font-semibold cursor-pointer ${
                        riya.demoMode ? 'bg-amber-100 text-amber-900' : 'bg-slate-100 text-slate-700'
                      }`}
                    >
                      {riya.demoMode ? 'Enabled (MOCK)' : 'Disabled (Live Mode)'}
                    </button>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">Security Subsystem</span>
                    <StatusBadge status={riya.health?.security_subsystem || 'UNAVAILABLE'} />
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">WebSocket EventBus</span>
                    <StatusBadge status={riya.wsStatus} />
                  </div>
                </div>
              </div>
            )}
            {activeSettingTab === 'memory' && (
              <div className="space-y-6">
                <div className="flex items-center justify-between bg-slate-50 border border-slate-200 rounded-2xl p-4 text-xs">
                  <div>
                    <div className="font-semibold text-slate-900">Authoritative Memory Store</div>
                    <div className="text-slate-500 mt-0.5">
                      {riya.demoMode
                        ? 'Demo Mode: isolated mock memory preview (Live SQLite untouched).'
                        : `Backend SQLite (${riya.memoryData?.count ?? 0} entries synced)`}
                    </div>
                  </div>
                  <StatusBadge status={riya.demoMode ? 'MOCK' : (riya.memoryData?.status || 'UNAVAILABLE')} />
                </div>

                {!riya.demoMode && (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!memKey.trim() || !memVal.trim()) return;
                      setMemBusy(true);
                      setMemError('');
                      try {
                        await riya.rememberMemory(memCat, memKey.trim(), memVal.trim());
                        setMemKey('');
                        setMemVal('');
                      } catch (err) {
                        setMemError(err instanceof Error ? err.message : 'Could not save memory entry');
                      } finally {
                        setMemBusy(false);
                      }
                    }}
                    className="grid grid-cols-1 sm:grid-cols-4 gap-2 bg-white border border-slate-200 rounded-2xl p-4 text-xs"
                  >
                    <select
                      value={memCat}
                      onChange={(e) => setMemCat(e.target.value)}
                      className="px-2.5 py-2 border border-slate-200 rounded-lg bg-white text-slate-800"
                    >
                      <option value="notes">notes</option>
                      <option value="preferences">preferences</option>
                      <option value="learned_skills">learned_skills</option>
                      <option value="favorites">favorites</option>
                      <option value="locations">locations</option>
                      <option value="contact_details">contact_details</option>
                      <option value="identity">identity</option>
                    </select>
                    <input
                      value={memKey}
                      onChange={(e) => setMemKey(e.target.value)}
                      placeholder="Key (e.g. coding_style)"
                      className="px-2.5 py-2 border border-slate-200 rounded-lg text-slate-800"
                    />
                    <input
                      value={memVal}
                      onChange={(e) => setMemVal(e.target.value)}
                      placeholder="Value to remember..."
                      className="px-2.5 py-2 border border-slate-200 rounded-lg text-slate-800"
                    />
                    <button
                      type="submit"
                      disabled={memBusy || !memKey.trim() || !memVal.trim()}
                      className="px-3 py-2 bg-slate-900 text-white rounded-lg font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      {memBusy ? 'Saving...' : 'Remember'}
                    </button>
                  </form>
                )}

                {memError && (
                  <div
                    role="alert"
                    className="px-3.5 py-2.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 font-medium"
                  >
                    {memError}
                  </div>
                )}

                <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
                  {(riya.demoMode
                    ? [{ category: 'demo', key: 'mode', value: 'Isolated mock memory entry', updated: '2026-12-17' }]
                    : (riya.memoryData?.entries || [])
                  ).map((entry) => (
                    <div
                      key={`${entry.category}:${entry.key}`}
                      className="flex items-start justify-between gap-3 p-3 bg-white border border-slate-200 rounded-xl text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 bg-slate-100 text-slate-700 rounded font-mono text-[10px]">
                            {entry.category}
                          </span>
                          <span className="font-semibold text-slate-900">{entry.key}</span>
                          {entry.updated && <span className="text-[10px] text-slate-400">{entry.updated}</span>}
                        </div>
                        <p className="text-slate-600 mt-1 break-words">{entry.value}</p>
                      </div>
                      {!riya.demoMode && (
                        <button
                          onClick={async () => {
                            setMemError('');
                            try {
                              await riya.forgetMemory(entry.category, entry.key);
                            } catch (err) {
                              setMemError(err instanceof Error ? err.message : 'Could not delete memory entry');
                            }
                          }}
                          className="px-2 py-1 text-[11px] text-rose-600 hover:bg-rose-50 rounded-lg shrink-0 cursor-pointer"
                        >
                          Forget
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
            {activeSettingTab !== 'profile' && activeSettingTab !== 'memory' && (
              <div className="bg-slate-50 border border-slate-200 rounded-2xl p-8 space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-lg font-semibold text-slate-900 capitalize">{activeSettingTab} Status</h3>
                  <StatusBadge status={riya.systemStatus ? riya.systemStatus.status : overallModeStatus} />
                </div>
                <p className="text-sm text-slate-500">
                  {riya.systemStatus
                    ? `Connected to ${riya.systemStatus.assistant_name} (${riya.systemStatus.security_mode}) on ${riya.systemStatus.platform}.`
                    : 'Sign in to inspect live RIYA runtime configuration for this section.'}
                </p>
              </div>
            )}
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#F8F9FA] text-[#1F1F1F] font-sans antialiased selection:bg-amber-200">

      {/* 1. LEFT SIDEBAR */}
      <aside className="w-16 flex flex-col items-center justify-between py-3 bg-[#F1F3F4] border-r border-[#E0E0E0] select-none z-20 shrink-0">

        <div className="flex flex-col items-center gap-3 w-full">
          <button
            onClick={() => { riya.setActiveSession(null); setActiveNav('home'); }}
            className="w-10 h-10 rounded-xl bg-amber-400 flex items-center justify-center text-slate-900 shadow-sm hover:scale-105 transition-transform group relative cursor-pointer"
            title="RIYA Dashboard Home"
          >
            <div className="w-7 h-7 bg-amber-300 rounded-lg flex items-center justify-center">
              <Bot className="w-5 h-5 text-slate-900" />
            </div>
          </button>

          <button
            onClick={() => { riya.startNewSession(); setPromptText(''); }}
            className="w-10 h-10 rounded-xl bg-[#E8eaed] hover:bg-[#d8dbde] flex items-center justify-center text-slate-700 transition-colors group relative cursor-pointer mt-1"
            title="New Session"
          >
            <Plus className="w-5 h-5" />
          </button>

          <div className="w-8 h-[1px] bg-slate-300 my-1"></div>

          {[
            { id: 'home', icon: Home, label: 'Home Dashboard', badge: true },
            { id: 'sessions', icon: MessageSquare, label: 'Sessions & History' },
            { id: 'workspace', icon: Grid, label: 'Workspace Matrix' },
            { id: 'users', icon: Users, label: 'Agents & Specialists' },
            { id: 'search', icon: Search, label: 'Search Tools & Skills' },
            { id: 'files', icon: FileText, label: 'Workspace Files' },
          ].map((item) => {
            const Icon = item.icon;
            const isActive = activeNav === item.id && !riya.activeSession;
            return (
              <button
                key={item.id}
                onClick={() => {
                  setActiveNav(item.id as typeof activeNav);
                  riya.setActiveSession(null);
                  setShowProfileMenu(false);
                }}
                title={item.label}
                className={`w-10 h-10 rounded-xl flex items-center justify-center transition-all relative group cursor-pointer ${
                  isActive ? 'bg-amber-100 text-amber-900 font-semibold' : 'text-slate-600 hover:bg-[#E2E5E8]'
                }`}
              >
                <Icon className="w-5 h-5" />
                {item.badge && item.id === 'home' && riya.backendStatus !== 'LIVE' && (
                  <span className="absolute top-2.5 right-2.5 w-2 h-2 bg-red-500 rounded-full ring-2 ring-[#F1F3F4]"></span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex flex-col items-center gap-3 w-full relative" ref={menuRef}>
          <button
            onClick={() => setActiveNav('home')}
            className="w-10 h-10 rounded-xl flex items-center justify-center text-slate-600 hover:bg-[#E2E5E8] transition-colors relative group cursor-pointer"
            title="Overview"
          >
            <Home className="w-5 h-5" />
          </button>

          <button
            onClick={() => {
              setActiveNav('inbox');
              setShowProfileMenu((prev) => !prev);
            }}
            className={`w-10 h-10 rounded-xl flex items-center justify-center transition-colors relative group cursor-pointer ${
              showProfileMenu ? 'bg-slate-200 text-slate-900' : 'text-slate-600 hover:bg-[#E2E5E8]'
            }`}
            title="Notifications & Account"
          >
            <Inbox className="w-5 h-5" />
            {riya.events.length > 0 && (
              <span className="absolute -top-1 -right-1 bg-red-600 text-white text-[10px] font-bold w-4 h-4 rounded-full flex items-center justify-center">
                {Math.min(riya.events.length, 9)}
              </span>
            )}
          </button>

          <div className="relative cursor-pointer p-1">
            <button
              onClick={() => setShowProfileMenu((prev) => !prev)}
              className="w-9 h-9 rounded-full bg-teal-800 text-white font-bold flex items-center justify-center text-sm shadow-inner ring-2 ring-teal-500/40 relative group cursor-pointer"
              title="Account & Settings"
            >
              <span>{displayName[0]?.toUpperCase() || 'O'}</span>
              <span
                className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full ring-2 ring-[#F1F3F4] ${
                  isAuthenticated ? 'bg-emerald-500' : riya.demoMode ? 'bg-amber-400' : 'bg-slate-400'
                }`}
              ></span>
            </button>
          </div>

          {/* POPUP MENU */}
          {showProfileMenu && (
            <div className="absolute left-16 bottom-0 w-72 bg-white border border-slate-200 rounded-2xl shadow-2xl py-2 z-50 animate-in fade-in zoom-in-95 duration-150">
              <div className="px-4 py-2.5 flex items-center justify-between border-b border-slate-100">
                <div className="flex items-center gap-3">
                  <div className="w-6 h-6 rounded-full bg-teal-800 text-white text-xs font-bold flex items-center justify-center">
                    {displayName[0]?.toUpperCase() || 'O'}
                  </div>
                  <div>
                    <div className="text-sm font-semibold text-slate-900">{displayName}</div>
                    <div className="text-[10px] text-slate-500">
                      {riya.authSession?.role || (riya.demoMode ? 'Demo Mode' : 'Signed out')}
                    </div>
                  </div>
                </div>
                <StatusBadge status={overallModeStatus} />
              </div>

              <div className="py-1 text-slate-700 text-xs">
                <button
                  onClick={() => { setShowProfileMenu(false); setShowSettings(true); setActiveSettingTab('profile'); }}
                  className="w-full px-4 py-2 text-left hover:bg-slate-100 flex items-center justify-between transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <Settings className="w-4 h-4 text-slate-500" />
                    <span>Settings</span>
                  </div>
                  <span className="text-[10px] text-slate-400 font-mono bg-slate-100 px-1.5 py-0.5 rounded">Ctrl ⇧ ,</span>
                </button>

                <button
                  onClick={() => { setShowProfileMenu(false); setShowSettings(true); setActiveSettingTab('gateway'); }}
                  className="w-full px-4 py-2 text-left hover:bg-slate-100 flex items-center gap-3 transition-colors cursor-pointer"
                >
                  <RefreshCw className="w-4 h-4 text-slate-500" />
                  <span>Runtime Status</span>
                </button>

                <button
                  onClick={() => { setShowProfileMenu(false); setShowConnectDeviceModal(true); }}
                  className="w-full px-4 py-2 text-left hover:bg-slate-100 flex items-center gap-3 transition-colors cursor-pointer"
                >
                  <Laptop className="w-4 h-4 text-slate-500" />
                  <span>Connect a device</span>
                </button>
              </div>

              <div className="h-[1px] bg-slate-100 my-1"></div>

              <div className="py-1 text-slate-700 text-xs">
                {!isAuthenticated ? (
                  <button
                    onClick={() => { setShowProfileMenu(false); setShowAuthModal(true); }}
                    className="w-full px-4 py-2 text-left hover:bg-slate-100 flex items-center gap-3 transition-colors cursor-pointer text-slate-900 font-semibold"
                  >
                    <Lock className="w-4 h-4 text-amber-600" />
                    <span>Sign In to RIYA Backend</span>
                  </button>
                ) : (
                  <button
                    onClick={() => { setShowProfileMenu(false); void riya.logout(); }}
                    className="w-full px-4 py-2 text-left hover:bg-red-50 flex items-center gap-3 transition-colors cursor-pointer text-red-700"
                  >
                    <LogOut className="w-4 h-4" />
                    <span>Sign Out</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* MAIN CONTAINER */}
      <div className="flex-1 flex flex-col h-full overflow-hidden relative">

        {/* TOP RIGHT STATUS & MODE CONTROLS */}
        <div className="absolute top-4 right-6 z-10 flex items-center gap-2">
          <StatusBadge
            status={riya.demoMode ? 'MOCK' : riya.backendStatus}
            label={riya.demoMode ? 'DEMO (MOCK)' : `API: ${riya.backendStatus}`}
          />
          {isAuthenticated && !riya.demoMode && (
            <StatusBadge status={riya.wsStatus} label={`WS: ${riya.wsStatus}`} />
          )}
          <button
            onClick={() => riya.toggleDemoMode(!riya.demoMode)}
            className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors cursor-pointer ${
              riya.demoMode
                ? 'bg-amber-100 border-amber-300 text-amber-900'
                : 'bg-white/90 border-slate-200 text-slate-600 hover:bg-white'
            }`}
            title="Toggle explicit Demo Mode"
          >
            {riya.demoMode ? 'Exit Demo' : 'Demo Mode'}
          </button>
          {!isAuthenticated && !riya.demoMode && (
            <button
              onClick={() => setShowAuthModal(true)}
              className="px-3 py-1 rounded-full bg-slate-900 text-white text-[11px] font-semibold hover:bg-slate-800 cursor-pointer flex items-center gap-1"
            >
              <Lock className="w-3 h-3" />
              <span>Sign In</span>
            </button>
          )}
          <button
            onClick={() => setIsVoiceActive((v) => !v)}
            className="p-2.5 rounded-full bg-white/80 hover:bg-white text-slate-600 hover:text-slate-900 shadow-sm border border-slate-200/85 transition-all cursor-pointer group"
            title={isVoiceActive ? 'Voice Overlay Active' : 'Privacy / Stealth Toggle'}
          >
            <EyeOff className="w-4 h-4" />
          </button>
        </div>

        {/* ACTIVE SESSION VIEW: CHAT + RIGHT MULTI-TAB OPERATIONS PANEL */}
        {riya.activeSession ? (
          <div className="flex-1 flex flex-col h-full bg-white overflow-hidden">
            {/* Header bar */}
            <div className="px-6 py-3 border-b border-slate-200 flex items-center justify-between bg-slate-50/80 shrink-0 pr-96">
              <div className="flex items-center gap-4">
                <button
                  onClick={() => riya.setActiveSession(null)}
                  className="px-3 py-1.5 bg-white border border-slate-200 rounded-lg text-xs font-medium text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
                >
                  ← Back to Dashboard
                </button>
                <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <span
                    className={`w-2.5 h-2.5 rounded-full ${
                      riya.demoMode ? 'bg-amber-400' : 'bg-emerald-500 animate-pulse'
                    }`}
                  ></span>
                  {riya.activeSession.title}
                </h2>
              </div>
              <div className="flex items-center gap-3 text-xs text-slate-500">
                <span className="px-2 py-1 bg-slate-100 rounded-md font-mono">{riya.activeSession.desktop}</span>
                <span className="px-2 py-1 bg-slate-100 rounded-md font-mono">{riya.activeSession.workspace}</span>

                {/* Full screen toggles */}
                <div className="flex items-center gap-1 ml-2 bg-slate-200/60 p-0.5 rounded-lg">
                  {isRightCollapsed && (
                    <button
                      onClick={() => setIsRightCollapsed(false)}
                      className="px-2 py-1 rounded text-[10px] font-medium bg-amber-100 text-amber-900 hover:bg-amber-200 transition-colors cursor-pointer"
                      title="Show Operations Panel"
                    >
                      Show Panel
                    </button>
                  )}
                  <button
                    onClick={() => setFullScreenPane(fullScreenPane === 'left' ? 'none' : 'left')}
                    className={`px-2 py-1 rounded text-[10px] font-medium transition-colors cursor-pointer ${
                      fullScreenPane === 'left' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                    title="Fullscreen Chat"
                  >
                    Chat Max
                  </button>
                  <button
                    onClick={() => setFullScreenPane(fullScreenPane === 'right' ? 'none' : 'right')}
                    className={`px-2 py-1 rounded text-[10px] font-medium transition-colors cursor-pointer ${
                      fullScreenPane === 'right' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                    title="Fullscreen Operations Panel"
                  >
                    Panel Max
                  </button>
                </div>
              </div>
            </div>

            {/* DUAL PANE WORKSPACE (Chat Left + Multi-Tab Operations Panel Right) */}
            <div className="flex-1 flex overflow-hidden relative">

              {/* LEFT PANE: RIYA CHAT */}
              <div
                className={`flex flex-col h-full bg-white border-r border-slate-200 transition-all ${
                  fullScreenPane === 'left' ? 'w-full' : fullScreenPane === 'right' ? 'hidden' : ''
                }`}
                style={{
                  width:
                    fullScreenPane === 'left'
                      ? '100%'
                      : fullScreenPane === 'right'
                      ? '0%'
                      : isRightCollapsed
                      ? '100%'
                      : `${leftPanelWidthPercent}%`,
                }}
              >
                {/* Chat Messages */}
                <div className="flex-1 overflow-y-auto p-6 space-y-6">
                  {riya.chatError && (
                    <div className="px-4 py-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      <span>{riya.chatError}</span>
                    </div>
                  )}

                  {riya.activeSession.messages.map((msg) => {
                    const isErrorMessage =
                      msg.role !== 'user' && (msg.status === 'ERROR' || msg.metadata?.error_type === 'auth_error');
                    const isAuthError = msg.metadata?.error_type === 'auth_error';
                    return (
                    <div key={msg.message_id} className={`flex gap-4 ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                      {msg.role !== 'user' && (
                        <div
                          className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 shadow-sm ${
                            isErrorMessage ? 'bg-red-100 border border-red-200' : 'bg-amber-400'
                          }`}
                        >
                          {isErrorMessage ? (
                            <AlertTriangle className="w-4 h-4 text-red-600" />
                          ) : (
                            <Bot className="w-4 h-4 text-slate-900" />
                          )}
                        </div>
                      )}
                      <div
                        className={`max-w-xl rounded-2xl px-5 py-3.5 text-sm leading-relaxed ${
                          msg.role === 'user'
                            ? 'bg-slate-900 text-white rounded-br-none'
                            : isErrorMessage
                            ? 'bg-red-50 text-red-900 rounded-bl-none border border-red-200'
                            : 'bg-slate-100 text-slate-800 rounded-bl-none border border-slate-200/60'
                        }`}
                      >
                        {isErrorMessage && (
                          <div className="text-[11px] font-bold uppercase tracking-wide text-red-700 mb-1">
                            {isAuthError ? 'Gemini Authentication Error' : 'Error'}
                          </div>
                        )}
                        {Array.isArray(msg.metadata?.attachments) && (msg.metadata.attachments as ChatAttachment[]).length > 0 && (
                          <div className="flex flex-wrap gap-2 mb-2">
                            {(msg.metadata.attachments as ChatAttachment[]).map((att) => (
                              <AuthAttachmentView key={att.id} attachment={att} isUser={msg.role === 'user'} />
                            ))}
                          </div>
                        )}
                        <RichMessageContent content={msg.content} isUser={msg.role === 'user'} />
                        {msg.role !== 'user' && (
                          <ToolTraceAccordion
                            toolTrace={msg.metadata?.tool_trace as ToolTraceItem[] | undefined}
                            progressSteps={msg.metadata?.progress_steps as ProgressStepItem[] | undefined}
                            autoLearned={msg.metadata?.auto_learned as string | undefined}
                            activeAgents={msg.metadata?.active_agents as string[] | undefined}
                            pipelineStages={msg.metadata?.pipeline_stages as PipelineStageItem[] | undefined}
                            citations={msg.metadata?.citations as CitationItem[] | undefined}
                            verification={msg.metadata?.verification as VerificationSummary | undefined}
                            skillsMatched={msg.metadata?.skills_matched as MatchedSkillItem[] | undefined}
                          />
                        )}
                        {(() => {
                          const appr = msg.metadata?.approval_request as
                            | { request_id: string; description: string; target_entity: string; status?: string }
                            | undefined;
                          if (!appr?.request_id) return null;
                          const currState = riya.approvalStates[appr.request_id] || appr.status || 'pending';
                          const isBusy = Boolean(riya.approvalBusy[appr.request_id]);
                          const canApprove = Boolean(riya.authSession?.v1_permissions.approve);
                          return (
                            <div className="mt-3 p-3.5 bg-white border border-amber-300 rounded-xl space-y-2 text-xs text-slate-800 shadow-xs">
                              <div className="flex items-center justify-between gap-2">
                                <span className="flex items-center gap-1.5 font-bold text-slate-900">
                                  <Shield className="w-3.5 h-3.5 text-amber-600" />
                                  <span>Permission Gate ({appr.request_id})</span>
                                </span>
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                    currState === 'approved'
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : currState === 'rejected'
                                      ? 'bg-red-100 text-red-800'
                                      : 'bg-amber-100 text-amber-900'
                                  }`}
                                >
                                  {currState}
                                </span>
                              </div>
                              <p className="text-[11px] text-slate-600">{appr.description}</p>
                              <div className="text-[10px] font-mono text-slate-400 truncate">
                                Target: {appr.target_entity}
                              </div>
                              {currState === 'pending' && canApprove && (
                                <div className="flex items-center gap-2 pt-1">
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void riya.decideApproval(appr.request_id, 'approved', 'Approved by Boss in Dashboard')}
                                    className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 text-white rounded-lg text-[11px] font-semibold cursor-pointer"
                                  >
                                    {isBusy ? 'Starting...' : 'Approve & Run'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void riya.decideApproval(appr.request_id, 'rejected', 'Rejected by Boss in Dashboard')}
                                    className="px-3 py-1.5 bg-white hover:bg-red-50 border border-slate-300 text-red-700 rounded-lg text-[11px] font-semibold cursor-pointer"
                                  >
                                    Reject
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })()}
                        <div
                          className={`flex items-center gap-2 mt-2 text-[10px] ${
                            msg.role === 'user' ? 'text-slate-400 justify-end' : 'text-slate-500 justify-between'
                          }`}
                        >
                          <span>{new Date(msg.timestamp).toLocaleTimeString()}</span>
                          {msg.role !== 'user' && (
                            <span className="flex items-center gap-1.5">
                              {msg.engine && <span className="font-mono text-slate-400">{msg.engine}</span>}
                              <StatusBadge status={msg.status} />
                            </span>
                          )}
                        </div>
                      </div>
                      {msg.role === 'user' && (
                        <div className="w-8 h-8 rounded-full bg-teal-800 text-white font-bold flex items-center justify-center shrink-0 text-xs shadow-sm">
                          {displayName[0]?.toUpperCase() || 'O'}
                        </div>
                      )}
                    </div>
                    );
                  })}

                  {riya.chatSending && (() => {
                    const liveTaskEvents = riya.events
                      .filter((ev) => ev.event_type.startsWith('task.'))
                      .slice(0, 3);
                    const latestDesc = liveTaskEvents[0]?.payload?.description;
                    return (
                      <div className="flex gap-4 justify-start">
                        <div className="w-8 h-8 rounded-full bg-amber-400 flex items-center justify-center shrink-0 shadow-sm">
                          <Bot className="w-4 h-4 text-slate-900 animate-spin" />
                        </div>
                        <div className="rounded-2xl px-4 py-3 text-xs bg-slate-100 text-slate-700 border border-slate-200/80 space-y-1.5 min-w-[220px] max-w-[75%]">
                          <div className="flex items-center justify-between gap-3">
                            <span className="font-semibold text-slate-800">RIYA working...</span>
                            <span className="text-[10px] font-mono text-amber-700">executing</span>
                          </div>
                          {typeof latestDesc === 'string' && latestDesc && (
                            <div className="text-[11px] text-slate-600 font-mono truncate">{latestDesc}</div>
                          )}
                          <div className="h-1 w-full bg-slate-200 rounded-full overflow-hidden">
                            <div className="h-full w-2/3 bg-amber-500 rounded-full animate-pulse" />
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </div>

                {/* Chat Input Bar */}
                <div
                  className="p-4 border-t border-slate-200 bg-white relative"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    void handleFilesSelected(e.dataTransfer.files);
                  }}
                >
                  {uploadError && (
                    <div className="mb-2 text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-1.5 flex items-center justify-between">
                      <span>{uploadError}</span>
                      <button type="button" onClick={() => setUploadError('')} className="cursor-pointer">
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                  {(pendingAttachments.length > 0 || uploadingAttachment) && (
                    <div className="flex flex-wrap gap-2 mb-2">
                      {pendingAttachments.map((att) => (
                        <div
                          key={att.id}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-slate-100 border border-slate-200 rounded-lg text-[11px] text-slate-700"
                        >
                          <Paperclip className="w-3 h-3 text-slate-500" />
                          <span className="max-w-[160px] truncate">{att.name}</span>
                          <button
                            type="button"
                            onClick={() => setPendingAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                            className="text-slate-400 hover:text-red-600 cursor-pointer"
                            aria-label="Remove attachment"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                      {uploadingAttachment && (
                        <span className="text-[11px] text-amber-700 px-2 py-1">Uploading...</span>
                      )}
                    </div>
                  )}
                  {showEmojiPicker && (
                    <div className="absolute bottom-28 left-6 z-30 bg-white border border-slate-200 rounded-2xl shadow-lg p-2.5 grid grid-cols-8 gap-1">
                      {QUICK_EMOJIS.map((em) => (
                        <button
                          key={em}
                          type="button"
                          onClick={() => {
                            setPromptText((prev) => prev + em);
                            setShowEmojiPicker(false);
                          }}
                          className="w-8 h-8 hover:bg-slate-100 rounded-lg text-base flex items-center justify-center cursor-pointer"
                        >
                          {em}
                        </button>
                      ))}
                    </div>
                  )}
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept="image/*,audio/*,video/*,.pdf,.txt,.md,.csv,.json,.py,.js,.ts,.tsx,.html,.css,.log,.docx,.xlsx"
                    className="hidden"
                    onChange={(e) => void handleFilesSelected(e.target.files)}
                  />
                  <form
                    onSubmit={handleSendPrompt}
                    className="bg-white border border-slate-300 rounded-2xl p-3 shadow-sm focus-within:border-slate-500 transition-all"
                  >
                    <textarea
                      rows={2}
                      value={promptText}
                      onChange={(e) => setPromptText(e.target.value)}
                      onPaste={(e) => {
                        const items = Array.from(e.clipboardData?.items || []);
                        const pastedFiles = items
                          .filter((it) => it.kind === 'file')
                          .map((it) => it.getAsFile())
                          .filter((f): f is File => Boolean(f));
                        if (pastedFiles.length > 0) {
                          void handleFilesSelected(pastedFiles);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleSendPrompt();
                        }
                      }}
                      placeholder="Ask RIYA, paste or attach images/files, or use tools..."
                      className="w-full resize-none border-none outline-none text-slate-900 placeholder:text-slate-400 text-sm bg-transparent px-2"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 px-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <button
                          type="button"
                          onClick={() => fileInputRef.current?.click()}
                          className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-600 cursor-pointer shrink-0"
                          title="Attach image, audio, video, or document"
                          aria-label="Attach file"
                        >
                          <Paperclip className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowEmojiPicker((v) => !v)}
                          className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-600 cursor-pointer shrink-0"
                          title="Insert emoji"
                          aria-label="Insert emoji"
                        >
                          <Smile className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setRightPanelTab('files')}
                          className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-500 cursor-pointer shrink-0"
                          title="View Workspace Files"
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                        <span className="text-xs text-slate-500 font-medium px-2 py-1 bg-slate-100 rounded-md truncate max-w-[130px]">
                          {riya.activeSession.checkout}
                        </span>
                        <select
                          aria-label="Execution Mode"
                          value={selectedModel}
                          onChange={(e) =>
                            setSelectedModel(
                              e.target.value as
                                | 'Default (RIYA Core)'
                                | 'Gemini Live / REST'
                                | 'IntelligenceEngine (Multi-Step)',
                            )
                          }
                          className="text-xs text-slate-700 font-medium px-2 py-1 bg-slate-100 border border-slate-200 rounded-md outline-none cursor-pointer max-w-[155px] truncate"
                        >
                          <option value="Default (RIYA Core)">Auto (RIYA Core)</option>
                          <option value="Gemini Live / REST">Chat (Gemini)</option>
                          <option value="IntelligenceEngine (Multi-Step)">Intelligence (Plan)</option>
                        </select>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => setIsVoiceActive(true)}
                          className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-600 cursor-pointer"
                          title="Voice requires desktop JarvisLive audio loop"
                        >
                          <Mic className="w-4 h-4" />
                        </button>
                        <button
                          type="submit"
                          disabled={riya.chatSending || uploadingAttachment || (!promptText.trim() && pendingAttachments.length === 0)}
                          className="w-8 h-8 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 text-white rounded-xl flex items-center justify-center transition-colors shadow-sm cursor-pointer"
                        >
                          <ArrowUp className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </form>
                </div>
              </div>

              {/* SPLITTER DRAG BAR */}
              {!isRightCollapsed && fullScreenPane === 'none' && (
                <div
                  ref={splitterRef}
                  onMouseDown={() => setIsDraggingSplitter(true)}
                  className="w-1.5 bg-slate-200 hover:bg-amber-400 cursor-col-resize transition-colors flex items-center justify-center relative z-10"
                  title="Drag to resize panels"
                >
                  <div className="w-1 h-8 bg-slate-400 rounded-full"></div>
                </div>
              )}

              {/* RIGHT PANE: MULTI-TAB OPERATIONS PANEL */}
              <div
                className={`flex flex-col h-full bg-[#F8F9FA] transition-all relative ${
                  fullScreenPane === 'right' ? 'w-full' : fullScreenPane === 'left' ? 'hidden' : isRightCollapsed ? 'w-0 overflow-hidden' : ''
                }`}
                style={{
                  width:
                    fullScreenPane === 'right'
                      ? '100%'
                      : fullScreenPane === 'left'
                      ? '0%'
                      : isRightCollapsed
                      ? '0%'
                      : `${100 - leftPanelWidthPercent}%`,
                }}
              >
                {/* Top Toggle Hide / Expand button */}
                <button
                  onClick={() => setIsRightCollapsed(!isRightCollapsed)}
                  className="absolute top-2.5 right-4 z-20 p-1.5 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg text-slate-600 text-xs shadow-xs flex items-center gap-1 cursor-pointer"
                  title={isRightCollapsed ? 'Expand Panel' : 'Hide Panel'}
                >
                  {isRightCollapsed ? <ChevronLeft className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  <span>{isRightCollapsed ? 'Show Panel' : 'Hide'}</span>
                </button>

                {/* Multi-Tab Header Bar */}
                <div className="flex items-center gap-1 overflow-x-auto px-4 py-2 border-b border-slate-200 bg-[#F1F3F4] shrink-0 no-scrollbar pr-24">
                  {[
                    { id: 'terminal', label: 'Terminal', icon: TerminalIcon },
                    { id: 'activity', label: 'Live Activity', icon: Activity },
                    { id: 'tasks', label: 'Plan & Tasks', icon: CheckSquare },
                    { id: 'files', label: 'Files & Code', icon: Code },
                    { id: 'agents', label: 'Agents', icon: Bot },
                    { id: 'browser', label: 'Browser', icon: Globe },
                    { id: 'tools', label: 'API & Tools', icon: Wrench },
                    { id: 'monitor', label: 'System Monitor', icon: BarChart2 },
                  ].map((tab) => {
                    const Icon = tab.icon;
                    const isActive = rightPanelTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        onClick={() => setRightPanelTab(tab.id as typeof rightPanelTab)}
                        className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-medium transition-all shrink-0 cursor-pointer ${
                          isActive
                            ? 'bg-white text-slate-900 shadow-xs font-semibold ring-1 ring-slate-200/80'
                            : 'text-slate-600 hover:bg-slate-200/70'
                        }`}
                      >
                        <Icon className={`w-3.5 h-3.5 ${isActive ? 'text-amber-600' : 'text-slate-500'}`} />
                        <span>{tab.label}</span>
                      </button>
                    );
                  })}
                </div>

                {/* Tab Content Area */}
                <div className="flex-1 overflow-y-auto p-6 bg-white">

                  {/* 1. TERMINAL TAB */}
                  {rightPanelTab === 'terminal' && (
                    <div className="h-full flex flex-col font-mono text-xs bg-slate-950 text-emerald-400 p-5 rounded-2xl shadow-inner overflow-hidden">
                      <div className="flex items-center justify-between pb-3 border-b border-slate-800 text-slate-400 mb-3">
                        <span className="flex items-center gap-2">
                          <span className={`w-2.5 h-2.5 rounded-full ${riya.demoMode ? 'bg-amber-400' : 'bg-emerald-500 animate-pulse'}`}></span>
                          {riya.terminalSession
                            ? `riya-sandbox (${riya.terminalSession.working_dir})`
                            : 'RIYA Contained Terminal'}
                        </span>
                        <StatusBadge
                          status={
                            riya.demoMode
                              ? 'MOCK'
                              : riya.authSession?.v1_permissions.terminal
                              ? 'LIVE'
                              : 'BLOCKED'
                          }
                        />
                      </div>

                      {!riya.demoMode && !riya.authSession?.v1_permissions.terminal ? (
                        <div className="flex-1 flex flex-col items-center justify-center text-center text-slate-400 p-6">
                          <Shield className="w-8 h-8 text-amber-400 mb-2" />
                          <p className="text-slate-200 font-semibold mb-1">Admin Permission Required</p>
                          <p className="text-[11px] max-w-md">
                            Terminal execution requires an authenticated Admin session and enforces RIYA PolicyGate allowlisting. Arbitrary system shell access is blocked.
                          </p>
                        </div>
                      ) : (
                        <>
                          <div className="flex-1 overflow-y-auto space-y-2.5 select-text pb-3">
                            {riya.terminalLogs.length === 0 && (
                              <p className="text-slate-400">
                                # Safe diagnostic allowlist: pwd, whoami, ls, dir, python --version, pytest --version, git status, git branch, git log
                              </p>
                            )}
                            {riya.terminalLogs.map((entry) => (
                              <div key={entry.id} className="space-y-1">
                                {entry.command && (
                                  <div className="flex items-center justify-between text-slate-200">
                                    <span>$ {entry.command}</span>
                                    <span className="text-[10px] text-slate-500">[{entry.status}]</span>
                                  </div>
                                )}
                                {entry.stdout && <pre className="whitespace-pre-wrap text-emerald-400">{entry.stdout}</pre>}
                                {entry.stderr && <pre className="whitespace-pre-wrap text-red-400">{entry.stderr}</pre>}
                              </div>
                            ))}
                            {riya.terminalError && <p className="text-red-400">{riya.terminalError}</p>}
                          </div>

                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (!terminalCmd.trim() || riya.terminalBusy) return;
                              const cmd = terminalCmd;
                              setTerminalCmd('');
                              void riya.runTerminal(cmd);
                            }}
                            className="flex items-center gap-2 pt-3 border-t border-slate-800"
                          >
                            <span className="text-emerald-500">$</span>
                            <input
                              type="text"
                              value={terminalCmd}
                              onChange={(e) => setTerminalCmd(e.target.value)}
                              placeholder="Enter allowlisted diagnostic command (e.g. pwd, git status)..."
                              className="flex-1 bg-transparent text-slate-100 placeholder:text-slate-600 outline-none"
                            />
                            <button
                              type="submit"
                              disabled={riya.terminalBusy || !terminalCmd.trim()}
                              className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 text-white rounded text-[11px] font-sans font-semibold cursor-pointer"
                            >
                              {riya.terminalBusy ? 'Running...' : 'Run'}
                            </button>
                          </form>
                        </>
                      )}
                    </div>
                  )}

                  {/* 2. LIVE ACTIVITY TAB */}
                  {rightPanelTab === 'activity' && (
                    <div className="space-y-4">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-bold text-slate-900">Real-Time EventBus Stream</h3>
                        <StatusBadge status={riya.demoMode ? 'MOCK' : riya.wsStatus} />
                      </div>
                      {riya.events.length === 0 ? (
                        <div className="p-8 bg-slate-50 border border-slate-200 rounded-xl text-center text-xs text-slate-500">
                          No live EventBus events recorded yet. Send a message or run a task to observe real-time events.
                        </div>
                      ) : (
                        [...riya.events].reverse().slice(0, 50).map((ev) => (
                          <div
                            key={ev.event_id}
                            className="flex items-start justify-between gap-3 p-3.5 bg-slate-50 border border-slate-200/80 rounded-xl text-xs"
                          >
                            <div className="space-y-1 min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-mono text-slate-400">
                                  {ev.timestamp ? new Date(ev.timestamp).toLocaleTimeString() : '--:--'}
                                </span>
                                <span className="font-semibold text-slate-900">{ev.event_type}</span>
                              </div>
                              <pre className="text-[11px] text-slate-600 font-mono whitespace-pre-wrap break-all">
                                {JSON.stringify(ev.payload)}
                              </pre>
                            </div>
                            <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 rounded-md font-semibold shrink-0">
                              EVENT
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {/* 3. PLAN & TASKS TAB */}
                  {rightPanelTab === 'tasks' && (
                    <div className="space-y-4">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-bold text-slate-900">Execution Plans & Task Progress</h3>
                        <StatusBadge status={riya.demoMode ? 'MOCK' : riya.tasksData?.status || 'UNAVAILABLE'} />
                      </div>
                      {!riya.tasksData || riya.tasksData.tasks.length === 0 ? (
                        <div className="p-8 bg-slate-50 border border-slate-200 rounded-xl text-center text-xs text-slate-500">
                          No active or recent tasks in RIYA TaskProgressManager.
                        </div>
                      ) : (
                        riya.tasksData.tasks.map((task) => (
                          <div key={task.task_id} className="p-4 bg-white border border-slate-200 rounded-xl space-y-3 text-xs">
                            <div className="flex items-center justify-between">
                              <div>
                                <span className="font-mono text-[10px] text-slate-400">{task.task_id}</span>
                                <h4 className="font-semibold text-slate-900">{task.description}</h4>
                              </div>
                              <span className="px-2 py-0.5 bg-slate-100 text-slate-700 rounded font-semibold uppercase">
                                {task.status}
                              </span>
                            </div>
                            {task.plan?.steps && (
                              <div className="space-y-1.5 pt-2 border-t border-slate-100">
                                {task.plan.steps.map((st) => (
                                  <div key={st.step_id} className="flex items-center gap-2.5">
                                    <div
                                      className={`w-4 h-4 rounded flex items-center justify-center shrink-0 ${
                                        st.status === 'completed'
                                          ? 'bg-emerald-600 text-white'
                                          : 'border border-slate-300'
                                      }`}
                                    >
                                      {st.status === 'completed' && <Check className="w-3 h-3" />}
                                    </div>
                                    <span className={st.status === 'completed' ? 'line-through text-slate-400' : 'text-slate-800'}>
                                      {st.name} ({st.assigned_agent})
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {/* 4. FILES & CODE TAB */}
                  {rightPanelTab === 'files' && (
                    <div className="space-y-3 font-mono text-xs">
                      <div className="flex items-center justify-between font-sans mb-2">
                        <div>
                          <h3 className="text-sm font-bold text-slate-900">Authorized Workspace Files</h3>
                          <span className="text-[11px] text-slate-500">
                            /{riya.filesData?.root_label || 'RIYA'}{riya.currentSubpath ? `/${riya.currentSubpath}` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          {riya.currentSubpath && (
                            <button
                              onClick={() => {
                                const parts = riya.currentSubpath.split('/').filter(Boolean);
                                parts.pop();
                                void riya.browseFiles(parts.join('/'));
                              }}
                              className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 rounded text-[11px] font-semibold text-slate-700 cursor-pointer"
                            >
                              ↑ Up
                            </button>
                          )}
                          <StatusBadge status={riya.demoMode ? 'MOCK' : riya.filesData?.status || 'UNAVAILABLE'} />
                        </div>
                      </div>

                      {!riya.filesData || riya.filesData.files.length === 0 ? (
                        <div className="p-6 bg-slate-50 border border-slate-200 rounded-xl text-center text-slate-500 font-sans">
                          No files listed (requires authorization or directory is empty).
                        </div>
                      ) : (
                        riya.filesData.files.map((file) => (
                          <div
                            key={file.path}
                            onClick={() => {
                              if (file.kind === 'directory') {
                                void riya.browseFiles(file.path);
                              }
                            }}
                            className={`flex items-center justify-between p-3 bg-slate-50 border border-slate-200/80 rounded-xl ${
                              file.kind === 'directory' ? 'hover:bg-amber-50/50 cursor-pointer' : ''
                            }`}
                          >
                            <span className="flex items-center gap-2 text-slate-700">
                              {file.kind === 'directory' ? (
                                <Folder className="w-4 h-4 text-amber-600" />
                              ) : (
                                <FileText className="w-4 h-4 text-slate-500" />
                              )}
                              {file.name}
                            </span>
                            <span className="text-[10px] text-slate-400">
                              {file.kind === 'directory' ? 'DIR' : `${file.size} B`}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {/* 5. AGENTS TAB */}
                  {rightPanelTab === 'agents' && (
                    <div className="space-y-4">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-bold text-slate-900">RIYA Agents, Modules & .agents Definitions</h3>
                        <StatusBadge status={riya.demoMode ? 'MOCK' : riya.agentsData?.status || 'UNAVAILABLE'} />
                      </div>

                      {riya.agentsData ? (
                        <>
                          {/* Primary Executable Agent */}
                          <div className="p-4 bg-amber-50/50 border border-amber-200 rounded-xl space-y-2 text-xs">
                            <div className="flex items-center justify-between">
                              <div>
                                <h4 className="text-sm font-bold text-slate-900">{riya.agentsData.primary_agent.name}</h4>
                                <p className="text-slate-600">{riya.agentsData.primary_agent.role}</p>
                              </div>
                              <span className="px-2.5 py-1 bg-emerald-100 text-emerald-800 rounded-full text-[11px] font-bold">
                                {riya.agentsData.primary_agent.status} · EXECUTABLE
                              </span>
                            </div>
                            <div className="grid grid-cols-2 gap-2 text-[11px] text-slate-600 pt-1">
                              <div><span className="font-semibold">Source:</span> <span className="font-mono">{riya.agentsData.primary_agent.source}</span></div>
                              <div><span className="font-semibold">Registration:</span> {riya.agentsData.primary_agent.registration_status || 'registered_primary'}</div>
                              <div><span className="font-semibold">Capabilities:</span> {(riya.agentsData.primary_agent.capabilities || []).join(', ') || 'conversational_ai'}</div>
                              <div><span className="font-semibold">Permissions:</span> {riya.agentsData.primary_agent.permission_requirements || 'PermissionManager + PolicyGate'}</div>
                              <div className="col-span-2"><span className="font-semibold">Required Tools:</span> {(riya.agentsData.primary_agent.required_tools || riya.agentsData.primary_agent.tools_used).join(', ')}</div>
                            </div>
                          </div>

                          {/* Declarative .agents Definitions */}
                          {riya.agentsData.dot_agents_definitions && riya.agentsData.dot_agents_definitions.length > 0 && (
                            <div>
                              <div className="flex items-center justify-between mb-2">
                                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                                  .agents Declarative Definitions ({riya.agentsData.dot_agents_definitions.length} · Non-Executable Guidance)
                                </h4>
                                {riya.agentsData.dot_agents_summary && (
                                  <span className="text-[10px] text-slate-500 font-mono">
                                    {riya.agentsData.dot_agents_summary.skills_exact_duplicates} dup skipped · {riya.agentsData.dot_agents_summary.extensions_duplicate_with_openclaw} ext dup
                                  </span>
                                )}
                              </div>
                              <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                                {riya.agentsData.dot_agents_definitions.map((da) => (
                                  <div key={da.agent_id} className="p-3 bg-white border border-slate-200 rounded-xl text-xs space-y-1.5">
                                    <div className="flex items-center justify-between gap-2">
                                      <div>
                                        <span className="font-semibold text-slate-900">{da.name}</span>
                                        <span className="ml-2 font-mono text-[10px] text-slate-400">{da.source}</span>
                                      </div>
                                      <div className="flex items-center gap-1.5 shrink-0">
                                        {da.duplicate_of && (
                                          <span className="px-1.5 py-0.5 bg-amber-100 text-amber-800 rounded text-[10px] font-semibold">
                                            Overlap: {da.duplicate_of}
                                          </span>
                                        )}
                                        <span className="px-2 py-0.5 bg-slate-100 text-slate-700 rounded text-[10px] font-semibold">
                                          {da.status} · Non-Executable
                                        </span>
                                      </div>
                                    </div>
                                    <p className="text-[11px] text-slate-600">{da.role}</p>
                                    <div className="grid grid-cols-2 gap-1.5 text-[10px] text-slate-500">
                                      <div><span className="font-semibold">Registration:</span> {da.registration_status}</div>
                                      <div><span className="font-semibold">Execution:</span> {da.executable ? 'Executable' : 'Guidance Only'}</div>
                                      <div><span className="font-semibold">Capabilities:</span> {(da.capabilities || []).join(', ')}</div>
                                      <div><span className="font-semibold">Required Tools:</span> {(da.required_tools || []).join(', ')}</div>
                                      <div className="col-span-2"><span className="font-semibold">Permissions:</span> {da.permission_requirements}</div>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          <div>
                            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">
                              Logical Telemetry Nodes ({riya.agentsData.logical_telemetry_nodes.length} · Non-Executable)
                            </h4>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                              {riya.agentsData.logical_telemetry_nodes.map((node) => (
                                <div key={node.agent_id} className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs space-y-1">
                                  <div className="flex items-center justify-between">
                                    <span className="font-semibold text-slate-900">{node.name}</span>
                                    <span className="text-[10px] px-2 py-0.5 bg-slate-200 text-slate-700 rounded">
                                      {node.status} · Logical
                                    </span>
                                  </div>
                                  <p className="text-[11px] text-slate-500">{node.role}</p>
                                  <div className="text-[10px] text-slate-400">
                                    Tools: {(node.required_tools || node.tools_used).join(', ') || 'none'} · {node.permission_requirements || 'PermissionManager'}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>

                          <div>
                            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">
                              Intelligence Modules ({riya.agentsData.intelligence_modules.length}) & Agency Guides ({riya.agentsData.agency_library_summary.count})
                            </h4>
                            <div className="space-y-1.5">
                              {riya.agentsData.intelligence_modules.map((mod) => (
                                <div key={mod.agent_id} className="px-3 py-2 bg-white border border-slate-200 rounded-lg flex items-center justify-between text-xs">
                                  <span className="font-medium text-slate-800">{mod.name}</span>
                                  <span className="font-mono text-[10px] text-slate-400">{mod.source}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        </>
                      ) : (
                        <div className="p-6 bg-slate-50 border border-slate-200 rounded-xl text-center text-xs text-slate-500">
                          Agent registry unavailable. Sign in to load live registry state.
                        </div>
                      )}
                    </div>
                  )}

                  {/* 6. BROWSER TAB */}
                  {rightPanelTab === 'browser' && (
                    <div className="h-full flex flex-col bg-slate-50 border border-slate-200 rounded-2xl overflow-hidden">
                      <div className="px-4 py-2 bg-slate-100 border-b border-slate-200 flex items-center justify-between text-xs text-slate-600">
                        <div className="flex items-center gap-2">
                          <div className="flex gap-1.5">
                            <span className="w-3 h-3 rounded-full bg-red-400 inline-block"></span>
                            <span className="w-3 h-3 rounded-full bg-amber-400 inline-block"></span>
                            <span className="w-3 h-3 rounded-full bg-emerald-400 inline-block"></span>
                          </div>
                          <span className="font-mono text-[11px] text-slate-600">
                            actions/browser_control.py (Playwright / CDP)
                          </span>
                        </div>
                        <StatusBadge status={riya.demoMode ? 'MOCK' : riya.browserCap?.status || 'UNAVAILABLE'} />
                      </div>
                      <div className="flex-1 flex items-center justify-center p-8 text-center text-slate-500">
                        <div className="space-y-2 max-w-md">
                          <Globe className="w-12 h-12 text-slate-300 mx-auto mb-3" />
                          <p className="text-sm font-semibold text-slate-800">RIYA Browser Automation Status</p>
                          <p className="text-xs text-slate-500">
                            {riya.browserCap?.notes || 'Sign in to inspect Playwright and Chrome CDP capability status.'}
                          </p>
                          {riya.browserCap && (
                            <div className="space-y-2 pt-2">
                              <div className="flex flex-wrap items-center justify-center gap-3 text-[11px] font-mono">
                                <span>Playwright: {riya.browserCap.playwright_installed ? 'Installed' : 'Missing'}</span>
                                <span>·</span>
                                <span>CDP: {riya.browserCap.cdp_reachable ? 'Reachable' : 'Not connected'}</span>
                                <span>·</span>
                                <span>Sessions: {riya.browserCap.active_sessions}</span>
                              </div>
                              {riya.browserCap.playwright_mcp && (
                                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-left space-y-2">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-[11px] font-semibold text-slate-800">
                                      {riya.browserCap.playwright_mcp.package || '@playwright/mcp'}
                                    </span>
                                    <StatusBadge status={(riya.browserCap.playwright_mcp.status as any) || 'UNAVAILABLE'} />
                                  </div>
                                  <div className="text-[10px] font-mono text-slate-500">
                                    Connected: {riya.browserCap.playwright_mcp.connected_to_riya ? 'Yes' : 'No'} · Tools discovered: {riya.browserCap.playwright_mcp.tool_count}
                                  </div>
                                  {riya.browserCap.playwright_mcp.last_error && (
                                    <div className="text-[10px] text-red-600 font-mono">
                                      Error: {riya.browserCap.playwright_mcp.last_error}
                                    </div>
                                  )}
                                  {riya.browserCap.playwright_mcp.tools?.length > 0 && (
                                    <div className="flex flex-wrap gap-1 pt-1">
                                      {riya.browserCap.playwright_mcp.tools.map((t) => (
                                        <span key={t} className="px-1.5 py-0.5 bg-white border border-slate-200 rounded text-[9px] font-mono text-slate-700">
                                          {t}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* 7. API & TOOLS TAB */}
                  {rightPanelTab === 'tools' && (
                    <div className="space-y-5">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900">Providers, MCP, Tools, Plugins & Skills</h3>
                        <div className="flex items-center gap-2">
                          {!riya.demoMode && (
                            <button
                              type="button"
                              disabled={riya.probingProviders}
                              onClick={() => void riya.probeProviders(true)}
                              className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 disabled:bg-slate-50 border border-slate-200 rounded-lg text-[11px] font-semibold text-slate-700 flex items-center gap-1.5 cursor-pointer"
                              title="Verify Gemini REST & Live connectivity"
                            >
                              <RefreshCw className={`w-3 h-3 ${riya.probingProviders ? 'animate-spin' : ''}`} />
                              <span>{riya.probingProviders ? 'Probing...' : 'Verify Providers'}</span>
                            </button>
                          )}
                          <StatusBadge status={riya.demoMode ? 'MOCK' : riya.toolsData?.status || 'UNAVAILABLE'} />
                        </div>
                      </div>

                      {riya.systemStatus && (
                        <div className="space-y-2">
                          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">Model & Speech Providers</h4>
                          {riya.systemStatus.providers.map((p) => (
                            <div key={p.id} className="p-3 bg-white border border-slate-200 rounded-xl flex items-start justify-between gap-3 text-xs">
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <h5 className="font-semibold text-slate-900">{p.name}</h5>
                                  {p.model && (
                                    <span className="font-mono text-[10px] px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded">
                                      {p.model}
                                    </span>
                                  )}
                                  {p.source && p.source !== 'none' && (
                                    <span className="font-mono text-[10px] px-1.5 py-0.5 bg-amber-50 text-amber-800 rounded">
                                      key: {p.source}
                                    </span>
                                  )}
                                  {typeof p.latency_ms === 'number' && (
                                    <span className="font-mono text-[10px] text-slate-400">{p.latency_ms} ms</span>
                                  )}
                                </div>
                                <div className="text-[11px] text-slate-500">{p.notes}</div>
                                {p.error && p.error !== p.notes && (
                                  <div className="text-[11px] text-red-600">{p.error}</div>
                                )}
                                {p.last_checked && (
                                  <div className="text-[10px] font-mono text-slate-400">
                                    Checked: {new Date(p.last_checked).toLocaleTimeString()}
                                  </div>
                                )}
                              </div>
                              <StatusBadge status={p.status} />
                            </div>
                          ))}
                        </div>
                      )}

                      {riya.systemStatus?.mcp && (
                        <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between text-xs">
                          <div>
                            <h4 className="font-semibold text-slate-900">MCP Integration Status</h4>
                            <p className="text-[11px] text-slate-500 mt-0.5">{riya.systemStatus.mcp.notes}</p>
                          </div>
                          <StatusBadge status={riya.systemStatus.mcp.status} />
                        </div>
                      )}

                      {riya.toolsData && riya.pluginsData && riya.skillsData && (
                        <div className="grid grid-cols-3 gap-3 text-xs">
                          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                            <span className="text-slate-500">Operational Tools</span>
                            <div className="text-lg font-bold text-slate-900 mt-0.5">
                              {riya.toolsData.counts.total_operational}
                            </div>
                            <span className={`text-[10px] ${riya.toolsData.counts.rejected > 0 ? 'text-red-600 font-semibold' : 'text-slate-400'}`}>
                              {riya.toolsData.counts.rejected} rejected
                            </span>
                          </div>
                          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                            <span className="text-slate-500">Python Plugins</span>
                            <div className="text-lg font-bold text-slate-900 mt-0.5">
                              {riya.pluginsData.counts.python_plugins_enabled} / {riya.pluginsData.counts.python_plugins}
                            </div>
                            <span className="text-[10px] text-slate-400">
                              +{riya.pluginsData.counts.openclaw_manifests} manifests (not installed)
                            </span>
                          </div>
                          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                            <span className="text-slate-500">Skills Indexed</span>
                            <div className="text-lg font-bold text-slate-900 mt-0.5">
                              {riya.skillsData.counts.total + (riya.agentsData?.agency_library_summary?.count ?? 0)}
                            </div>
                            <span className="text-[10px] text-slate-400">
                              {riya.skillsData.counts.executable} exec · {riya.agentsData?.agency_library_summary?.count ?? 0} agency guides
                            </span>
                          </div>
                        </div>
                      )}

                      {/* Rejected Tools Section (never hidden) */}
                      {riya.toolsData && (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between">
                            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                              Rejected / Broken Tools ({riya.toolsData.rejected.length})
                            </h4>
                            <StatusBadge status={riya.toolsData.rejected.length > 0 ? 'DEGRADED' : 'LIVE'} label={riya.toolsData.rejected.length > 0 ? `${riya.toolsData.rejected.length} REJECTED` : '0 REJECTED'} />
                          </div>
                          {riya.toolsData.rejected.length === 0 ? (
                            <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-[11px] text-slate-500">
                              All discovered actions and plugins passed validation cleanly.
                            </div>
                          ) : (
                            <div className="space-y-1.5">
                              {riya.toolsData.rejected.map((rej) => (
                                <div key={`${rej.file}-${rej.name}`} className="px-3 py-2 bg-red-50/70 border border-red-200 rounded-lg flex items-center justify-between gap-2 text-xs">
                                  <div className="min-w-0">
                                    <span className="font-mono font-semibold text-red-900">{rej.name}</span>
                                    <span className="text-[10px] text-red-700 ml-2">{rej.file}</span>
                                    <div className="text-[11px] text-red-700 truncate">{rej.error}</div>
                                  </div>
                                  <StatusBadge status="ERROR" label="REJECTED" />
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Registered Python Plugins & OpenClaw Manifests */}
                      {riya.pluginsData && (
                        <div className="space-y-2">
                          <div className="flex items-center justify-between">
                            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                              Registered Python Plugins ({riya.pluginsData.plugins.length}) & Catalog Manifests ({riya.pluginsData.manifests.length})
                            </h4>
                            <button
                              type="button"
                              onClick={() => setShowManifests((v) => !v)}
                              className="text-[11px] font-semibold text-slate-600 hover:text-slate-900 cursor-pointer"
                            >
                              {showManifests ? 'Hide Manifests' : `Show ${riya.pluginsData.manifests.length} Manifests`}
                            </button>
                          </div>
                          <div className="space-y-1.5">
                            {riya.pluginsData.plugins.map((pl) => (
                              <div key={pl.id} className="px-3 py-2 bg-white border border-slate-200 rounded-lg flex items-center justify-between gap-2 text-xs">
                                <div className="min-w-0">
                                  <div className="flex items-center gap-2">
                                    <span className="font-mono font-semibold text-slate-900">{pl.name}</span>
                                    <span className="text-[10px] font-mono text-slate-400">{pl.file_or_path}</span>
                                  </div>
                                  <p className="text-[11px] text-slate-500 truncate">{pl.error || pl.description}</p>
                                </div>
                                <StatusBadge status={pl.executable ? 'LIVE' : pl.valid ? 'DEGRADED' : 'ERROR'} label={pl.executable ? 'ENABLED' : pl.valid ? 'DISABLED' : 'INVALID'} />
                              </div>
                            ))}
                          </div>
                          {showManifests && (
                            <div className="max-h-40 overflow-y-auto space-y-1 pr-1 pt-1">
                              {riya.pluginsData.manifests.slice(0, 60).map((man) => (
                                <div key={man.id} className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between text-[11px]">
                                  <div className="min-w-0 truncate">
                                    <span className="font-mono font-semibold text-slate-700">{man.id}</span>
                                    <span className="text-slate-400 ml-2">{man.file_or_path}</span>
                                  </div>
                                  <StatusBadge status="NOT_AVAILABLE" label="MANIFEST ONLY" />
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Detailed Skills Categories */}
                      {riya.skillsData && (
                        <div className="space-y-2">
                          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                            Skills Inventory by Category
                          </h4>
                          <div className="flex flex-wrap gap-1.5">
                            {[
                              { id: 'all', label: `All (${riya.skillsData.counts.total ?? 0})` },
                              { id: 'native_script', label: `Native (${riya.skillsData.counts.native_script ?? 0})` },
                              { id: 'openclaw_catalog', label: `OpenClaw (${riya.skillsData.counts.openclaw_catalog ?? 0})` },
                              { id: 'agency', label: `Agency (${riya.agentsData?.agency_library_summary?.count ?? 0})` },
                              { id: 'custodian', label: `Custodian (${riya.skillsData.counts.custodian ?? 0})` },
                              { id: 'learned_rule', label: `Learned (${riya.skillsData.counts.learned_rule ?? 0})` },
                              { id: 'dot_agents_workflow', label: `.agents (${riya.skillsData.counts.dot_agents_rebranded ?? 0})` },
                            ].map((catTab) => (
                              <button
                                key={catTab.id}
                                type="button"
                                onClick={() => setSkillFilter(catTab.id as typeof skillFilter)}
                                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer transition-colors ${
                                  skillFilter === catTab.id
                                    ? 'bg-slate-900 text-white border-slate-900'
                                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                                }`}
                              >
                                {catTab.label}
                              </button>
                            ))}
                          </div>

                          {skillFilter === 'agency' ? (
                            <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between text-xs">
                                <div>
                                  <span className="font-semibold text-slate-900">
                                    Agency Specialist Guides ({riya.agentsData?.agency_library_summary?.count ?? 0})
                                  </span>
                                  <p className="text-[11px] text-slate-500">
                                    Read-only Markdown guides in vendor/agency-agents (consult_agency_specialist)
                                  </p>
                                </div>
                                <span className="text-[10px] px-2 py-0.5 bg-slate-200 text-slate-700 rounded font-semibold">
                                  GUIDANCE_ONLY
                                </span>
                              </div>
                              {Object.entries(riya.agentsData?.agency_library_summary?.divisions || {}).map(([div, cnt]) => (
                                <div key={div} className="px-3 py-2 bg-white border border-slate-200 rounded-lg flex items-center justify-between text-xs">
                                  <span className="font-mono font-semibold text-slate-800">{div}</span>
                                  <span className="text-[11px] text-slate-500">{cnt} guides · GUIDANCE_ONLY</span>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1">
                              {riya.skillsData.skills
                                .filter((s) => skillFilter === 'all' || s.category === skillFilter)
                                .slice(0, 120)
                                .map((sk) => (
                                  <div key={sk.skill_id} className="px-3 py-2 bg-white border border-slate-200 rounded-lg flex items-center justify-between gap-2 text-xs">
                                    <div className="min-w-0 pr-2">
                                      <div className="flex items-center gap-2 flex-wrap">
                                        <span className="font-mono font-semibold text-slate-900">{sk.skill_id}</span>
                                        <span className="text-[10px] px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded">
                                          {sk.category}
                                        </span>
                                        {sk.tool_name && (
                                          <span className="text-[10px] font-mono text-emerald-700">
                                            tool: {sk.tool_name}
                                          </span>
                                        )}
                                        {sk.rebranded_from && (
                                          <span className="text-[10px] text-amber-700">rebranded from {sk.rebranded_from}</span>
                                        )}
                                      </div>
                                      <p className="text-[11px] text-slate-500 truncate">{sk.description}</p>
                                    </div>
                                    <span
                                      className={`text-[10px] px-2 py-0.5 rounded font-semibold shrink-0 uppercase ${
                                        sk.executable
                                          ? 'bg-emerald-100 text-emerald-800'
                                          : sk.state === 'blocked_missing_binary'
                                          ? 'bg-red-100 text-red-800'
                                          : 'bg-slate-100 text-slate-700'
                                      }`}
                                    >
                                      {sk.executable ? 'EXECUTABLE' : sk.state}
                                    </span>
                                  </div>
                                ))}
                            </div>
                          )}
                        </div>
                      )}

                      {riya.toolsData && (
                        <div className="space-y-1.5">
                          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">Registered Tools ({riya.toolsData.tools.length})</h4>
                          <div className="max-h-60 overflow-y-auto space-y-1.5 pr-1">
                            {riya.toolsData.tools.map((tool) => (
                              <div key={tool.name} className="px-3 py-2 bg-white border border-slate-200 rounded-lg flex items-center justify-between text-xs">
                                <div>
                                  <span className="font-mono font-semibold text-slate-900">{tool.name}</span>
                                  <span className="text-[10px] text-slate-400 ml-2">{tool.source}</span>
                                </div>
                                <span className="text-[10px] px-2 py-0.5 bg-emerald-50 text-emerald-700 rounded font-semibold">
                                  {tool.risk_level || 'READY'}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* 8. SYSTEM MONITOR TAB */}
                  {rightPanelTab === 'monitor' && (
                    <div className="space-y-4">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-bold text-slate-900">System Telemetry & Runtime Health</h3>
                        <StatusBadge status={riya.demoMode ? 'MOCK' : riya.systemMetrics?.status || 'UNAVAILABLE'} />
                      </div>
                      {riya.systemMetrics ? (
                        <div className="grid grid-cols-2 gap-4">
                          <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl">
                            <span className="text-xs text-slate-500">CPU Usage</span>
                            <h4 className="text-xl font-bold text-slate-900 mt-1">
                              {riya.systemMetrics.cpu_percent !== null && riya.systemMetrics.cpu_percent !== undefined
                                ? `${riya.systemMetrics.cpu_percent}%`
                                : 'N/A'}
                            </h4>
                          </div>
                          <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl">
                            <span className="text-xs text-slate-500">Memory Usage</span>
                            <h4 className="text-xl font-bold text-slate-900 mt-1">
                              {riya.systemMetrics.ram_used_gb !== null && riya.systemMetrics.ram_total_gb !== null
                                ? `${riya.systemMetrics.ram_used_gb} GB / ${riya.systemMetrics.ram_total_gb} GB (${riya.systemMetrics.ram_percent}%)`
                                : 'N/A'}
                            </h4>
                          </div>
                          <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl">
                            <span className="text-xs text-slate-500">Uptime & Processes</span>
                            <h4 className="text-base font-bold text-slate-900 mt-1">
                              {riya.systemMetrics.uptime || 'N/A'} · {riya.systemMetrics.process_count ?? 'N/A'} procs
                            </h4>
                          </div>
                          <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl">
                            <span className="text-xs text-slate-500">Active Sessions / WS Clients</span>
                            <h4 className="text-base font-bold text-emerald-700 mt-1">
                              WS: {riya.systemMetrics.active_ws_clients} · Chat: {riya.systemMetrics.active_chat_sessions} · Term: {riya.systemMetrics.active_terminal_sessions}
                            </h4>
                          </div>
                        </div>
                      ) : (
                        <div className="p-8 bg-slate-50 border border-slate-200 rounded-xl text-center text-xs text-slate-500">
                          System metrics unavailable. Sign in to view live host telemetry.
                        </div>
                      )}
                    </div>
                  )}

                </div>
              </div>

            </div>
          </div>
        ) : (
          /* HOME DASHBOARD REFERENCE VIEW */
          <div className="flex-1 flex flex-col overflow-y-auto px-6 py-12">
            <div className="max-w-4xl mx-auto w-full flex flex-col items-center my-auto">

              <div className="relative mb-6 group">
                <div className="w-32 h-32 rounded-full bg-amber-400 flex items-center justify-center shadow-xl ring-8 ring-amber-400/20">
                  <div className="w-24 h-24 bg-amber-300 rounded-full flex flex-col items-center justify-center p-3 relative shadow-inner">
                    <div className="flex gap-4 mb-2">
                      <div className="w-3 h-3 bg-slate-900 rounded-full"></div>
                      <div className="w-3 h-3 bg-slate-900 rounded-full"></div>
                    </div>
                    <div className="w-8 h-3.5 border-b-2 border-slate-900 rounded-full"></div>
                    <div className="absolute -top-4 w-1.5 h-4 bg-slate-900 rounded-full">
                      <div className="absolute -top-1.5 -left-1 w-3.5 h-3.5 bg-amber-500 rounded-full animate-pulse"></div>
                    </div>
                  </div>
                </div>
              </div>

              <h1 className="text-3xl font-bold tracking-tight text-slate-900 mb-2">
                {riya.systemStatus?.assistant_name || 'RIYA'}
              </h1>
              <p className="text-slate-500 text-sm mb-8 text-center">
                Pick where this session works, then say what to do.
              </p>

              <div className="flex flex-wrap items-center justify-center gap-3 mb-6">
                <div className="relative">
                  <button
                    onClick={() => setShowDropdown(showDropdown === 'desktop' ? null : 'desktop')}
                    className="flex items-center gap-2 px-3.5 py-2 bg-white hover:bg-slate-50 border border-slate-200/90 rounded-xl text-xs font-medium text-slate-700 shadow-xs cursor-pointer"
                  >
                    <Home className="w-3.5 h-3.5 text-slate-500" />
                    <span>{desktop}</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400 ml-1" />
                  </button>
                  {showDropdown === 'desktop' && (
                    <div className="absolute top-full mt-1 left-0 w-56 bg-white border border-slate-200 rounded-xl shadow-xl py-2 z-30">
                      {['RIYA-HOST', 'LOCAL-WORKSTATION'].map((d) => (
                        <button
                          key={d}
                          onClick={() => { setDesktop(d); setShowDropdown(null); }}
                          className="w-full text-left px-4 py-2 text-xs hover:bg-slate-100 flex items-center justify-between text-slate-700"
                        >
                          <span>{d}</span>
                          {desktop === d && <Check className="w-3.5 h-3.5 text-slate-900" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="relative">
                  <button
                    onClick={() => setShowDropdown(showDropdown === 'workspace' ? null : 'workspace')}
                    className="flex items-center gap-2 px-3.5 py-2 bg-white hover:bg-slate-50 border border-slate-200/90 rounded-xl text-xs font-medium text-slate-700 shadow-xs cursor-pointer"
                  >
                    <Folder className="w-3.5 h-3.5 text-slate-500" />
                    <span>{workspace}</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400 ml-1" />
                  </button>
                  {showDropdown === 'workspace' && (
                    <div className="absolute top-full mt-1 left-0 w-56 bg-white border border-slate-200 rounded-xl shadow-xl py-2 z-30">
                      {['workspace', 'core-services', 'intelligence', 'security'].map((w) => (
                        <button
                          key={w}
                          onClick={() => { setWorkspace(w); setShowDropdown(null); }}
                          className="w-full text-left px-4 py-2 text-xs hover:bg-slate-100 flex items-center justify-between text-slate-700"
                        >
                          <span>{w}</span>
                          {workspace === w && <Check className="w-3.5 h-3.5 text-slate-900" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="relative">
                  <button
                    onClick={() => setShowDropdown(showDropdown === 'checkout' ? null : 'checkout')}
                    className="flex items-center gap-2 px-3.5 py-2 bg-white hover:bg-slate-50 border border-slate-200/90 rounded-xl text-xs font-medium text-slate-700 shadow-xs cursor-pointer"
                  >
                    <GitBranch className="w-3.5 h-3.5 text-slate-500" />
                    <span>{checkout}</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400 ml-1" />
                  </button>
                  {showDropdown === 'checkout' && (
                    <div className="absolute top-full mt-1 left-0 w-56 bg-white border border-slate-200 rounded-xl shadow-xl py-2 z-30">
                      {['Current checkout', 'main'].map((c) => (
                        <button
                          key={c}
                          onClick={() => { setCheckout(c); setShowDropdown(null); }}
                          className="w-full text-left px-4 py-2 text-xs hover:bg-slate-100 flex items-center justify-between text-slate-700"
                        >
                          <span>{c}</span>
                          {checkout === c && <Check className="w-3.5 h-3.5 text-slate-900" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {riya.chatError && (
                <div className="w-full mb-4 px-4 py-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">
                  {riya.chatError}
                </div>
              )}

              <form
                onSubmit={handleSendPrompt}
                className="w-full bg-white border border-slate-300/90 rounded-3xl p-4 shadow-xl focus-within:ring-2 focus-within:ring-amber-400/55 transition-all mb-12"
              >
                <textarea
                  rows={3}
                  value={promptText}
                  onChange={(e) => setPromptText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendPrompt();
                    }
                  }}
                  placeholder="What should this session work on?"
                  className="w-full resize-none border-none outline-none text-slate-900 placeholder:text-slate-400 text-base bg-transparent px-2 py-1"
                />
                <div className="flex items-center justify-between pt-3 border-t border-slate-100 px-2 flex-wrap gap-2">
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setShowSettings(true)}
                      className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center text-slate-600 cursor-pointer"
                      title="Open Settings"
                    >
                      <Plus className="w-4 h-4" />
                    </button>

                    <div className="relative">
                      <button
                        type="button"
                        onClick={() => setShowDropdown(showDropdown === 'model' ? null : 'model')}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-100 hover:bg-slate-200 text-xs font-medium text-slate-700 cursor-pointer"
                      >
                        <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
                        <span>{selectedModel}</span>
                        <ChevronDown className="w-3 h-3 text-slate-500" />
                      </button>

                      {showDropdown === 'model' && (
                        <div className="absolute bottom-full mb-1 left-0 w-56 bg-white border border-slate-200 rounded-xl shadow-xl py-2 z-30">
                          {[
                            'Default (RIYA Core)',
                            'Gemini Live / REST',
                            'IntelligenceEngine (Multi-Step)',
                          ].map((m) => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => {
                                setSelectedModel(
                                  m as 'Default (RIYA Core)' | 'Gemini Live / REST' | 'IntelligenceEngine (Multi-Step)',
                                );
                                setShowDropdown(null);
                              }}
                              className="w-full text-left px-4 py-2 text-xs hover:bg-slate-100 flex items-center justify-between text-slate-700"
                            >
                              <span>{m}</span>
                              {selectedModel === m && <Check className="w-3.5 h-3.5 text-slate-900" />}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setIsVoiceActive(true)}
                      className="p-2 hover:bg-slate-100 rounded-full text-slate-600 cursor-pointer"
                      title="Voice input"
                    >
                      <Mic className="w-4 h-4" />
                    </button>
                    <button
                      type="submit"
                      disabled={riya.chatSending || !promptText.trim()}
                      className={`w-9 h-9 rounded-full flex items-center justify-center transition-all ${
                        promptText.trim() && !riya.chatSending
                          ? 'bg-slate-900 text-white shadow-md cursor-pointer'
                          : 'bg-slate-200 text-slate-400 cursor-not-allowed'
                      }`}
                    >
                      <ArrowUp className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </form>

              <div className="w-full">
                <div className="flex items-center justify-between mb-4">
                  <h2 className="text-xs font-bold tracking-wider text-slate-500 uppercase">Recent Sessions</h2>
                  <span className="text-xs text-slate-400 font-medium">{riya.sessions.length} active logs</span>
                </div>

                {riya.sessions.length === 0 ? (
                  <div className="p-6 bg-white border border-slate-200/80 rounded-2xl text-center text-xs text-slate-500">
                    {isAuthenticated
                      ? 'No active RIYA chat sessions yet. Submit a prompt above to start a real session.'
                      : 'Sign in to view or create live RIYA sessions, or enable Demo Mode to preview static mock data.'}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {riya.sessions.map((session) => (
                      <div
                        key={session.session_id}
                        onClick={() => void riya.openSession(session.session_id)}
                        className="group flex items-center justify-between p-4 bg-white hover:bg-amber-50/40 border border-slate-200/80 hover:border-amber-300 rounded-2xl shadow-xs transition-all cursor-pointer"
                      >
                        <div className="flex items-center gap-4">
                          <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-900 flex items-center justify-center font-semibold">
                            <MessageSquare className="w-5 h-5 text-amber-800" />
                          </div>
                          <div>
                            <h3 className="text-sm font-semibold text-slate-900">{session.title}</h3>
                            <div className="flex items-center gap-2 mt-0.5 text-xs text-slate-500">
                              <span className="font-mono bg-slate-100 px-1.5 py-0.5 rounded">{session.desktop}</span>
                              <span>·</span>
                              <span className="font-mono bg-slate-100 px-1.5 py-0.5 rounded">{session.workspace}</span>
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-4">
                          <span className="text-xs text-slate-400 font-medium flex items-center gap-1">
                            <Clock className="w-3.5 h-3.5" />
                            {session.updated_at}
                          </span>
                          <button
                            onClick={(e) => void deleteSession(session.session_id, e)}
                            className="opacity-0 group-hover:opacity-100 p-2 hover:bg-red-100 text-red-600 rounded-lg transition-all cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

            </div>
          </div>
        )}

      </div>

      {/* AUTHENTICATION MODAL */}
      <AuthModal
        isOpen={showAuthModal}
        requires2fa={riya.requires2fa}
        loading={riya.authLoading}
        error={riya.authError}
        onStep1={riya.submitLoginStep1}
        onStep2={riya.submitLoginStep2}
        onEnableDemoMode={() => {
          riya.toggleDemoMode(true);
          setShowAuthModal(false);
        }}
        onClose={() => setShowAuthModal(false)}
      />

      {/* CONNECT A DEVICE MODAL */}
      {showConnectDeviceModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-3xl max-w-xl w-full p-8 shadow-2xl relative animate-in fade-in zoom-in-95 duration-200">
            <div className="absolute top-6 right-6 flex items-center gap-2">
              <button onClick={() => setShowConnectDeviceModal(false)} className="p-1.5 hover:bg-slate-100 rounded-full text-slate-500 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <h2 className="text-xl font-bold text-slate-900 mb-1">Connect a device</h2>
            <p className="text-xs text-slate-500 mb-6">
              Remote device pairing uses RIYA's one-time QR/PIN flow on the desktop JarvisLive HUD.
            </p>
            <div className="space-y-3 mb-8">
              {[
                { id: 'full', title: 'Full access', desc: 'Use device tools and manage all settings and updates.' },
                { id: 'limited', title: 'Limited access', desc: 'Use device tools, chat, and approve requests.' },
                { id: 'device', title: 'Device', desc: 'Let agents run commands and use tools on this device.' },
              ].map((item) => (
                <div
                  key={item.id}
                  onClick={() => setSetupType(item.id as 'full' | 'limited' | 'device')}
                  className={`p-4 rounded-2xl border cursor-pointer flex items-start gap-3.5 ${
                    setupType === item.id ? 'border-red-500 bg-red-50/20' : 'border-slate-200'
                  }`}
                >
                  <div
                    className={`w-4 h-4 mt-0.5 rounded-full border flex items-center justify-center ${
                      setupType === item.id ? 'border-red-600' : 'border-slate-400'
                    }`}
                  >
                    {setupType === item.id && <div className="w-2 h-2 rounded-full bg-red-600"></div>}
                  </div>
                  <div>
                    <h4 className="text-sm font-semibold text-slate-900">{item.title}</h4>
                    <p className="text-xs text-slate-500 mt-0.5">{item.desc}</p>
                  </div>
                </div>
              ))}
            </div>
            <div className="flex items-center justify-between">
              <button onClick={() => setShowConnectDeviceModal(false)} className="px-5 py-2.5 text-xs font-semibold text-slate-700 cursor-pointer">
                Cancel
              </button>
              <button
                onClick={() => setShowConnectDeviceModal(false)}
                className="px-6 py-3 bg-[#C84B31] text-white rounded-xl text-xs font-semibold cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
