/**
 * STT bridge — sends a recorded audio file to Whisper and returns the transcript.
 *
 * Primary path: Hermes's own transcription stack (tools/transcription_tools.py)
 * executed inside the Hermes venv. This reuses the exact provider/model/language
 * configuration from ~/.hermes/config.yaml (stt.provider: local → faster-whisper),
 * so the mic button transcribes identically to Hermes voice mode.
 *
 * Fallback path: OpenRouter /audio/transcriptions (openai/whisper-1) using
 * OPENROUTER_API_KEY from ~/.hermes/.env — the same endpoint the Voicer app uses.
 */

import * as vscode from 'vscode';
import { spawn, execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface TranscribeResult {
  text: string;
  provider: string;
}

const TRANSCRIBE_TIMEOUT_MS = 120_000;

/** Inline script: run one file through Hermes's transcription pipeline. */
const PY_SCRIPT = `
import json, sys
from tools.transcription_tools import transcribe_audio
print(json.dumps(transcribe_audio(sys.argv[1]), default=str))
`;

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

interface HermesLayout {
  python: string;
  repoRoot: string;
}

/** Locate the Hermes checkout + a venv python that can run transcription_tools. */
function hermesLayout(): HermesLayout | null {
  const cfg = vscode.workspace.getConfiguration('hermes');
  const repoRoot = expandHome(cfg.get<string>('stt.repoPath', '').trim()) ||
    path.join(os.homedir(), '.hermes', 'hermes-agent');
  const candidates = [
    expandHome(cfg.get<string>('stt.pythonPath', '').trim()),
    path.join(repoRoot, '.venv', 'bin', 'python'),
    path.join(repoRoot, 'venv', 'bin', 'python'),
  ].filter((p) => p.length > 0);

  for (const python of candidates) {
    if (fs.existsSync(python)) return { python, repoRoot };
  }
  return null;
}

/** Run Hermes's transcribe_audio() in the venv — honors config.yaml stt settings. */
function transcribeLocal(audioPath: string, layout: HermesLayout): Promise<TranscribeResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(layout.python, ['-c', PY_SCRIPT, audioPath], {
      cwd: layout.repoRoot,
      env: { ...process.env, PYTHONPATH: layout.repoRoot },
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('local transcription timed out (120s)'));
    }, TRANSCRIBE_TIMEOUT_MS);

    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      // JSON arrives on the last non-empty stdout line; whisper progress goes to stderr.
      const lastLine = stdout.trim().split('\n').filter(Boolean).pop();
      if (!lastLine) {
        const tail = stderr.trim().split('\n').filter(Boolean).pop() ?? '';
        reject(new Error(tail || `transcriber exited with code ${code}`));
        return;
      }
      try {
        const parsed = JSON.parse(lastLine) as {
          success?: boolean;
          transcript?: string;
          provider?: string;
          error?: string;
        };
        if (parsed.success && typeof parsed.transcript === 'string') {
          resolve({ text: parsed.transcript.trim(), provider: parsed.provider ?? 'local' });
        } else {
          reject(new Error(parsed.error ?? 'transcriber returned no text'));
        }
      } catch {
        reject(new Error(`unparseable transcriber output: ${lastLine.slice(0, 200)}`));
      }
    });
  });
}

/** Read OPENROUTER_API_KEY from ~/.hermes/.env (uncommented lines only). */
function readOpenRouterKey(): string | null {
  try {
    const content = fs.readFileSync(path.join(os.homedir(), '.hermes', '.env'), 'utf8');
    const match = /^OPENROUTER_API_KEY\s*=\s*(.+?)\s*$/m.exec(content);
    if (!match) return null;
    return match[1].replace(/^["']|["']$/g, '') || null;
  } catch {
    return null;
  }
}

/** OpenRouter whisper fallback (same endpoint Voicer uses). */
async function transcribeOpenRouter(audioPath: string): Promise<TranscribeResult> {
  const key = readOpenRouterKey();
  if (!key) throw new Error('no OPENROUTER_API_KEY found in ~/.hermes/.env');

  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(audioPath)], { type: 'audio/webm' }), path.basename(audioPath));
  fd.append('model', 'openai/whisper-1');

  const resp = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'X-Title': 'hermes-vscode',
    },
    body: fd,
    signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
  });
  if (!resp.ok) {
    let msg = `HTTP ${resp.status}`;
    try {
      const body = (await resp.json()) as { error?: { message?: string } };
      if (body.error?.message) msg += `: ${body.error.message}`;
    } catch { /* keep status line */ }
    throw new Error(msg);
  }
  const data = (await resp.json()) as { text?: string };
  return { text: (data.text ?? '').trim(), provider: 'openrouter/whisper-1' };
}

/**
 * Measure the peak level of a wav file via ffmpeg volumedetect.
 * Returns max_volume in dB (e.g. -12.3). Rejects on ffmpeg failure.
 */
function measureLevels(audioPath: string): Promise<{ maxDb: number; meanDb: number }> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-i', audioPath, '-af', 'volumedetect', '-f', 'null', '-'],
      { timeout: 15_000 }, (err, _stdout, stderr) => {
        if (err && !stderr) { reject(err); return; }
        const mx = /max_volume:\s*(-?[\d.]+)\s*dB/.exec(stderr);
        const mn = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(stderr);
        if (!mx || !mn) { reject(new Error('could not measure recording level')); return; }
        resolve({ maxDb: parseFloat(mx[1]), meanDb: parseFloat(mn[1]) });
      });
  });
}

/**
 * Normalize a recording with ffmpeg dynaudnorm so quiet mics (e.g. USB mics
 * with low hardware gain) still produce speech loud enough for whisper's
 * VAD to detect. Falls back to the original file on any failure.
 */
function normalizeAudio(audioPath: string, log: (line: string) => void): Promise<string> {
  const outPath = audioPath.replace(/\.wav$/, '-norm.wav');
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-y', '-loglevel', 'error', '-i', audioPath,
      '-af', 'dynaudnorm=f=200:g=15', '-ar', '16000', outPath],
      { timeout: 30_000 }, (err) => {
        if (err || !fs.existsSync(outPath)) {
          log('[stt] normalization skipped (ffmpeg failed)');
          resolve(audioPath);
          return;
        }
        resolve(outPath);
      });
  });
}

/**
 * Transcribe a recorded audio file.
 * provider setting: 'auto' (local → openrouter fallback), 'local', 'openrouter'.
 * Silent recordings are rejected up front — a hardware-muted mic previously
 * produced a 0-char transcript with no user feedback.
 */
export async function transcribeRecording(
  audioPath: string,
  log: (line: string) => void,
): Promise<TranscribeResult> {
  const provider = vscode.workspace.getConfiguration('hermes').get<string>('stt.provider', 'auto');
  const failures: string[] = [];

  // Gate + normalization use RMS (mean_volume), not the absolute peak — a
  // single click/pop at -1 dB otherwise defeats the quiet-input trigger
  // while the actual voice sits 25 dB lower.
  let maxDb = -999;
  let meanDb = -999;
  try {
    const lv = await measureLevels(audioPath);
    maxDb = lv.maxDb;
    meanDb = lv.meanDb;
  } catch (err) {
    log(`[stt] level check failed: ${err}`); // proceed — don't block on a measurement failure
  }
  log(`[stt] recording levels: peak ${maxDb.toFixed(1)} dB, mean ${meanDb.toFixed(1)} dB`);
  if (maxDb < -50 || meanDb < -75) {
    throw new Error(`the recording is silent (peak ${maxDb.toFixed(0)} dB) — check the mic mute button / input device`);
  }

  // Boost quiet recordings before handing them to whisper.
  let usePath = audioPath;
  if (meanDb < -20) {
    usePath = await normalizeAudio(audioPath, log);
    log(`[stt] normalized quiet recording (mean ${meanDb.toFixed(1)} dB)`);
  }

  if (provider === 'local' || provider === 'auto') {
    const layout = hermesLayout();
    if (layout) {
      try {
        const result = await transcribeLocal(usePath, layout);
        log(`[stt] local whisper ok (${result.text.length} chars, provider=${result.provider})`);
        return result;
      } catch (err) {
        failures.push(`local: ${String(err)}`);
        log(`[stt] local whisper failed: ${err}`);
      }
    } else {
      failures.push('local: Hermes venv python not found');
      log('[stt] no Hermes venv python found');
    }
    if (provider === 'local') throw new Error(failures.join(' | '));
  }

  if (provider === 'openrouter' || provider === 'auto') {
    try {
      const result = await transcribeOpenRouter(usePath);
      log('[stt] openrouter whisper ok');
      return result;
    } catch (err) {
      failures.push(`openrouter: ${String(err)}`);
      log(`[stt] openrouter failed: ${err}`);
    }
  }

  throw new Error(failures.join(' | ') || 'no STT provider available');
}
