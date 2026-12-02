/**
 * Webview shared state — replaces scattered mutable globals.
 * All modules import and mutate this single object.
 */

import type { ModelMenuGroup } from '../modelCatalog';

export interface WebviewState {
  currentModel: string;
  currentActiveSessionId: string;
  isBusy: boolean;
  knownContextSize: number;

  // Streaming state
  currentAgentEl: HTMLElement | null;
  currentAgentText: string;
  thinkingStatusEl: HTMLElement | null;
  pendingText: string;
  flushScheduled: boolean;
  markdownDebounceTimer: ReturnType<typeof setTimeout> | null;

  /** True when the next agent 'done' is the response to a slash command —
   *  the response bubble should be styled as a system message, not an agent turn. */
  pendingSlashResponse: boolean;

  // Queue
  pendingQueuedTexts: string[];
  prevQueueCount: number;

  // Voice input
  micRecording: boolean;
  micTranscribing: boolean;

  // Skills
  selectedSkillNames: Set<string>;
  skillGroupsData: { category: string; skills: { name: string; description: string }[] }[];

  // Model catalog (searchable dropdown)
  modelGroupsData: ModelMenuGroup[];

  // Sessions with an in-flight prompt (for the ● badge in the picker)
  busySessionIds: Set<string>;
}

export function createInitialState(): WebviewState {
  return {
    currentModel: '',
    currentActiveSessionId: '',
    isBusy: false,
    knownContextSize: 0,
    currentAgentEl: null,
    currentAgentText: '',
    thinkingStatusEl: null,
    pendingText: '',
    flushScheduled: false,
    markdownDebounceTimer: null,
    pendingSlashResponse: false,
    pendingQueuedTexts: [],
    prevQueueCount: 0,
    micRecording: false,
    micTranscribing: false,
    selectedSkillNames: new Set(),
    skillGroupsData: [],
    modelGroupsData: [],
    busySessionIds: new Set<string>(),
  };
}
