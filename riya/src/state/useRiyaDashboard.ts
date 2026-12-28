import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, clearAuthStorage, getStoredToken, riyaApi, setStoredToken } from '../api/client';
import { riyaWs } from '../api/ws';
import type {
  AgentsResponse,
  ApprovalRequestItem,
  AuthSessionInfo,
  BrowserCapabilityResponse,
  CapabilityState,
  ChatAttachment,
  ChatMessageItem,
  ChatSessionDetail,
  ChatSessionSummary,
  EventEnvelope,
  HealthResponse,
  MemoryListResponse,
  PluginsResponse,
  SkillsResponse,
  SystemMetricsResponse,
  SystemStatusResponse,
  TasksResponse,
  TerminalCommandResponse,
  TerminalSessionInfo,
  ToolsResponse,
  WorkspaceFilesResponse,
} from '../api/types';

export interface TerminalLogEntry {
  id: string;
  command?: string;
  stdout?: string;
  stderr?: string;
  status: string;
  duration_ms?: number;
}

const DEMO_SESSIONS: ChatSessionSummary[] = [
  {
    session_id: 'demo-1',
    title: 'ui-g4 (Demo)',
    desktop: 'DESKTOP-DEMO',
    workspace: 'workspace',
    checkout: 'Current checkout',
    owner_username: 'demo',
    created_at: new Date().toISOString(),
    updated_at: '7d ago',
    message_count: 2,
    last_message_preview: 'Demo Mode: Static preview session (not connected to live RIYA runtime).',
  },
  {
    session_id: 'demo-2',
    title: 'ollm-main-gateway-final-test-2 (Demo)',
    desktop: 'DESKTOP-DEMO',
    workspace: 'workspace',
    checkout: 'feature/gateway',
    owner_username: 'demo',
    created_at: new Date().toISOString(),
    updated_at: '13d ago',
    message_count: 2,
    last_message_preview: 'Demo Mode: Static preview session.',
  },
];

const ACTIVE_SESSION_KEY = 'riya_v1_active_session_id';

function getStoredActiveSessionId(): string {
  try {
    return sessionStorage.getItem(ACTIVE_SESSION_KEY) || '';
  } catch {
    return '';
  }
}

function setStoredActiveSessionId(sessionId: string): void {
  try {
    localStorage.removeItem(ACTIVE_SESSION_KEY);
    if (sessionId) {
      sessionStorage.setItem(ACTIVE_SESSION_KEY, sessionId);
    } else {
      sessionStorage.removeItem(ACTIVE_SESSION_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function useRiyaDashboard() {
  const [demoMode, setDemoMode] = useState(false);

  // Health & connectivity
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [backendStatus, setBackendStatus] = useState<CapabilityState>('CONNECTING');
  const [wsStatus, setWsStatus] = useState<CapabilityState>('UNAVAILABLE');

  // Auth state (no hardcoded credentials)
  const [authSession, setAuthSession] = useState<AuthSessionInfo | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [requires2fa, setRequires2fa] = useState(false);
  const [tempToken, setTempToken] = useState('');
  const [authError, setAuthError] = useState('');
  const [authLoading, setAuthLoading] = useState(false);

  // Live operational data
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [activeSession, setActiveSession] = useState<ChatSessionDetail | null>(null);
  const activeSessionRef = useRef<ChatSessionDetail | null>(null);
  const wantNewSessionRef = useRef(false);
  const prevWsStatusRef = useRef<CapabilityState>('UNAVAILABLE');
  const [chatSending, setChatSending] = useState(false);
  const [chatError, setChatError] = useState('');

  useEffect(() => {
    activeSessionRef.current = activeSession;
    if (!demoMode && activeSession?.session_id && !activeSession.session_id.startsWith('demo-')) {
      setStoredActiveSessionId(activeSession.session_id);
    }
  }, [activeSession, demoMode]);

  const [events, setEvents] = useState<EventEnvelope[]>([]);
  const [tasksData, setTasksData] = useState<TasksResponse | null>(null);
  const [agentsData, setAgentsData] = useState<AgentsResponse | null>(null);
  const [skillsData, setSkillsData] = useState<SkillsResponse | null>(null);
  const [toolsData, setToolsData] = useState<ToolsResponse | null>(null);
  const [pluginsData, setPluginsData] = useState<PluginsResponse | null>(null);
  const [systemStatus, setSystemStatus] = useState<SystemStatusResponse | null>(null);
  const [systemMetrics, setSystemMetrics] = useState<SystemMetricsResponse | null>(null);
  const [browserCap, setBrowserCap] = useState<BrowserCapabilityResponse | null>(null);
  const [filesData, setFilesData] = useState<WorkspaceFilesResponse | null>(null);
  const [memoryData, setMemoryData] = useState<MemoryListResponse | null>(null);
  const [currentSubpath, setCurrentSubpath] = useState('');

  const [terminalSession, setTerminalSession] = useState<TerminalSessionInfo | null>(null);
  const [terminalLogs, setTerminalLogs] = useState<TerminalLogEntry[]>([]);
  const [terminalBusy, setTerminalBusy] = useState(false);
  const [terminalError, setTerminalError] = useState('');
  const [approvalStates, setApprovalStates] = useState<Record<string, 'pending' | 'approved' | 'rejected'>>({});
  const [approvalBusy, setApprovalBusy] = useState<Record<string, boolean>>({});

  const [dataLoading, setDataLoading] = useState(false);
  const [dataError, setDataError] = useState('');

  const refreshHealth = useCallback(async () => {
    try {
      const h = await riyaApi.getHealth();
      setHealth(h);
      setBackendStatus(h.status);
    } catch {
      setBackendStatus('UNAVAILABLE');
      setHealth(null);
    }
  }, []);

  const refreshOperationalData = useCallback(async () => {
    if (demoMode || (!getStoredToken() && !authSession)) return;
    setDataLoading(true);
    setDataError('');
    try {
      const [
        sessList,
        ag,
        sk,
        tl,
        pl,
        tk,
        sysSt,
        sysMet,
        br,
        fl,
        ev,
        mem,
      ] = await Promise.all([
        riyaApi.listChatSessions(),
        riyaApi.getAgents(),
        riyaApi.getSkills(),
        riyaApi.getTools(),
        riyaApi.getPlugins(),
        riyaApi.getTasks(),
        riyaApi.getSystemStatus(true),
        riyaApi.getSystemMetrics(),
        riyaApi.getBrowserStatus(),
        riyaApi.getFiles(currentSubpath),
        riyaApi.getEvents(60),
        riyaApi.listMemory().catch(() => null),
      ]);
      setSessions(sessList);
      setAgentsData(ag);
      setSkillsData(sk);
      setToolsData(tl);
      setPluginsData(pl);
      setTasksData(tk);
      setSystemStatus(sysSt);
      setSystemMetrics(sysMet);
      setBrowserCap(br);
      setFilesData(fl);
      setEvents(ev.events || []);
      if (mem) setMemoryData(mem);

      if (!wantNewSessionRef.current && sessList.length > 0) {
        const preferredId = activeSessionRef.current?.session_id || getStoredActiveSessionId();
        const targetId = sessList.some((s) => s.session_id === preferredId)
          ? preferredId
          : sessList[0].session_id;
        try {
          const detail = await riyaApi.getChatSession(targetId);
          setActiveSession(detail);
          setStoredActiveSessionId(detail.session_id);
        } catch {
          // ignore if session was removed concurrently
        }
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearAuthStorage();
        setStoredActiveSessionId('');
        setAuthSession(null);
        riyaWs.disconnect();
      } else {
        setDataError(err instanceof Error ? err.message : 'Failed to load RIYA backend state');
      }
    } finally {
      setDataLoading(false);
    }
  }, [authSession, currentSubpath, demoMode]);

  // Initial check
  useEffect(() => {
    void refreshHealth();
    const timer = window.setInterval(() => {
      void refreshHealth();
    }, 15000);
    return () => window.clearInterval(timer);
  }, [refreshHealth]);

  useEffect(() => {
    const checkAuth = async () => {
      const tok = getStoredToken();
      try {
        // Supports both sessionStorage Bearer token and HttpOnly cookie auth.
        if (!tok) {
          const res = await fetch('/api/v1/auth/session', { credentials: 'same-origin' });
          if (!res.ok) {
            setAuthChecked(true);
            return;
          }
          const info = await res.json();
          setAuthSession(info);
          setStoredToken('', info.csrf_token);
          riyaWs.connect();
          setAuthChecked(true);
          return;
        }
        const info = await riyaApi.getSessionInfo();
        setAuthSession(info);
        setStoredToken(tok, info.csrf_token);
        riyaWs.connect();
      } catch {
        clearAuthStorage();
        setStoredActiveSessionId('');
        setAuthSession(null);
      } finally {
        setAuthChecked(true);
      }
    };
    void checkAuth();
  }, []);

  // Subscribe to EventBus WebSocket
  useEffect(() => {
    const unsubStatus = riyaWs.onStatus((st) => setWsStatus(st));
    const unsubEvents = riyaWs.onEvent((ev) => {
      setEvents((prev) => [...prev.slice(-99), ev]);
      if (ev.event_type.startsWith('task.')) {
        void riyaApi.getTasks().then(setTasksData).catch(() => {});
      }
      if (ev.event_type === 'approval.required') {
        const appr = (ev.payload as { approval?: ApprovalRequestItem }).approval;
        if (appr?.request_id) {
          setApprovalStates((prev) => ({ ...prev, [appr.request_id]: 'pending' }));
        }
      }
      if (ev.event_type === 'approval.resolved') {
        const p = ev.payload as { request_id?: string; decision?: 'approved' | 'rejected' };
        if (p.request_id && p.decision) {
          setApprovalStates((prev) => ({ ...prev, [p.request_id!]: p.decision! }));
        }
      }
      if (ev.event_type === 'memory.updated') {
        void riyaApi.listMemory().then(setMemoryData).catch(() => {});
      }
      if (ev.event_type === 'chat.assistant_response' && ev.session_id) {
        const incoming = (ev.payload as { message?: ChatMessageItem }).message;
        if (incoming?.message_id) {
          setActiveSession((curr) => {
            if (!curr || curr.session_id !== ev.session_id) return curr;
            if (curr.messages.some((m) => m.message_id === incoming.message_id)) return curr;
            return {
              ...curr,
              message_count: curr.messages.length + 1,
              last_message_preview: incoming.content.slice(0, 120),
              messages: [...curr.messages, incoming],
            };
          });
        }
      }
    });
    return () => {
      unsubStatus();
      unsubEvents();
    };
  }, []);

  // Fetch data once authenticated
  useEffect(() => {
    if (authSession && !demoMode) {
      void refreshOperationalData();
    }
  }, [authSession, demoMode, refreshOperationalData]);

  // Resync active chat and backend state automatically when WebSocket reconnects after a server restart
  useEffect(() => {
    const prev = prevWsStatusRef.current;
    prevWsStatusRef.current = wsStatus;
    if (wsStatus === 'LIVE' && prev !== 'LIVE' && authSession && !demoMode) {
      void refreshOperationalData();
    }
  }, [wsStatus, authSession, demoMode, refreshOperationalData]);

  // Poll system metrics every 10s when authenticated
  useEffect(() => {
    if (!authSession || demoMode) return;
    const t = window.setInterval(() => {
      void riyaApi.getSystemMetrics().then(setSystemMetrics).catch(() => {});
    }, 10000);
    return () => window.clearInterval(t);
  }, [authSession, demoMode]);

  const [probingProviders, setProbingProviders] = useState(false);

  const probeProviders = useCallback(async (force = true) => {
    if (demoMode || (!getStoredToken() && !authSession)) return;
    setProbingProviders(true);
    try {
      const [sysSt, h] = await Promise.all([
        riyaApi.getSystemStatus(true, force),
        riyaApi.getHealth(),
      ]);
      setSystemStatus(sysSt);
      setHealth(h);
      setBackendStatus(h.status);
    } catch (err) {
      setDataError(err instanceof Error ? err.message : 'Provider probe failed');
    } finally {
      setProbingProviders(false);
    }
  }, [authSession, demoMode]);

  const browseFiles = useCallback(async (subpath: string) => {
    setCurrentSubpath(subpath);
    if (demoMode || !authSession) return;
    try {
      const fl = await riyaApi.getFiles(subpath);
      setFilesData(fl);
    } catch (err) {
      setDataError(err instanceof Error ? err.message : 'Unable to browse files');
    }
  }, [authSession, demoMode]);

  const submitLoginStep1 = useCallback(async (username: string, password: string) => {
    setAuthLoading(true);
    setAuthError('');
    try {
      const res = await riyaApi.loginStep1(username, password);
      if (res.requires_2fa && res.temp_token) {
        setRequires2fa(true);
        setTempToken(res.temp_token);
      } else if (res.session_token) {
        setStoredToken(res.session_token);
        const info = await riyaApi.getSessionInfo();
        setAuthSession(info);
        setStoredToken(res.session_token, info.csrf_token);
        setRequires2fa(false);
        setTempToken('');
        riyaWs.connect();
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setAuthLoading(false);
    }
  }, []);

  const submitLoginStep2 = useCallback(async (code: string) => {
    setAuthLoading(true);
    setAuthError('');
    try {
      const res = await riyaApi.loginStep2(tempToken, code);
      if (res.session_token) {
        setStoredToken(res.session_token);
        const info = await riyaApi.getSessionInfo();
        setAuthSession(info);
        setStoredToken(res.session_token, info.csrf_token);
        setRequires2fa(false);
        setTempToken('');
        riyaWs.connect();
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : '2FA verification failed');
    } finally {
      setAuthLoading(false);
    }
  }, [tempToken]);

  const logout = useCallback(async () => {
    try {
      await riyaApi.logout();
    } catch {
      // ignore
    }
    wantNewSessionRef.current = false;
    setStoredActiveSessionId('');
    clearAuthStorage();
    setAuthSession(null);
    setRequires2fa(false);
    setTempToken('');
    setSessions([]);
    setActiveSession(null);
    setMemoryData(null);
    setTasksData(null);
    setEvents([]);
    setAgentsData(null);
    setSkillsData(null);
    setToolsData(null);
    setPluginsData(null);
    setSystemStatus(null);
    setSystemMetrics(null);
    setBrowserCap(null);
    setFilesData(null);
    setTerminalSession(null);
    setTerminalLogs([]);
    setApprovalStates({});
    setApprovalBusy({});
    setChatError('');
    setDataError('');
    riyaWs.disconnect();
  }, []);

  const startNewSession = useCallback(() => {
    wantNewSessionRef.current = true;
    setStoredActiveSessionId('');
    setActiveSession(null);
  }, []);

  const openSession = useCallback(async (sessionId: string) => {
    wantNewSessionRef.current = false;
    if (demoMode) {
      const found = DEMO_SESSIONS.find((s) => s.session_id === sessionId);
      if (found) {
        setActiveSession({
          ...found,
          messages: [
            {
              message_id: 'demo-m1',
              role: 'user',
              content: 'Demo Mode preview prompt',
              timestamp: new Date().toISOString(),
              status: 'MOCK',
              engine: 'demo-mode',
            },
            {
              message_id: 'demo-m2',
              role: 'assistant',
              content: 'Explicit Demo Mode is active. No live RIYA backend call was executed.',
              timestamp: new Date().toISOString(),
              status: 'MOCK',
              engine: 'demo-mode',
            },
          ],
        });
      }
      return;
    }
    try {
      const detail = await riyaApi.getChatSession(sessionId);
      setActiveSession(detail);
      setStoredActiveSessionId(detail.session_id);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Could not open session');
    }
  }, [demoMode]);

  const deleteSessionById = useCallback(async (sessionId: string) => {
    if (demoMode) {
      setSessions((prev) => prev.filter((s) => s.session_id !== sessionId));
      if (activeSession?.session_id === sessionId) setActiveSession(null);
      return;
    }
    setChatError('');
    try {
      await riyaApi.deleteChatSession(sessionId);
      setSessions((prev) => prev.filter((s) => s.session_id !== sessionId));
      if (activeSession?.session_id === sessionId) {
        setStoredActiveSessionId('');
        setActiveSession(null);
      }
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Could not delete chat session');
    }
  }, [activeSession, demoMode]);

  const uploadAttachment = useCallback(async (file: File): Promise<ChatAttachment> => {
    if (demoMode) {
      const localUrl = URL.createObjectURL(file);
      const kind = file.type.startsWith('image/')
        ? 'image'
        : file.type.startsWith('audio/')
        ? 'audio'
        : file.type.startsWith('video/')
        ? 'video'
        : 'file';
      return {
        id: `demo_${Date.now()}_${file.name}`,
        name: file.name,
        mime_type: file.type || 'application/octet-stream',
        size: file.size,
        kind,
        url: localUrl,
      };
    }
    const res = await riyaApi.uploadChatAttachment(file);
    return res.attachment;
  }, [demoMode]);

  const sendMessage = useCallback(async (
    message: string,
    ctx: {
      desktop: string;
      workspace: string;
      checkout: string;
      sessionId?: string;
      mode?: 'auto' | 'chat' | 'intelligence';
      attachments?: ChatAttachment[];
    },
  ) => {
    setChatError('');
    if (demoMode) {
      const now = new Date().toISOString();
      const sid = ctx.sessionId || `demo-${Date.now()}`;
      const baseMessages = ctx.sessionId && activeSession?.session_id === ctx.sessionId
        ? activeSession.messages
        : [];
      const updated: ChatSessionDetail = {
        session_id: sid,
        title: message.slice(0, 32),
        desktop: ctx.desktop,
        workspace: ctx.workspace,
        checkout: ctx.checkout,
        owner_username: 'demo',
        created_at: now,
        updated_at: 'Just now',
        message_count: baseMessages.length + 2,
        last_message_preview: 'Demo Mode response',
        messages: [
          ...baseMessages,
          {
            message_id: `u-${Date.now()}`,
            role: 'user',
            content: message,
            timestamp: now,
            status: 'MOCK',
            engine: 'demo-mode',
          },
          {
            message_id: `a-${Date.now()}`,
            role: 'assistant',
            content: `[MOCK / DEMO MODE] Simulated preview for "${message}". Switch off Demo Mode and sign in to invoke RIYA's live backend.`,
            timestamp: now,
            status: 'MOCK',
            engine: 'demo-mode',
          },
        ],
      };
      setActiveSession(updated);
      setSessions((prev) => [updated, ...prev.filter((s) => s.session_id !== sid)]);
      return;
    }

    setChatSending(true);
    try {
      const persistedId = wantNewSessionRef.current
        ? undefined
        : ctx.sessionId || activeSessionRef.current?.session_id || getStoredActiveSessionId() || sessions[0]?.session_id;
      const res = await riyaApi.sendChatMessage({
        message,
        session_id: persistedId,
        desktop: ctx.desktop,
        workspace: ctx.workspace,
        checkout: ctx.checkout,
        mode: ctx.mode || 'auto',
        attachments: ctx.attachments,
      });
      wantNewSessionRef.current = false;
      setStoredActiveSessionId(res.session.session_id);
      setActiveSession(res.session);
      setSessions((prev) => [
        res.session,
        ...prev.filter((s) => s.session_id !== res.session.session_id),
      ]);
      void riyaApi.getTasks().then(setTasksData).catch(() => {});
      void refreshHealth();
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Failed to send message to RIYA');
    } finally {
      setChatSending(false);
    }
  }, [activeSession, demoMode, refreshHealth, sessions]);

  const ensureTerminalSession = useCallback(async () => {
    if (demoMode || !authSession?.v1_permissions.terminal) return null;
    if (terminalSession) return terminalSession;
    setTerminalError('');
    try {
      const created = await riyaApi.createTerminalSession();
      setTerminalSession(created);
      setTerminalLogs([
        {
          id: `init-${Date.now()}`,
          status: 'LIVE',
          stdout: `RIYA contained terminal ready at ${created.working_dir}\nAllowed commands: ${created.allowed_commands.join(', ')}`,
        },
      ]);
      return created;
    } catch (err) {
      setTerminalError(err instanceof Error ? err.message : 'Terminal session creation failed');
      return null;
    }
  }, [authSession, demoMode, terminalSession]);

  const runTerminal = useCallback(async (command: string): Promise<TerminalCommandResponse | null> => {
    if (!command.trim()) return null;
    if (demoMode) {
      setTerminalLogs((prev) => [
        ...prev,
        {
          id: `term-${Date.now()}`,
          command,
          status: 'MOCK',
          stdout: `[MOCK] Demo Mode terminal output for: ${command}`,
        },
      ]);
      return null;
    }
    setTerminalBusy(true);
    setTerminalError('');
    try {
      const sess = terminalSession || (await ensureTerminalSession());
      if (!sess) return null;
      const res = await riyaApi.runTerminalCommand(sess.session_id, command);
      setTerminalLogs((prev) => [
        ...prev,
        {
          id: `cmd-${Date.now()}`,
          command: res.command,
          status: res.status,
          stdout: res.stdout,
          stderr: res.stderr || res.reason,
          duration_ms: res.duration_ms,
        },
      ]);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Terminal command failed';
      setTerminalError(msg);
      return null;
    } finally {
      setTerminalBusy(false);
    }
  }, [demoMode, ensureTerminalSession, terminalSession]);

  const decideApproval = useCallback(async (
    requestId: string,
    decision: 'approved' | 'rejected',
    reason = '',
  ) => {
    setApprovalBusy((prev) => ({ ...prev, [requestId]: true }));
    setChatError('');
    try {
      await riyaApi.decideApproval(requestId, decision, reason);
      setApprovalStates((prev) => ({ ...prev, [requestId]: decision }));
      if (activeSession?.session_id) {
        const refreshed = await riyaApi.getChatSession(activeSession.session_id);
        setActiveSession(refreshed);
      }
      void riyaApi.getTasks().then(setTasksData).catch(() => {});
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Approval action failed');
    } finally {
      setApprovalBusy((prev) => ({ ...prev, [requestId]: false }));
    }
  }, [activeSession]);

  const toggleDemoMode = useCallback((enabled: boolean) => {
    setDemoMode(enabled);
    setActiveSession(null);
    if (enabled) {
      setSessions(DEMO_SESSIONS);
      setMemoryData(null);
      setTasksData(null);
      setEvents([]);
      setAgentsData(null);
      setSkillsData(null);
      setToolsData(null);
      setPluginsData(null);
      setSystemStatus(null);
      setSystemMetrics(null);
      setBrowserCap(null);
      setFilesData(null);
      setTerminalLogs([
        {
          id: 'demo-term',
          status: 'MOCK',
          stdout: '[DEMO MODE] Static simulated terminal preview. Disable Demo Mode for real RIYA execution.',
        },
      ]);
    } else {
      setSessions([]);
      setTerminalLogs([]);
      if (authSession) {
        void refreshOperationalData();
      } else {
        setMemoryData(null);
        setTasksData(null);
        setEvents([]);
        setAgentsData(null);
        setSkillsData(null);
        setToolsData(null);
        setPluginsData(null);
        setSystemStatus(null);
        setSystemMetrics(null);
        setBrowserCap(null);
        setFilesData(null);
      }
    }
  }, [authSession, refreshOperationalData]);

  return {
    demoMode,
    toggleDemoMode,
    health,
    backendStatus,
    wsStatus,
    authSession,
    authChecked,
    requires2fa,
    authError,
    authLoading,
    submitLoginStep1,
    submitLoginStep2,
    logout,
    sessions,
    activeSession,
    setActiveSession,
    startNewSession,
    openSession,
    deleteSessionById,
    uploadAttachment,
    sendMessage,
    chatSending,
    chatError,
    events,
    tasksData,
    agentsData,
    skillsData,
    toolsData,
    pluginsData,
    systemStatus,
    systemMetrics,
    browserCap,
    filesData,
    currentSubpath,
    browseFiles,
    terminalSession,
    terminalLogs,
    terminalBusy,
    terminalError,
    ensureTerminalSession,
    runTerminal,
    approvalStates,
    approvalBusy,
    decideApproval,
    memoryData,
    rememberMemory: async (category: string, key: string, value: string) => {
      if (demoMode) return;
      await riyaApi.saveMemory(category, key, value);
      const updated = await riyaApi.listMemory();
      setMemoryData(updated);
    },
    forgetMemory: async (category: string, key: string) => {
      if (demoMode) return;
      await riyaApi.deleteMemory(category, key);
      const updated = await riyaApi.listMemory();
      setMemoryData(updated);
    },
    dataLoading,
    dataError,
    probingProviders,
    probeProviders,
    refreshOperationalData,
    refreshHealth,
  };
}
