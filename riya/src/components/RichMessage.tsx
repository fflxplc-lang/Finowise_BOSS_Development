import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Layers,
  ShieldCheck,
  Sparkles,
  Wrench,
  X,
  AlertTriangle,
} from 'lucide-react';
import { riyaApi } from '../api/client';
import type {
  ChatAttachment,
  CitationItem,
  MatchedSkillItem,
  PipelineStageItem,
  ProgressStepItem,
  ToolTraceItem,
  VerificationSummary,
} from '../api/types';

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const AuthAttachmentView: React.FC<{ attachment: ChatAttachment; isUser?: boolean }> = ({
  attachment,
  isUser = false,
}) => {
  const [blobUrl, setBlobUrl] = useState<string>('');
  const [err, setErr] = useState<string>('');
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    let active = true;
    let created = '';
    if (attachment.url.startsWith('blob:') || attachment.url.startsWith('data:')) {
      setBlobUrl(attachment.url);
      return;
    }
    riyaApi
      .fetchProtectedBlobUrl(attachment.url)
      .then((u) => {
        if (!active) {
          URL.revokeObjectURL(u);
          return;
        }
        created = u;
        setBlobUrl(u);
      })
      .catch((e) => {
        if (active) setErr(e instanceof Error ? e.message : 'Preview unavailable');
      });
    return () => {
      active = false;
      if (created) URL.revokeObjectURL(created);
    };
  }, [attachment.url]);

  if (attachment.kind === 'image') {
    return (
      <>
        <div className="rounded-xl overflow-hidden border border-slate-200/70 bg-slate-50 max-w-xs">
          {blobUrl ? (
            <img
              src={blobUrl}
              alt={attachment.name}
              onClick={() => setLightboxOpen(true)}
              className="max-h-60 w-auto object-cover cursor-zoom-in hover:opacity-95 transition-opacity"
            />
          ) : (
            <div className="flex items-center gap-2 px-3 py-4 text-xs text-slate-500">
              <ImageIcon className="w-4 h-4" />
              <span>{err || `Loading ${attachment.name}...`}</span>
            </div>
          )}
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-white/90 text-[10px] text-slate-600">
            <span className="truncate font-medium">{attachment.name}</span>
            <span className="shrink-0 text-slate-400">{formatBytes(attachment.size)}</span>
          </div>
        </div>
        {lightboxOpen && blobUrl && (
          <div
            onClick={() => setLightboxOpen(false)}
            className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6 cursor-zoom-out"
          >
            <button
              type="button"
              onClick={() => setLightboxOpen(false)}
              className="absolute top-4 right-4 p-2 rounded-full bg-white/15 hover:bg-white/25 text-white cursor-pointer"
              aria-label="Close image preview"
            >
              <X className="w-5 h-5" />
            </button>
            <img
              src={blobUrl}
              alt={attachment.name}
              className="max-w-full max-h-full rounded-xl shadow-2xl"
            />
          </div>
        )}
      </>
    );
  }

  if (attachment.kind === 'audio' && blobUrl) {
    return (
      <div className="p-2.5 rounded-xl border border-slate-200 bg-white text-slate-700 max-w-xs space-y-1">
        <div className="text-[11px] font-medium truncate">{attachment.name}</div>
        <audio controls src={blobUrl} className="w-full h-8" />
      </div>
    );
  }

  if (attachment.kind === 'video' && blobUrl) {
    return (
      <div className="rounded-xl overflow-hidden border border-slate-200 bg-black max-w-sm">
        <video controls src={blobUrl} className="w-full max-h-60" />
        <div className="px-2.5 py-1 bg-slate-900 text-[10px] text-slate-300 truncate">{attachment.name}</div>
      </div>
    );
  }

  return (
    <a
      href={blobUrl || undefined}
      download={attachment.name}
      className={`inline-flex items-center gap-2 px-3 py-2 rounded-xl border text-xs transition-colors max-w-xs ${
        isUser
          ? 'bg-slate-800 border-slate-700 text-slate-100 hover:bg-slate-700'
          : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
      }`}
    >
      <FileText className="w-4 h-4 shrink-0" />
      <div className="min-w-0">
        <div className="truncate font-medium">{attachment.name}</div>
        <div className={`text-[10px] ${isUser ? 'text-slate-400' : 'text-slate-400'}`}>
          {err || formatBytes(attachment.size)}
        </div>
      </div>
      {blobUrl && <Download className="w-3.5 h-3.5 shrink-0 opacity-70" />}
    </a>
  );
};

function renderInline(text: string, keyPrefix: string, isUser: boolean): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Matches: **bold**, `code`, [label](https://...), bare https://..., *italic*
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<)]+|\*[^*\n]+\*)/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > lastIdx) {
      nodes.push(text.slice(lastIdx, m.index));
    }
    const tok = m[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${i}`} className="font-semibold">
          {tok.slice(2, -2)}
        </strong>,
      );
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      nodes.push(
        <code
          key={`${keyPrefix}-c-${i}`}
          className={`px-1 py-0.5 rounded font-mono text-[12px] ${
            isUser ? 'bg-slate-800 text-amber-200' : 'bg-slate-200/80 text-slate-900'
          }`}
        >
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (lm) {
        nodes.push(
          <a
            key={`${keyPrefix}-l-${i}`}
            href={lm[2]}
            target="_blank"
            rel="noopener noreferrer"
            className={`underline ${isUser ? 'text-amber-300' : 'text-blue-600 hover:text-blue-800'}`}
          >
            {lm[1]}
          </a>,
        );
      } else {
        nodes.push(tok);
      }
    } else if (tok.startsWith('http://') || tok.startsWith('https://')) {
      nodes.push(
        <a
          key={`${keyPrefix}-u-${i}`}
          href={tok}
          target="_blank"
          rel="noopener noreferrer"
          className={`underline break-all ${isUser ? 'text-amber-300' : 'text-blue-600 hover:text-blue-800'}`}
        >
          {tok}
        </a>,
      );
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      nodes.push(
        <em key={`${keyPrefix}-i-${i}`} className="italic">
          {tok.slice(1, -1)}
        </em>,
      );
    } else {
      nodes.push(tok);
    }
    lastIdx = tokenRe.lastIndex;
    i += 1;
  }
  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

export const RichMessageContent: React.FC<{ content: string; isUser?: boolean }> = ({
  content,
  isUser = false,
}) => {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const parts = content.split(/(```[\s\S]*?```)/g);

  return (
    <div className="space-y-2 break-words">
      {parts.map((part, pIdx) => {
        if (part.startsWith('```') && part.endsWith('```')) {
          const inner = part.slice(3, -3);
          const nl = inner.indexOf('\n');
          const lang = nl >= 0 ? inner.slice(0, nl).trim() : '';
          const code = nl >= 0 ? inner.slice(nl + 1) : inner;
          return (
            <div key={pIdx} className="rounded-xl overflow-hidden border border-slate-700 bg-slate-950 text-slate-100">
              <div className="flex items-center justify-between px-3 py-1.5 bg-slate-900 border-b border-slate-800 text-[10px] text-slate-400">
                <span className="font-mono">{lang || 'code'}</span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(code);
                    setCopiedIdx(pIdx);
                    setTimeout(() => setCopiedIdx(null), 1500);
                  }}
                  className="inline-flex items-center gap-1 hover:text-white cursor-pointer"
                >
                  <Copy className="w-3 h-3" />
                  {copiedIdx === pIdx ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre className="p-3 overflow-x-auto text-xs font-mono leading-relaxed">{code}</pre>
            </div>
          );
        }

        // Check for standalone markdown image syntax ![alt](https://...)
        const lines = part.split('\n');
        return (
          <div key={pIdx} className="space-y-1">
            {lines.map((line, lIdx) => {
              const imgMatch = line.trim().match(/^!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)$/);
              if (imgMatch) {
                return (
                  <img
                    key={lIdx}
                    src={imgMatch[2]}
                    alt={imgMatch[1] || 'image'}
                    className="max-h-72 rounded-xl border border-slate-200 my-1"
                  />
                );
              }
              if (line.startsWith('### ')) {
                return (
                  <h4 key={lIdx} className="font-semibold text-sm pt-1">
                    {renderInline(line.slice(4), `${pIdx}-${lIdx}`, isUser)}
                  </h4>
                );
              }
              if (line.startsWith('## ')) {
                return (
                  <h3 key={lIdx} className="font-bold text-sm pt-1">
                    {renderInline(line.slice(3), `${pIdx}-${lIdx}`, isUser)}
                  </h3>
                );
              }
              if (line.startsWith('# ')) {
                return (
                  <h3 key={lIdx} className="font-bold text-base pt-1">
                    {renderInline(line.slice(2), `${pIdx}-${lIdx}`, isUser)}
                  </h3>
                );
              }
              const bulletMatch = line.match(/^\s*[-*•]\s+(.+)$/);
              if (bulletMatch) {
                return (
                  <div key={lIdx} className="flex gap-2 pl-1">
                    <span className="opacity-60">•</span>
                    <span className="flex-1">{renderInline(bulletMatch[1], `${pIdx}-${lIdx}`, isUser)}</span>
                  </div>
                );
              }
              if (!line.trim()) {
                return <div key={lIdx} className="h-1" />;
              }
              return (
                <p key={lIdx} className="whitespace-pre-wrap">
                  {renderInline(line, `${pIdx}-${lIdx}`, isUser)}
                </p>
              );
            })}
          </div>
        );
      })}
    </div>
  );
};

const AGENT_LABELS: Record<string, string> = {
  MainOrchestratorAgent: 'Orchestrator',
  ResearchAgent: 'Research',
  CodingAgent: 'Coding',
  DataAnalystAgent: 'Data Analyst',
  FinanceAgent: 'Finance',
  MemoryAgent: 'Memory',
  BrowserAgent: 'Browser',
  AutomationAgent: 'Automation',
  DocumentAgent: 'Document',
  CreativeAgent: 'Creative',
  SecurityAgent: 'Security',
  VerificationAgent: 'Verification',
};

export const ToolTraceAccordion: React.FC<{
  toolTrace?: ToolTraceItem[];
  progressSteps?: ProgressStepItem[];
  autoLearned?: string;
  activeAgents?: string[];
  pipelineStages?: PipelineStageItem[];
  citations?: CitationItem[];
  verification?: VerificationSummary;
  skillsMatched?: MatchedSkillItem[];
}> = ({
  toolTrace,
  progressSteps,
  autoLearned,
  activeAgents,
  pipelineStages,
  citations,
  verification,
  skillsMatched,
}) => {
  const [open, setOpen] = useState(false);
  const [showSources, setShowSources] = useState(false);
  const hasTools = Boolean(toolTrace && toolTrace.length > 0);
  const hasSteps = Boolean(progressSteps && progressSteps.length > 0);
  const hasAgents = Boolean(activeAgents && activeAgents.length > 0);
  const hasPipeline = Boolean(pipelineStages && pipelineStages.length > 0);
  const hasCitations = Boolean(citations && citations.length > 0);
  const hasSkills = Boolean(skillsMatched && skillsMatched.length > 0);
  if (!hasTools && !hasSteps && !autoLearned && !hasAgents && !hasPipeline && !hasCitations && !verification) {
    return null;
  }

  const vStatus = verification?.status;
  const vPct = verification ? Math.round((verification.confidence || 0) * 100) : null;

  return (
    <div className="mt-2.5 space-y-1.5">
      {(hasAgents || verification) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {hasAgents &&
            activeAgents!.map((agentKey) => (
              <span
                key={agentKey}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200 text-[10px] font-medium text-slate-700"
              >
                <Sparkles className="w-2.5 h-2.5 text-amber-600" />
                {AGENT_LABELS[agentKey] || agentKey}
              </span>
            ))}
          {verification && (
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold ${
                vStatus === 'verified'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : vStatus === 'partial'
                  ? 'bg-amber-50 border-amber-200 text-amber-800'
                  : 'bg-red-50 border-red-200 text-red-800'
              }`}
              title={verification.warnings?.join('; ') || verification.freshness_utc || ''}
            >
              <ShieldCheck className="w-2.5 h-2.5" />
              {vStatus}
              {vPct !== null ? ` · ${vPct}%` : ''}
            </span>
          )}
          {verification?.freshness_utc && (
            <span className="text-[10px] text-slate-400 font-mono">{verification.freshness_utc}</span>
          )}
        </div>
      )}
      {autoLearned && (
        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-[10px] font-medium text-emerald-800">
          <CheckCircle2 className="w-3 h-3" />
          <span>Auto-learned: {autoLearned}</span>
        </div>
      )}
      {hasCitations && (
        <div className="rounded-xl border border-blue-200/80 bg-blue-50/40 overflow-hidden text-[11px]">
          <button
            type="button"
            onClick={() => setShowSources((v) => !v)}
            className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-blue-900 hover:bg-blue-50 cursor-pointer"
          >
            <span className="flex items-center gap-1.5 font-medium">
              <ExternalLink className="w-3 h-3 text-blue-600" />
              <span>
                {citations!.length} verified source{citations!.length > 1 ? 's' : ''}
              </span>
            </span>
            {showSources ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          </button>
          {showSources && (
            <div className="border-t border-blue-200/70 p-2 space-y-1 bg-white/90">
              {citations!.map((c, idx) => (
                <a
                  key={`${c.url}-${idx}`}
                  href={c.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-2 px-2 py-1 rounded-lg hover:bg-blue-50 text-blue-700"
                >
                  <span className="truncate font-medium">{c.title || c.url}</span>
                  <span className="text-[10px] text-slate-400 shrink-0">{c.source_type}</span>
                </a>
              ))}
            </div>
          )}
        </div>
      )}
      {(hasTools || hasSteps || hasPipeline) && (
        <div className="rounded-xl border border-slate-200 bg-white/80 overflow-hidden text-[11px]">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            <span className="flex items-center gap-1.5 font-medium">
              {hasTools ? (
                <Wrench className="w-3 h-3 text-amber-600" />
              ) : (
                <Layers className="w-3 h-3 text-amber-600" />
              )}
              <span>
                {hasTools
                  ? `${toolTrace!.length} tool call${toolTrace!.length > 1 ? 's' : ''} executed`
                  : hasSteps
                  ? `${progressSteps!.length} plan step${progressSteps!.length > 1 ? 's' : ''}`
                  : `${pipelineStages!.length}-stage intelligence trace`}
              </span>
            </span>
            {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          </button>
          {open && (
            <div className="border-t border-slate-200 p-2.5 space-y-2 max-h-72 overflow-y-auto bg-slate-50/70">
              {hasPipeline && (
                <div className="grid grid-cols-2 gap-1.5">
                  {pipelineStages!.map((st) => (
                    <div
                      key={st.key}
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 flex items-start justify-between gap-1.5"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-[10px] text-slate-800 truncate">{st.label}</div>
                        <div className="text-[10px] text-slate-500 truncate">{st.detail}</div>
                      </div>
                      <span
                        className={`text-[9px] font-mono uppercase shrink-0 ${
                          st.status === 'completed' || st.status === 'verified'
                            ? 'text-emerald-700'
                            : st.status === 'skipped'
                            ? 'text-slate-400'
                            : 'text-amber-700'
                        }`}
                      >
                        {st.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {hasSkills && (
                <div className="rounded-lg border border-slate-200 bg-white p-2 text-[10px] text-slate-600">
                  <span className="font-semibold text-slate-800">Skills matched: </span>
                  {skillsMatched!.map((s) => s.name).join(', ')}
                </div>
              )}
              {hasTools
                ? toolTrace!.map((t, idx) => (
                    <div key={idx} className="rounded-lg border border-slate-200 bg-white p-2 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-slate-800 flex items-center gap-1">
                          {t.status === 'ok' || t.status === 'success' ? (
                            <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                          ) : t.status === 'failed' || t.status === 'timeout' || t.status === 'error' ? (
                            <AlertTriangle className="w-3 h-3 text-red-600" />
                          ) : (
                            <AlertTriangle className="w-3 h-3 text-amber-600" />
                          )}
                          {t.tool}
                        </span>
                        <span className="text-[10px] text-slate-400">
                          {t.duration_ms != null ? `${t.duration_ms} ms` : t.status}
                        </span>
                      </div>
                      {t.args && Object.keys(t.args).length > 0 && (
                        <div className="text-[10px] font-mono text-slate-500 truncate">
                          args: {JSON.stringify(t.args)}
                        </div>
                      )}
                      {t.output_preview && (
                        <pre className="text-[10px] font-mono text-slate-600 whitespace-pre-wrap max-h-24 overflow-y-auto bg-slate-50 p-1.5 rounded">
                          {t.output_preview}
                        </pre>
                      )}
                    </div>
                  ))
                : progressSteps?.map((s, idx) => (
                    <div key={idx} className="flex items-start justify-between gap-2 rounded-lg border border-slate-200 bg-white p-2">
                      <div className="min-w-0">
                        <div className="font-medium text-slate-800">
                          {s.step_id}. {s.name}
                        </div>
                        {s.description && <div className="text-[10px] text-slate-500 truncate">{s.description}</div>}
                      </div>
                      <span className="text-[10px] font-mono uppercase text-slate-500 shrink-0">{s.status}</span>
                    </div>
                  ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
