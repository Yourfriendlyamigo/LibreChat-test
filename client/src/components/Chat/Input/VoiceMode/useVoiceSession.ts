import { useCallback, useEffect, useRef, useState } from 'react';
import { useRecoilState, useRecoilValue } from 'recoil';
import type { TAskFunction } from '~/common';
import { useVoicesQuery, useSpeechToTextMutation, useTextToSpeechMutation } from '~/data-provider';
import { useLatestMessage } from '~/hooks/Messages/useLatestMessage';
import { getLatestText } from '~/utils';
import store from '~/store';

export type VoiceState = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'speaking' | 'error';

const SPEECH_RMS_THRESHOLD = 0.035;
const END_OF_SPEECH_MS = 800;
const MIN_TTS_CHUNK_CHARS = 24;
const MIN_SPEECH_MS = 350;
const IDLE_RECORDER_RESET_MS = 15000;
const MAX_TTS_CHARS = 1500;
/** Whisper auto-detection misfires on short clips; default to English unless the user picks a language. */
const DEFAULT_STT_LANGUAGE = 'en';

function getMimeType(): string {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  const supported = candidates.find(
    (type) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type),
  );
  return supported ?? 'audio/webm';
}

function extensionFor(mimeType: string): string {
  if (mimeType.includes('mp4')) {
    return 'm4a';
  }
  if (mimeType.includes('ogg')) {
    return 'ogg';
  }
  return 'webm';
}

/** Strips code, artifacts, links and markdown so only natural speech is sent to TTS. */
export function toSpeakableText(text: string): string {
  return text
    .replace(/:::artifact[\s\S]*?:::/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s*[|>#*\-+]+\s?/gm, '')
    .replace(/[*_~#|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TTS_CHARS);
}

/** While streaming, drops an unfinished code fence or artifact so it is never read aloud. */
function cutIncompleteBlocks(text: string, isFinal: boolean): string {
  if (isFinal) {
    return text;
  }
  let result = text;
  const fences = result.match(/```/g)?.length ?? 0;
  if (fences % 2 === 1) {
    result = result.slice(0, result.lastIndexOf('```'));
  }
  const artifactStart = result.lastIndexOf(':::artifact');
  if (artifactStart !== -1 && result.indexOf(':::', artifactStart + 11) === -1) {
    result = result.slice(0, artifactStart);
  }
  return result;
}

/** Index just past the last complete sentence in a streaming chunk, or 0 if none yet. */
function lastSentenceBoundary(text: string): number {
  let boundary = 0;
  for (const match of text.matchAll(/[.!?…](?=\s)/g)) {
    boundary = (match.index ?? 0) + 1;
  }
  return boundary;
}

function rmsOf(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
  if (buffer.length !== analyser.fftSize) {
    return 0;
  }
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) {
    sum += buffer[i] * buffer[i];
  }
  return Math.sqrt(sum / buffer.length);
}

export default function useVoiceSession({ ask, index }: { ask: TAskFunction; index: number }) {
  const [state, setState] = useState<VoiceState>('idle');
  const [transcript, setTranscript] = useState('');
  const [reply, setReply] = useState('');

  const selectedVoice = useRecoilValue(store.voice);
  const { data: voices = [] } = useVoicesQuery();
  const voice = selectedVoice && voices.includes(selectedVoice) ? selectedVoice : voices[0];
  const languageSTT = useRecoilValue(store.languageSTT);
  const isSubmitting = useRecoilValue(store.isSubmittingFamily(index));
  const [automaticPlayback, setAutomaticPlayback] = useRecoilState(store.automaticPlayback);
  const latestMessage = useLatestMessage(index);

  const stateRef = useRef<VoiceState>('idle');
  const levelRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const micAnalyserRef = useRef<AnalyserNode | null>(null);
  const outAnalyserRef = useRef<AnalyserNode | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const rafRef = useRef<number | null>(null);
  const speechStartRef = useRef<number | null>(null);
  const lastVoiceRef = useRef(0);
  const recorderStartRef = useRef(0);
  const awaitingReplyRef = useRef(false);
  const sawSubmittingRef = useRef(false);
  const latestMessageRef = useRef(latestMessage);
  const savedPlaybackRef = useRef<boolean | null>(null);
  const queueRef = useRef<Promise<ArrayBuffer>[]>([]);
  const playingRef = useRef(false);
  const replyDoneRef = useRef(true);
  const generationRef = useRef(0);
  const spokenUpToRef = useRef(0);
  const previousReplyIdRef = useRef<string | null>(null);
  latestMessageRef.current = latestMessage;

  const resetSpeech = useCallback(() => {
    generationRef.current += 1;
    queueRef.current = [];
    playingRef.current = false;
    replyDoneRef.current = true;
    spokenUpToRef.current = 0;
    audioElRef.current?.pause();
  }, []);

  const { mutateAsync: transcribe } = useSpeechToTextMutation();
  const { mutateAsync: synthesize } = useTextToSpeechMutation();

  const setVoiceState = useCallback((next: VoiceState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const startRecorder = useCallback(() => {
    const stream = streamRef.current;
    if (!stream) {
      return;
    }
    const mimeType = getMimeType();
    const recorder = new MediaRecorder(stream, { mimeType });
    chunksRef.current = [];
    recorder.addEventListener('dataavailable', (event: BlobEvent) => {
      if (event.data.size > 0) {
        chunksRef.current.push(event.data);
      }
    });
    recorder.start(100);
    recorderRef.current = recorder;
    recorderStartRef.current = Date.now();
    speechStartRef.current = null;
  }, []);

  const stopRecorder = useCallback((): Promise<Blob | null> => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (!recorder || recorder.state === 'inactive') {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      recorder.addEventListener(
        'stop',
        () => resolve(new Blob(chunksRef.current, { type: recorder.mimeType })),
        { once: true },
      );
      recorder.stop();
    });
  }, []);

  const listen = useCallback(() => {
    setVoiceState('listening');
    startRecorder();
  }, [setVoiceState, startRecorder]);

  const handleUtterance = useCallback(async () => {
    setVoiceState('transcribing');
    const blob = await stopRecorder();
    if (!blob || blob.size === 0) {
      listen();
      return;
    }
    const formData = new FormData();
    formData.append('audio', blob, `audio.${extensionFor(blob.type)}`);
    formData.append('language', languageSTT || DEFAULT_STT_LANGUAGE);
    try {
      const { text } = await transcribe(formData);
      const spoken = text.trim();
      if (stateRef.current === 'idle') {
        return;
      }
      if (!spoken) {
        listen();
        return;
      }
      setTranscript(spoken);
      setReply('');
      resetSpeech();
      replyDoneRef.current = false;
      previousReplyIdRef.current = latestMessageRef.current?.messageId ?? null;
      awaitingReplyRef.current = true;
      sawSubmittingRef.current = false;
      setVoiceState('thinking');
      if (ask({ text: spoken }) === false) {
        awaitingReplyRef.current = false;
        listen();
      }
    } catch {
      if (stateRef.current !== 'idle') {
        listen();
      }
    }
  }, [ask, languageSTT, listen, resetSpeech, setVoiceState, stopRecorder, transcribe]);

  const handleUtteranceRef = useRef(handleUtterance);
  handleUtteranceRef.current = handleUtterance;
  const bufferRef = useRef(new Float32Array(2048));

  const tick = useCallback(() => {
    const now = Date.now();
    const current = stateRef.current;
    const micAnalyser = micAnalyserRef.current;
    const outAnalyser = outAnalyserRef.current;
    const buffer = bufferRef.current;

    let level = 0;
    if (current === 'speaking' && outAnalyser) {
      level = rmsOf(outAnalyser, buffer);
    } else if (micAnalyser) {
      level = rmsOf(micAnalyser, buffer);
    }
    levelRef.current = levelRef.current * 0.75 + Math.min(level * 6, 1) * 0.25;

    if (current === 'listening' && micAnalyser) {
      if (level > SPEECH_RMS_THRESHOLD) {
        lastVoiceRef.current = now;
        speechStartRef.current ??= now;
      }
      const speechStart = speechStartRef.current;
      const spokeLongEnough = speechStart !== null && now - speechStart > MIN_SPEECH_MS;
      if (spokeLongEnough && now - lastVoiceRef.current > END_OF_SPEECH_MS) {
        void handleUtteranceRef.current();
      } else if (speechStart === null && now - recorderStartRef.current > IDLE_RECORDER_RESET_MS) {
        recorderStartRef.current = now;
        void stopRecorder().then(() => {
          if (stateRef.current === 'listening') {
            startRecorder();
          }
        });
      }
    }

    rafRef.current = window.requestAnimationFrame(tick);
  }, [startRecorder, stopRecorder]);

  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const synthesizeRef = useRef(synthesize);
  synthesizeRef.current = synthesize;

  const playNext = useCallback(async () => {
    if (playingRef.current) {
      return;
    }
    const generation = generationRef.current;
    const next = queueRef.current.shift();
    if (!next) {
      if (replyDoneRef.current && stateRef.current !== 'idle') {
        listen();
      }
      return;
    }
    playingRef.current = true;
    try {
      const data = await next;
      const audioEl = audioElRef.current;
      if (generation !== generationRef.current || !audioEl || stateRef.current === 'idle') {
        playingRef.current = false;
        return;
      }
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
      }
      const url = URL.createObjectURL(new Blob([data], { type: 'audio/mpeg' }));
      audioUrlRef.current = url;
      audioEl.src = url;
      setVoiceState('speaking');
      await audioEl.play();
    } catch {
      playingRef.current = false;
      if (generation === generationRef.current) {
        void playNextRef.current();
      }
    }
  }, [listen, setVoiceState]);

  const playNextRef = useRef(playNext);
  playNextRef.current = playNext;

  /** Queues text for synthesis immediately, so later sentences render while earlier ones play. */
  const enqueue = useCallback((text: string) => {
    const formData = new FormData();
    formData.append('input', text);
    formData.append('voice', voiceRef.current ?? '');
    const pending = synthesizeRef.current(formData);
    pending.catch(() => undefined);
    queueRef.current.push(pending);
    void playNextRef.current();
  }, []);

  const flushSentences = useCallback(
    (rawText: string, isFinal: boolean) => {
      const speakable = toSpeakableText(cutIncompleteBlocks(rawText, isFinal));
      setReply(speakable);
      const pendingText = speakable.slice(spokenUpToRef.current);
      const boundary = isFinal ? pendingText.length : lastSentenceBoundary(pendingText);
      if (boundary <= 0) {
        return;
      }
      const chunk = pendingText.slice(0, boundary).trim();
      if (!isFinal && chunk.length < MIN_TTS_CHUNK_CHARS) {
        return;
      }
      spokenUpToRef.current += boundary;
      if (chunk) {
        enqueue(chunk);
      }
    },
    [enqueue],
  );

  useEffect(() => {
    if (!awaitingReplyRef.current) {
      return;
    }
    const message = latestMessage;
    const isReply =
      !!message && !message.isCreatedByUser && message.messageId !== previousReplyIdRef.current;
    if (isSubmitting) {
      sawSubmittingRef.current = true;
      if (isReply) {
        flushSentences(getLatestText(message), false);
      }
      return;
    }
    if (!sawSubmittingRef.current) {
      return;
    }
    awaitingReplyRef.current = false;
    replyDoneRef.current = true;
    if (isReply) {
      flushSentences(getLatestText(message), true);
    }
    void playNextRef.current();
  }, [isSubmitting, latestMessage, flushSentences]);

  const stop = useCallback(() => {
    setVoiceState('idle');
    awaitingReplyRef.current = false;
    resetSpeech();
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    void stopRecorder();
    audioElRef.current?.pause();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    void contextRef.current?.close();
    contextRef.current = null;
    micAnalyserRef.current = null;
    outAnalyserRef.current = null;
    audioElRef.current = null;
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    levelRef.current = 0;
    if (savedPlaybackRef.current !== null) {
      setAutomaticPlayback(savedPlaybackRef.current);
      savedPlaybackRef.current = null;
    }
  }, [resetSpeech, setAutomaticPlayback, setVoiceState, stopRecorder]);

  const start = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const context = new AudioContext();
      const micAnalyser = context.createAnalyser();
      micAnalyser.fftSize = 2048;
      context.createMediaStreamSource(stream).connect(micAnalyser);

      const audioEl = new Audio();
      const outAnalyser = context.createAnalyser();
      outAnalyser.fftSize = 2048;
      context.createMediaElementSource(audioEl).connect(outAnalyser);
      outAnalyser.connect(context.destination);
      audioEl.addEventListener('ended', () => {
        playingRef.current = false;
        void playNextRef.current();
      });

      streamRef.current = stream;
      contextRef.current = context;
      micAnalyserRef.current = micAnalyser;
      outAnalyserRef.current = outAnalyser;
      audioElRef.current = audioEl;
      savedPlaybackRef.current = automaticPlayback;
      setAutomaticPlayback(false);
      setTranscript('');
      setReply('');
      listen();
      rafRef.current = window.requestAnimationFrame(tick);
    } catch {
      setVoiceState('error');
    }
  }, [automaticPlayback, listen, setAutomaticPlayback, setVoiceState, tick]);

  /** Tap on the orb: interrupt speech, or send what was said so far. */
  const interact = useCallback(() => {
    const current = stateRef.current;
    if (current === 'speaking' || current === 'thinking') {
      awaitingReplyRef.current = false;
      resetSpeech();
      listen();
      return;
    }
    if (current === 'listening' && speechStartRef.current !== null) {
      void handleUtterance();
    }
  }, [handleUtterance, listen, resetSpeech]);

  useEffect(() => stop, [stop]);

  return { state, transcript, reply, levelRef, start, stop, interact };
}
