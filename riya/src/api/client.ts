import type {
  AgentsResponse,
  ApprovalRequestItem,
  AuthSessionInfo,
  BrowserCapabilityResponse,
  ChatAttachment,
  ChatMessageRequest,
  ChatMessageResponse,
  ChatSessionDetail,
  ChatSessionSummary,
  EventEnvelope,
  HealthResponse,
  LoginStep1Response,
  LoginStep2Response,
  McpStatusResponse,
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
} from './types';

const TOKEN_STORAGE_KEY = 'riya_v1_session_token';
const CSRF_STORAGE_KEY = 'riya_v1_csrf_token';

export class ApiError extends Error {
  status: number;
  detail: string;
  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

export function getStoredToken(): string {
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function clearAuthStorage(): void {
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    localStorage.removeItem(CSRF_STORAGE_KEY);
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    sessionStorage.removeItem(CSRF_STORAGE_KEY);
  } catch {
    // ignore storage failures
  }
}

export function setStoredToken(token: string, csrfToken?: string): void {
  try {
    // Keep tokens out of localStorage so sessions don't persist across browser restarts
    // or bleed across independent tabs; clear any legacy localStorage copies.
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    localStorage.removeItem(CSRF_STORAGE_KEY);
    if (token) {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
    if (csrfToken) {
      sessionStorage.setItem(CSRF_STORAGE_KEY, csrfToken);
    } else if (csrfToken === '' || !token) {
      sessionStorage.removeItem(CSRF_STORAGE_KEY);
    }
  } catch {
    // ignore storage failures
  }
}

async function request<T>(
  path: string,
  options: RequestInit = {},
  requireAuth = true,
): Promise<T> {
  // Always send the request with `credentials: 'same-origin'` so HttpOnly cookie
  // sessions work even when no Bearer token is stored in sessionStorage.
  // The backend enforces 401/403 authoritatively.
  const token = getStoredToken();

  const headers = new Headers(options.headers || {});
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  if (!headers.has('Content-Type') && options.body && !isFormData) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  try {
    const csrf = sessionStorage.getItem(CSRF_STORAGE_KEY);
    if (csrf && options.method && options.method !== 'GET') {
      headers.set('X-CSRF-Token', csrf);
    }
  } catch {
    // ignore
  }

  let res: Response;
  try {
    res = await fetch(path, { ...options, headers, credentials: 'same-origin' });
  } catch {
    throw new ApiError(0, 'Unable to reach RIYA backend server. Verify the backend is running.');
  }
  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { detail: text };
    }
  }

  if (!res.ok) {
    const detail =
      (typeof data.detail === 'string' && data.detail) ||
      (typeof data.error === 'string' && data.error) ||
      `HTTP ${res.status}`;
    if (res.status === 401 && requireAuth) {
      clearAuthStorage();
    }
    throw new ApiError(res.status, detail);
  }
  return data as unknown as T;
}

export const riyaApi = {
  // Auth
  getAuthConfig(): Promise<{ self_registration_enabled: boolean }> {
    return request<{ self_registration_enabled: boolean }>('/api/security/auth/config', {}, false);
  },

  register(username: string, password: string): Promise<{ success: boolean; user_id: number; username: string; role: string }> {
    return request(
      '/api/security/auth/register',
      { method: 'POST', body: JSON.stringify({ username, password }) },
      false,
    );
  },

  loginStep1(username: string, password: string): Promise<LoginStep1Response> {
    return request<LoginStep1Response>(
      '/api/security/auth/login-step1',
      { method: 'POST', body: JSON.stringify({ username, password }) },
      false,
    );
  },

  loginStep2(temp_token: string, code: string): Promise<LoginStep2Response> {
    return request<LoginStep2Response>(
      '/api/security/auth/login-step2',
      { method: 'POST', body: JSON.stringify({ temp_token, code }) },
      false,
    );
  },

  logout(): Promise<{ success: boolean }> {
    return request<{ success: boolean }>('/api/security/auth/logout', { method: 'POST' }, true);
  },

  getSessionInfo(): Promise<AuthSessionInfo> {
    return request<AuthSessionInfo>('/api/v1/auth/session', {}, true);
  },

  // Health & System
  getHealth(): Promise<HealthResponse> {
    return request<HealthResponse>('/api/v1/health', {}, false);
  },

  getSystemStatus(probe = false, force = false): Promise<SystemStatusResponse> {
    const params = new URLSearchParams();
    if (probe) params.set('probe', 'true');
    if (force) params.set('force', 'true');
    const q = params.toString() ? `?${params.toString()}` : '';
    return request<SystemStatusResponse>(`/api/v1/system/status${q}`);
  },

  getSystemMetrics(): Promise<SystemMetricsResponse> {
    return request<SystemMetricsResponse>('/api/v1/system/metrics');
  },

  getMcpStatus(): Promise<McpStatusResponse> {
    return request<McpStatusResponse>('/api/v1/mcp/status');
  },

  getBrowserStatus(): Promise<BrowserCapabilityResponse> {
    return request<BrowserCapabilityResponse>('/api/v1/browser/status');
  },

  getFiles(subpath = ''): Promise<WorkspaceFilesResponse> {
    const q = subpath ? `?subpath=${encodeURIComponent(subpath)}` : '';
    return request<WorkspaceFilesResponse>(`/api/v1/files${q}`);
  },

  // Registries
  getAgents(): Promise<AgentsResponse> {
    return request<AgentsResponse>('/api/v1/agents');
  },

  getAgentGuidance(agentId: string): Promise<{
    agent_id: string;
    name: string;
    skill_id: string;
    executable: boolean;
    permission_requirements: string;
    duplicate_of?: string | null;
    conflicts: string[];
    guidance: string;
  }> {
    return request(`/api/v1/agents/${encodeURIComponent(agentId)}/guidance`);
  },

  getSkills(category?: string): Promise<SkillsResponse> {
    const q = category ? `?category=${encodeURIComponent(category)}` : '';
    return request<SkillsResponse>(`/api/v1/skills${q}`);
  },

  getTools(): Promise<ToolsResponse> {
    return request<ToolsResponse>('/api/v1/tools');
  },

  getPlugins(): Promise<PluginsResponse> {
    return request<PluginsResponse>('/api/v1/plugins');
  },

  getTasks(): Promise<TasksResponse> {
    return request<TasksResponse>('/api/v1/tasks');
  },

  getEvents(limit = 80): Promise<{ status: string; events: EventEnvelope[] }> {
    return request<{ status: string; events: EventEnvelope[] }>(`/api/v1/events?limit=${limit}`);
  },

  // Long-Term Memory
  listMemory(category?: string): Promise<MemoryListResponse> {
    const q = category ? `?category=${encodeURIComponent(category)}` : '';
    return request<MemoryListResponse>(`/api/v1/memory${q}`);
  },

  saveMemory(category: string, key: string, value: string): Promise<{ status: string; message: string }> {
    return request<{ status: string; message: string }>('/api/v1/memory', {
      method: 'POST',
      body: JSON.stringify({ category, key, value }),
    });
  },

  deleteMemory(category: string, key: string): Promise<{ status: string; deleted: boolean; message: string }> {
    return request<{ status: string; deleted: boolean; message: string }>(
      `/api/v1/memory/${encodeURIComponent(category)}/${encodeURIComponent(key)}`,
      { method: 'DELETE' },
    );
  },

  // Chat
  listChatSessions(): Promise<ChatSessionSummary[]> {
    return request<ChatSessionSummary[]>('/api/v1/chat/sessions');
  },

  getChatSession(sessionId: string): Promise<ChatSessionDetail> {
    return request<ChatSessionDetail>(`/api/v1/chat/sessions/${encodeURIComponent(sessionId)}`);
  },

  deleteChatSession(sessionId: string): Promise<{ deleted: boolean }> {
    return request<{ deleted: boolean }>(`/api/v1/chat/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
  },

  uploadChatAttachment(file: File): Promise<{ status: string; attachment: ChatAttachment }> {
    const fd = new FormData();
    fd.append('file', file);
    return request<{ status: string; attachment: ChatAttachment }>('/api/v1/chat/upload', {
      method: 'POST',
      body: fd,
    });
  },

  async fetchProtectedBlobUrl(url: string): Promise<string> {
    const token = getStoredToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(url, { headers, credentials: 'same-origin' });
    if (!res.ok) throw new ApiError(res.status, `Failed to load media (${res.status})`);
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  },

  sendChatMessage(payload: ChatMessageRequest): Promise<ChatMessageResponse> {
    return request<ChatMessageResponse>('/api/v1/chat/messages', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // Terminal
  listTerminalSessions(): Promise<TerminalSessionInfo[]> {
    return request<TerminalSessionInfo[]>('/api/v1/terminal/sessions');
  },

  createTerminalSession(working_dir?: string): Promise<TerminalSessionInfo> {
    return request<TerminalSessionInfo>('/api/v1/terminal/sessions', {
      method: 'POST',
      body: JSON.stringify({ working_dir: working_dir || null }),
    });
  },

  runTerminalCommand(sessionId: string, command: string): Promise<TerminalCommandResponse> {
    return request<TerminalCommandResponse>(
      `/api/v1/terminal/sessions/${encodeURIComponent(sessionId)}/commands`,
      { method: 'POST', body: JSON.stringify({ command }) },
    );
  },

  listApprovals(status = 'pending'): Promise<{ status: string; approvals: ApprovalRequestItem[] }> {
    return request<{ status: string; approvals: ApprovalRequestItem[] }>(
      `/api/v1/approvals?status=${encodeURIComponent(status)}`,
    );
  },

  decideApproval(
    requestId: string,
    decision: 'approved' | 'rejected',
    reason = '',
  ): Promise<{ success: boolean; request_id: string; decision: string; task_id?: string; execution_started: boolean }> {
    return request(
      `/api/v1/approvals/${encodeURIComponent(requestId)}/decide`,
      { method: 'POST', body: JSON.stringify({ decision, reason }) },
    );
  },

  // Per-user encrypted API credential vault
  listCredentials(): Promise<{ status: string; credentials: Array<{ id: number; provider: string; key_name: string; configured: boolean; updated_at: string }> }> {
    return request('/api/v1/credentials');
  },

  saveCredential(provider: string, key_name: string, value: string): Promise<{ status: string; provider: string; key_name: string; configured: boolean }> {
    return request('/api/v1/credentials', {
      method: 'POST',
      body: JSON.stringify({ provider, key_name, value }),
    });
  },

  deleteCredential(provider: string, key_name: string): Promise<{ status: string; deleted: boolean }> {
    return request(
      `/api/v1/credentials/${encodeURIComponent(provider)}/${encodeURIComponent(key_name)}`,
      { method: 'DELETE' },
    );
  },

  // Per-user MCP configurations
  listMcpConfigs(): Promise<{ status: string; configs: Array<{ id: number; server_name: string; enabled: boolean; config: Record<string, unknown>; updated_at: string }> }> {
    return request('/api/v1/mcp/configs');
  },

  saveMcpConfig(server_name: string, config: Record<string, unknown>, enabled = true): Promise<{ status: string; server_name: string; enabled: boolean }> {
    return request('/api/v1/mcp/configs', {
      method: 'POST',
      body: JSON.stringify({ server_name, config, enabled }),
    });
  },

  deleteMcpConfig(server_name: string): Promise<{ status: string; deleted: boolean }> {
    return request(`/api/v1/mcp/configs/${encodeURIComponent(server_name)}`, { method: 'DELETE' });
  },

  // Per-user browser artifacts (screenshots/PDFs/downloads)
  listBrowserArtifacts(): Promise<{ status: string; artifacts: Array<{ filename: string; size_bytes: number; kind: 'image' | 'file'; url: string; modified_at: number }> }> {
    return request('/api/v1/browser/artifacts');
  },

  // Authorized local device agents
  listDevices(): Promise<{ status: string; devices: Array<{ device_id: string; device_name: string; platform: string; status: string; connected: boolean; authorized: boolean; revoked: boolean }> }> {
    return request('/api/v1/devices');
  },

  // Honest runtime dependency status
  getRuntimeDependencies(): Promise<{ status: string; missing_browser_deps: string[]; missing_media_deps: string[]; vc_redist_note: string }> {
    return request('/api/v1/runtime/dependencies');
  },

  // Per-user music/video status
  getMediaStatus(): Promise<{ status: string; music_sessions: Array<{ state: string; title: string; volume: number; loop: boolean }>; video_session: { mode: string; state: string; url: string } }> {
    return request('/api/v1/media/status');
  },

  // Honest personal portfolio status (never fabricates holdings)
  getPortfolioStatus(): Promise<{
    status: string;
    connected: boolean;
    is_live: boolean;
    source: string;
    last_updated: string | null;
    message: string;
  }> {
    return request('/api/v1/portfolio/status');
  },
};
