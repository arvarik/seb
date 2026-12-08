import { MODEL_FAMILIES, type ModelProviderId } from '../ai/model-provider.js';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  createUIMessageStream,
  DirectChatTransport,
  getToolName,
  isToolUIPart,
  type ChatTransport,
  type UIMessage,
  type UIMessageChunk,
} from 'ai';

import type { createFantasyFootballAgent } from '../agent.js';
import { compactsOlderTurns } from '../ai/context.js';
import { traceJudgmentStream } from '../ai/judgment.js';
import {
  runWithRequestSignal,
  throwIfRequestAborted,
} from '../ai/request-signal.js';
import {
  buildFreeformRecommendationEvidence,
  buildRecommendationRecoveryPrompt,
  enforceFreeformRecommendation,
  hasNonToleratedStaleSource,
  questionRequestsRecommendation,
  isRetryPrompt,
  recommendationContextQuestion,
  type RecommendationEvidence,
  type RecommendationToolResult,
} from '../analysis/recommendation-eligibility.js';
import {
  getSharedSebDatabase,
  type SebDatabase,
} from '../data/sqlite-store.js';
import {
  formatDoctorReport,
  runDoctor,
  type DoctorReport,
  type GeminiVerificationTelemetryOptions,
} from '../doctor.js';
import { formatInteractiveStreamError } from './stream-error.js';
import {
  formatReplaySummary,
  runNflverseBaselineReplay,
} from '../evaluation/nflverse-runner.js';
import { TeamIdentityRegistry } from '../identity/teams.js';
import { formatDocSearch, searchSebDocs } from '../system/docs.js';
import { formatSystemMetadata, isSystemTopic } from '../system/metadata.js';
import { NflverseClient } from '../nflverse/client.js';
import { SleeperClient } from '../sleeper/client.js';
import {
  formatEvidenceMarkdown,
  normalizeWebUrl,
  sourceRetrievalDetail,
  SourceTracker,
  type DataSourceRecord,
} from '../sources.js';
import { WeatherClient } from '../weather/client.js';
import {
  analyzeUsage,
  formatStatsReport,
  formatUsageReport,
  usageQuery,
  usageWindow,
  type UsageScope,
} from '../usage/analytics.js';
import type { SebUsageTelemetry } from '../usage/telemetry.js';
import {
  FileSetupProfileStore,
  formatSetupProfile,
  type SetupProfileStore,
} from '../setup/profile.js';
import {
  applySetupProfile,
  connectSleeperSession,
  createSetupProfile,
  disconnectSleeperSession,
  focusSessionLeague,
  refreshAutomaticSession,
  resolveCurrentNflWeek,
} from '../setup/wizard.js';
import {
  completeInteractiveInput,
  findInteractiveCommand,
  formatCommandCatalog,
  formatCompletions,
  generateShellCompletion,
  interactiveCommandArgumentError,
  interactiveCommandPrivacyError,
  isLocalOnlyInteractiveCommandInput,
  MODEL_PROVIDER_VALUES,
  parseInteractiveCommandInput,
  type CompletionShell,
} from './commands.js';
import {
  buildWeeklyPortfolioBrief,
  formatWeeklyPortfolioBrief,
} from '../analysis/portfolio-brief.js';
import type { NewsClient } from '../news/client.js';
import {
  forgetNotes,
  formatSavedNotes,
  memoryOwner,
  saveNotes,
  type UserMemoryStore,
} from './memory.js';
import {
  clearSessionWorkingMemory,
  formatFantasyDashboard,
  formatSessionStatus,
  formatSessionWorkingMemory,
  getContextualSuggestions,
  memoryScopeLabel,
  normalizeSessionSeasonType,
  recordSessionTurnMemory,
  resolveUserConfirmedToolContext,
  resolveUserRequestedToolContext,
  type SessionState,
} from './session.js';
import { formatSkillList, parseSkillInvocation } from './skills.js';
import { sourceBadge } from './presentation.js';
import {
  InteractiveUiState,
  type InteractiveModelState,
} from './ui-state.js';

type SebAgent = ReturnType<typeof createFantasyFootballAgent>;

const VISIBLE_WEB_SOURCE_LIMIT = 3;
const INTERACTIVE_PROMPT_CHARACTER_LIMIT = 32_000;
const MODEL_CONTEXT_CHARACTER_LIMIT = 120_000;
const MODEL_MESSAGE_LIMIT = 24;
const TRACKED_MESSAGE_LIMIT = 96;
const FRESH_EVIDENCE_REUSE_TTL_MS = 5 * 60_000;
const UNCOMPACTED_RECENT_TURN_COUNT = 3;

export interface PriorTurnRecommendationEvidence {
  sources: readonly DataSourceRecord[];
  toolResults: readonly RecommendationToolResult[];
}

export interface DecorateResponseStreamOptions {
  priorEvidence?: PriorTurnRecommendationEvidence;
  recoverBlockedDecision?: (context: {
    blockedAnswer: string;
    evidence: RecommendationEvidence;
    reasons: readonly string[];
  }) => Promise<ReadableStream<UIMessageChunk> | null>;
}

type RecommendationStreamToolState = {
  input: unknown;
  toolCallId: string;
  toolName: string;
} & (
  | { state: 'pending' }
  | { output: unknown; state: 'completed' }
);

export interface SebInteractiveTransportOptions {
  agent: SebAgent;
  doctor?: (offline: boolean) => Promise<DoctorReport>;
  environment: NodeJS.ProcessEnv;
  memoryStore?: UserMemoryStore;
  model: string;
  news?: { clearCache(): void; search?: NewsClient['search'] };
  provider?: string;
  providerLabel?: string;
  nflverse: NflverseClient;
  session: SessionState;
  sleeper: SleeperClient;
  sources: SourceTracker;
  profileStore?: SetupProfileStore;
  version: string;
  weather: WeatherClient;
  uiState?: InteractiveUiState;
  usageDatabase?: Pick<SebDatabase, 'readUsageDataset'>;
  usageNow?: () => Date;
  usageSessionId?: string;
  usageTelemetry?: Pick<SebUsageTelemetry, 'abortUnfinished' | 'closeUnfinished'>;
  usageTelemetryDatabase?: GeminiVerificationTelemetryOptions['database'];
  switchModel?: InteractiveModelSwitcher;
}

export interface InteractiveModelSwitchRequest {
  model?: string;
  provider?: string;
}

export interface InteractiveModelSwitchResult extends InteractiveModelState {
  agent: SebAgent;
  onActivated?: () => void;
}

export type InteractiveModelSwitcher = (
  request: InteractiveModelSwitchRequest,
) => Promise<InteractiveModelSwitchResult>;

function cloneSessionState(state: SessionState): SessionState {
  return {
    ...state,
    leagues: [...state.leagues],
    leagueOptions: [...state.leagueOptions],
    ...(state.memory ? { memory: structuredClone(state.memory) } : {}),
    rosterOptions: [...state.rosterOptions],
    usage: state.usage,
  };
}

export class SebInteractiveTransport implements ChatTransport<UIMessage> {
  private readonly evictedTurnUserIds = new Set<string>();
  private readonly localOnlyMessageIds = new Set<string>();
  private agent: SebAgent;
  private delegate: ChatTransport<UIMessage>;
  private lastRefreshedAt = 0;
  private readonly options: SebInteractiveTransportOptions;
  private readonly profileStore: SetupProfileStore;
  private readonly skillPromptByMessageId = new Map<string, string>();
  private readonly uiState: InteractiveUiState;

  constructor(options: SebInteractiveTransportOptions) {
    this.options = options;
    this.uiState = options.uiState ?? new InteractiveUiState();
    if (!this.uiState.activeModel) {
      this.uiState.setActiveModel({
        model: options.model,
        provider: options.provider ?? 'configured',
        providerLabel: options.providerLabel ?? options.provider ?? 'Configured provider',
      });
    }
    this.profileStore = options.profileStore ?? new FileSetupProfileStore({
      environment: options.environment,
    });
    this.agent = options.agent;
    this.delegate = this.createDelegate(options.agent);
  }

  private createDelegate(agent: SebAgent): ChatTransport<UIMessage> {
    return {
      sendMessages: (options) => {
        const transport = new DirectChatTransport({
          agent,
          generateMessageId: () => {
            const lastMessage = options.messages.at(-1);
            return lastMessage?.role === 'assistant' ? lastMessage.id : randomUUID();
          },
          onError: (error) => formatInteractiveStreamError(error, {
            providerLabel: this.uiState.activeModel?.providerLabel ?? 'The model provider',
          }),
          sendSources: true,
        }) as unknown as ChatTransport<UIMessage>;
        return transport.sendMessages(options);
      },
      reconnectToStream: async () => null,
    };
  }

  async sendMessages(
    options: Parameters<ChatTransport<UIMessage>['sendMessages']>[0],
  ): Promise<ReadableStream<UIMessageChunk>> {
    const usageTelemetry = this.options.usageTelemetry;
    if (usageTelemetry && options.abortSignal) {
      const abortUsage = () => {
        usageTelemetry.abortUnfinished(options.abortSignal?.reason);
      };
      if (options.abortSignal.aborted) abortUsage();
      else options.abortSignal.addEventListener('abort', abortUsage, { once: true });
    }
    const lastMessage = options.messages.at(-1);
    const rawText = lastMessage?.role === 'user' ? messageText(lastMessage) : '';
    if (rawText.length > INTERACTIVE_PROMPT_CHARACTER_LIMIT) {
      if (lastMessage) this.markLocalOnlyMessage(lastMessage.id);
      return localTextStream(
        `Input error: The prompt exceeds ${INTERACTIVE_PROMPT_CHARACTER_LIMIT.toLocaleString('en-US')} characters. Shorten it, then retry.`,
      );
    }
    const approvalContinuation = lastMessage?.role === 'assistant' &&
      hasRespondedApproval(lastMessage);
    const latestUser = latestUserMessage(options.messages);
    if (
      approvalContinuation &&
      estimateMessages(currentConversationTurn(options.messages)) >
        MODEL_CONTEXT_CHARACTER_LIMIT
    ) {
      if (latestUser) this.markLocalOnlyMessage(latestUser.id);
      if (lastMessage) this.markLocalOnlyMessage(lastMessage.id);
      return localTextStream(
        'Context error: The approval turn is too large to continue safely. Start a shorter request.',
      );
    }
    const text = lastMessage?.role === 'user'
      ? rawText.trim()
      : approvalContinuation && latestUser
      ? this.skillPromptByMessageId.get(latestUser.id) ??
        messageText(latestUser).trim()
      : '';
    const parsed = parseInteractiveCommandInput(text);
    if (lastMessage?.role === 'user' && parsed?.command?.name === 'skill') {
      const invocation = parseSkillInvocation(parsed.argumentText);
      if (invocation?.prompt) {
        this.options.sources.clear();
        this.options.session.skillId = invocation.skill.id;
        this.uiState.latestPrompt = invocation.prompt;
        this.uiState.recordCommand('skill');
        this.skillPromptByMessageId.set(lastMessage.id, invocation.prompt);
        return this.sendInteractivePrompt(options, invocation.prompt, usageTelemetry);
      }
    }
    const selectedMode = parsed?.command ? experienceModeForCommand(parsed.command.name) : null;
    if (lastMessage?.role === 'user' && selectedMode && parsed?.argumentText) {
      this.options.sources.clear();
      this.options.session.mode = selectedMode;
      this.options.session.skillId = 'general';
      this.uiState.latestPrompt = parsed.argumentText;
      this.uiState.recordCommand(parsed.command?.name ?? selectedMode);
      this.skillPromptByMessageId.set(lastMessage.id, parsed.argumentText);
      return this.sendInteractivePrompt(options, parsed.argumentText, usageTelemetry);
    }
    if (lastMessage?.role === 'user' && parsed) {
      this.markLocalOnlyMessage(lastMessage.id);
      let response: string;
      try {
        response = await runWithRequestSignal(
          options.abortSignal,
          () => this.runCommand(text, options.messages, lastMessage.id),
        );
      } catch (error) {
        response = `Command error: ${errorMessage(error)}`;
      }
      return localTextStream(recordSuggestions(response, this.options.session, this.uiState));
    }

    if (!approvalContinuation) this.options.sources.clear();
    return this.sendInteractivePrompt(
      options,
      text,
      usageTelemetry,
      approvalContinuation ? recommendationToolState(options.messages) : [],
    );
  }

  private async sendInteractivePrompt(
    options: Parameters<ChatTransport<UIMessage>['sendMessages']>[0],
    userPrompt: string,
    usageTelemetry: SebInteractiveTransportOptions['usageTelemetry'],
    initialToolState: readonly RecommendationStreamToolState[] = [],
  ): Promise<ReadableStream<UIMessageChunk>> {
    const activeFiltered = this.activeFilteredMessages(options.messages);
    const messages = this.modelMessagesFromFiltered(activeFiltered);
    const recommendationQuestion = recommendationContextQuestion(
      userPrompt,
      previousUserPrompt(messages),
      this.options.session.player,
    );
    const priorEvidence = this.recentVerifiedEvidence(activeFiltered);
    // Note stated preferences before the model call so they override saved notes in this turn.
    const noted = recordSessionTurnMemory(this.options.session, { userPrompt });
    await this.loadSavedMemory();
    const saved = this.options.session.savedMemory?.map((note) => note.text.toLowerCase());
    if (saved && noted.some((item) => !saved.includes(item.toLowerCase()))) {
      // Saved memory holds only what the user confirms, so ask before a preference outlives the session.
      this.uiState.notification =
        'Seb noted a preference for this session. Run /remember to keep it for future sessions.';
    }
    return traceJudgmentStream({
      name: 'seb.interactive.turn',
      sessionId: options.chatId,
      input: [{ role: 'user', content: userPrompt }],
    }, async () => decorateResponseStream(
      await this.delegate.sendMessages({ ...options, messages }),
      this.options.session,
      this.options.sources,
      this.uiState,
      userPrompt,
      recommendationQuestion,
      (error) => usageTelemetry?.closeUnfinished(error),
      (reason) => usageTelemetry?.abortUnfinished(reason),
      initialToolState,
      {
        priorEvidence,
        recoverBlockedDecision: (context) =>
          this.recoverBlockedDecision(options, messages, recommendationQuestion, context),
      },
    ));
  }

  private async recoverBlockedDecision(
    options: Parameters<ChatTransport<UIMessage>['sendMessages']>[0],
    activeMessages: readonly UIMessage[],
    question: string,
    context: {
      blockedAnswer: string;
      evidence: RecommendationEvidence;
      reasons: readonly string[];
    },
  ): Promise<ReadableStream<UIMessageChunk> | null> {
    if (options.abortSignal?.aborted) return null;
    if (context.evidence.currentEvidence === 'stale') {
      this.options.news?.clearCache();
      getSharedSebDatabase().deleteCache('news');
      await Promise.all([
        this.options.sleeper.clearCache(),
        this.options.nflverse.clearCache(),
        this.options.weather.clearCache(),
      ]);
      this.lastRefreshedAt = Date.now();
      this.options.sources.clear();
    }
    const draft = context.blockedAnswer.trim().slice(0, 1_200);
    const recoveryMessages: UIMessage[] = [
      ...activeMessages,
      ...(draft
        ? [{
            id: `draft-${randomUUID()}`,
            role: 'assistant' as const,
            parts: [{ type: 'text' as const, text: draft }],
          }]
        : []),
      {
        id: `verify-${randomUUID()}`,
        role: 'user' as const,
        parts: [{
          type: 'text' as const,
          text: buildRecommendationRecoveryPrompt({
            blockedAnswer: context.blockedAnswer,
            missingStatusSubjects: context.evidence.missingStatusSubjects,
            question,
            reasons: context.reasons,
          }),
        }],
      },
    ];
    // The draft and the check prompt are scaffolding. The chat history never keeps them,
    // so the recovery run is its own message history and needs its own conversation ID.
    return traceJudgmentStream({
      name: 'seb.interactive.recovery',
      sessionId: options.chatId,
      conversationId: `${options.chatId}:recovery:${randomUUID()}`,
      input: [{ role: 'user', content: question }],
    }, () => this.delegate.sendMessages({ ...options, messages: recoveryMessages }));
  }

  private recentVerifiedEvidence(
    activeMessages: readonly UIMessage[],
  ): PriorTurnRecommendationEvidence {
    const latestUserIndex = activeMessages.findLastIndex((message) => message.role === 'user');
    if (latestUserIndex <= 0) return { sources: [], toolResults: [] };
    const priorTurns: UIMessage[][] = [];
    for (const message of activeMessages.slice(0, latestUserIndex)) {
      if (message.role === 'user' || priorTurns.length === 0) priorTurns.push([message]);
      else priorTurns.at(-1)?.push(message);
    }
    const now = Date.now();
    const sources: DataSourceRecord[] = [];
    const seenSourceIds = new Set<string>();
    const toolResults: RecommendationToolResult[] = [];
    for (const turn of priorTurns.slice(-UNCOMPACTED_RECENT_TURN_COUNT)) {
      for (const message of turn) {
        if (message.role !== 'assistant') continue;
        const snapshot = this.uiState.evidenceForAnswer(message.id);
        if (!snapshot) continue;
        const capturedMs = Date.parse(snapshot.capturedAt);
        if (
          !Number.isFinite(capturedMs) ||
          capturedMs < this.lastRefreshedAt ||
          now - capturedMs > FRESH_EVIDENCE_REUSE_TTL_MS ||
          hasNonToleratedStaleSource(snapshot.sources)
        ) {
          continue;
        }
        for (const source of snapshot.sources) {
          if (!seenSourceIds.has(source.id)) {
            seenSourceIds.add(source.id);
            sources.push(source);
          }
        }
        for (const part of message.parts) {
          if (isToolUIPart(part) && 'input' in part && part.state === 'output-available') {
            toolResults.push({
              input: part.input,
              output: part.output,
              toolName: getToolName(part),
            });
          }
        }
      }
    }
    return { sources, toolResults };
  }

  reconnectToStream(): Promise<ReadableStream<UIMessageChunk> | null> {
    return Promise.resolve(null);
  }

  restoreLocalOnlyMessages(ids: readonly string[] | undefined): void {
    this.localOnlyMessageIds.clear();
    for (const id of ids ?? []) {
      if (id) this.markLocalOnlyMessage(id);
    }
  }

  savedLocalOnlyMessages(): string[] {
    return [...this.localOnlyMessageIds];
  }

  private markLocalOnlyMessage(messageId: string): void {
    this.localOnlyMessageIds.delete(messageId);
    this.localOnlyMessageIds.add(messageId);
    while (this.localOnlyMessageIds.size > TRACKED_MESSAGE_LIMIT) {
      const oldestMessageId = this.localOnlyMessageIds.keys().next().value;
      if (typeof oldestMessageId !== 'string') break;
      this.localOnlyMessageIds.delete(oldestMessageId);
    }
  }

  private activeFilteredMessages(messages: UIMessage[]): UIMessage[] {
    const marker = this.options.session.contextAfterMessageId;
    const markerIndex = marker
      ? messages.findIndex((message) => message.id === marker)
      : -1;
    const active = markerIndex >= 0 ? messages.slice(markerIndex) : messages;
    const filtered: UIMessage[] = [];
    let skipNextAssistant = false;
    for (const message of active) {
      if (
        this.localOnlyMessageIds.has(message.id) ||
        (message.role === 'user' && isLocalOnlyInteractiveCommandInput(messageText(message)))
      ) {
        skipNextAssistant = true;
        continue;
      }
      if (skipNextAssistant && message.role === 'assistant') {
        skipNextAssistant = false;
        continue;
      }
      skipNextAssistant = false;
      const skillPrompt = this.skillPromptByMessageId.get(message.id);
      const modelMessage = skillPrompt ? replaceMessageText(message, skillPrompt) : message;
      if (modelMessage.parts.length > 0) filtered.push(modelMessage);
    }
    const retainedIds = new Set(
      messages.slice(-TRACKED_MESSAGE_LIMIT).map((message) => message.id),
    );
    for (const messageId of this.localOnlyMessageIds) {
      if (!retainedIds.has(messageId)) this.localOnlyMessageIds.delete(messageId);
    }
    for (const messageId of this.skillPromptByMessageId.keys()) {
      if (!retainedIds.has(messageId)) this.skillPromptByMessageId.delete(messageId);
    }
    return filtered;
  }

  private modelMessagesFromFiltered(filtered: readonly UIMessage[]): UIMessage[] {
    const allTurns: UIMessage[][] = [];
    for (const message of filtered) {
      if (message.role === 'user' || allTurns.length === 0) allTurns.push([message]);
      else allTurns.at(-1)?.push(message);
    }
    const countBounded = filtered.slice(-MODEL_MESSAGE_LIMIT);
    const firstUserIndex = countBounded.findIndex(
      (message) => message.role === 'user',
    );
    const normalized = firstUserIndex < 0
      ? []
      : countBounded.slice(firstUserIndex);
    const turns: UIMessage[][] = [];
    for (const message of normalized) {
      if (message.role === 'user' || turns.length === 0) turns.push([message]);
      else turns.at(-1)?.push(message);
    }
    const compact = compactsOlderTurns(this.options.environment);
    const compactedTurns = turns.map((turn, index) =>
      compact && index !== turns.length - 1 ? compactOlderTurnToolParts(turn) : turn,
    );
    const selectedIndices: number[] = [];
    let remaining = MODEL_CONTEXT_CHARACTER_LIMIT;
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const candidate = compactedTurns[index] ?? [];
      const size = estimateMessages(candidate, remaining + 1);
      if (size > remaining) break;
      selectedIndices.unshift(index);
      remaining -= size;
    }
    const keptUserIds = new Set(
      selectedIndices
        .map((index) => turns[index]?.[0]?.id)
        .filter((id): id is string => typeof id === 'string'),
    );
    for (const turn of allTurns) {
      const userMessage = turn[0];
      if (
        !userMessage ||
        userMessage.role !== 'user' ||
        keptUserIds.has(userMessage.id) ||
        this.evictedTurnUserIds.has(userMessage.id)
      ) {
        continue;
      }
      this.evictedTurnUserIds.add(userMessage.id);
      const answerText = turn
        .slice(1)
        .filter((message) => message.role === 'assistant')
        .map(messageText)
        .join('\n');
      recordSessionTurnMemory(this.options.session, {
        answerText,
        evicted: true,
        userPrompt: messageText(userMessage),
      });
    }
    const selected = selectedIndices.map((index) => compactedTurns[index] ?? []);
    for (let pos = selectedIndices.length - 2; pos >= 0; pos -= 1) {
      const turnIndex = selectedIndices[pos]!;
      if (turnIndex < turns.length - UNCOMPACTED_RECENT_TURN_COUNT) break;
      const rawTurn = turns[turnIndex] ?? [];
      const compactedSize = estimateMessages(selected[pos]!, MODEL_CONTEXT_CHARACTER_LIMIT + 1);
      const rawSize = estimateMessages(rawTurn, compactedSize + remaining + 1);
      if (rawSize - compactedSize <= remaining) {
        selected[pos] = rawTurn;
        remaining -= rawSize - compactedSize;
      }
    }
    return selected.flat();
  }

  private async runCommand(
    input: string,
    messages: UIMessage[],
    messageId: string,
  ): Promise<string> {
    const parsed = parseInteractiveCommandInput(input);
    if (!parsed) {
      throw new Error('Add a command after the slash. Run /help.');
    }
    const privacyError = interactiveCommandPrivacyError(parsed);
    if (privacyError) {
      throw new Error(privacyError);
    }
    const argumentError = interactiveCommandArgumentError(parsed);
    if (argumentError) {
      throw new Error(argumentError);
    }
    const arguments_ = parsed.arguments;
    const name = parsed.command?.name ?? parsed.name;
    const state = this.options.session;
    if (name) {
      this.uiState.recordCommand(findInteractiveCommand(name)?.name ?? name);
    }

    switch (name) {
      case 'explore':
      case 'analyze':
      case 'fantasy': {
        const mode = experienceModeForCommand(name);
        if (!mode) throw new Error('Seb could not select that experience.');
        state.mode = mode;
        state.skillId = 'general';
        return mode === 'fantasy'
          ? formatFantasyDashboard(state)
          : `Seb is ready to ${mode}. Ask a question in plain language.`;
      }
      case 'connect': {
        const username = arguments_[0];
        if (!username) throw new Error('Use /connect <Sleeper username>.');
        const previousUser = state.user;
        const staged = cloneSessionState(state);
        await refreshAutomaticSession(this.options.sleeper, staged, username);
        throwIfRequestAborted();
        const profile = createSetupProfile(staged.user);
        await this.profileStore.save(profile);
        Object.assign(state, staged);
        if ((previousUser ?? '').toLowerCase() !== (state.user ?? '').toLowerCase()) {
          this.resetSessionMemoryState(state);
        }
        return `${formatFantasyDashboard(state)}\n\nSeb saved this username for future sessions.`;
      }
      case 'disconnect': {
        await this.profileStore.save(createSetupProfile());
        disconnectSleeperSession(state);
        this.resetSessionMemoryState(state);
        return 'Seb disconnected the Sleeper account. Explore and Analyze remain available.';
      }
      case 'account':
        state.mode = 'fantasy';
        return formatFantasyDashboard(state);
      case 'brief':
      case 'autopilot': {
        state.mode = 'fantasy';
        const explicitLeague = arguments_[0]
          ? optionalIdentifier(arguments_[0], /^\d+$/, 'Sleeper league ID')
          : null;
        const targetLeagueId = explicitLeague ?? state.leagueId;
        if (!state.user && !targetLeagueId) {
          throw new Error('Connect a Sleeper account with `/connect <username>` or pass `/brief <league_id>`.');
        }
        if (state.week !== null && (state.week < 1 || state.week > 18)) {
          throw new Error(
            'Weekly briefs support NFL weeks 1 through 18. Run `/week current` or `/week 1..18`.',
          );
        }
        this.options.sources.clear();
        const brief = await buildWeeklyPortfolioBrief(
          {
            ...(this.options.news?.search
              ? { news: { search: this.options.news.search.bind(this.options.news) } }
              : {}),
            nflverse: this.options.nflverse,
            sleeper: this.options.sleeper,
            snapshotDatabase: getSharedSebDatabase(),
            weather: this.options.weather,
          },
          {
            ...(targetLeagueId ? { leagueId: targetLeagueId } : {}),
            ...(targetLeagueId && state.rosterId !== null ? { rosterId: state.rosterId } : {}),
            season: state.leagueSeason || state.season,
            ...(state.user ? { username: state.user } : {}),
            ...(state.week ? { week: state.week } : {}),
          },
        );
        if (this.options.sources.list().length > 0) {
          this.uiState.recordAnswerEvidence(this.options.sources.snapshot(messageId));
        }
        return formatWeeklyPortfolioBrief(brief).trimEnd();
      }
      case 'about':
      case 'architecture':
      case 'arch': {
        const topic = parsed.argumentText;
        if (topic && !isSystemTopic(topic.toLowerCase())) {
          return formatDocSearch(topic, await searchSebDocs(topic));
        }
        const active = this.uiState.activeModel;
        return formatSystemMetadata(topic, {
          ...(active ? { activeModel: `${active.provider} · ${active.model}` } : {}),
          tools: this.agent.tools,
        });
      }
      case 'help':
      case '?':
        return INTERACTIVE_HELP;
      case 'shortcuts':
        return SHORTCUT_HELP;
      case 'commands':
        return formatCommandCatalog(arguments_.join(' '));
      case 'complete':
        return formatCompletions(
          completeInteractiveInput(arguments_.join(' '), state),
        );
      case 'context':
      case 'status':
        return formatSessionStatus(state);
      case 'skills':
        return `## Skills\n\n${formatSkillList()}`;
      case 'skill': {
        const value = parsed.argumentText;
        if (!value || value.toLowerCase() === 'list') {
          return `## Skills\n\n${formatSkillList()}`;
        }
        const invocation = parseSkillInvocation(value);
        if (!invocation || invocation.prompt) {
          throw new Error(`Unknown skill: ${value}. Run /skills.`);
        }
        const skill = invocation.skill;
        state.skillId = skill.id;
        return `The active skill is now \`${skill.id}\`. ${skill.description}`;
      }
      case 'retry':
        return 'The Seb terminal runs `/retry` immediately. Use the latest prompt again in connectors.';
      case 'edit':
        return 'The Seb terminal places the latest model prompt in the editor.';
      case 'season': {
        const value = arguments_[0];
        const nfl = value?.toLowerCase() === 'current'
          ? await this.options.sleeper.getNflState()
          : null;
        const season = nfl?.season ?? value;
        state.season = validInteger(season, 1999, 2100, 'season');
        if (nfl) {
          state.leagueSeason = validInteger(
            nfl.league_season ?? nfl.season,
            1999,
            2100,
            'league season',
          );
        }
        state.seasonType = nfl
          ? normalizeSessionSeasonType(nfl.season_type)
          : null;
        return `The active NFL season is now ${state.season}.`;
      }
      case 'week': {
        const value = arguments_[0];
        const keyword = value?.toLowerCase();
        if (keyword === 'clear') {
          state.week = null;
          return 'The active NFL week is now unset.';
        }
        if (keyword === 'current') {
          const nfl = await this.options.sleeper.getNflState();
          state.season = validInteger(nfl.season, 1999, 2100, 'season');
          state.leagueSeason = validInteger(
            nfl.league_season ?? nfl.season,
            1999,
            2100,
            'league season',
          );
          state.seasonType = normalizeSessionSeasonType(nfl.season_type);
          state.week = resolveCurrentNflWeek(nfl);
        } else {
          state.seasonType = null;
          state.week = validInteger(value, 1, 22, 'week');
        }
        return `The active NFL week is now ${state.week ?? 'unset'}.`;
      }
      case 'leagues': {
        const username = arguments_[0] || state.user;
        if (!username) {
          throw new Error('Use /connect <Sleeper username>.');
        }
        const staged = cloneSessionState(state);
        if (arguments_[1]) {
          staged.leagueSeason = validInteger(
            arguments_[1],
            1999,
            2100,
            'league season',
          );
        }
        const previousUser = state.user;
        await connectSleeperSession(this.options.sleeper, staged, username);
        throwIfRequestAborted();
        await this.profileStore.save(createSetupProfile(staged.user));
        Object.assign(state, staged);
        if ((previousUser ?? '').toLowerCase() !== (state.user ?? '').toLowerCase()) {
          this.resetSessionMemoryState(state);
        }
        return formatFantasyDashboard(state);
      }
      case 'rosters': {
        const leagueId = optionalIdentifier(
          arguments_[0] ?? state.leagueId ?? undefined,
          /^\d+$/,
          'Sleeper league ID',
        );
        if (!leagueId) {
          throw new Error('Use /rosters <Sleeper league ID> or set /league first.');
        }
        const staged = cloneSessionState(state);
        const rosters = await this.options.sleeper.getLeagueRosters(leagueId);
        throwIfRequestAborted();
        staged.mode = 'fantasy';
        staged.leagueId = leagueId;
        staged.rosterOptions = rosters.map((roster) => roster.roster_id);
        if (
          staged.rosterId !== null &&
          !staged.rosterOptions.includes(staged.rosterId)
        ) {
          staged.rosterId = null;
        }
        Object.assign(state, staged);
        if (rosters.length === 0) {
          return `Sleeper found no rosters in league ${leagueId}.`;
        }
        return [
          `## Sleeper rosters in ${leagueId}`,
          '',
          ...rosters.map((roster) =>
            `- Roster \`${roster.roster_id}\`: ${roster.players?.length ?? 0} players${roster.owner_id ? ` · owner \`${roster.owner_id}\`` : ''}`,
          ),
          '',
          'Select one with `/roster <roster ID>`.',
        ].join('\n');
      }
      case 'league': {
        state.mode = 'fantasy';
        const value = arguments_[0];
        if (!value) return formatFantasyDashboard(state);
        const leagueId = value?.toLowerCase() === 'clear' || value?.toLowerCase() === 'all'
          ? null
          : optionalIdentifier(value, /^\d+$/, 'Sleeper league ID');
        if (
          leagueId &&
          state.leagueOptions.length > 0 &&
          !state.leagueOptions.includes(leagueId)
        ) {
          throw new Error(`League ${leagueId} is not one of the discovered leagues.`);
        }
        focusSessionLeague(state, leagueId);
        const label = leagueId
          ? state.leagues.find((league) => league.leagueId === leagueId)?.name ?? leagueId
          : 'all discovered leagues';
        return `Seb will use ${label} as the fantasy focus.`;
      }
      case 'roster': {
        state.mode = 'fantasy';
        const value = arguments_[0];
        const rosterId = value?.toLowerCase() === 'clear'
          ? null
          : validInteger(value, 1, 1_000_000, 'roster ID');
        if (
          rosterId !== null &&
          state.rosterOptions.length > 0 &&
          !state.rosterOptions.includes(rosterId)
        ) {
          const leagueLabel = state.leagueId ? ` in league ${state.leagueId}` : '';
          throw new Error(
            `Roster ${rosterId} is not one of the discovered roster options${leagueLabel}.`,
          );
        }
        state.rosterId = rosterId;
        return `The active Sleeper roster ID is now ${state.rosterId ?? 'unset'}.`;
      }
      case 'user': {
        const username = arguments_[0];
        if (username?.toLowerCase() === 'clear') {
          const staged = cloneSessionState(state);
          disconnectSleeperSession(staged);
          await this.profileStore.save(createSetupProfile());
          Object.assign(state, staged);
          this.resetSessionMemoryState(state);
          return 'Seb disconnected the Sleeper account.';
        }
        if (!username) throw new Error('Use /connect <Sleeper username>.');
        const previousUser = state.user;
        const staged = cloneSessionState(state);
        await refreshAutomaticSession(this.options.sleeper, staged, username);
        throwIfRequestAborted();
        await this.profileStore.save(createSetupProfile(staged.user));
        Object.assign(state, staged);
        if ((previousUser ?? '').toLowerCase() !== (state.user ?? '').toLowerCase()) {
          this.resetSessionMemoryState(state);
        }
        return formatFantasyDashboard(state);
      }
      case 'team':
        state.mode = 'explore';
        state.team = resolveTeam(arguments_.join(' '));
        return `The active NFL team is now ${state.team ?? 'unset'}.`;
      case 'provider': {
        const provider = arguments_[0]?.toLowerCase();
        if (!provider) return this.formatModelStatus();
        if (!MODEL_PROVIDER_VALUES.includes(
          provider as (typeof MODEL_PROVIDER_VALUES)[number],
        )) {
          throw new Error(
            'Use /provider google, /provider anthropic, /provider openai, or /provider openai-compatible.',
          );
        }
        return this.switchActiveModel({ provider }, messageId);
      }
      case 'model': {
        const model = arguments_[0];
        return model
          ? this.switchActiveModel({ model }, messageId)
          : this.formatModelStatus();
      }
      case 'setup':
        return this.runSetupCommand(arguments_);
      case 'profile':
        return this.runProfileCommand(arguments_[0]);
      case 'sources': {
        const evidence = this.uiState.latestEvidence();
        const sources = evidence?.sources ?? this.options.sources.list();
        if (sources.length === 0) {
          return 'The latest answer has no recorded evidence.';
        }
        return [
          evidence
            ? '## Evidence for the latest answer'
            : '## Sources not attached to a completed answer',
          '',
          ...(evidence ? [`Answer: \`${evidence.answerId}\` · captured ${evidence.capturedAt}`, ''] : []),
          ...sources.map(
            (source, index) => formatSourceRecord(source, index + 1),
          ),
        ].join('\n');
      }
      case 'source':
      case 'open': {
        const index = validInteger(arguments_[0], 1, 1_000, 'source number');
        const source = (this.uiState.latestEvidence()?.sources ?? this.options.sources.list())[index - 1];
        if (!source) throw new Error(`Seb found no source ${index}. Run /sources.`);
        return `Source ${index}: [${source.label}](${source.url}) · ${sourceBadge(source)} · ${sourceRetrievalDetail(source)}`;
      }
      case 'devtools': {
        const enabled = ['1', 'true'].includes(
          this.options.environment.SEB_DEVTOOLS?.trim().toLowerCase() ?? '',
        );
        return [
          '## AI SDK DevTools',
          '',
          `- Recording: ${enabled ? 'enabled' : 'disabled'}`,
          '- Viewer: `npm run devtools`',
          '- Local data: `.devtools/`',
          '- Production use: prohibited',
          '',
          enabled
            ? 'DevTools records prompts, model responses, and tool data in this local process.'
            : 'Set `SEB_DEVTOOLS=true`, then restart Seb to record local agent runs.',
        ].join('\n');
      }
      case 'cache': {
        const status = getSharedSebDatabase().status();
        return [
          '## Local data store',
          '',
          `- Database: \`${status.file}\``,
          `- Schema: ${status.schemaVersion}`,
          `- Database size: ${formatStorageBytes(status.fileBytes)}`,
          `- Cache entries: ${status.cacheEntries}`,
          `- Cache values: ${formatStorageBytes(status.cacheValueBytes)}`,
          `- Snapshots: ${status.snapshots}`,
          `- Snapshot payloads: ${formatStorageBytes(status.snapshotPayloadBytes)}`,
          `- Snapshot provenance: ${formatStorageBytes(status.snapshotProvenanceBytes)}`,
          `- Canonical identities: ${status.identities}`,
          `- Identity source links: ${status.identityLinks}`,
          `- Usage runs: ${status.usageRuns}`,
          `- Model calls: ${status.usageSteps}`,
          `- Tool calls: ${status.usageToolCalls}`,
        ].join('\n');
      }
      case 'snapshots': {
        const kind = arguments_[0];
        const snapshots = getSharedSebDatabase().listSnapshotMetadata({
          limit: 20,
          ...(kind ? { kind } : {}),
        });
        if (snapshots.length === 0) {
          return 'Seb found no matching snapshots.';
        }
        return [
          '## Recent snapshots',
          '',
          ...snapshots.map((snapshot) =>
            `- ${snapshot.asOf}: \`${snapshot.kind}\` · \`${snapshot.entityKey}\` · \`${snapshot.id}\``,
          ),
        ].join('\n');
      }
      case 'provenance': {
        const id = arguments_[0];
        if (!id) throw new Error('Use /provenance <snapshot ID>.');
        const snapshot = getSharedSebDatabase().getSnapshot(id);
        if (!snapshot) throw new Error(`Seb found no snapshot with ID ${id}.`);
        return formatProvenance(snapshot.provenance, snapshot.id);
      }
      case 'replay': {
        const season = arguments_[0]
          ? validInteger(arguments_[0], 1999, 2100, 'season')
          : state.season - 1;
        const throughWeek = arguments_[1]
          ? validInteger(arguments_[1], 2, 18, 'through week')
          : 18;
        const report = await runNflverseBaselineReplay({
          client: this.options.nflverse,
          season,
          throughWeek,
        });
        return `\`\`\`text\n${formatReplaySummary(report)}\`\`\``;
      }
      case 'refresh': {
        const target = arguments_[0]?.toLowerCase() ?? 'all';
        if (!['all', 'sleeper', 'nflverse', 'weather', 'news'].includes(target)) {
          throw new Error('Use /refresh all, /refresh sleeper, /refresh nflverse, /refresh weather, or /refresh news.');
        }
        if (target === 'all' || target === 'news') {
          this.options.news?.clearCache();
          getSharedSebDatabase().deleteCache('news');
        }
        await Promise.all([
          target === 'all' || target === 'sleeper'
            ? this.options.sleeper.clearCache()
            : Promise.resolve(),
          target === 'all' || target === 'nflverse'
            ? this.options.nflverse.clearCache()
            : Promise.resolve(),
          target === 'all' || target === 'weather'
            ? this.options.weather.clearCache()
            : Promise.resolve(),
        ]);
        if (
          (target === 'all' || target === 'sleeper') &&
          (state.user !== null || state.accountError !== null)
        ) {
          try {
            await refreshAutomaticSession(this.options.sleeper, state);
          } catch (error) {
            state.accountError = errorMessage(error);
            if (state.user) state.accountStatus = 'error';
          }
        }
        this.lastRefreshedAt = Date.now();
        this.options.sources.clear();
        return `Seb cleared the ${target} cache. The next request downloads fresh data.`;
      }
      case 'new':
      case 'clear':
        state.contextAfterMessageId = messageId;
        state.mode = 'explore';
        state.player = null;
        state.skillId = 'general';
        state.team = null;
        this.resetSessionMemoryState(state);
        this.lastRefreshedAt = Date.now();
        this.options.sources.clear();
        this.uiState.clearAnswerEvidence();
        this.uiState.latestAnswer = '';
        this.uiState.latestPrompt = '';
        this.uiState.showSuggestions = true;
        return 'Seb started a new Explore context. It kept the automatic NFL state and Sleeper account.';
      case 'memory': {
        const action = arguments_[0]?.toLowerCase();
        if (action === 'clear') {
          this.resetSessionMemoryState(state);
          return 'Seb cleared the pinned session working memory.';
        }
        if (action !== undefined) {
          throw new Error('Use /memory or /memory clear.');
        }
        if (!this.options.memoryStore) return formatSessionWorkingMemory(state);
        const notes = await this.options.memoryStore.list(memoryOwner(state));
        return [
          formatSavedNotes(notes, (scope) => memoryScopeLabel(state, scope)),
          '',
          formatSessionWorkingMemory(state),
        ].join('\n');
      }
      case 'remember': {
        const texts = parsed.argumentText
          ? [parsed.argumentText]
          : state.memory?.notedPreferences ?? [];
        if (texts.length === 0) {
          throw new Error('Seb has no noted preferences in this session. Use /remember NOTE.');
        }
        // A note saved while one league is in focus applies only to that league.
        const scope = state.leagueId ?? 'global';
        return saveNotes(
          this.requireMemoryStore(),
          memoryOwner(state),
          texts,
          scope,
          memoryScopeLabel(state, scope),
        );
      }
      case 'forget':
        return forgetNotes(this.requireMemoryStore(), memoryOwner(state), arguments_[0]);
      case 'history':
        return arguments_[0]?.toLowerCase() === 'clear'
          ? 'Run `/history clear` in the Seb terminal to delete its private prompt history.'
          : 'Run `/history` in the Seb terminal to view its private prompt history.';
      case 'copy':
        return 'Run `/copy` in the Seb terminal to copy the latest answer, or `/copy all` for the full conversation.';
      case 'select':
        return 'Run `/select` in the Seb terminal to select the full conversation in terminal scrollback.';
      case 'theme':
        return 'Use `/theme default`, `/theme high-contrast`, or `/theme compact` in the Seb terminal.';
      case 'icons':
        return 'Use `/icons unicode` or `/icons ascii` in the Seb terminal.';
      case 'save':
      case 'export': {
        const saved = await saveTranscript(messages, arguments_[0], arguments_[1]);
        return `Seb saved the transcript to \`${saved}\`.`;
      }
      case 'doctor': {
        const option = arguments_[0]?.toLowerCase();
        if (option && !['offline', '--offline'].includes(option)) {
          throw new Error('Use /doctor or /doctor offline.');
        }
        const offline = option !== undefined;
        const report = this.options.doctor
          ? await this.options.doctor(offline)
          : await runDoctor({
              environment: this.options.environment,
              geminiTelemetry: {
                agentKind: 'doctor',
                database: this.options.usageTelemetryDatabase ??
                  getSharedSebDatabase(),
                ...(this.options.usageSessionId === undefined
                  ? {}
                  : { sessionId: this.options.usageSessionId }),
                sessionUsage: state.usage,
                surface: 'interactive',
              },
              offline,
            });
        return `\`\`\`text\n${formatDoctorReport(report)}\n\`\`\``;
      }
      case 'usage':
      case 'cost':
      case 'stats': {
        const scope = parseUsageScope(arguments_[0], 'session');
        const window = usageWindow(
          scope,
          this.options.usageNow?.() ?? new Date(),
          this.options.usageSessionId ?? 'untracked-session',
        );
        const database = this.options.usageDatabase ?? getSharedSebDatabase();
        const report = analyzeUsage(
          database.readUsageDataset(usageQuery(window)),
          window,
        );
        const output = name === 'stats'
          ? formatStatsReport(report)
          : formatUsageReport(report);
        return state.usage.storageWarning
          ? `${output.trimEnd()}\n\nWarning: ${state.usage.storageWarning}`
          : output.trimEnd();
      }
      case 'next':
      case 'suggest':
      case 'suggestions':
        return ['## Suggested next actions', '', ...getContextualSuggestions(state).map((item) => `- ${item}`)].join('\n');
      case 'version':
        return this.formatVersion();
      case 'shell-completion':
      case 'completion': {
        const shell = arguments_[0]?.toLowerCase();
        if (!isCompletionShell(shell)) {
          throw new Error('Use /shell-completion bash, fish, or zsh.');
        }
        return [
          `## ${shell} completion`,
          '',
          'Copy this script into the completion file for your shell.',
          '',
          '```' + shell,
          generateShellCompletion(shell),
          '```',
        ].join('\n');
      }
      case 'exit':
      case 'quit':
      case 'q':
        if (arguments_.length > 0) {
          throw new Error('Use /exit without arguments.');
        }
        return 'Run `/exit` in the Seb terminal to close interactive mode.';
      case '':
        throw new Error('Add a command after the slash. Run /help.');
      default:
        throw new Error(unknownCommandMessage(name));
    }
  }

  private resetSessionMemoryState(state: SessionState): void {
    clearSessionWorkingMemory(state);
    this.evictedTurnUserIds.clear();
  }

  // Read saved notes before each model turn so an account change or another process is reflected.
  private async loadSavedMemory(): Promise<void> {
    const store = this.options.memoryStore;
    if (!store) return;
    try {
      this.options.session.savedMemory = await store.list(memoryOwner(this.options.session));
    } catch (error) {
      this.options.session.savedMemory = [];
      this.uiState.notification = `Seb could not read saved notes: ${errorMessage(error)}`;
    }
  }

  private requireMemoryStore(): UserMemoryStore {
    if (!this.options.memoryStore) {
      throw new Error('Saved notes are unavailable in this session.');
    }
    return this.options.memoryStore;
  }

  private async runSetupCommand(arguments_: string[]): Promise<string> {
    if (arguments_.length > 1) throw new Error('Use /setup [Sleeper username].');
    const previousUser = this.options.session.user;
    const staged = cloneSessionState(this.options.session);
    if (arguments_[0]) {
      await refreshAutomaticSession(
        this.options.sleeper,
        staged,
        arguments_[0],
      );
      throwIfRequestAborted();
    }
    const profile = createSetupProfile(staged.user);
    await this.profileStore.save(profile);
    Object.assign(this.options.session, staged);
    if ((previousUser ?? '').toLowerCase() !== (this.options.session.user ?? '').toLowerCase()) {
      this.resetSessionMemoryState(this.options.session);
    }
    return [
      'Seb saved the account preference.',
      '',
      formatSetupProfile(profile, this.profileStore.path),
    ].join('\n');
  }

  private formatModelStatus(): string {
    const active = this.uiState.activeModel;
    if (!active) {
      return [
        '## Active model',
        '',
        'Seb has no active model information.',
        '',
        'Run `seb configure` to add a provider, endpoint, model, or private API key.',
      ].join('\n');
    }
    return [
      '## Active model',
      '',
      `- Provider: ${active.providerLabel} (\`${active.provider}\`)`,
      `- Model: \`${active.model}\``,
      '',
      'Run `/model MODEL` with a family or exact ID. Seb picks the provider from the model.',
      'Run `/provider NAME` to switch only the provider.',
      ...(MODEL_FAMILIES[active.provider as ModelProviderId]?.length
        ? [`Families: ${MODEL_FAMILIES[active.provider as ModelProviderId]!.join(', ')}`]
        : []),
      'Run `seb configure` to add an endpoint or private API key.',
      'Seb never accepts API keys in slash commands.',
    ].join('\n');
  }

  private formatVersion(): string {
    const active = this.uiState.activeModel;
    return active
      ? `Seb ${this.options.version} uses ${active.providerLabel} · ${active.model}.`
      : `Seb ${this.options.version} uses ${this.options.model}.`;
  }

  private async switchActiveModel(
    request: InteractiveModelSwitchRequest,
    messageId: string,
  ): Promise<string> {
    if (!this.options.switchModel) {
      throw new Error(
        'Interactive model switching is unavailable. Run `seb configure`, then restart Seb.',
      );
    }
    const switched = await this.options.switchModel(request);
    throwIfRequestAborted();
    const active = validateInteractiveModelSwitchResult(switched);
    const delegate = this.createDelegate(switched.agent);

    this.agent = switched.agent;
    this.delegate = delegate;
    this.uiState.setActiveModel(active);
    this.options.session.contextAfterMessageId = messageId;
    this.options.sources.clear();
    this.uiState.clearAnswerEvidence();
    switched.onActivated?.();
    return [
      `Seb now uses ${active.providerLabel} · ${active.model}.`,
      'Seb started a fresh model context and kept the visible transcript.',
    ].join(' ');
  }

  private async runProfileCommand(action = 'show'): Promise<string> {
    const normalizedAction = action.toLowerCase();
    if (!['show', 'load', 'clear'].includes(normalizedAction)) {
      throw new Error('Use /profile show, /profile load, or /profile clear.');
    }
    if (normalizedAction === 'clear') {
      const removed = await this.profileStore.remove();
      return removed
        ? `Seb removed the local profile at \`${this.profileStore.path}\`.`
        : 'Seb found no local preferences file.';
    }
    const profile = await this.profileStore.load();
    if (!profile) {
      return 'Seb found no local preferences file. Run `/setup` to create one.';
    }
    if (normalizedAction === 'load') {
      const previousUser = this.options.session.user;
      const staged = cloneSessionState(this.options.session);
      applySetupProfile(profile, staged);
      if (profile.sleeper) {
        await refreshAutomaticSession(
          this.options.sleeper,
          staged,
          profile.sleeper.username,
        );
      }
      throwIfRequestAborted();
      Object.assign(this.options.session, staged);
      if ((previousUser ?? '').toLowerCase() !== (this.options.session.user ?? '').toLowerCase()) {
        this.resetSessionMemoryState(this.options.session);
      }
      return `Seb loaded the profile.\n\n${formatSetupProfile(profile, this.profileStore.path)}`;
    }
    return formatSetupProfile(profile, this.profileStore.path);
  }
}

export const INTERACTIVE_HELP = `## Use Seb

Ask a player, team, statistic, schedule, or news question in plain language.

- \`/explore [QUESTION]\`: Find NFL information.
- \`/fantasy [QUESTION]\`: Use the connected Sleeper account.
- \`/analyze [QUESTION]\`: Compare choices and add decision context.
- \`/brief [LEAGUE_ID]\`: Run the multi-league weekly autopilot brief.
- \`/memory [clear]\`: Show saved notes and session memory, or clear session memory.
- \`/remember [NOTE]\`: Save a note, or this session's noted preferences, for future sessions.
- \`/connect USERNAME\`: Save one optional Sleeper username.
- \`/provider [NAME]\`: Show or switch the configured model provider.
- \`/model [MODEL]\`: Show or switch the active model.

Run \`seb configure\` to add a provider endpoint or private API key.
Seb never accepts API keys in slash commands.

${formatCommandCatalog()}

Press Escape or Ctrl+C to exit.`;

export const SHORTCUT_HELP = `## Keyboard shortcuts

- \`Ctrl+K\`: Open the command palette.
- \`?\`: Open the shortcut guide from an empty prompt.
- \`Tab\`: Fill the selected command.
- \`1\`, \`2\`, or \`3\`: Select a contextual suggestion.
- \`Left\` and \`Right\`: Move the cursor.
- \`Option+Left\` and \`Option+Right\`: Move by one word.
- \`Ctrl+A\` and \`Ctrl+E\`: Move to the start or end.
- \`Ctrl+W\`: Delete the prior word.
- \`Ctrl+U\`: Delete to the start.
- \`Alt+Enter\`: Insert a new line.
- Type during a reply to draft the next prompt. Press Enter to queue it.
- Editing cancels the queue. A failed reply keeps the draft for review.
- \`Up\` and \`Down\`: Read prompt history.
- \`Ctrl+R\`: Search prompt history.
- \`Page Up\` and \`Page Down\`: Scroll the transcript.
- \`Mouse wheel\`: Scroll the transcript.
- \`Escape\`: Close a panel or stop the current request.
- \`Ctrl+C\`: Exit Seb.`;

function localTextStream(text: string): ReadableStream<UIMessageChunk> {
  const messageId = `local-message-${crypto.randomUUID()}`;
  const textId = `local-${crypto.randomUUID()}`;
  return createUIMessageStream<UIMessage>({
    execute: ({ writer }) => {
      writer.write({ type: 'start', messageId });
      writer.write({ type: 'start-step' });
      writer.write({ type: 'text-start', id: textId });
      writer.write({ type: 'text-delta', id: textId, delta: text });
      writer.write({ type: 'text-end', id: textId });
      writer.write({ type: 'finish-step' });
      writer.write({ type: 'finish', finishReason: 'stop' });
    },
    onError: errorMessage,
  });
}

export function decorateResponseStream(
  stream: ReadableStream<UIMessageChunk>,
  state: SessionState,
  sources: SourceTracker,
  uiState: InteractiveUiState,
  userPrompt: string,
  recommendationQuestion = userPrompt,
  onStreamError?: (error: unknown) => void,
  onConsumerCancel?: (reason: unknown) => void,
  initialToolState: readonly RecommendationStreamToolState[] = [],
  extraOptions?: DecorateResponseStreamOptions,
): ReadableStream<UIMessageChunk> {
  const decisionRequested = questionRequestsRecommendation(recommendationQuestion);
  const pendingApprovals = new Map<string, string>();
  const toolCalls = new Map<string, { input: unknown; toolName: string }>();
  const toolResults: RecommendationToolResult[] = [];
  const initialPlayer = state.player;
  const initialTeam = state.team;
  const playerCandidates = new Set<string>();
  const requestedPlayers = new Set<string>();
  const teamCandidates = new Set<string>();
  const requestedTeams = new Set<string>();
  const completedToolCallIds = new Set<string>();
  for (const item of initialToolState) {
    const requested = resolveUserRequestedToolContext(
      item.toolName,
      item.input,
      userPrompt,
    );
    addStreamSubject(requested.player, requestedPlayers);
    addStreamSubject(requested.team, requestedTeams);
    if (item.state === 'pending') {
      toolCalls.set(item.toolCallId, {
        input: item.input,
        toolName: item.toolName,
      });
      continue;
    }
    completedToolCallIds.add(item.toolCallId);
    toolResults.push({
      input: item.input,
      output: item.output,
      toolName: item.toolName,
    });
    const confirmed = resolveUserConfirmedToolContext(
      item.toolName,
      item.input,
      item.output,
      userPrompt,
    );
    addStreamSubject(confirmed.player, playerCandidates);
    addStreamSubject(confirmed.team, teamCandidates);
  }
  let bufferedText = '';
  let completedAnswerText = '';
  let streamedDecision = false;
  let hasAnswerText = false;
  let answerId = `answer-${crypto.randomUUID()}`;
  let consumerCancelRecorded = false;
  let streamFailed = false;
  let streamFinished = false;
  let streamErrorRecorded = false;
  let activeRecoveryReader: ReadableStreamDefaultReader<UIMessageChunk> | null = null;
  const recordConsumerCancel = (reason: unknown): void => {
    if (consumerCancelRecorded) return;
    consumerCancelRecorded = true;
    void activeRecoveryReader?.cancel(reason).catch(() => undefined);
    try {
      onConsumerCancel?.(reason);
    } catch {
      // Preserve stream cancellation when telemetry fails.
    }
  };
  const recordStreamError = (error: unknown): void => {
    if (streamErrorRecorded) return;
    streamErrorRecorded = true;
    try {
      onStreamError?.(error);
    } catch {
      // Preserve the model stream error when telemetry fails.
    }
  };
  const processChunk = async (
    chunk: UIMessageChunk,
    controller: TransformStreamDefaultController<UIMessageChunk>,
    allowRecovery: boolean,
  ): Promise<void> => {
    if (chunk.type === 'text-delta' && chunk.delta.trim()) hasAnswerText = true;
    if (chunk.type === 'text-delta' && completedAnswerText.length < 16_000) {
      completedAnswerText += chunk.delta;
    }
    if (chunk.type === 'abort') {
      streamFailed = true;
      const errorText = 'The request stopped before the model completed the answer.';
      recordStreamError(new DOMException(errorText, 'AbortError'));
      controller.enqueue({ type: 'error', errorText });
    }
    if (chunk.type === 'error') {
      streamFailed = true;
      recordStreamError(new Error(chunk.errorText));
    }
    if (chunk.type === 'start' && chunk.messageId) answerId = chunk.messageId;
    if (chunk.type === 'tool-input-available') {
      if (!completedToolCallIds.has(chunk.toolCallId)) {
        toolCalls.set(chunk.toolCallId, {
          input: chunk.input,
          toolName: chunk.toolName,
        });
      }
      const requested = resolveUserRequestedToolContext(
        chunk.toolName,
        chunk.input,
        userPrompt,
      );
      addStreamSubject(requested.player, requestedPlayers);
      addStreamSubject(requested.team, requestedTeams);
    }
    if (chunk.type === 'tool-approval-request') {
      pendingApprovals.set(chunk.approvalId, chunk.toolCallId);
    }
    if (chunk.type === 'tool-approval-response') {
      pendingApprovals.delete(chunk.approvalId);
    }
    if (chunk.type === 'tool-output-available') {
      deletePendingApproval(pendingApprovals, chunk.toolCallId);
      const toolCall = completedToolCallIds.has(chunk.toolCallId)
        ? undefined
        : toolCalls.get(chunk.toolCallId);
      if (toolCall) {
        completedToolCallIds.add(chunk.toolCallId);
        toolResults.push({
          input: toolCall.input,
          output: chunk.output,
          toolName: toolCall.toolName,
        });
        const confirmed = resolveUserConfirmedToolContext(
          toolCall.toolName,
          toolCall.input,
          chunk.output,
          userPrompt,
        );
        addStreamSubject(confirmed.player, playerCandidates);
        addStreamSubject(confirmed.team, teamCandidates);
        toolCalls.delete(chunk.toolCallId);
      }
    }
    if (chunk.type === 'tool-output-error' || chunk.type === 'tool-output-denied') {
      deletePendingApproval(pendingApprovals, chunk.toolCallId);
      toolCalls.delete(chunk.toolCallId);
    }
    if (chunk.type === 'source-url') {
      const url = normalizeWebUrl(chunk.url);
      const source = {
        id: chunk.sourceId,
        ...(chunk.title ? { title: chunk.title } : {}),
        url: chunk.url,
      };
      if (url) sources.recordUrlSource(source);
    }
    if (chunk.type === 'finish') {
      streamFinished = true;
      const awaitsApproval = chunk.finishReason === 'tool-calls' &&
        pendingApprovals.size > 0;
      if (!streamFailed && chunk.finishReason !== 'stop' && !awaitsApproval) {
        streamFailed = true;
        recordStreamError(new Error(incompleteFinishMessage(chunk.finishReason)));
        controller.enqueue({
          type: 'error',
          errorText: incompleteFinishMessage(chunk.finishReason),
        });
      }
      if (!streamFailed && chunk.finishReason === 'stop' && !hasAnswerText) {
        streamFailed = true;
        const errorText = 'The model returned no answer. Your question is still in this conversation. Use /retry to try again.';
        recordStreamError(new Error(errorText));
        controller.enqueue({ type: 'error', errorText });
      }
      const completed = !streamFailed && chunk.finishReason === 'stop';
      let evaluatedDecision: ReturnType<typeof evaluateDecisionWithPriorFallback> | undefined;
      if (completed && decisionRequested && !streamedDecision) {
        evaluatedDecision = evaluateDecisionWithPriorFallback(
          bufferedText,
          recommendationQuestion,
          sources.list(),
          toolResults,
          extraOptions?.priorEvidence,
        );
        if (
          allowRecovery &&
          evaluatedDecision.enforced.eligibility.outcome === 'blocked' &&
          extraOptions?.recoverBlockedDecision
        ) {
          let recoveryStream: ReadableStream<UIMessageChunk> | null = null;
          try {
            recoveryStream = await extraOptions.recoverBlockedDecision({
              blockedAnswer: bufferedText,
              evidence: evaluatedDecision.evidence,
              reasons: evaluatedDecision.enforced.eligibility.reasons,
            });
          } catch {
            recoveryStream = null;
          }
          if (recoveryStream) {
            if (evaluatedDecision.evidence.currentEvidence === 'stale') {
              toolResults.length = 0;
              completedToolCallIds.clear();
            }
            bufferedText = '';
            completedAnswerText = '';
            hasAnswerText = false;
            streamFinished = false;
            const reader = recoveryStream.getReader();
            activeRecoveryReader = reader;
            try {
              while (true) {
                const next = await reader.read();
                if (next.done) break;
                if (next.value.type === 'start') continue;
                await processChunk(
                  prefixRecoveryChunkId(next.value),
                  controller,
                  false,
                );
              }
            } finally {
              activeRecoveryReader = null;
            }
            return;
          }
        }
        if (
          evaluatedDecision.reusedSources.length > 0 &&
          sources.list().length === 0
        ) {
          for (const reused of evaluatedDecision.reusedSources) {
            sources.record(reused);
          }
        }
      }
      const evidence = completed ? sources.snapshot(answerId) : undefined;
      if (completed && evidence) {
        commitStreamSubject(
          state,
          playerCandidates,
          requestedPlayers,
          initialPlayer,
          'player',
        );
        commitStreamSubject(
          state,
          teamCandidates,
          requestedTeams,
          initialTeam,
          'team',
        );
        uiState.recordAnswerEvidence(evidence);
      }
      let finalAnswerForMemory = completedAnswerText;
      if (
        decisionRequested &&
        !streamedDecision &&
        (completed || chunk.finishReason !== 'tool-calls')
      ) {
        const answer = completed
          ? (evaluatedDecision?.enforced.answer ?? enforceFreeformRecommendation(
              bufferedText,
              buildFreeformRecommendationEvidence({
                question: recommendationQuestion,
                sources: evidence?.sources ?? [],
                toolResults,
              }),
            ).answer)
          : incompleteRecommendationMessage();
        finalAnswerForMemory = answer;
        const decisionId = `decision-${crypto.randomUUID()}`;
        controller.enqueue({ type: 'start-step' });
        controller.enqueue({ type: 'text-start', id: decisionId });
        controller.enqueue({
          type: 'text-delta',
          id: decisionId,
          delta: answer,
        });
        controller.enqueue({ type: 'text-end', id: decisionId });
        controller.enqueue({ type: 'finish-step' });
      }
      if (completed) {
        const turnPlayers = [...new Set([...playerCandidates, ...requestedPlayers])];
        if (
          turnPlayers.length === 0 &&
          state.player &&
          userPrompt.toLowerCase().includes(state.player.toLowerCase())
        ) {
          turnPlayers.push(state.player);
        }
        recordSessionTurnMemory(state, {
          answerText: finalAnswerForMemory,
          players: turnPlayers,
          userPrompt,
        });
      }
      const evidenceText = evidence
        ? formatEvidenceMarkdown(evidence.sources, {
          limit: VISIBLE_WEB_SOURCE_LIMIT,
        })
        : '';
      if (evidenceText) {
        const sourceId = `sources-${crypto.randomUUID()}`;
        controller.enqueue({ type: 'start-step' });
        controller.enqueue({ type: 'text-start', id: sourceId });
        controller.enqueue({
          type: 'text-delta',
          id: sourceId,
          delta: `\n\n${evidenceText}`,
        });
        controller.enqueue({ type: 'text-end', id: sourceId });
        controller.enqueue({ type: 'finish-step' });
      }
      if (completed) {
        const suggestions = getContextualSuggestions(state).slice(0, 3);
        uiState.suggestions = suggestions;
      }
    }
    if (
      decisionRequested &&
      (chunk.type === 'text-start' || chunk.type === 'text-delta' || chunk.type === 'text-end')
    ) {
      const evidence = streamedDecision ? undefined : buildFreeformRecommendationEvidence({
        question: recommendationQuestion,
        sources: sources.list(),
        toolResults,
      });
      if (
        streamedDecision ||
        (evidence !== undefined &&
          (evidence.identity === 'resolved' || evidence.leagueScoring === 'present' || evidence.projection === 'eligible') &&
          enforceFreeformRecommendation('', evidence).eligibility.outcome === 'allowed')
      ) {
        streamedDecision = true;
        if (chunk.type === 'text-delta' && bufferedText) {
          chunk = { ...chunk, delta: `${bufferedText}${chunk.delta}` };
          bufferedText = '';
        }
      } else {
        if (chunk.type === 'text-delta') bufferedText += chunk.delta;
        return;
      }
    }
    controller.enqueue(chunk);
  };
  const decorated = stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      async transform(chunk, controller) {
        await processChunk(chunk, controller, true);
      },
      flush(controller) {
        if (!streamFinished && !streamFailed) {
          const errorText = incompleteFinishMessage(undefined);
          recordStreamError(new Error(errorText));
          controller.enqueue({ type: 'error', errorText });
        }
      },
    }),
  );
  return observeReadableStreamLifecycle(
    decorated,
    recordStreamError,
    recordConsumerCancel,
  );
}

function evaluateDecisionWithPriorFallback(
  bufferedText: string,
  recommendationQuestion: string,
  liveSources: readonly DataSourceRecord[],
  toolResults: readonly RecommendationToolResult[],
  priorEvidence?: PriorTurnRecommendationEvidence,
): {
  enforced: ReturnType<typeof enforceFreeformRecommendation>;
  evidence: RecommendationEvidence;
  reusedSources: readonly DataSourceRecord[];
} {
  const liveEvidence = buildFreeformRecommendationEvidence({
    question: recommendationQuestion,
    sources: liveSources,
    toolResults,
  });
  const liveEnforced = enforceFreeformRecommendation(bufferedText, liveEvidence);
  if (
    liveEnforced.eligibility.outcome !== 'blocked' ||
    !priorEvidence ||
    (priorEvidence.sources.length === 0 && priorEvidence.toolResults.length === 0)
  ) {
    return { enforced: liveEnforced, evidence: liveEvidence, reusedSources: [] };
  }
  const mergedSources = mergeDataSourceRecords(liveSources, priorEvidence.sources);
  const combinedEvidence = buildFreeformRecommendationEvidence({
    question: recommendationQuestion,
    sources: mergedSources,
    toolResults: [...priorEvidence.toolResults, ...toolResults],
  });
  const combinedEnforced = enforceFreeformRecommendation(bufferedText, combinedEvidence);
  if (combinedEnforced.eligibility.outcome !== 'blocked') {
    return {
      enforced: combinedEnforced,
      evidence: combinedEvidence,
      reusedSources: priorEvidence.sources,
    };
  }
  return { enforced: liveEnforced, evidence: liveEvidence, reusedSources: [] };
}

function mergeDataSourceRecords(
  first: readonly DataSourceRecord[],
  second: readonly DataSourceRecord[],
): DataSourceRecord[] {
  const merged: DataSourceRecord[] = [];
  const seen = new Set<string>();
  for (const source of [...first, ...second]) {
    if (!seen.has(source.id)) {
      seen.add(source.id);
      merged.push(source);
    }
  }
  return merged;
}

function prefixRecoveryChunkId(chunk: UIMessageChunk): UIMessageChunk {
  if ('toolCallId' in chunk && typeof chunk.toolCallId === 'string') {
    return { ...chunk, toolCallId: `recovery-${chunk.toolCallId}` };
  }
  return chunk;
}

function compactOlderTurnToolParts(turn: readonly UIMessage[]): UIMessage[] {
  return turn.map((message) => {
    if (message.role !== 'assistant') return message;
    const toolNames: string[] = [];
    const nonToolParts = message.parts.filter((part) => {
      if (!isToolUIPart(part)) return true;
      const name = getToolName(part);
      if (name && !toolNames.includes(name)) toolNames.push(name);
      return false;
    });
    if (toolNames.length === 0) return message;
    const receipt = `\n\n[Verified tool calls in this turn (outputs compacted): ${toolNames.join(', ')}]`;
    const lastTextIndex = nonToolParts.findLastIndex((candidate) => candidate.type === 'text');
    if (lastTextIndex < 0) {
      return { ...message, parts: [...nonToolParts, { type: 'text', text: receipt.trimStart() }] };
    }
    const compactedParts = nonToolParts.map((part, index) => {
      if (index === lastTextIndex && part.type === 'text') {
        return part.text.includes('[Verified tool calls in this turn')
          ? part
          : { ...part, text: `${part.text.trimEnd()}${receipt}` };
      }
      return part;
    });
    return { ...message, parts: compactedParts };
  });
}

function observeReadableStreamLifecycle<T>(
  stream: ReadableStream<T>,
  onStreamError: (error: unknown) => void,
  onConsumerCancel: (reason: unknown) => void,
): ReadableStream<T> {
  const reader = stream.getReader();
  return new ReadableStream<T>({
    async cancel(reason) {
      onConsumerCancel(reason);
      try {
        await reader.cancel(reason);
      } catch (error) {
        onStreamError(error);
        throw error;
      }
    },
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      } catch (error) {
        onStreamError(error);
        controller.error(error);
      }
    },
  });
}

function addStreamSubject(
  candidate: string | null,
  candidates: Set<string>,
): void {
  if (candidate) candidates.add(candidate);
}

function commitStreamSubject(
  state: SessionState,
  confirmedCandidates: Set<string>,
  requestedCandidates: Set<string>,
  initialValue: string | null,
  field: 'player' | 'team',
): void {
  const confirmed = confirmedCandidates.values().next().value;
  state[field] = confirmedCandidates.size === 1 &&
    requestedCandidates.size === 1 &&
    confirmed !== undefined &&
    requestedCandidates.has(confirmed)
    ? confirmed
    : initialValue;
}

function incompleteRecommendationMessage(): string {
  return [
    '## Decision unavailable',
    '',
    'Seb withheld the recommendation because the model did not complete the response.',
    '',
    'Run the request again.',
  ].join('\n');
}

function previousUserPrompt(messages: readonly UIMessage[]): string | undefined {
  let skippedCurrent = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    if (!skippedCurrent) {
      skippedCurrent = true;
      continue;
    }
    const text = messageText(message).trim();
    if (isRetryPrompt(text)) continue;
    return text || undefined;
  }
  return undefined;
}

function latestUserMessage(messages: readonly UIMessage[]): UIMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user') return message;
  }
  return undefined;
}

function hasRespondedApproval(message: UIMessage): boolean {
  return message.parts.some(
    (part) => isToolUIPart(part) && part.state === 'approval-responded',
  );
}

function recommendationToolState(
  messages: readonly UIMessage[],
): RecommendationStreamToolState[] {
  const latestUserIndex = messages.findLastIndex(
    (message) => message.role === 'user',
  );
  const records = new Map<string, RecommendationStreamToolState>();
  for (const message of messages.slice(latestUserIndex + 1)) {
    if (message.role !== 'assistant') continue;
    for (const part of message.parts) {
      if (!isToolUIPart(part) || !('input' in part)) continue;
      const toolName = getToolName(part);
      if (part.state === 'output-available') {
        records.set(part.toolCallId, {
          input: part.input,
          output: part.output,
          state: 'completed',
          toolCallId: part.toolCallId,
          toolName,
        });
      } else if (
        part.state === 'input-available' ||
        part.state === 'approval-requested' ||
        part.state === 'approval-responded'
      ) {
        if (records.get(part.toolCallId)?.state === 'completed') continue;
        records.set(part.toolCallId, {
          input: part.input,
          state: 'pending',
          toolCallId: part.toolCallId,
          toolName,
        });
      }
    }
  }
  return [...records.values()];
}

function currentConversationTurn(messages: readonly UIMessage[]): UIMessage[] {
  const latestUserIndex = messages.findLastIndex(
    (message) => message.role === 'user',
  );
  return latestUserIndex < 0 ? [] : messages.slice(latestUserIndex);
}

function estimateMessages(
  messages: readonly UIMessage[],
  limit = MODEL_CONTEXT_CHARACTER_LIMIT + 1,
): number {
  return estimateValueCharacters(messages, limit, new WeakSet(), 0);
}

function estimateValueCharacters(
  value: unknown,
  limit: number,
  seen: WeakSet<object>,
  depth: number,
): number {
  if (limit <= 0) return 1;
  if (typeof value === 'string') return Math.min(limit, value.length + 2);
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
  ) return Math.min(limit, String(value).length);
  if (typeof value !== 'object' || depth >= 24) return 1;
  if (seen.has(value)) return 1;
  seen.add(value);
  let total = 2;
  if (Array.isArray(value)) {
    for (const item of value) {
      total += 1;
      if (total >= limit) break;
      total += estimateValueCharacters(
        item,
        limit - total,
        seen,
        depth + 1,
      );
      if (total >= limit) break;
    }
  } else {
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      total += key.length + 3;
      if (total >= limit) break;
      total += estimateValueCharacters(
        (value as Record<string, unknown>)[key],
        limit - total,
        seen,
        depth + 1,
      );
      if (total >= limit) break;
    }
  }
  return Math.min(total, limit);
}

function recordSuggestions(
  text: string,
  state: SessionState,
  uiState: InteractiveUiState,
): string {
  const suggestions = getContextualSuggestions(state);
  uiState.suggestions = suggestions.slice(0, 3);
  return text;
}

function messageText(message: UIMessage): string {
  return message.parts
    .filter((part): part is Extract<UIMessage['parts'][number], { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

function replaceMessageText(message: UIMessage, text: string): UIMessage {
  return {
    ...message,
    parts: [
      { type: 'text', text },
      ...message.parts.filter((part) => part.type !== 'text'),
    ],
  };
}

function experienceModeForCommand(
  name: string,
): 'analyze' | 'explore' | 'fantasy' | null {
  if (name === 'analyze') return 'analyze';
  if (name === 'explore') return 'explore';
  if (name === 'fantasy') return 'fantasy';
  return null;
}

function formatSourceRecord(source: DataSourceRecord, index: number): string {
  const retrieved = source.retrievedAt ?? source.accessedAt;
  const warning = source.cacheOutcome === 'stale-if-error'
    ? ` Warning: Seb used stale data because the refresh failed${source.error ? ` (${source.error})` : ''}.`
    : '';
  const storageWarning = source.warnings?.length
    ? ` Storage warning: ${source.warnings.join(' ')}`
    : '';
  return `${index}. [${source.label}](${source.url}) · **${sourceBadge(source)}** · ${sourceRetrievalDetail(source)} · timestamp ${retrieved}.${warning}${storageWarning}`;
}

function formatStorageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatProvenance(value: unknown, snapshotId: string): string {
  const provenance = value && typeof value === 'object'
    ? value as Record<string, unknown>
    : {};
  const fields = provenance.fields && typeof provenance.fields === 'object'
    ? Object.entries(provenance.fields as Record<string, unknown>)
    : [];
  const freshness = provenance.freshness && typeof provenance.freshness === 'object'
    ? String((provenance.freshness as Record<string, unknown>).state ?? 'unknown')
    : 'unknown';
  return [
    `## Provenance for \`${snapshotId}\``,
    '',
    `- Freshness: ${freshness}`,
    `- Tracked field paths: ${fields.length}`,
    '',
    ...fields.slice(0, 50).map(([path, lineage]) => {
      const sourceIds = lineage && typeof lineage === 'object' &&
        Array.isArray((lineage as Record<string, unknown>).sourceIds)
        ? ((lineage as Record<string, unknown>).sourceIds as unknown[]).join(', ')
        : 'unknown';
      return `- \`${path || '<root>'}\`: ${sourceIds}`;
    }),
    ...(fields.length > 50 ? [`- ${fields.length - 50} additional paths are hidden.`] : []),
  ].join('\n');
}

function resolveTeam(value: string): string | null {
  if (value.trim().toLowerCase() === 'clear') {
    return null;
  }
  const resolution = new TeamIdentityRegistry().resolve(value);
  if (resolution.status === 'resolved') {
    return resolution.identity.code;
  }
  throw new Error(resolution.reason);
}

function optionalIdentifier(
  value: string | undefined,
  pattern: RegExp,
  label: string,
): string | null {
  if (value?.toLowerCase() === 'clear') {
    return null;
  }
  if (!value || !pattern.test(value)) {
    throw new Error(`Add a valid ${label}, or use clear.`);
  }
  return value;
}

function validInteger(
  value: string | number | undefined,
  minimum: number,
  maximum: number,
  label: string,
): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new Error(`The ${label} must be an integer from ${minimum} through ${maximum}.`);
  }
  return number;
}

async function saveTranscript(
  messages: readonly UIMessage[],
  requestedName: string | undefined,
  requestedFormat: string | undefined,
): Promise<string> {
  const nameParts = requestedName?.split('.') ?? [];
  const extension = nameParts.at(-1)?.toLowerCase();
  const format = (requestedFormat ?? (extension === 'json' ? 'json' : 'md')).toLowerCase();
  if (format !== 'md' && format !== 'json') {
    throw new Error('The transcript format must be md or json.');
  }
  const automaticName = `seb-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const rawName = requestedName
    ? extension === 'md' || extension === 'json'
      ? nameParts.slice(0, -1).join('.')
      : requestedName
    : automaticName;
  const safeName = rawName.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 80);
  if (!safeName) {
    throw new Error('The transcript name needs a letter or number.');
  }
  const directory = resolve(process.cwd(), 'exports');
  const file = resolve(directory, `${safeName}.${format}`);
  await mkdir(directory, { recursive: true });
  const content = format === 'json'
    ? `${JSON.stringify({ exportedAt: new Date().toISOString(), messages }, null, 2)}\n`
    : markdownTranscript(messages);
  await writeFile(file, content, { encoding: 'utf8', flag: 'wx' });
  return file;
}

function markdownTranscript(messages: readonly UIMessage[]): string {
  const sections = messages
    .map((message) => {
      const text = messageText(message).trim();
      if (!text) {
        return null;
      }
      const role = message.role === 'user' ? 'You' : message.role === 'assistant' ? 'Seb' : message.role;
      return `## ${role}\n\n${text}`;
    })
    .filter((value): value is string => value !== null);
  return `# Seb transcript\n\nExported ${new Date().toISOString()}\n\n${sections.join('\n\n')}\n`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validateInteractiveModelSwitchResult(
  result: InteractiveModelSwitchResult,
): InteractiveModelState {
  return {
    model: safeModelDisplayValue(result.model, 'model'),
    provider: safeModelDisplayValue(result.provider, 'provider'),
    providerLabel: safeModelDisplayValue(
      result.providerLabel || result.provider,
      'provider label',
    ),
  };
}

function safeModelDisplayValue(value: string, label: string): string {
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.length > 256 ||
    /[\u0000-\u001F\u007F]/u.test(normalized)
  ) {
    throw new Error(`The model switch returned an invalid ${label}.`);
  }
  return normalized;
}

function incompleteFinishMessage(finishReason: string | undefined): string {
  if (finishReason === 'tool-calls') {
    return 'The request reached its research limit before the final answer. Your question is still in this conversation. Use /retry to try again.';
  }
  if (finishReason === 'length') {
    return 'The model reached the output limit before it completed the answer. Ask a narrower question, then retry.';
  }
  if (finishReason === 'content-filter') {
    return 'The model stopped the answer because a safety filter blocked the response.';
  }
  return 'The model stopped before it completed the answer. Run `/doctor` and `/stats session`, then retry.';
}

function deletePendingApproval(
  approvals: Map<string, string>,
  toolCallId: string,
): void {
  for (const [approvalId, pendingToolCallId] of approvals) {
    if (pendingToolCallId === toolCallId) approvals.delete(approvalId);
  }
}

function parseUsageScope(
  value: string | undefined,
  defaultScope: UsageScope,
): UsageScope {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return defaultScope;
  if (
    normalized === 'session' ||
    normalized === 'today' ||
    normalized === '7d' ||
    normalized === '30d' ||
    normalized === 'all'
  ) return normalized;
  throw new Error('Use session, today, 7d, 30d, or all.');
}

function isCompletionShell(value: string | undefined): value is CompletionShell {
  return value === 'bash' || value === 'fish' || value === 'zsh';
}

function unknownCommandMessage(name: string): string {
  const suggestions = completeInteractiveInput(`/${name}`, {}, 3);
  const suffix = suggestions.length > 0
    ? ` Did you mean ${suggestions.map((suggestion) => `\`${suggestion.value}\``).join(', ')}?`
    : ' Run /help.';
  return `Unknown command: /${name}.${suffix}`;
}
