/**
 * ChatPanel — the VS Code WebviewView provider.
 * Renders the chat UI and bridges messages between the webview and SessionManager.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SessionManager } from './sessionManager';
import { SessionStore } from './sessionStore';
import { loadHermesModelGroups, loadSearchableModelGroups, ModelMenuGroup } from './modelCatalog';
import { loadHermesSkills, SkillGroup } from './skillCatalog';
import { buildChatHtml, escapeHtml } from './htmlTemplate';
import { transcribeRecording } from './transcribe';
import { createMicRecorder } from './record';
import type { StoredMessage, ToWebview, FromWebview } from './types';

export class ChatPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'hermes.chatView';

  private view?: vscode.WebviewView;

  /**
   * Multi-session state. Each local ChatSession id can have its own in-flight
   * ACP prompt running in the background; only the FOREGROUND session's
   * stream is echoed to the webview, everything else accumulates silently
   * into its stored history.
   */
  private busySessions = new Set<string>();
  private messageQueue: { localId: string; text: string }[] = [];
  private turnBuf = new Map<string, { text: string; tools: StoredMessage[] }>();
  /** acp session id → local ChatSession id, for routing session/update events. */
  private acpToLocal = new Map<string, string>();

  private readonly store: SessionStore;
  private readonly modelGroups: ModelMenuGroup[] = loadHermesModelGroups();
  private readonly skillGroups: SkillGroup[] = loadHermesSkills();

  private selectedSkills: string[] = [];
  private attachedFiles: { name: string; path: string }[] = [];
  private toolCallLocations = new Map<string, { kind: string; paths: string[] }>();
  private readonly mediaRoot: string;
  private recording = false;
  /** Local session the recording started in — transcripts follow it even if
   *  the user switches sessions while the transcription is in flight. */
  private recordingSessionId: string | null = null;
  private mic!: ReturnType<typeof createMicRecorder>;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly session: SessionManager,
    private readonly initialModel: string = '—',
    private readonly hermesVersion: string = '',
    private readonly context: vscode.ExtensionContext,
    private readonly log: (line: string) => void = () => {},
  ) {
    this.mediaRoot = path.join(this.context.globalStorageUri.fsPath, 'media');
    fs.mkdirSync(this.mediaRoot, { recursive: true });
    this.mic = createMicRecorder(this.mediaRoot, this.log);
    this.store = new SessionStore(context);
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'dist'),
        vscode.Uri.joinPath(this.extensionUri, 'resources'),
        vscode.Uri.file(this.mediaRoot),
      ],
    };

    webviewView.webview.html = this.buildHtml(webviewView.webview);

    // Create first session if none exist
    this.store.ensureSession();

    // Restore ACP session ID from persisted state (enables Hermes context resume)
    const active = this.store.active();
    if (active?.acpSessionId) {
      this.session.setStoredSessionId(active.acpSessionId);
      this.log(`[session] will attempt resume of ACP session ${active.acpSessionId}`);
    }

    // Emit initial state
    setTimeout(() => {
      this.post({ type: 'statusBar', model: this.initialModel, version: this.hermesVersion, skillGroups: this.skillGroups });
      this.post({ type: 'modelCatalog', modelGroups: loadSearchableModelGroups() });
      this.broadcastSessions(this.store);
      // Restore last session's history into the view
      if (active && active.messages.length > 0) {
        this.post({ type: 'loadHistory', history: active.messages, activeSessionId: this.store.activeId });
      }
    }, 150);

    webviewView.webview.onDidReceiveMessage((msg: FromWebview) => {
      void this.handleFromWebview(msg);
    });

    // Route session updates BY SESSION: only the foreground session streams
    // into the visible panel; background sessions keep running and their
    // output accumulates into their own stored history.
    this.session.onUpdate((event) => {
      const localId = this.acpToLocal.get(event.session_id);
      if (!localId) {
        if (event.text || event.thinkingText || event.toolTitle !== undefined) {
          this.log(`[session] update for unmapped session ${event.session_id} — dropped`);
        }
        return;
      }
      const isActive = localId === this.store.activeId;
      let buf = this.turnBuf.get(localId);
      if (!buf) { buf = { text: '', tools: [] }; this.turnBuf.set(localId, buf); }

      if (event.text) {
        buf.text += event.text;
        if (isActive) {
          // Convert MEDIA:/path references to webview-safe img URIs
          this.post({ type: 'append', text: this.convertMediaPaths(event.text, webviewView.webview) });
        }
      }
      if (event.thinkingText && isActive) {
        this.post({ type: 'thinking', text: event.thinkingText });
      }
      if (event.toolTitle !== undefined) {
        if (event.toolTitle === '' && event.toolCallId) {
          // tool_call_update — status change for existing tool
          if (isActive) {
            this.post({ type: 'toolCall', toolCallId: event.toolCallId, toolStatus: event.toolStatus });
          }
          // Open edited/read files in VS Code editor on completion — foreground
          // sessions only; background work must not yank the user's editor.
          if (event.toolStatus === 'completed' && event.toolCallId && isActive) {
            const info = this.toolCallLocations.get(event.toolCallId);
            if (info && info.paths.length > 0 && (info.kind === 'edit' || info.kind === 'read')) {
              for (const filePath of info.paths) {
                this.openFileInEditor(filePath, info.kind === 'edit');
              }
            }
            this.toolCallLocations.delete(event.toolCallId);
          }
        } else if (event.toolTitle) {
          const icon = event.toolStatus === 'done' || event.toolStatus === 'completed' ? '✓' : event.toolStatus === 'error' ? '✗' : '⋯';
          buf.tools.push({ role: 'tool', text: `${icon} ${event.toolTitle}${event.toolDetail ? ': ' + event.toolDetail : ''}` });
          // Store locations for file-open on completion
          if (event.toolCallId && event.toolLocations?.length && event.toolKind) {
            this.toolCallLocations.set(event.toolCallId, {
              kind: event.toolKind,
              paths: event.toolLocations,
            });
          }
          if (isActive) {
            this.post({
              type: 'toolCall',
              toolName: event.toolTitle,
              toolStatus: event.toolStatus,
              toolCallId: event.toolCallId,
              toolDetail: event.toolDetail,
              toolKind: event.toolKind,
              toolLocations: event.toolLocations,
            });
          }
        }
      }
      // Forward todo state updates to webview (foreground only)
      if (event.todoState && isActive) {
        this.post({ type: 'statusBar', todoState: event.todoState });
      }
      if (event.done) {
        this.busySessions.delete(localId);
        // Detect model-switch response and update status bar
        const modelMatch = /model (?:switched|changed) to:\s*([\w\-\.\/]+)/i.exec(buf.text);
        if (modelMatch && isActive) {
          this.post({ type: 'statusBar', model: modelMatch[1] });
        }
        // Persist the turn into that session's history
        this.saveTurnToSession(localId);
        this.broadcastSessions();
        if (isActive) {
          this.post({ type: 'done' });
        } else {
          this.post({ type: 'status', status: `◆ background session "${this.store.findById(localId)?.title ?? '?'}" finished` });
        }
      }
      if (event.error) {
        this.busySessions.delete(localId);
        buf.text = '';
        buf.tools = [];
        if (isActive) this.post({ type: 'error', text: event.error });
        else this.log(`[session] background error in ${localId}: ${event.error}`);
      }
      // Status bar live data (foreground only)
      if (isActive && (event.model || event.sessionTitle || event.contextUsed !== undefined)) {
        if (event.sessionTitle) {
          const cur = this.store.findById(localId);
          if (cur && event.sessionTitle !== cur.title) this.store.rename(localId, event.sessionTitle);
        }
        this.post({
          type: 'statusBar',
          model: event.model,
          contextUsed: event.contextUsed,
          contextSize: event.contextSize,
          cachedTokens: event.cachedTokens,
        });
      }
    });
  }

  post(msg: ToWebview): void {
    this.view?.webview.postMessage(msg);
  }

  private saveTurnToSession(localId: string): void {
    const buf = this.turnBuf.get(localId);
    if (!buf) return;
    this.store.addTurnMessagesTo(localId, buf.tools, buf.text);
    this.turnBuf.delete(localId);
  }

  private resolveWorkingDirectory(): string {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (workspaceFolder) return workspaceFolder;

    const activeEditorPath = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (activeEditorPath) {
      return path.dirname(activeEditorPath);
    }

    return process.cwd();
  }

  private async handleFromWebview(msg: FromWebview): Promise<void> {
    if (msg.type === 'send' && msg.text) {
      this.log(`[ui] send (${msg.text.length} chars)`);
      // Store user message in history (skip slash commands)
      if (!msg.text.startsWith('/')) {
        const newTitle = this.store.autoTitle(msg.text);
        if (newTitle) {
          this.post({ type: 'statusBar', sessionTitle: newTitle });
          this.broadcastSessions(this.store);
        }
        this.store.addUserMessage(msg.text);
      } else {
        // Slash command — detect /title X and sync extension's local title
        // The adapter processes the command and updates its own state; we mirror it locally.
        const titleMatch = /^\/title\s+(.+?)\s*$/i.exec(msg.text);
        if (titleMatch) {
          const newTitle = titleMatch[1].trim();
          const activeId = this.store.activeId;
          if (activeId && newTitle) {
            this.store.rename(activeId, newTitle);
            this.post({ type: 'statusBar', sessionTitle: newTitle.slice(0, 60) });
            this.broadcastSessions(this.store);
            this.log(`[ui] /title synced locally: ${newTitle}`);
          }
        }
      }

      // Build context annotation — 1 item per line
      const lines: string[] = [];
      for (const f of this.attachedFiles) {
        lines.push(`<span class="ctx-line"><span class="ctx-icon">⊕</span>${f.name}</span>`);
      }
      for (const s of this.selectedSkills) {
        lines.push(`<span class="ctx-line"><span class="ctx-icon">✦</span>${s}</span>`);
      }
      if (lines.length > 0) {
        this.post({ type: 'statusBar', contextAnnotation: lines.join('') });
      }

      const activeId = this.store.activeId;
      if (this.busySessions.has(activeId)) {
        this.log('[ui] queue + interrupt');
        this.messageQueue.push({ localId: activeId, text: msg.text });
        this.post({ type: 'busy', active: true, queued: this.messageQueue.length });
        // Interrupt: cancel the FOREGROUND prompt so the queue drains
        // immediately (matches Hermes TUI busy_input_mode: interrupt).
        // Background sessions are untouched.
        await this.session.cancel(this.acpToLocal.get(activeId));
      } else {
        void this.runPrompt(activeId, msg.text);
      }

    } else if (msg.type === 'cancel') {
      this.log(`[ui] cancel (${this.messageQueue.length} queued kept)`);
      // Don't clear the queue — queued messages should be sent after cancel
      const buf = this.turnBuf.get(this.store.activeId);
      if (buf) { buf.text = ''; buf.tools = []; }
      this.busySessions.delete(this.store.activeId);
      await this.session.cancel(this.acpToLocal.get(this.store.activeId));

    } else if (msg.type === 'switchModel' && msg.model) {
      this.log(`[ui] switch model ${msg.model}`);
      // Menu commands are `provider:model` composites (e.g. `openrouter:openai/gpt-5.6-sol`).
      // Hermes's /model parser deliberately does NOT convert vendor:model → vendor/model when
      // the input contains a slash (colons there can be variant tags like :free), so a composite
      // id is looked up literally and fails. Translate to Hermes's supported --provider flag.
      const sep = msg.model.indexOf(':');
      const command = sep > 0
        ? `/model ${msg.model.slice(sep + 1)} --provider ${msg.model.slice(0, sep)}`
        : `/model ${msg.model}`;
      const activeId = this.store.activeId;
      this.messageQueue = [];
      if (this.busySessions.has(activeId)) {
        await this.session.cancel(this.acpToLocal.get(activeId));
      }
      this.busySessions.delete(activeId);
      void this.runPrompt(activeId, command);

    } else if (msg.type === 'newSession') {
      this.log('[ui] new session');
      this.messageQueue = [];
      // Pointer reset only — the previous ACP session keeps living server-side,
      // so any in-flight background turn keeps running.
      this.session.reset();
      this.store.createSession('new session');
      this.post({ type: 'clear' });
      this.broadcastSessions(this.store);

    } else if (msg.type === 'switchSession' && msg.sessionId) {
      this.log(`[ui] switch session ${msg.sessionId}`);
      const target = this.store.switchTo(msg.sessionId);
      if (!target) {
        this.log('[ui] switch ignored — session not found or already active');
        return;
      }

      this.messageQueue = [];
      // Switch WITHOUT tearing anything down: the previously-foreground
      // session keeps streaming in the background; we only re-point where
      // the next prompt goes. The target is loaded lazily (session/load)
      // on its next prompt if it isn't already live in the Hermes process.
      const candidate = this.acpCandidateFor(target.id);
      if (candidate && this.session.isKnownLive(candidate)) {
        this.session.activateLive(candidate);
      } else if (candidate) {
        this.session.reset();
        this.session.setStoredSessionId(candidate);
      } else {
        this.session.reset();
      }

      this.post({ type: 'clear' });
      this.post({ type: 'statusBar', sessionTitle: target.title });
      this.broadcastSessions(this.store);
      // Restore the foreground busy state for the target session
      this.post({ type: 'busy', active: this.busySessions.has(target.id), queued: 0 });

      if (target.messages.length > 0) {
        this.post({ type: 'loadHistory', history: target.messages, activeSessionId: target.id });
      }

    } else if (msg.type === 'attachFile') {
      // Open file picker and send selected file info back to webview
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: true,
        openLabel: 'Attach',
        filters: { 'All Files': ['*'] },
      });
      if (uris) {
        for (const uri of uris) this.setAttachedFile(uri.fsPath);
      }

    } else if (msg.type === 'pasteImage' && msg.data && msg.ext) {
      // Save pasted image to the extension's media cache so the webview never exposes arbitrary local paths.
      const tmpPath = path.join(this.mediaRoot, `hermes-paste-${Date.now()}.${msg.ext}`);
      try {
        fs.writeFileSync(tmpPath, Buffer.from(msg.data, 'base64'));
        this.log('[ui] pasted image cached');
        this.setAttachedFile(tmpPath);
      } catch (err) {
        this.log(`[ui] failed to save pasted image: ${err}`);
      }

    } else if (msg.type === 'dropFiles' && msg.uris?.length) {
      // Handle files dropped from VS Code explorer — attach ALL dropped files
      for (const uri of msg.uris) {
        try {
          const fsPath = vscode.Uri.parse(uri).fsPath;
          this.log(`[ui] dropped file ${path.basename(fsPath)}`);
          this.setAttachedFile(fsPath);
        } catch (err) {
          this.log(`[ui] failed to parse dropped URI: ${err}`);
        }
      }

    } else if (msg.type === 'clearAttachments') {
      this.attachedFiles = [];

    } else if (msg.type === 'micToggle') {
      // Voice input — record in the extension host (webview mic is blocked by
      // the sandboxed iframe permissions policy, vscode#113916).
      // The HOST owns the recording state; the webview button is a dumb
      // toggle. All UI state changes flow back from here, so the button can
      // never drift out of phase with the actual recorder.
      if (this.recording) {
        this.recording = false;
        this.post({ type: 'transcribing' });
        let wavPath = '';
        try {
          wavPath = await this.mic.stop();
          await this.finishRecording(wavPath);
        } catch (err) {
          this.log(`[stt] transcription failed: ${err}`);
          this.post({ type: 'transcriptionError', text: String(err) });
        }
        return;
      }

      this.recording = true;
      this.recordingSessionId = this.store.activeId;
      try {
        let lastLevelPost = 0;
        await this.mic.start(
          (level) => {
            const now = Date.now();
            if (now - lastLevelPost < 100) return; // throttle to ~10 fps
            lastLevelPost = now;
            this.post({ type: 'micLevel', level });
          },
          (wav) => { this.recording = false; void this.finishRecording(wav); }); // 60s auto-stop
        this.post({ type: 'recording' });
      } catch (err) {
        this.recording = false;
        this.log(`[mic] start failed: ${err}`);
        this.post({ type: 'transcriptionError', text: String(err) });
      }

    } else if (msg.type === 'renameSession' && msg.sessionId) {
      const s = this.store.allSessions().find(s => s.id === msg.sessionId);
      if (!s) return;
      const newName = await vscode.window.showInputBox({
        prompt: 'Rename session',
        value: s.title,
        placeHolder: 'Session name',
      });
      if (newName !== undefined && newName.trim()) {
        this.store.rename(msg.sessionId, newName.trim());
        this.broadcastSessions(this.store);
        void this.runPrompt(msg.sessionId, `/title ${newName.trim().slice(0, 60)}`);
        if (msg.sessionId === this.store.activeId) {
          this.post({ type: 'statusBar', sessionTitle: newName.trim().slice(0, 60) });
        }
      }

    } else if (msg.type === 'deleteSession' && msg.sessionId) {
      if (this.busySessions.has(msg.sessionId)) {
        this.log('[ui] refusing delete — session is running');
        return;
      }
      if (this.store.deleteSession(msg.sessionId)) {
        this.busySessions.delete(msg.sessionId);
        this.broadcastSessions(this.store);
      }

    } else if (msg.type === 'toggleSkill' && msg.text) {
      const idx = this.selectedSkills.indexOf(msg.text);
      if (idx >= 0) {
        this.selectedSkills.splice(idx, 1);
      } else {
        this.selectedSkills.push(msg.text);
      }
      this.log(`[ui] skills: [${this.selectedSkills.join(', ')}]`);
      this.post({ type: 'statusBar', selectedSkills: this.selectedSkills });
    }
  }

  private setAttachedFile(fsPath: string): void {
    const name = path.basename(fsPath);
    // Don't add duplicates
    if (!this.attachedFiles.find(f => f.path === fsPath)) {
      this.attachedFiles.push({ name, path: fsPath });
    }
    this.post({ type: 'statusBar', attachedFiles: this.attachedFiles.map(f => ({ name: f.name, path: f.path })) });
  }

  /**
   * The ACP session id a local session may resume, if any. Legacy sessions
   * share a stamped id — if another session owns it, this session gets a
   * FRESH ACP session instead of hijacking someone else's stream.
   */
  private acpCandidateFor(localId: string): string | undefined {
    const s = this.store.findById(localId);
    if (!s?.acpSessionId) return undefined;
    const owner = this.store.findByAcpId(s.acpSessionId);
    return owner && owner.id !== localId ? undefined : s.acpSessionId;
  }

  /** Transcribe a finished recording and deliver it to the session where the
   *  recording started — even if the user switched sessions in the meantime. */
  private async finishRecording(wavPath: string): Promise<void> {
    const targetId = this.recordingSessionId ?? this.store.activeId;
    this.recordingSessionId = null;
    try {
      this.log(`[stt] transcribing recording (${wavPath}) → session ${targetId}`);
      const result = await transcribeRecording(wavPath, this.log);
      // Routing is decided AFTER the transcription completes — the user may
      // have switched sessions during the await. Evaluating it earlier used
      // the pre-switch state and delivered transcripts to the wrong session.
      const isTarget = targetId === this.store.activeId;
      if (result.text && !isTarget) {
        // User switched away mid-transcription: send it straight to the
        // original session instead of whatever is open now.
        const title = this.store.findById(targetId)?.title ?? '?';
        this.log(`[stt] transcript routed to original session "${title}"`);
        this.post({ type: 'status', status: `🎙 transcript delivered to session "${title}"` });
        this.store.addUserMessageTo(targetId, result.text);
        void this.runPrompt(targetId, result.text);
        return;
      }
      this.post({ type: 'transcription', text: result.text, provider: result.provider });
    } catch (err) {
      this.log(`[stt] transcription failed: ${err}`);
      this.post({ type: 'transcriptionError', text: String(err) });
    } finally {
      for (const f of [wavPath, wavPath.replace(/\.wav$/, '-norm.wav')]) {
        try { fs.unlinkSync(f); } catch { /* best effort */ }
      }
    }
  }

  private async runPrompt(localId: string, text: string): Promise<void> {
    const isActive = localId === this.store.activeId;
    this.log(`[ui] run prompt ${localId} (${text.length} chars)`);
    this.busySessions.add(localId);
    // Broadcast immediately so the picker's ● badge appears while running,
    // not only when the turn completes.
    this.broadcastSessions();
    if (isActive) this.post({ type: 'busy', active: true, queued: this.messageQueue.length });
    const cwd = this.resolveWorkingDirectory();

    // Prepend IDE context + attached file for regular messages (not slash commands)
    let prompt = text;
    if (!text.startsWith('/')) {
      const ctx = this.collectIdeContext();
      if (ctx) {
        prompt = ctx + prompt;
        this.log(`[ui] attached IDE context (${ctx.length} chars)`);
      }

      // Inject selected skills as advice
      if (this.selectedSkills.length > 0) {
        prompt = `I advise you to use the following skills: ${this.selectedSkills.join(', ')}\n\n${prompt}`;
        this.log(`[ui] advised skills: ${this.selectedSkills.join(', ')}`);
        this.selectedSkills = [];
        this.post({ type: 'statusBar', selectedSkills: [] });
      }

      // Attach file paths as references (agent reads on demand via file tools)
      if (this.attachedFiles.length > 0) {
        const refs = this.attachedFiles.map(f => `[Referenced file: ${f.path}]`).join('\n');
        prompt = refs + '\n\n' + prompt;
        this.log(`[ui] attached ${this.attachedFiles.length} file ref(s)`);
        this.attachedFiles = [];
        this.post({ type: 'statusBar', attachedFiles: [] });
      }
    }

    try {
      // Bind the local session to its ACP session (creating or resuming as
      // needed) — explicitly, not via the active pointer, so background
      // prompts never steal the foreground slot.
      const acpId = await this.session.ensureSessionFor(this.acpCandidateFor(localId), cwd);
      this.acpToLocal.set(acpId, localId);
      this.store.setAcpSessionIdFor(localId, acpId);
      await this.session.sendPromptTo(acpId, prompt);
    } catch (err) {
      const msg = String(err);
      this.busySessions.delete(localId);
      if (msg.includes('Cancelled')) {
        if (isActive) this.post({ type: 'done' });
      } else {
        this.log(`[ui] prompt error ${msg}`);
        if (isActive) this.post({ type: 'error', text: msg });
      }
    } finally {
      this.busySessions.delete(localId);
      this.log('[ui] prompt finished');
      if (this.messageQueue.length > 0) {
        const next = this.messageQueue.shift()!;
        if (next.localId === this.store.activeId) {
          this.post({ type: 'busy', active: true, queued: this.messageQueue.length });
        }
        void this.runPrompt(next.localId, next.text);
      } else if (isActive) {
        this.post({ type: 'busy', active: false, queued: 0 });
      }
    }
  }

  /** Collect current IDE context to prepend to user prompts. */
  private collectIdeContext(): string {
    const parts: string[] = [];

    // Active editor file + selection
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const filePath = vscode.workspace.asRelativePath(editor.document.uri);
      parts.push(`[Active file: ${filePath}]`);

      const selection = editor.selection;
      if (!selection.isEmpty) {
        const selectedText = editor.document.getText(selection);
        if (selectedText.length <= 2000) {
          const startLine = selection.start.line + 1;
          const endLine = selection.end.line + 1;
          parts.push(`[Selection lines ${startLine}-${endLine}]\n\`\`\`\n${selectedText}\n\`\`\``);
        } else {
          parts.push(`[Selection: ${selectedText.length} chars, lines ${selection.start.line + 1}-${selection.end.line + 1}]`);
        }
      }
    }

    // Open editor tabs (just filenames, not content)
    const openTabs = vscode.window.tabGroups.all
      .flatMap(g => g.tabs)
      .map(t => {
        if (t.input && typeof t.input === 'object' && 'uri' in (t.input as Record<string, unknown>)) {
          return vscode.workspace.asRelativePath((t.input as { uri: vscode.Uri }).uri);
        }
        return null;
      })
      .filter((p): p is string => p !== null);

    if (openTabs.length > 0) {
      parts.push(`[Open tabs: ${openTabs.join(', ')}]`);
    }

    return parts.length > 0 ? parts.join('\n') + '\n\n' : '';
  }

  /** Open a file in VS Code editor when Hermes edits/reads it. */
  private openFileInEditor(filePath: string, isEdit: boolean): void {
    try {
      const uri = vscode.Uri.file(filePath);
      vscode.workspace.openTextDocument(uri).then(doc => {
        vscode.window.showTextDocument(doc, {
          preserveFocus: true,  // keep focus on the chat panel
          preview: !isEdit,     // edits open as persistent tabs, reads as preview
          viewColumn: vscode.ViewColumn.One,
        });
        this.log(`[ui] opened ${isEdit ? 'edited' : 'read'} file ${path.basename(filePath)}`);
      }, err => {
        this.log(`[ui] failed to open file: ${err}`);
      });
    } catch (err) {
      this.log(`[ui] openFileInEditor error: ${err}`);
    }
  }

  /** Convert MEDIA:/absolute/path references to webview-safe <img> tags. */
  private convertMediaPaths(text: string, webview: vscode.Webview): string {
    return text.replace(/MEDIA:(\/[^\s\n]+)/g, (_match, filePath: string) => {
      if (!this.isAllowedMediaPath(filePath)) {
        return `[blocked image: ${path.basename(filePath)}]`;
      }
      const uri = webview.asWebviewUri(vscode.Uri.file(filePath));
      return `![image](${uri})`;
    });
  }

  private isAllowedMediaPath(filePath: string): boolean {
    const normalizedFile = path.resolve(filePath);
    const normalizedRoot = path.resolve(this.mediaRoot) + path.sep;
    const allowedExt = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
    return normalizedFile.startsWith(normalizedRoot) && allowedExt.has(path.extname(normalizedFile).toLowerCase());
  }


  private broadcastSessions(_store: SessionStore = this.store): void {
    this.post({
      type: 'sessionList',
      sessions: _store.allSessionsReversed(),
      activeSessionId: _store.activeId,
      sessionTitle: _store.active()?.title,
      busy: [...this.busySessions],
    });
  }


  private buildHtml(webview: vscode.Webview): string {
    return buildChatHtml({
      extensionUri: this.extensionUri,
      webview,
      initialModel: this.initialModel,
      modelGroups: this.modelGroups,
    });
  }
}
