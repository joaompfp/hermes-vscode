/**
 * Host-side microphone recording with live level feedback.
 *
 * VS Code webviews are sandboxed iframes WITHOUT `allow="microphone"` in their
 * permissions policy, so `navigator.mediaDevices.getUserMedia` inside the webview
 * always fails with `NotAllowedError: Permission denied` (microsoft/vscode#113916).
 * The webview mic button therefore only signals start/stop; the actual capture
 * happens here in the extension host.
 *
 * Capture strategy: `arecord` streams raw 16 kHz mono s16le PCM to stdout; the
 * extension host measures the peak level of each chunk (posted to the webview as
 * a live meter) and accumulates the PCM into a file. On stop, ffmpeg wraps the
 * raw PCM into a proper WAV for the transcription pipeline.
 */

import { spawn, execFile, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export type LevelCallback = (level: number) => void; // 0..1
export type AutoStopCallback = (wavPath: string) => void;

export interface MicRecorder {
  start(onLevel?: LevelCallback, onAutoStop?: AutoStopCallback): Promise<void>;
  stop(): Promise<string>; // resolves with the wav file path
}

const MAX_RECORDING_MS = 60_000;

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findRecorderBinary(): string | null {
  for (const bin of ['/usr/bin/arecord', '/bin/arecord', '/usr/bin/pw-record', '/bin/pw-record']) {
    if (isExecutable(bin)) return bin;
  }
  return null;
}

export function createMicRecorder(mediaRoot: string, log: (line: string) => void): MicRecorder {
  let proc: ChildProcess | null = null;
  let rawPath: string | null = null;
  let wavPath: string | null = null;
  let rawBytes = 0;
  let writer: fs.WriteStream | null = null;
  let startPromise: Promise<void> | null = null;
  let autoStopTimer: NodeJS.Timeout | null = null;

  const binary = findRecorderBinary();

  async function start(onLevel?: LevelCallback, onAutoStop?: AutoStopCallback): Promise<void> {
    if (proc || startPromise) throw new Error('already recording');
    if (!binary) throw new Error('no recorder binary found (arecord/pw-record)');
    // Track the startup so a stop() arriving mid-spawn waits for it instead of
    // being dropped (the "ignored micStop — not recording" race).
    startPromise = doStart(onLevel);
    try {
      await startPromise;
    } finally {
      startPromise = null;
    }
    // Never leave a recording hanging: if the user forgets to stop, close it
    // out and hand the wav to the caller so transcription still runs.
    autoStopTimer = setTimeout(() => {
      autoStopTimer = null;
      if (!proc) return;
      log('[mic] auto-stopping after 60s');
      void stop().then(
        (wav) => { onAutoStop?.(wav); },
        (err) => { log(`[mic] auto-stop failed: ${err}`); });
    }, MAX_RECORDING_MS);
  }

  async function doStart(onLevel?: LevelCallback): Promise<void> {
    if (!binary) throw new Error('no recorder binary found (arecord/pw-record)');
    const bin = binary;

    rawPath = path.join(mediaRoot, `hermes-mic-${Date.now()}.raw`);
    wavPath = rawPath.replace(/\.raw$/, '.wav');
    rawBytes = 0;
    writer = fs.createWriteStream(rawPath);

    // arecord streams raw PCM to stdout so we can measure levels live.
    proc = spawn(bin, ['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'raw', '-']);
    proc.stdout!.on('data', (chunk: Buffer) => {
      rawBytes += chunk.length;
      writer!.write(chunk);
      if (onLevel && chunk.length >= 2) {
        const samples = new Int16Array(
          chunk.buffer, chunk.byteOffset, Math.floor(chunk.length / 2));
        let peak = 0;
        for (let i = 0; i < samples.length; i++) {
          const v = Math.abs(samples[i]);
          if (v > peak) peak = v;
        }
        onLevel(peak / 32767);
      }
    });
    proc.on('error', (err) => {
      log(`[mic] recorder failed: ${err}`);
      proc = null;
    });

    // Wait for a successful spawn (or immediate failure).
    await new Promise<void>((resolve, reject) => {
      const ok = setTimeout(() => {
        if (proc) { resolve(); } else { reject(new Error('recorder exited immediately')); }
      }, 300);
      proc!.on('error', (err) => { clearTimeout(ok); reject(err); });
    });
    log(`[mic] recording via ${binary} → ${rawPath}`);
  }

  async function stop(): Promise<string> {
    // If a start is still spawning, wait for it to finish before stopping.
    if (startPromise) {
      try { await startPromise; } catch { /* start failed — nothing to stop */ }
    }
    if (!proc || !rawPath || !wavPath) throw new Error('not recording');
    if (autoStopTimer) { clearTimeout(autoStopTimer); autoStopTimer = null; }
    const p = proc;
    const raw = rawPath;
    const wav = wavPath;
    proc = null;
    rawPath = null;
    wavPath = null;

    p.kill('SIGINT');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { p.kill('SIGKILL'); resolve(); }, 2000);
      p.on('close', () => { clearTimeout(timer); resolve(); });
    });

    // Flush the accumulated PCM to disk.
    await new Promise<void>((resolve) => writer!.end(resolve));

    if (rawBytes < 32_000) { // < ~1 s of 16 kHz s16le mono
      try { fs.unlinkSync(raw); } catch { /* best effort */ }
      throw new Error('no audio captured — is the mic muted?');
    }

    // Wrap raw PCM into a WAV via ffmpeg.
    await new Promise<void>((resolve, reject) => {
      execFile('ffmpeg', ['-y', '-loglevel', 'error', '-f', 's16le', '-ar', '16000',
        '-ac', '1', '-i', raw, wav], { timeout: 30_000 }, (err) => {
        if (err) { reject(new Error(`failed to wrap recording: ${err.message}`)); return; }
        resolve();
      });
    });
    try { fs.unlinkSync(raw); } catch { /* best effort */ }
    return wav;
  }

  return { start, stop };
}
