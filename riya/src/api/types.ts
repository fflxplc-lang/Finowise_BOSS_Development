export type CapabilityState =
  | 'LIVE'
  | 'MOCK'
  | 'UNAVAILABLE'
  | 'DEGRADED'
  | 'CONNECTING'
  | 'ERROR'
  | 'BLOCKED'
  | 'NOT_AVAILABLE'
  | 'NOT_VERIFIED';

export interface EventEnvelope<T = Record<string, unknown>> {
  event_id: string;
  event_type: string;
  timestamp: string;
  session_id: string | null;
  task_id: string | null;
  payload: T;
}

export interface HealthResponse {
  status: CapabilityState;
  service: string;
  version: string;
  timestamp: string;
  runtime_attached: boolean;
  live_session_connected: boolean;
  security_subsystem: CapabilityState;
  event_bus_clients: number;
  capabilities: Record<string, CapabilityState>;
}

export interface AuthSessionInfo {
  authenticated: boolean;
  user_id: number;
  username: string;
  role: string;
  csrf_token: string;
  expires_at: number;
  v1_permissions: {
    read: boolean;
    chat: boolean;
    terminal: boolean;
    approve: boolean;
  };
}

export interface LoginStep1Response {
  success: boolean;
  requires_2fa?: boolean;
  temp_token?: string;
  session_token?: string;
  username?: string;
  role?: string;
  expires_at?: number;
  message?: string;
  error?: string;
}

export interface LoginStep2Response {
  success: boolean;
  session_token?: string;
  username?: string;
  role?: string;
  expires_at?: number;
  message?: string;
  error?: string;
}

export interface ProviderStatusItem {
  id: string;
  name: string;
  kind: string;
  status: CapabilityState;
  configured: boolean;
  credential_present?: boolean;
  verified?: boolean;
  wired_state: string;
  endpoint?: string | null;
  notes: string;
  model?: string | null;
  source?: string | null;
  last_checked?: string | null;
  latency_ms?: number | null;
  error?: string | null;
}

export interface McpStatusResponse {
  status: CapabilityState;
  native_python_mcp: CapabilityState;
  vendored_ts_mcp: CapabilityState;
  vendored_ts_built: boolean;
  extension_interface_ready: boolean;
  servers: Array<Record<string, unknown>>;
  notes: string;
}

export interface SystemStatusResponse {
  status: CapabilityState;
  assistant_name: string;
  platform: string;
  python_version: string;
  runtime_attached: boolean;
  live_session_connected: boolean;
  security_mode: string;
  providers: ProviderStatusItem[];
  mcp: McpStatusResponse;
  timestamp: string;
}

export interface SystemMetricsResponse {
  status: CapabilityState;
  cpu_percent?: number | null;
  ram_percent?: number | null;
  ram_used_gb?: number | null;
  ram_total_gb?: number | null;
  cpu_temp_c?: number | null;
  gpu_percent?: number | null;
  uptime?: string | null;
  process_count?: number | null;
  psutil_available: boolean;
  active_ws_clients: number;
  active_chat_sessions: number;
  active_terminal_sessions: number;
  timestamp: string;
}

export interface AgentItem {
  agent_id: string;
  name: string;
  role: string;
  kind:
    | 'primary_runtime'
    | 'intelligence_module'
    | 'logical_telemetry_node'
    | 'agency_guide_library'
    | 'declarative_agent_definition';
  status: string;
  executable: boolean;
  wired: boolean;
  assigned_model?: string | null;
  current_task: string;
  tools_used: string[];
  source: string;
  notes: string;
  capabilities?: string[];
  registration_status?: string;
  required_tools?: string[];
  permission_requirements?: string;
  duplicate_of?: string | null;
  conflicts?: string[];
}

export interface DotAgentsSummary {
  available: boolean;
  root: string;
  package?: Record<string, unknown>;
  declarative_agents_total: number;
  declarative_agents_executable: number;
  skills_total: number;
  skills_exact_duplicates: number;
  skills_rebranded_equivalents: number;
  skills_unique_or_new: number;
  custodian_skills_count: number;
  extensions_total: number;
  extensions_duplicate_with_openclaw: number;
  config_assets?: Array<{
    asset_id: string;
    path: string;
    kind: string;
    executable: boolean;
    status: string;
    notes: string;
  }>;
  conflicts?: Array<{
    type: string;
    source: string;
    target: string;
    reason: string;
    resolution: string;
  }>;
}

export interface AgentsResponse {
  status: CapabilityState;
  primary_agent: AgentItem;
  intelligence_modules: AgentItem[];
  logical_telemetry_nodes: AgentItem[];
  agency_library_summary: {
    count: number;
    divisions: Record<string, number>;
    executable: boolean;
    source: string;
  };
  dot_agents_definitions?: AgentItem[];
  dot_agents_summary?: DotAgentsSummary;
  agents: AgentItem[];
}

export interface SkillItem {
  skill_id: string;
  name: string;
  description: string;
  category: string;
  source: string;
  state: string;
  available: boolean;
  indexed: boolean;
  registered: boolean;
  enabled: boolean;
  executable: boolean;
  tool_name?: string | null;
  duplicate_of?: string | null;
  rebranded_from?: string | null;
}

export interface SkillsResponse {
  status: CapabilityState;
  counts: Record<string, number>;
  skills: SkillItem[];
  dot_agents_summary?: DotAgentsSummary;
}

export interface ToolItem {
  name: string;
  description: string;
  source: string;
  file: string;
  valid: boolean;
  enabled: boolean;
  executable: boolean;
  risk_level: string;
  error: string;
}

export interface ToolsResponse {
  status: CapabilityState;
  counts: Record<string, number>;
  tools: ToolItem[];
  rejected: ToolItem[];
}

export interface PluginItem {
  id: string;
  name: string;
  description: string;
  kind: 'python_plugin' | 'openclaw_manifest';
  file_or_path: string;
  valid: boolean;
  enabled: boolean;
  installed: boolean;
  executable: boolean;
  categories: string[];
  error: string;
}

export interface PluginsResponse {
  status: CapabilityState;
  counts: Record<string, number>;
  plugins: PluginItem[];
  manifests: PluginItem[];
}

export interface PlanStepItem {
  step_id: number;
  name: string;
  description: string;
  assigned_agent: string;
  assigned_model: string;
  tool_name: string;
  dependencies: number[];
  status: string;
  result?: string | null;
  error?: string | null;
  verification_status?: string | null;
}

export interface TaskItem {
  task_id: string;
  status: string;
  event_type: string;
  description: string;
  step_num?: number | null;
  total_steps?: number | null;
  updated_at: number;
  events: Array<Record<string, unknown>>;
  plan?: {
    plan_id: string;
    goal: string;
    status: string;
    current_step_idx: number;
    total_steps: number;
    steps: PlanStepItem[];
  } | null;
}

export interface TasksResponse {
  status: CapabilityState;
  tasks: TaskItem[];
  recent_events: Array<Record<string, unknown>>;
}

export interface ChatMessageItem {
  message_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: string;
  status: CapabilityState;
  engine: string;
  task_id?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ChatSessionSummary {
  session_id: string;
  title: string;
  desktop: string;
  workspace: string;
  checkout: string;
  owner_username: string;
  created_at: string;
  updated_at: string;
  message_count: number;
  last_message_preview: string;
}

export interface ChatSessionDetail extends ChatSessionSummary {
  messages: ChatMessageItem[];
}

export interface ChatAttachment {
  id: string;
  name: string;
  stored_name?: string;
  mime_type: string;
  size: number;
  kind: 'image' | 'audio' | 'video' | 'file';
  url: string;
}

export interface ToolTraceItem {
  round?: number;
  tool: string;
  args?: Record<string, unknown>;
  status: string;
  duration_ms?: number;
  output_preview?: string;
}

export interface ProgressStepItem {
  step_id: number;
  name: string;
  description?: string;
  status: string;
  duration_ms?: number;
}

export interface PipelineStageItem {
  id: string;
  key: string;
  label: string;
  status: string;
  detail: string;
}

export interface CitationItem {
  url: string;
  title: string;
  source_type: string;
}

export interface VerificationSummary {
  status: 'verified' | 'partial' | 'unverified' | 'failed';
  confidence: number;
  quality_score?: number | null;
  freshness_utc?: string;
  checks?: string[];
  warnings?: string[];
  tools_ok?: number;
  tools_failed?: number;
  citations_count?: number;
}

export interface MatchedSkillItem {
  skill_id: string;
  name: string;
  source: string;
}

export interface ChatMessageRequest {
  message: string;
  session_id?: string;
  title?: string;
  desktop?: string;
  workspace?: string;
  checkout?: string;
  mode?: 'auto' | 'chat' | 'intelligence';
  attachments?: ChatAttachment[];
}

export interface ChatMessageResponse {
  status: CapabilityState;
  error?: string | null;
  session: ChatSessionDetail;
  user_message: ChatMessageItem;
  assistant_message: ChatMessageItem;
  task_id?: string | null;
  engine_used: string;
}

export interface TerminalSessionInfo {
  session_id: string;
  owner_username: string;
  working_dir: string;
  created_at: string;
  status: CapabilityState;
  allowed_commands: string[];
}

export interface TerminalCommandResponse {
  session_id: string;
  command: string;
  status: 'OK' | 'BLOCKED' | 'ERROR' | 'TIMEOUT' | 'NOT_AVAILABLE';
  exit_code?: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  reason: string;
  duration_ms: number;
}

export interface WorkspaceFileItem {
  path: string;
  name: string;
  kind: 'file' | 'directory';
  size: number;
  modified_at: string;
}

export interface WorkspaceFilesResponse {
  status: CapabilityState;
  root_label: string;
  subpath: string;
  files: WorkspaceFileItem[];
}

export interface BrowserCapabilityResponse {
  status: CapabilityState;
  playwright_installed: boolean;
  cdp_configured: boolean;
  cdp_reachable: boolean;
  active_sessions: number;
  playwright_mcp?: {
    id?: string;
    package?: string;
    status: CapabilityState | string;
    installed: boolean;
    connected_to_riya: boolean;
    active_sessions: number;
    tool_count: number;
    tools: string[];
    last_error?: string | null;
  };
  notes: string;
}

export interface ApprovalRequestItem {
  request_id: string;
  action_type: string;
  description: string;
  target_entity: string;
  requested_by: string;
  requested_at: string;
  status: 'pending' | 'approved' | 'rejected';
}

export interface MemoryEntryItem {
  category: string;
  key: string;
  value: string;
  updated: string;
}

export interface MemoryListResponse {
  status: CapabilityState;
  storage: string;
  count: number;
  entries: MemoryEntryItem[];
}

