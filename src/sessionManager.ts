/**
 * Manages a single active ACP session.
 *
 * ACP method names (v1 protocol):
 *   session/new     — create session, returns { sessionId, models?, ... }
 *   session/prompt  — send message, blocks until done, params { sessionId, prompt: [...] }
 *   session/cancel  — abort (notification, no response), params { sessionId }
 *
 * Incoming notifications from agent:
 *   session/update  — { sessionId, update: { sessionUpdate, ... } }
 *     update kinds handled:
 *       agent_message_chunk  — streaming text delta
 *       agent_thought_chunk  — thinking text
 *       tool_call            — tool progress
 *       usage_update         — context used/size tokens
 *       session_info_update  — session title
 *
 * Incoming requests from agent:
 *   session/request_permission — auto-approved with allow_once
 *
 * Deduplication:
 *   Hermes ACP sends text as streaming deltas AND then resends the full
 *   accumulated text at the end as a reliability fallback. We track the
 *   accumulated text and drop the final repeated message.
 */

import { AcpClient } from './acpClient';
import type { SessionUpdateEvent, SessionUpdateHandler } from './types';
import {
  extractTextContent, deduplicateChunk,
  parseToolCall, parseToolCallUpdate,
  parseUsageUpdate, parseSessionInfoUpdate,
} from './protocol';

export type PermissionRequestHandler = (method: string, params: unknown) => Promise<unknown>;

export class SessionManager {
  private sessionId: string | null = null;
  private updateHandler: SessionUpdateHandler | null = null;

  /**
   * Per-ACP-session streaming state, keyed by the acp session id carried in
   * every session/update. Multiple sessions stream concurrently (background
   * sessions keep running while another is in the foreground), so dedup and
   * cancel flags can no longer be single values.
   */
  private turnState = new Map<string, { accumulated: string; cancelled: boolean }>();
  private turn(acpId: string): { accumulated: string; cancelled: boolean } {
    let t = this.turnState.get(acpId);
    if (!t) {
      t = { accumulated: '', cancelled: false };
      this.turnState.set(acpId, t);
    }
    return t;
  }

  /** ACP sessions known to be live in the current Hermes process — created
   *  here via session/new, or successfully session/load'ed. Switching back to
   *  one of these re-points the active slot WITHOUT a fresh session/load. */
  private knownLive = new Set<string>();

  /** ACP sessions whose session/load replay is currently being suppressed. */
  private suppressReplayFor = new Set<string>();

  /**
   * Reject handles for in-flight session/prompt calls, keyed by ACP session id.
   * Multiple prompts can be in flight concurrently (background sessions).
   * Calling one immediately unblocks that runPrompt without waiting for
   * Hermes to ack the cancel.
   */
  private promptRejects = new Map<string, (err: Error) => void>();

  /** Set by cancel() to gate out stale session/update notifications from Hermes. */
  private cancelled = false;

  /**
   * True while a session/load is in flight. The ACP server replays the entire
   * prior transcript (agent_message_chunk / agent_thought_chunk / tool_call)
   * during session/load per spec, but this extension renders its own history
   * from workspaceState (loadHistory) — so we must drop those replay chunks to
   * avoid duplicating the old conversation beneath the newly-sent message.
   */
  private suppressReplay = false;

  constructor(
    private readonly client: AcpClient,
    private readonly log: (line: string) => void = () => {},
    private readonly permissionRequestHandler?: PermissionRequestHandler,
  ) {
    client.onNotification((method, params) => {
      if (method === 'session/update') {
        this.handleUpdate(params as Record<string, unknown>);
      }
    });

    client.onIncomingRequest(async (method, _params) => {
      if (method === 'session/request_permission') {
        if (!this.permissionRequestHandler) {
          throw new Error('Permission denied: no approval handler registered');
        }
        return this.permissionRequestHandler(method, _params);
      }
      throw new Error(`Unhandled client method: ${method}`);
    });
  }

  onUpdate(handler: SessionUpdateHandler): void {
    this.updateHandler = handler;
  }

  /** Set a stored ACP session ID for resume attempts. */
  setStoredSessionId(id: string | undefined): void {
    this.storedSessionId = id ?? null;
  }
  private storedSessionId: string | null = null;

  /** Is this ACP session known to be live in the current Hermes process? */
  isKnownLive(acpId: string): boolean {
    return this.knownLive.has(acpId);
  }

  /** Re-point the active slot at a live session WITHOUT touching Hermes —
   *  its in-flight prompt keeps streaming in the background. */
  activateLive(acpId: string): void {
    if (!this.knownLive.has(acpId)) throw new Error(`session ${acpId} is not known live`);
    this.log(`[session] activating live session ${acpId}`);
    this.sessionId = acpId;
    this.storedSessionId = null;
  }

  /** Returns the current ACP session ID (for persistence by the caller). */
  getSessionId(): string | null {
    return this.sessionId;
  }

  async ensureSession(cwd: string): Promise<string> {
    if (this.sessionId) {
      this.log(`[session] reusing ${this.sessionId}`);
      return this.sessionId;
    }

    // Try to resume a stored session first.
    // Critical: we MUST call session/load so the adapter registers our session ID
    // in its in-memory map. Just assuming the ID is live (previous bug) creates a
    // phantom session that silently fails on subsequent session/prompt calls.
    if (this.storedSessionId) {
      const storedId = this.storedSessionId;
      this.storedSessionId = null;
      this.suppressReplayFor.add(storedId);
      try {
        this.log(`[session] attempting session/load ${storedId}`);
        const result = await this.client.call('session/load', {
          sessionId: storedId,
          cwd,
          mcpServers: [],
        });
        // Adapter returns null when session not found — load_session() → None
        if (result !== null && result !== undefined) {
          this.sessionId = storedId;
          this.knownLive.add(storedId);
          this.log(`[session] resumed ${storedId}`);
          this.suppressReplayFor.delete(storedId);
          return this.sessionId;
        }
        this.log(`[session] stored session ${storedId} not found on adapter, creating new`);
      } catch (err) {
        this.log(`[session] session/load failed (${err}), creating new`);
      } finally {
        this.suppressReplayFor.delete(storedId);
      }
      // Fall through to session/new
    }

    this.log(`[session] creating new session for cwd=${cwd}`);

    const result = (await this.client.call('session/new', {
      cwd,
      mcpServers: [],
    })) as { sessionId: string; models?: { currentModelId?: string } };

    this.sessionId = result.sessionId;
    this.knownLive.add(this.sessionId);
    this.log(`[session] created ${this.sessionId}`);

    // Emit initial model from session/new response
    const model = result.models?.currentModelId;
    if (model && this.updateHandler) {
      this.updateHandler({ session_id: this.sessionId, model });
    }

    return this.sessionId;
  }

  /**
   * Ensure a specific local session has a live ACP session, WITHOUT touching
   * the active pointer — background prompts must never steal the foreground
   * slot. Reuses sessions already live in the Hermes process, resumes stored
   * ones via session/load, otherwise creates a new one.
   */
  async ensureSessionFor(candidate: string | undefined, cwd: string): Promise<string> {
    if (candidate && this.knownLive.has(candidate)) {
      this.log(`[session] reusing live ${candidate}`);
      return candidate;
    }

    if (candidate) {
      this.suppressReplayFor.add(candidate);
      try {
        this.log(`[session] attempting session/load ${candidate}`);
        const result = await this.client.call('session/load', {
          sessionId: candidate,
          cwd,
          mcpServers: [],
        });
        if (result !== null && result !== undefined) {
          this.knownLive.add(candidate);
          this.log(`[session] resumed ${candidate}`);
          return candidate;
        }
        this.log(`[session] stored session ${candidate} not found on adapter, creating new`);
      } catch (err) {
        this.log(`[session] session/load failed (${err}), creating new`);
      } finally {
        this.suppressReplayFor.delete(candidate);
      }
    }

    this.log(`[session] creating new session for cwd=${cwd}`);
    const result = (await this.client.call('session/new', {
      cwd,
      mcpServers: [],
    })) as { sessionId: string; models?: { currentModelId?: string } };

    this.knownLive.add(result.sessionId);
    this.log(`[session] created ${result.sessionId}`);

    const model = result.models?.currentModelId;
    if (model) {
      this.updateHandler?.({ session_id: result.sessionId, model });
    }

    return result.sessionId;
  }

  /** Send a prompt to an EXPLICIT ACP session (concurrency-safe). */
  async sendPromptTo(sessionId: string, text: string): Promise<void> {
    this.log(`[session] prompt ${sessionId} (${text.length} chars)`);
    const turn = this.turn(sessionId);
    turn.accumulated = '';
    turn.cancelled = false;

    // Wrap the call in a cancellable promise so cancel() can unblock us immediately
    // without having to wait for Hermes to finish processing session/cancel.
    let promptResponse: Record<string, unknown> = {};
    await new Promise<void>((resolve, reject) => {
      this.promptRejects.set(sessionId, reject);

      this.client
        .call('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text }],
        })
        .then((result) => {
          promptResponse = (result as Record<string, unknown>) ?? {};
          resolve();
        })
        .catch(reject)
        .finally(() => {
          this.promptRejects.delete(sessionId);
        });
    });

    // Extract current context usage from PromptResponse.
    // usage.inputTokens = last_prompt_tokens (total sent to API including cached).
    // usage.cachedReadTokens = portion served from Anthropic prompt cache (90% cheaper).
    // _meta.contextLength = model context window size (for progress bar).
    const usage = promptResponse.usage as Record<string, unknown> | undefined;
    const meta = promptResponse['_meta'] as Record<string, unknown> | undefined;
    const inputTokens = typeof usage?.inputTokens === 'number' ? usage.inputTokens as number : 0;
    const cachedTokens = typeof usage?.cachedReadTokens === 'number' ? usage.cachedReadTokens as number : 0;
    // contextUsed shows total (matches what the model "sees"), but we also emit cached for the UI.
    const contextUsed: number | undefined = inputTokens > 0 ? inputTokens : undefined;
    const contextSize: number | undefined = (
      typeof meta?.contextLength === 'number' && meta.contextLength > 0 ? meta.contextLength as number :
      undefined
    );
    this.log(`[session] prompt done ${sessionId}${contextUsed ? ` used=${contextUsed}` : ''}${cachedTokens ? ` cached=${cachedTokens}` : ''}${contextSize ? ` size=${contextSize}` : ''}`);
    this.updateHandler?.({ session_id: sessionId, done: true, contextUsed, contextSize, cachedTokens });
  }

  /** Cancel the in-flight prompt of a specific session (default: the active one). */
  async cancel(acpId?: string): Promise<void> {
    const id = acpId ?? this.sessionId;
    this.log(`[session] cancel requested${id ? ` (${id})` : ''}`);
    if (!id) return;
    this.turn(id).cancelled = true;
    // Unblock the matching prompt immediately — don't wait for Hermes to ack
    const reject = this.promptRejects.get(id);
    if (reject) {
      reject(new Error('Cancelled'));
      this.promptRejects.delete(id);
    }
    // session/cancel is a notification in ACP — no id, no response expected
    this.client.notify('session/cancel', { sessionId: id });
  }

  reset(): void {
    this.log('[session] reset (pointer only — the previous ACP session stays live)');
    this.sessionId = null;
    this.storedSessionId = null;
  }

  private handleUpdate(params: Record<string, unknown>): void {
    if (!this.updateHandler) return;

    const session_id = params.sessionId as string;
    if (!session_id) return;

    // Drop ACP history-replay updates during session/load — this extension
    // already renders its own history from workspaceState (loadHistory), so the
    // server's in-call replay would duplicate the prior transcript. Per-session:
    // replay on session A must not swallow live events from session B.
    if (this.suppressReplayFor.has(session_id)) {
      const update = params.update as Record<string, unknown> | undefined;
      const kind = update?.sessionUpdate as string | undefined;
      if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' ||
          kind === 'tool_call' || kind === 'tool_call_update' ||
          kind === 'user_message_chunk' || kind === 'plan_update') {
        return;
      }
    }

    const update = params.update as Record<string, unknown> | undefined;
    if (!update) return;

    const kind = update.sessionUpdate as string;
    const event: SessionUpdateEvent = { session_id };

    const turn = this.turn(session_id);

    switch (kind) {
      case 'agent_message_chunk': {
        if (turn.cancelled) return;
        const text = extractTextContent(update);
        if (text === null) return;
        const result = deduplicateChunk(text, turn.accumulated);
        if (result.action === 'drop') {
          if (turn.accumulated.endsWith(text)) {
            this.log(`[session] dedup: dropped partial resend (${text.length} chars)`);
          }
          return;
        }
        turn.accumulated = result.newAccumulated;
        event.text = result.text;
        break;
      }

      case 'agent_thought_chunk': {
        if (turn.cancelled) return;
        const text = extractTextContent(update);
        if (text?.trim()) event.thinkingText = text;
        else return;
        break;
      }

      case 'tool_call': {
        if (turn.cancelled) return;
        const parsed = parseToolCall(update);
        event.toolTitle = parsed.title;
        event.toolStatus = parsed.status;
        event.toolCallId = parsed.toolCallId;
        event.toolKind = parsed.kind;
        if (parsed.locations.length) event.toolLocations = parsed.locations;
        if (parsed.detail) event.toolDetail = parsed.detail;
        if (parsed.todoState) {
          event.todoState = parsed.todoState;
          this.log(`[session] todo tool_call: ${parsed.todoState.todos.length} items`);
        }
        break;
      }

      case 'tool_call_update': {
        if (turn.cancelled) return;
        const parsed = parseToolCallUpdate(update);
        event.toolCallId = parsed.toolCallId;
        event.toolStatus = parsed.status;
        event.toolTitle = ''; // signal: update, not new call
        if (parsed.todoState) {
          event.todoState = parsed.todoState;
          this.log(`[session] todo update: ${parsed.todoState.todos.length} items`);
        }
        break;
      }

      case 'usage_update': {
        const usage = parseUsageUpdate(update);
        if (!usage) return;
        
        // Only use contextSize (model window) from usage_update.
        // contextUsed comes from the real API response in PromptResponse,
        // not from the ACP estimate which can be wildly inflated.
        event.contextSize = usage.contextSize;
        break;
      }

      case 'session_info_update': {
        const title = parseSessionInfoUpdate(update);
        if (!title) return;
        event.sessionTitle = title;
        break;
      }

      default:
        return;
    }

    this.updateHandler(event);
  }
}
