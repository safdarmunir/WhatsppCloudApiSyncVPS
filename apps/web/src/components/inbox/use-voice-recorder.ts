'use client';

import * as React from 'react';
import Recorder from 'opus-recorder';

export type VoiceRecorderStatus = 'idle' | 'requesting' | 'recording' | 'finalizing' | 'unsupported';

export interface UseVoiceRecorderOptions {
  /** Called once per finished recording with the encoded Ogg/Opus file — already Meta-compatible, sent through the existing Step 5 audio path unchanged. */
  onRecorded: (file: File) => void;
  /** Called with a user-facing message when permission is denied, no mic is found, or recording otherwise can't start. */
  onError: (message: string) => void;
}

export interface UseVoiceRecorderResult {
  status: VoiceRecorderStatus;
  elapsedSeconds: number;
  start: () => void;
  stop: () => void;
  cancel: () => void;
}

/** Vendored into apps/web/public — see that directory's README.md. Worker files must be served same-origin. */
const ENCODER_PATH = '/opus-recorder/encoderWorker.min.js';
/** Safety cap so a forgotten open recording can't grow indefinitely — well under the existing 16MB server-side limit at any reasonable Opus bitrate. Not a Meta-imposed limit, just a client-side guard. */
const MAX_RECORDING_SECONDS = 5 * 60;

/**
 * Records microphone audio directly to Ogg/Opus (mono) using opus-recorder's
 * WASM encoder — bypassing the browser's native MediaRecorder, whose output
 * format differs by browser and, on Chrome/Edge, is WebM (not Meta-
 * compatible). The produced File is already audio/ogg and satisfies the
 * existing server-side ALLOWED_OUTGOING_AUDIO_MIME_TYPES/size validation
 * unchanged — this hook never talks to the backend itself.
 */
export function useVoiceRecorder({ onRecorded, onError }: UseVoiceRecorderOptions): UseVoiceRecorderResult {
  const [status, setStatus] = React.useState<VoiceRecorderStatus>('idle');
  const [elapsedSeconds, setElapsedSeconds] = React.useState(0);
  const recorderRef = React.useRef<Recorder | null>(null);
  const timerRef = React.useRef<ReturnType<typeof setInterval> | null>(null);

  // Checked client-side only — Recorder.isRecordingSupported() touches
  // navigator/AudioContext, which don't exist during SSR.
  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!Recorder.isRecordingSupported()) setStatus('unsupported');
  }, []);

  const clearTimer = React.useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const closeRecorder = React.useCallback(() => {
    clearTimer();
    if (recorderRef.current) {
      recorderRef.current.close();
      recorderRef.current = null;
    }
  }, [clearTimer]);

  // Release the mic/worker no matter what state we're in when the composer unmounts.
  React.useEffect(() => closeRecorder, [closeRecorder]);

  const start = React.useCallback(() => {
    if (status === 'unsupported' || status === 'recording' || status === 'requesting') return;
    setStatus('requesting');
    setElapsedSeconds(0);

    const recorder = new Recorder({ encoderPath: ENCODER_PATH, numberOfChannels: 1 });
    recorder.ondataavailable = (arrayBuffer: ArrayBuffer) => {
      const file = new File([arrayBuffer], `voice-note-${Date.now()}.ogg`, { type: 'audio/ogg' });
      onRecorded(file);
      closeRecorder();
      setStatus('idle');
    };
    recorderRef.current = recorder;

    // start() must be called from a user-initiated event (the mic button
    // click) — this is what triggers the browser's permission prompt.
    recorder
      .start()
      .then(() => {
        setStatus('recording');
        timerRef.current = setInterval(() => setElapsedSeconds((prev) => prev + 1), 1000);
      })
      .catch((error: unknown) => {
        recorderRef.current = null;
        setStatus('idle');
        const name = error instanceof Error ? error.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
          onError('Microphone access was denied. Allow microphone access in your browser to record a voice note.');
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          onError('No microphone was found on this device.');
        } else {
          onError('Could not start recording. You can still attach an audio file instead.');
        }
      });
  }, [status, onRecorded, onError, closeRecorder]);

  const stop = React.useCallback(() => {
    if (!recorderRef.current || status !== 'recording') return;
    clearTimer();
    setStatus('finalizing');
    recorderRef.current.stop();
  }, [status, clearTimer]);

  const cancel = React.useCallback(() => {
    // close() (unlike stop()) never triggers ondataavailable, so this
    // discards the in-progress recording without producing a file.
    closeRecorder();
    setStatus('idle');
    setElapsedSeconds(0);
  }, [closeRecorder]);

  React.useEffect(() => {
    if (status === 'recording' && elapsedSeconds >= MAX_RECORDING_SECONDS) {
      stop();
    }
  }, [status, elapsedSeconds, stop]);

  return { status, elapsedSeconds, start, stop, cancel };
}
