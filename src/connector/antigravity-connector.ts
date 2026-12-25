import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AsyncWriteQueue } from '../core/async-queue.js';
import {
  DEFAULT_ADAPTIVE_BATCH_BYTES,
  compressRequestBodyGzip,
  splitBatchesByByteBudget
} from '../core/compression.js';
import { sha256Hex } from '../core/hash.js';
import { redactObjectDeep, redactSecrets } from '../core/redactor.js';
import { NumberOneActor, NumberOneEventType } from '../core/types.js';
import type { WorkspaceConnectorTarget } from './workspace-connector.js';

export interface AntigravityLightweightEvent {
  sourceEventId: string;
  type: NumberOneEventType;
  summary: string;
  actor: NumberOneActor;
  harness: string;
  sessionId: string;
  tags: string[];
  affectedPaths: string[];
  payload: Record<string, unknown>;
  timestamp: string;
}

export interface AntigravityTranscriptCursor {
  offset: number;
  lineNumber: number;
  size: number;
  mtimeMs: number;
  updatedAt: string;
  pendingPromptId?: string;
  pendingInput?: string;
  pendingInference?: string;
}

export interface AntigravityWatcherState {
  schemaVersion: 1;
  files: Record<string, AntigravityTranscriptCursor>;
}

export interface AntigravityBatchShippedInfo {
  transcriptPath: string;
  conversationId: string;
  repoId: string;
  acceptedCount: number;
  duplicateCount: number;
  byteOffset: number;
  lineNumber: number;
}

export interface AntigravityChatConnectorOptions {
  brainDirs?: string[];
  target: WorkspaceConnectorTarget;
  stateFile?: string;
  fromEnd?: boolean;
  batchSize?: number;
  debounceMs?: number;
  pollIntervalMs?: number;
  defaultHumanId?: string;
  defaultHumanName?: string;
  extraTags?: string[];
  maxReadChunkBytes?: number;
  onBatchShipped?: (info: AntigravityBatchShippedInfo) => void;
  onError?: (err: Error) => void;
}

const MAX_DISCOVERY_DEPTH = 8;
const MAX_SUMMARY_LENGTH = 960;
const MAX_PREVIEW_LENGTH = 4000;
const MAX_TAG_LENGTH = 60;
const MAX_TAGS = 32;
const MAX_AFFECTED_PATHS = 20;
const MAX_PATH_LENGTH = 260;

const SKIP_DISCOVERY_DIRS = new Set([
  'node_modules',
  '.git',
  'steps',
  'tasks',
  'scratch',
  'browser_sandbox',
  'artifacts',
  'media',
  'screenshots',
  'uploads',
  'references',
  'dist',
  'build',
  'target',
  '.venv',
  'venv'
]);

const CANONICAL_TRANSCRIPT_SUBDIRS = [
  path.join('.system_generated', 'logs'),
  'logs'
];

const MAX_ACTIVE_DIR_WATCHERS = 32;
const DISCOVERY_CONCURRENCY = 16;
const FILE_SYNC_CONCURRENCY = 8;

export function getDefaultAntigravityBrainDirs(homeDir = os.homedir()): string[] {
  return [
    path.join(homeDir, '.gemini', 'antigravity', 'brain'),
    path.join(homeDir, '.gemini', 'jetski', 'brain')
  ];
}

export function getDefaultAntigravityStateFile(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    return path.join(localAppData, 'NumberOneBridge', 'antigravity-watcher-state.json');
  }
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(xdgConfig, 'numberone-bridge', 'antigravity-watcher-state.json');
}

function trimEdgeChar(input: string, ch: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && input[start] === ch) start += 1;
  while (end > start && input[end - 1] === ch) end -= 1;
  return input.slice(start, end);
}

export function extractConversationId(transcriptPath: string, brainRoot: string): string {
  const absFile = path.resolve(transcriptPath);
  const absRoot = path.resolve(brainRoot);
  let rel = path.relative(absRoot, absFile).replace(/\\/g, '/');

  if (!rel || rel.startsWith('..')) {
    const parent = path.basename(path.dirname(absFile));
    return sanitizeSessionId(parent || 'antigravity-chat');
  }

  rel = trimEdgeChar(
    rel
      .replace(/\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/i, '')
      .replace(/\/logs\/transcript(?:_full)?\.jsonl$/i, '')
      .replace(/\/transcript(?:_full)?\.jsonl$/i, ''),
    '/'
  );

  if (!rel || rel === path.basename(absFile)) {
    const fallback = path.basename(path.dirname(absFile));
    return sanitizeSessionId(fallback || 'antigravity-chat');
  }

  const segments = rel.split('/').filter(Boolean);
  const leaf = segments[segments.length - 1] ?? rel;
  return sanitizeSessionId(leaf);
}

function sanitizeSessionId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._:@/-]/g, '-').slice(0, 120);
  return cleaned.length > 0 ? cleaned : 'antigravity-chat';
}

function sanitizeTag(raw: string): string | null {
  const cleaned = trimEdgeChar(
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._:/-]+/g, '-'),
    '-'
  ).slice(0, MAX_TAG_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeTimestamp(raw: unknown): string {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function extractTextFromValue(value: unknown, depth = 0): string {
  if (depth > 4 || value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const piece = extractTextFromValue(item, depth + 1);
      if (piece) parts.push(piece);
      if (parts.join('\n').length >= MAX_PREVIEW_LENGTH) break;
    }
    return parts.join('\n').trim();
  }
  const rec = asRecord(value);
  if (!rec) return '';

  for (const key of ['text', 'thinking', 'thought', 'reasoning', 'summary', 'content', 'message', 'prompt', 'response', 'output']) {
    if (key in rec) {
      const extracted = extractTextFromValue(rec[key], depth + 1);
      if (extracted) return extracted;
    }
  }
  if ('parts' in rec) {
    const extracted = extractTextFromValue(rec.parts, depth + 1);
    if (extracted) return extracted;
  }
  const fnCall = asRecord(rec.functionCall ?? rec.function_call ?? rec.tool_use);
  if (fnCall && typeof fnCall.name === 'string') {
    return `Tool call: ${fnCall.name}`;
  }
  const fnResp = asRecord(rec.functionResponse ?? rec.function_response ?? rec.tool_result);
  if (fnResp && typeof fnResp.name === 'string') {
    return `Tool result: ${fnResp.name}`;
  }
  return '';
}

function extractAffectedPaths(record: Record<string, unknown>): string[] {
  const found = new Set<string>();
  const pathKeys = new Set([
    'filePath',
    'file_path',
    'path',
    'TargetFile',
    'AbsolutePath',
    'targetFile',
    'absolutePath',
    'affectedPaths'
  ]);

  function visit(node: unknown, depth: number): void {
    if (depth > 4 || found.size >= MAX_AFFECTED_PATHS || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const rec = asRecord(node);
    if (!rec) return;
    for (const [key, val] of Object.entries(rec)) {
      if (found.size >= MAX_AFFECTED_PATHS) break;
      if (pathKeys.has(key)) {
        if (typeof val === 'string' && val.trim().length > 0 && val.trim().length <= MAX_PATH_LENGTH) {
          found.add(redactSecrets(val.trim()));
        } else if (Array.isArray(val)) {
          for (const item of val) {
            if (typeof item === 'string' && item.trim().length > 0 && item.trim().length <= MAX_PATH_LENGTH) {
              found.add(redactSecrets(item.trim()));
              if (found.size >= MAX_AFFECTED_PATHS) break;
            }
          }
        }
      } else if (typeof val === 'object' && val !== null) {
        visit(val, depth + 1);
      }
    }
  }

  visit(record, 0);
  return Array.from(found);
}

function collapseWhitespace(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

function truncateText(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input;
  return `${input.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function parseAntigravityTranscriptLine(
  rawLine: string,
  meta: {
    conversationId: string;
    lineNumber: number;
    transcriptPath: string;
    defaultHumanId?: string;
    defaultHumanName?: string;
    extraTags?: string[];
    pendingContext?: {
      promptId?: string;
      input?: string;
      inference?: string;
    };
  }
): AntigravityLightweightEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const record = asRecord(parsedUnknown);
  if (!record) return null;

  const nestedMessage = asRecord(record.message);
  const rawSource = String(record.source ?? '').trim().toLowerCase();
  const rawRole = String(
    record.role ??
      record.author ??
      record.sender ??
      record.speaker ??
      nestedMessage?.role ??
      ''
  )
    .trim()
    .toLowerCase();

  const rawType = String(
    record.type ??
      record.kind ??
      record.eventType ??
      record.event ??
      nestedMessage?.type ??
      ''
  )
    .trim()
    .toLowerCase();

  // Extract native Antigravity `tool_calls[]` (and camelCase `toolCalls[]`) array for high-res telemetry
  const rawToolCallsArr = Array.isArray(record.tool_calls)
    ? record.tool_calls
    : Array.isArray(record.toolCalls)
      ? record.toolCalls
      : [];
  const parsedToolCalls: Array<{
    name: string;
    argsPreview?: string;
    status?: 'ok' | 'error' | 'pending';
    durationMs?: number;
  }> = [];
  for (const tcRaw of rawToolCallsArr.slice(0, 12)) {
    const tc = asRecord(tcRaw);
    if (!tc) continue;
    const tcName = typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim().slice(0, 96) : null;
    if (!tcName) continue;
    let argsPreview: string | undefined;
    if (tc.args !== undefined && tc.args !== null) {
      const rawArgs = typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args);
      const cleanArgs = collapseWhitespace(redactSecrets(rawArgs));
      if (cleanArgs) argsPreview = truncateText(cleanArgs, 180);
    }
    const tcStatusRaw = typeof tc.status === 'string' ? tc.status.toLowerCase() : '';
    const status: 'ok' | 'error' | 'pending' =
      tcStatusRaw === 'error' || tcStatusRaw === 'failed' || tc.isError === true
        ? 'error'
        : tcStatusRaw === 'pending'
          ? 'pending'
          : 'ok';
    const dur = tc.durationMs ?? tc.duration_ms;
    const durationMs = typeof dur === 'number' && Number.isFinite(dur) && dur >= 0 ? Math.round(dur) : undefined;
    parsedToolCalls.push({
      name: tcName,
      ...(argsPreview ? { argsPreview } : {}),
      status,
      ...(durationMs !== undefined ? { durationMs } : {})
    });
  }

  const fnCall = asRecord(record.functionCall ?? record.function_call ?? record.toolCall ?? record.tool_call);
  const fnResp = asRecord(record.functionResponse ?? record.function_response ?? record.toolResult ?? record.tool_result);
  const toolNameCandidate =
    record.toolName ??
    record.tool_name ??
    (typeof record.tool === 'string' ? record.tool : asRecord(record.tool)?.name) ??
    fnCall?.name ??
    fnResp?.name ??
    (parsedToolCalls.length === 1 ? parsedToolCalls[0]!.name : undefined) ??
    (rawRole === 'tool' || rawType.includes('tool') ? record.name : undefined);
  const toolName = typeof toolNameCandidate === 'string' && toolNameCandidate.trim().length > 0
    ? toolNameCandidate.trim()
    : undefined;

  const modelCandidate = record.model ?? record.modelName ?? nestedMessage?.model;
  const modelName = typeof modelCandidate === 'string' && modelCandidate.trim().length > 0
    ? modelCandidate.trim()
    : undefined;

  // High-resolution token & step counters from native Antigravity transcript schema
  const rawInTok = record.input_tokens ?? record.inputTokens;
  const rawOutTok = record.output_tokens ?? record.outputTokens;
  const rawCacheTok = record.cache_read_tokens ?? record.cacheReadTokens;
  const rawStepIdx = record.step_index ?? record.stepIndex;
  const inputTokens = typeof rawInTok === 'number' && Number.isFinite(rawInTok) && rawInTok >= 0 ? Math.round(rawInTok) : undefined;
  const outputTokens = typeof rawOutTok === 'number' && Number.isFinite(rawOutTok) && rawOutTok >= 0 ? Math.round(rawOutTok) : undefined;
  const cacheReadTokens = typeof rawCacheTok === 'number' && Number.isFinite(rawCacheTok) && rawCacheTok >= 0 ? Math.round(rawCacheTok) : undefined;
  const stepIndex = typeof rawStepIdx === 'number' && Number.isFinite(rawStepIdx) && rawStepIdx >= 0 ? Math.round(rawStepIdx) : undefined;

  const explicitInput = extractTextFromValue(record.input ?? record.prompt);
  const explicitInference = extractTextFromValue(record.inference ?? record.thinking ?? record.thought ?? record.reasoning);
  const explicitOutput = extractTextFromValue(record.output ?? record.response);
  const hasThinkingField = explicitInference.length > 0;
  const isPromptExchange = explicitInput.length > 0 && explicitOutput.length > 0;
  const isNativePlannerWithTools = rawType === 'planner_response' && parsedToolCalls.length > 0;

  const primaryText =
    extractTextFromValue(record.summary) ||
    extractTextFromValue(record.text) ||
    extractTextFromValue(record.content) ||
    extractTextFromValue(record.message) ||
    explicitOutput ||
    explicitInput ||
    extractTextFromValue(record.parts) ||
    (isNativePlannerWithTools
      ? `Planner executed ${parsedToolCalls.length} tool call(s): ${parsedToolCalls.map((t) => t.name).join(', ')}`
      : '') ||
    explicitInference ||
    extractTextFromValue(record.error);

  const isError =
    record.isError === true ||
    record.is_error === true ||
    record.status === 'failed' ||
    record.status === 'error' ||
    record.status === 'ERROR' ||
    (record.error !== undefined && record.error !== null && record.error !== false);

  const isCompaction = rawType.includes('compact');
  const isThinking =
    !isCompaction &&
    !isPromptExchange &&
    !isNativePlannerWithTools &&
    (rawRole === 'thought' ||
      rawRole === 'thinking' ||
      rawType.includes('think') ||
      rawType.includes('thought') ||
      rawType.includes('reason') ||
      (hasThinkingField &&
        !record.text &&
        !record.content &&
        !record.response &&
        !record.output &&
        !record.prompt &&
        !record.input));

  if (!primaryText && !toolName && parsedToolCalls.length === 0 && !isError && !isCompaction) {
    return null;
  }

  let eventType: NumberOneEventType = 'chat.turn';
  if (isCompaction) {
    eventType = 'context.compacted';
  } else if (isThinking) {
    eventType = 'chat.thinking';
  } else if (isError) {
    eventType = 'attempt.failed';
  }

  const isUser =
    !isPromptExchange &&
    (rawRole === 'user' ||
      rawRole === 'human' ||
      rawSource === 'user_explicit' ||
      rawType === 'user' ||
      rawType === 'user_input' ||
      rawType === 'user_message' ||
      rawType === 'human_message' ||
      rawType === 'prompt');
  const isSystem =
    !isPromptExchange &&
    !isUser &&
    (rawRole === 'system' ||
      rawSource === 'system_sdk' ||
      rawType === 'system' ||
      rawType === 'system_message');
  const isTool =
    !isPromptExchange &&
    !isNativePlannerWithTools &&
    !isUser &&
    !isSystem &&
    (rawRole === 'tool' || rawType.includes('tool') || toolName !== undefined);
  const isAssistantResponse = !isUser && !isTool && !isSystem && !isThinking && !isCompaction;

  let actor: NumberOneActor;
  let roleLabel: string;
  if (isUser) {
    actor = {
      kind: 'human',
      id: meta.defaultHumanId ?? 'user:antigravity',
      name: meta.defaultHumanName ?? 'User'
    };
    roleLabel = 'user';
  } else if (isTool) {
    actor = {
      kind: 'ai-agent',
      id: toolName ? `tool:${toolName.slice(0, 64)}` : 'ai-agent:antigravity-tool',
      name: toolName ?? 'Antigravity Tool'
    };
    roleLabel = toolName ? `tool:${toolName}` : 'tool';
  } else if (isSystem) {
    actor = {
      kind: 'watcher',
      id: 'watcher:antigravity',
      name: 'Antigravity System'
    };
    roleLabel = 'system';
  } else {
    actor = {
      kind: 'ai-agent',
      id: 'agent:antigravity',
      name: modelName ?? 'Antigravity'
    };
    roleLabel = isThinking ? 'thinking' : isPromptExchange ? 'prompt' : 'assistant';
  }

  const redactedText = redactSecrets(primaryText);
  const compactText = collapseWhitespace(redactedText);
  const prefix = `[${roleLabel}]`;
  const rawSummary = compactText
    ? `${prefix} ${compactText}`
    : toolName
      ? `${prefix} invoked ${toolName}`
      : `${prefix} ${rawType || eventType}`;
  const summary = truncateText(rawSummary, MAX_SUMMARY_LENGTH);

  const tagSet = new Set<string>(['antigravity', 'chat']);
  const roleTag = sanitizeTag(isTool ? 'tool' : roleLabel);
  if (roleTag) tagSet.add(roleTag);
  if (toolName) {
    const t = sanitizeTag(`tool:${toolName}`);
    if (t) tagSet.add(t);
  }
  for (const tc of parsedToolCalls) {
    const t = sanitizeTag(`tool:${tc.name}`);
    if (t) tagSet.add(t);
  }
  if (meta.extraTags) {
    for (const extra of meta.extraTags) {
      const t = sanitizeTag(extra);
      if (t) tagSet.add(t);
    }
  }
  const tags = Array.from(tagSet).slice(0, MAX_TAGS);

  const affectedPaths = extractAffectedPaths(record);
  const timestamp = normalizeTimestamp(
    record.timestamp ?? record.ts ?? record.createdAt ?? record.created_at ?? record.time ?? nestedMessage?.timestamp
  );

  const promptInput = truncateText(
    redactSecrets(
      explicitInput || (isUser ? primaryText : isAssistantResponse ? meta.pendingContext?.input ?? '' : '')
    ),
    MAX_PREVIEW_LENGTH
  );
  const promptInference = truncateText(
    redactSecrets(
      explicitInference ||
        (isThinking ? primaryText : isAssistantResponse ? meta.pendingContext?.inference ?? '' : '')
    ),
    MAX_PREVIEW_LENGTH
  );
  const promptOutput = truncateText(
    redactSecrets(explicitOutput || (isAssistantResponse ? primaryText : '')),
    MAX_PREVIEW_LENGTH
  );
  const promptIdCandidate =
    (typeof record.promptId === 'string' && record.promptId.trim()) ||
    meta.pendingContext?.promptId ||
    `prm_${sanitizeSessionId(meta.conversationId).slice(0, 24)}_${meta.lineNumber}`;
  const latencyCandidate = record.latencyMs ?? record.latency_ms;
  const latencyMs =
    typeof latencyCandidate === 'number' && Number.isFinite(latencyCandidate) && latencyCandidate >= 0
      ? Math.round(latencyCandidate)
      : undefined;

  const payload = redactObjectDeep<Record<string, unknown>>({
    conversationId: meta.conversationId,
    lineNumber: meta.lineNumber,
    role: rawRole || roleLabel,
    ...(rawSource ? { source: rawSource } : {}),
    entryType: rawType || eventType,
    promptId: promptIdCandidate,
    ...(promptInput ? { input: promptInput } : {}),
    ...(promptInference ? { inference: promptInference } : {}),
    ...(promptOutput ? { output: promptOutput } : {}),
    ...(toolName ? { toolName } : {}),
    ...(parsedToolCalls.length > 0 ? { toolCalls: parsedToolCalls, toolCallCount: parsedToolCalls.length } : {}),
    ...(modelName ? { model: modelName } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    ...(isError ? { isError: true } : {}),
    preview: truncateText(redactedText || summary, MAX_PREVIEW_LENGTH)
  });

  const sessionId = sanitizeSessionId(meta.conversationId);
  const sourceEventId = `ag-${sha256Hex(
    `${sessionId}\0${meta.lineNumber}\0${eventType}\0${timestamp}\0${summary}`
  ).slice(0, 32)}`;

  return {
    sourceEventId,
    type: eventType,
    summary,
    actor,
    harness: 'antigravity',
    sessionId,
    tags,
    affectedPaths,
    payload,
    timestamp
  };
}

/**
 * Non-blocking connector that discovers and tails Antigravity conversation transcripts
 * (`transcript.jsonl` under `~/.gemini/antigravity/brain` and `~/.gemini/jetski/brain`)
 * and streams redacted chat turns & thinking events into Number One Bridge.
 */
export class AntigravityChatConnector {
  public readonly brainDirs: string[];
  public readonly stateFile?: string;
  private readonly target: WorkspaceConnectorTarget;
  private readonly fromEnd: boolean;
  private readonly batchSize: number;
  private readonly debounceMs: number;
  private readonly pollIntervalMs: number;
  private readonly defaultHumanId?: string;
  private readonly defaultHumanName?: string;
  private readonly extraTags?: string[];
  private readonly maxReadChunkBytes: number;
  private readonly onBatchShipped?: AntigravityChatConnectorOptions['onBatchShipped'];
  private readonly onError?: AntigravityChatConnectorOptions['onError'];

  private readonly stateQueue = new AsyncWriteQueue();
  private stateLoaded = false;
  private state: AntigravityWatcherState = { schemaVersion: 1, files: {} };
  private stateWriteSeq = 0;
  private watchers = new Map<string, fs.FSWatcher>();
  private pollTimer: NodeJS.Timeout | null = null;
  private pollTickCount = 0;
  private debounceTimer: NodeJS.Timeout | null = null;
  private syncing = false;
  private pendingRescan = false;
  private statePendingPersist = false;
  private stopped = true;

  constructor(options: AntigravityChatConnectorOptions) {
    const rawDirs =
      options.brainDirs && options.brainDirs.length > 0
        ? options.brainDirs
        : getDefaultAntigravityBrainDirs();
    this.brainDirs = Array.from(new Set(rawDirs.map((d) => path.resolve(d))));
    this.stateFile = options.stateFile ? path.resolve(options.stateFile) : undefined;
    this.target = options.target;
    this.fromEnd = options.fromEnd ?? false;
    this.batchSize = Math.max(1, Math.min(250, options.batchSize ?? 50));
    this.debounceMs = Math.max(25, options.debounceMs ?? 200);
    this.pollIntervalMs = Math.max(250, options.pollIntervalMs ?? 2500);
    this.defaultHumanId = options.defaultHumanId;
    this.defaultHumanName = options.defaultHumanName;
    this.extraTags = options.extraTags;
    this.maxReadChunkBytes = Math.max(4096, options.maxReadChunkBytes ?? 2 * 1024 * 1024);
    this.onBatchShipped = options.onBatchShipped;
    this.onError = options.onError;
  }

  public getCheckpoint(transcriptPath: string): AntigravityTranscriptCursor | undefined {
    return this.state.files[path.resolve(transcriptPath)];
  }

  public async loadState(): Promise<void> {
    if (this.stateLoaded) return;
    this.stateLoaded = true;
    if (!this.stateFile) return;

    try {
      const raw = await fsp.readFile(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<AntigravityWatcherState>;
      if (parsed && parsed.schemaVersion === 1 && parsed.files && typeof parsed.files === 'object') {
        const cleanFiles: Record<string, AntigravityTranscriptCursor> = {};
        for (const [k, v] of Object.entries(parsed.files)) {
          if (
            v &&
            typeof v.offset === 'number' &&
            Number.isFinite(v.offset) &&
            v.offset >= 0 &&
            typeof v.lineNumber === 'number' &&
            Number.isFinite(v.lineNumber) &&
            v.lineNumber >= 0
          ) {
            cleanFiles[path.resolve(k)] = {
              offset: v.offset,
              lineNumber: v.lineNumber,
              size: typeof v.size === 'number' ? v.size : v.offset,
              mtimeMs: typeof v.mtimeMs === 'number' ? v.mtimeMs : 0,
              updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : new Date().toISOString(),
              ...(typeof v.pendingPromptId === 'string' && v.pendingPromptId ? { pendingPromptId: v.pendingPromptId } : {}),
              ...(typeof v.pendingInput === 'string' && v.pendingInput ? { pendingInput: v.pendingInput } : {}),
              ...(typeof v.pendingInference === 'string' && v.pendingInference ? { pendingInference: v.pendingInference } : {})
            };
          }
        }
        this.state = { schemaVersion: 1, files: cleanFiles };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async persistState(): Promise<void> {
    if (!this.stateFile) return;
    const targetFile = this.stateFile;
    const snapshot = JSON.stringify(this.state, null, 2) + '\n';
    await this.stateQueue.enqueue(async () => {
      await fsp.mkdir(path.dirname(targetFile), { recursive: true, mode: 0o700 });
      this.stateWriteSeq += 1;
      const tmpPath = `${targetFile}.${process.pid}.${Date.now()}.${this.stateWriteSeq}.tmp`;
      await fsp.writeFile(tmpPath, snapshot, { encoding: 'utf8', mode: 0o600 });
      await fsp.rename(tmpPath, targetFile);
    });
  }

  public async discoverTranscripts(): Promise<Array<{ transcriptPath: string; brainRoot: string }>> {
    const discovered: Array<{ transcriptPath: string; brainRoot: string }> = [];
    const seen = new Set<string>();

    const pickPreferredTranscript = (entries: fs.Dirent[]): string | null => {
      let hasFull = false;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (entry.name === 'transcript.jsonl') return 'transcript.jsonl';
        if (entry.name === 'transcript_full.jsonl') hasFull = true;
      }
      return hasFull ? 'transcript_full.jsonl' : null;
    };

    const tryCanonicalInDir = async (dir: string, root: string): Promise<boolean> => {
      for (const relSubdir of CANONICAL_TRANSCRIPT_SUBDIRS) {
        const logDir = path.join(dir, relSubdir);
        let entries: fs.Dirent[];
        try {
          entries = await fsp.readdir(logDir, { withFileTypes: true });
        } catch {
          continue;
        }
        const preferred = pickPreferredTranscript(entries);
        if (preferred) {
          const candidate = path.resolve(logDir, preferred);
          if (!seen.has(candidate)) {
            seen.add(candidate);
            discovered.push({ transcriptPath: candidate, brainRoot: root });
          }
          return true;
        }
      }
      return false;
    };

    const walk = async (dir: string, root: string, depth: number): Promise<void> => {
      if (depth > MAX_DISCOVERY_DEPTH) return;

      // Fast path for per-conversation directories (<brainRoot>/<convId>): probe canonical log directories directly
      // via readdir (zero per-file stat before open) without traversing hundreds of step/scratch/artifact subdirs.
      if (depth === 1 && (await tryCanonicalInDir(dir, root))) {
        return;
      }

      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      const preferred = pickPreferredTranscript(entries);
      if (preferred) {
        const full = path.resolve(dir, preferred);
        if (!seen.has(full)) {
          seen.add(full);
          discovered.push({ transcriptPath: full, brainRoot: root });
        }
      }

      const subdirs: string[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (SKIP_DISCOVERY_DIRS.has(entry.name)) continue;
        subdirs.push(path.join(dir, entry.name));
      }

      if (depth === 0 && subdirs.length > 1) {
        let nextIndex = 0;
        const workerCount = Math.min(DISCOVERY_CONCURRENCY, subdirs.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (nextIndex < subdirs.length) {
              const subdir = subdirs[nextIndex++]!;
              await walk(subdir, root, depth + 1);
            }
          })
        );
        return;
      }

      for (const subdir of subdirs) {
        await walk(subdir, root, depth + 1);
      }
    };

    for (const root of this.brainDirs) {
      let st: fs.Stats;
      try {
        st = await fsp.stat(root);
      } catch {
        continue;
      }

      if (st.isFile()) {
        const full = path.resolve(root);
        if (!seen.has(full)) {
          seen.add(full);
          discovered.push({ transcriptPath: full, brainRoot: path.dirname(full) });
        }
      } else if (st.isDirectory()) {
        await walk(root, root, 0);
      }
    }

    discovered.sort((a, b) => a.transcriptPath.localeCompare(b.transcriptPath));
    return discovered;
  }

  /**
   * Performs one non-blocking incremental scan across all discovered Antigravity transcripts.
   */
  public async syncOnce(): Promise<{
    transcriptsScanned: number;
    acceptedCount: number;
    duplicateCount: number;
  }> {
    if (this.syncing) {
      this.pendingRescan = true;
      return { transcriptsScanned: 0, acceptedCount: 0, duplicateCount: 0 };
    }

    this.syncing = true;
    let totalAccepted = 0;
    let totalDuplicate = 0;
    let transcriptsScanned = 0;

    try {
      await this.loadState();
      const transcripts = await this.discoverTranscripts();
      transcriptsScanned = transcripts.length;

      let nextIdx = 0;
      const workerCount = Math.min(FILE_SYNC_CONCURRENCY, Math.max(1, transcripts.length));
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextIdx < transcripts.length) {
            const item = transcripts[nextIdx++]!;
            const outcome = await this.syncTranscriptFile(item.transcriptPath, item.brainRoot);
            totalAccepted += outcome.acceptedCount;
            totalDuplicate += outcome.duplicateCount;
          }
        })
      );

      if (this.statePendingPersist) {
        this.statePendingPersist = false;
        await this.persistState();
      }

      return {
        transcriptsScanned,
        acceptedCount: totalAccepted,
        duplicateCount: totalDuplicate
      };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.onError?.(error);
      throw error;
    } finally {
      this.syncing = false;
      if (this.pendingRescan && !this.stopped) {
        this.pendingRescan = false;
        this.scheduleSync();
      }
    }
  }

  private async syncTranscriptFile(
    transcriptPath: string,
    brainRoot: string
  ): Promise<{ acceptedCount: number; duplicateCount: number }> {
    const absPath = path.resolve(transcriptPath);
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(absPath, 'r');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'EISDIR') {
        return { acceptedCount: 0, duplicateCount: 0 };
      }
      throw err;
    }

    let totalAccepted = 0;
    let totalDuplicate = 0;

    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        return { acceptedCount: 0, duplicateCount: 0 };
      }

      const existing = this.state.files[absPath];
      if (!existing && this.fromEnd) {
        this.state.files[absPath] = {
          offset: st.size,
          lineNumber: 0,
          size: st.size,
          mtimeMs: st.mtimeMs,
          updatedAt: new Date().toISOString()
        };
        this.statePendingPersist = true;
        return { acceptedCount: 0, duplicateCount: 0 };
      }

      let offset = existing ? existing.offset : 0;
      let lineNumber = existing ? existing.lineNumber : 0;
      let pendingPromptId = existing?.pendingPromptId;
      let pendingInput = existing?.pendingInput;
      let pendingInference = existing?.pendingInference;

      // Handle file truncation or replacement cleanly
      if (st.size < offset) {
        offset = 0;
        lineNumber = 0;
        pendingPromptId = undefined;
        pendingInput = undefined;
        pendingInference = undefined;
      }

      if (st.size === offset) {
        return { acceptedCount: 0, duplicateCount: 0 };
      }

      const conversationId = extractConversationId(absPath, brainRoot);
      let stateDirty = false;

      const buildCursor = (endOffset: number, currentLine: number): AntigravityTranscriptCursor => ({
        offset: endOffset,
        lineNumber: currentLine,
        size: st.size,
        mtimeMs: st.mtimeMs,
        updatedAt: new Date().toISOString(),
        ...(pendingPromptId ? { pendingPromptId } : {}),
        ...(pendingInput ? { pendingInput } : {}),
        ...(pendingInference ? { pendingInference } : {})
      });

      while (offset < st.size) {
        const remaining = st.size - offset;
        const toRead = Math.min(remaining, this.maxReadChunkBytes);
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await fh.read(buf, 0, toRead, offset);
        if (bytesRead <= 0) break;

        const slice = buf.subarray(0, bytesRead);
        const lastNewlineIdx = slice.lastIndexOf(0x0a);
        if (lastNewlineIdx === -1) {
          if (bytesRead === this.maxReadChunkBytes && offset + bytesRead < st.size) {
            // Oversized line exceeds chunk buffer — scan forward to its terminating newline so tailing never stalls
            const nextOffset = await this.findNextNewlineOffset(fh, offset + bytesRead, st.size);
            if (nextOffset === null) {
              break;
            }
            lineNumber += 1;
            offset = nextOffset;
            this.state.files[absPath] = buildCursor(offset, lineNumber);
            await this.persistState();
            continue;
          }
          // Trailing partial line still being written; wait for newline on a future scan
          break;
        }

        const completeBuf = slice.subarray(0, lastNewlineIdx + 1);
        const rawLines = completeBuf.toString('utf8').split('\n');
        // Remove empty trailing element produced by the terminating newline
        if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
          rawLines.pop();
        }

        let batchEvents: AntigravityLightweightEvent[] = [];
        let cursorOffset = offset;

        const flushBatch = async (endOffset: number, currentLine: number): Promise<void> => {
          if (batchEvents.length === 0) return;
          const outcome = await this.shipBatch(batchEvents);
          totalAccepted += outcome.acceptedCount;
          totalDuplicate += outcome.duplicateCount;
          batchEvents = [];

          this.state.files[absPath] = buildCursor(endOffset, currentLine);
          stateDirty = false;
          await this.persistState();

          this.onBatchShipped?.({
            transcriptPath: absPath,
            conversationId,
            repoId: this.target.repoId,
            acceptedCount: outcome.acceptedCount,
            duplicateCount: outcome.duplicateCount,
            byteOffset: endOffset,
            lineNumber: currentLine
          });
        };

        for (const rawLine of rawLines) {
          const lineByteLen = Buffer.byteLength(rawLine, 'utf8') + 1;
          cursorOffset += lineByteLen;
          lineNumber += 1;

          const parsedEvent = parseAntigravityTranscriptLine(rawLine, {
            conversationId,
            lineNumber,
            transcriptPath: absPath,
            defaultHumanId: this.defaultHumanId,
            defaultHumanName: this.defaultHumanName,
            extraTags: this.extraTags,
            pendingContext: {
              promptId: pendingPromptId,
              input: pendingInput,
              inference: pendingInference
            }
          });

          if (parsedEvent) {
            const p = parsedEvent.payload;
            const role = typeof p.role === 'string' ? p.role : '';
            const evInput = typeof p.input === 'string' ? p.input : '';
            const evInference = typeof p.inference === 'string' ? p.inference : '';
            const evOutput = typeof p.output === 'string' ? p.output : '';

            if (parsedEvent.actor.kind === 'human' && evInput && !evOutput) {
              pendingPromptId = `prm_${sanitizeSessionId(conversationId).slice(0, 24)}_${lineNumber}`;
              pendingInput = evInput;
              pendingInference = undefined;
              parsedEvent.payload.promptId = pendingPromptId;
            } else if (parsedEvent.type === 'chat.thinking' && evInference) {
              if (!pendingPromptId) {
                pendingPromptId = `prm_${sanitizeSessionId(conversationId).slice(0, 24)}_${lineNumber}`;
              }
              pendingInference = truncateText(
                pendingInference ? `${pendingInference}\n${evInference}` : evInference,
                MAX_PREVIEW_LENGTH
              );
              parsedEvent.payload.promptId = pendingPromptId;
            } else if (evOutput && role !== 'tool') {
              pendingInference = undefined;
            }

            batchEvents.push(parsedEvent);
            if (batchEvents.length >= this.batchSize) {
              await flushBatch(cursorOffset, lineNumber);
            }
          } else {
            stateDirty = true;
          }
        }

        if (batchEvents.length > 0) {
          await flushBatch(cursorOffset, lineNumber);
        } else if (stateDirty || cursorOffset > offset) {
          this.state.files[absPath] = buildCursor(cursorOffset, lineNumber);
          await this.persistState();
        }

        offset = cursorOffset;
      }
    } finally {
      await fh.close();
    }

    return { acceptedCount: totalAccepted, duplicateCount: totalDuplicate };
  }

  public async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;

    await this.syncOnce().catch(() => {
      // Forwarded via onError; keep watcher alive for transient Bridge outages
    });

    await this.refreshWatchers();

    this.pollTickCount = 0;
    this.pollTimer = setInterval(() => {
      if (!this.stopped) {
        this.pollTickCount += 1;
        const needRefresh = this.pollTickCount % 12 === 0;
        const job = needRefresh ? this.refreshWatchers().then(() => this.syncOnce()) : this.syncOnce();
        void job.catch(() => {
          // Forwarded via onError
        });
      }
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const watcher of this.watchers.values()) {
      watcher.close();
    }
    this.watchers.clear();
    await this.stateQueue.drain();
  }

  private async refreshWatchers(): Promise<void> {
    const supportsRecursiveWatch = process.platform === 'win32' || process.platform === 'darwin';
    const watchTargets = new Set<string>();
    for (const root of this.brainDirs) {
      try {
        const st = await fsp.stat(root);
        if (st.isDirectory()) watchTargets.add(root);
      } catch {
        // Brain directory might not exist yet; poll timer picks it up once created
      }
    }

    if (!supportsRecursiveWatch) {
      const transcripts = await this.discoverTranscripts();
      const withMtime: Array<{ dir: string; mtimeMs: number }> = [];
      for (const item of transcripts) {
        const cur = this.state.files[path.resolve(item.transcriptPath)];
        withMtime.push({ dir: path.dirname(item.transcriptPath), mtimeMs: cur?.mtimeMs ?? 0 });
      }
      withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of withMtime.slice(0, MAX_ACTIVE_DIR_WATCHERS)) {
        watchTargets.add(item.dir);
      }
    }

    for (const [watchedDir, watcher] of this.watchers.entries()) {
      if (!watchTargets.has(watchedDir)) {
        watcher.close();
        this.watchers.delete(watchedDir);
      }
    }

    for (const dir of watchTargets) {
      if (this.watchers.has(dir)) continue;
      try {
        const isRoot = this.brainDirs.includes(dir);
        const watcher =
          supportsRecursiveWatch && isRoot
            ? fs.watch(dir, { recursive: true }, (_eventType, filename) => {
                if (!filename || String(filename).includes('transcript')) {
                  this.scheduleSync();
                }
              })
            : fs.watch(dir, () => {
                this.scheduleSync();
              });
        watcher.on('error', () => {
          watcher.close();
          this.watchers.delete(dir);
        });
        this.watchers.set(dir, watcher);
      } catch {
        // Polling remains active as fallback
      }
    }
  }

  private scheduleSync(): void {
    if (this.stopped) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.stopped) {
        void this.syncOnce().catch(() => {
          // Forwarded via onError
        });
      }
    }, this.debounceMs);
  }

  private async findNextNewlineOffset(
    fh: fsp.FileHandle,
    startOffset: number,
    fileSize: number
  ): Promise<number | null> {
    const scanSize = 64 * 1024;
    const scanBuf = Buffer.allocUnsafe(scanSize);
    let pos = startOffset;
    while (pos < fileSize) {
      const toRead = Math.min(scanSize, fileSize - pos);
      const { bytesRead } = await fh.read(scanBuf, 0, toRead, pos);
      if (bytesRead <= 0) return null;
      const idx = scanBuf.subarray(0, bytesRead).indexOf(0x0a);
      if (idx !== -1) {
        return pos + idx + 1;
      }
      pos += bytesRead;
    }
    return null;
  }

  private async shipBatch(
    events: AntigravityLightweightEvent[]
  ): Promise<{ acceptedCount: number; duplicateCount: number }> {
    if (this.target.mode === 'engine') {
      const res = await this.target.engine.ingestStreamEvents(
        this.target.actor,
        this.target.repoId,
        { events }
      );
      return {
        acceptedCount: res.acceptedCount,
        duplicateCount: res.duplicateCount
      };
    }

    let base = this.target.bridgeUrl;
    while (base.endsWith('/')) base = base.slice(0, -1);
    const url = `${base}/api/v1/repos/${encodeURIComponent(this.target.repoId)}/streams/events`;
    const subBatches = splitBatchesByByteBudget(events, 500, DEFAULT_ADAPTIVE_BATCH_BYTES);
    let totalAccepted = 0;
    let totalDuplicate = 0;

    for (const subBatch of subBatches) {
      const serialized = JSON.stringify({ events: subBatch });
      const prepared = compressRequestBodyGzip(serialized);
      const baseHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        'Accept-Encoding': 'br, gzip, deflate'
      };
      if (this.target.token) {
        baseHeaders.Authorization = `Bearer ${this.target.token}`;
      }
      if (this.target.principalHeader) {
        baseHeaders['X-Bridge-Principal'] = this.target.principalHeader;
      }

      const sendRequest = async (useCompression: boolean): Promise<Response> => {
        const headers = { ...baseHeaders };
        let payloadBody: string | Uint8Array = serialized;
        if (useCompression && prepared.compressed && Buffer.isBuffer(prepared.body)) {
          headers['Content-Encoding'] = 'gzip';
          payloadBody = new Uint8Array(prepared.body);
        }
        return fetch(url, {
          method: 'POST',
          headers,
          body: payloadBody,
          signal: AbortSignal.timeout(15_000)
        });
      };

      let res = await sendRequest(prepared.compressed);
      if (res.status === 415 && prepared.compressed) {
        await res.body?.cancel().catch(() => {});
        res = await sendRequest(false);
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Bridge HTTP ${res.status} on ${url}: ${text.slice(0, 300)}`);
      }

      const body = (await res.json()) as { acceptedCount?: number; duplicateCount?: number };
      totalAccepted += body.acceptedCount ?? subBatch.length;
      totalDuplicate += body.duplicateCount ?? 0;
    }

    return {
      acceptedCount: totalAccepted,
      duplicateCount: totalDuplicate
    };
  }
}
