// Nova Long Recap — browser engine. Cuts one part of a long movie WITHOUT re-encoding the
// picture (stream copy) and replaces the audio with: original sound (ducked) + new narration.
import {
  Input, Output, Conversion, BlobSource, BufferTarget, Mp4OutputFormat, ALL_FORMATS,
  AudioSample, canEncodeAudio,
} from "mediabunny";
import { createStudioProcessor, type StudioOptions } from "./longRecapStudio";

export const OUT_RATE = 48000;

export type SpeakerKind = "ADULT_MALE" | "ADULT_FEMALE" | "BOY" | "GIRL" | "NARRATOR";
export interface TimedDialogue { t: number; end?: number; text: string; speaker?: SpeakerKind; }
export const LONG_RECAP_VOICES = [
  { id: "my-MM-ThihaNeural", label: "သီဟ", gender: "male" },
  { id: "en-US-AndrewMultilingualNeural", label: "Andrew (Multilingual)", gender: "male" },
  { id: "en-US-BrianMultilingualNeural", label: "Brian (Multilingual)", gender: "male" },
  { id: "de-DE-FlorianMultilingualNeural", label: "Florian (Multilingual)", gender: "male" },
  { id: "fr-FR-RemyMultilingualNeural", label: "Remy (Multilingual)", gender: "male" },
  { id: "en-US-AvaMultilingualNeural", label: "Ava (Multilingual)", gender: "female" },
  { id: "en-US-EmmaMultilingualNeural", label: "Emma (Multilingual)", gender: "female" },
  { id: "de-DE-SeraphinaMultilingualNeural", label: "Seraphina (Multilingual)", gender: "female" },
  { id: "fr-FR-VivienneMultilingualNeural", label: "Vivienne (Multilingual)", gender: "female" },
  { id: "my-MM-NilarNeural", label: "နီလာ (မူရင်း)", gender: "female" },
] as const;
export const DEFAULT_MALE_VOICE = "my-MM-ThihaNeural";
export const DEFAULT_FEMALE_VOICE = "en-US-AvaMultilingualNeural";
export interface DialogueVoices { auto: boolean; male: string; female: string; narrator: string; }
export function resolveDialogueVoice(speaker: SpeakerKind | undefined, voices: DialogueVoices) {
  if (!voices.auto || !speaker || speaker === "NARRATOR")
    return { voice: voices.narrator, pitch: "+0Hz", rate: "+0%" };
  const female = speaker === "ADULT_FEMALE" || speaker === "GIRL";
  const child = speaker === "BOY" || speaker === "GIRL";
  return { voice: female ? voices.female : voices.male, pitch: child ? "+25Hz" : "+0Hz", rate: "+0%" };
}

export const DUB_LANGUAGES = [
  ["BURMESE", "မြန်မာ"], ["ENGLISH", "English"], ["THAI", "ထိုင်း (Thai)"], ["CHINESE", "တရုတ် (Chinese)"],
  ["JAPANESE", "ဂျပန် (Japanese)"], ["KOREAN", "ကိုရီးယား (Korean)"], ["VIETNAMESE", "ဗီယက်နမ် (Vietnamese)"],
  ["INDONESIAN", "အင်ဒိုနီးရှား (Indonesian)"], ["FILIPINO", "ဖိလစ်ပိုင် (Filipino)"], ["HINDI", "ဟိန္ဒီ (Hindi)"],
  ["SPANISH", "စပိန် (Spanish)"], ["FRENCH", "ပြင်သစ် (French)"], ["GERMAN", "ဂျာမန် (German)"],
  ["RUSSIAN", "ရုရှား (Russian)"], ["PORTUGUESE", "ပေါ်တူဂီ (Portuguese)"], ["ITALIAN", "အီတလီ (Italian)"],
  ["ARABIC", "အာရပ် (Arabic)"],
] as const;

/** Burmese-only voices cannot speak other languages; swap them for multilingual ones. */
export function voiceForLanguage(voice: string, lang: string) {
  if (lang === "BURMESE" || !voice.startsWith("my-MM")) return voice;
  return voice === "my-MM-NilarNeural" ? DEFAULT_FEMALE_VOICE : "en-US-AndrewMultilingualNeural";
}

/** Original-sound levels: dialogue level is user-chosen 0–15%; idle is lowered when copyright protection is on. */
export function originalSoundGains(dialoguePct: number, antiCopyright: boolean) {
  return { duckDuring: Math.min(15, Math.max(0, dialoguePct)) / 100, duckIdle: antiCopyright ? 0.7 : 0.9 };
}

export interface NarrationClip { start: number; buffer: AudioBuffer; }

let aacReady: Promise<void> | null = null;
async function ensureAac() {
  if (!aacReady) {
    aacReady = (async () => {
      if (!(await canEncodeAudio("aac"))) {
        const { registerAacEncoder } = await import("@mediabunny/aac-encoder");
        registerAacEncoder();
      }
    })();
  }
  return aacReady;
}

export async function getMediaDuration(file: Blob): Promise<number> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try { return await input.computeDuration(); } finally { input.dispose?.(); }
}

/** Keep the selected tone and original start time; never speed up or delay dialogue. */
export async function buildNarrationTrack(clips: NarrationClip[], partDur: number) {
  const len = Math.max(1, Math.ceil(partDur * OUT_RATE));
  const ctx = new OfflineAudioContext(1, len, OUT_RATE);
  const active: [number, number][] = [];
  const sorted = [...clips].sort((a, b) => a.start - b.start);
  sorted.forEach((c) => {
    const at = Math.max(0, c.start);
    if (at >= partDur) return;
    const src = ctx.createBufferSource();
    src.buffer = c.buffer;
    src.playbackRate.value = 1;
    const g = ctx.createGain();
    g.gain.value = 1.0;
    src.connect(g).connect(ctx.destination);
    src.start(at);
    const end = Math.min(partDur, at + c.buffer.duration);
    active.push([at, end]);
  });
  const rendered = await ctx.startRendering();
  return { track: rendered, active };
}

export interface RenderPartOpts {
  file: File;
  start: number;
  end: number;
  narration: AudioBuffer;
  active: [number, number][];
  /** original-audio gain while narrator speaks */
  duckDuring: number;
  /** original-audio gain when narrator is silent */
  duckIdle: number;
  /** subtly re-colour the original sound so it no longer matches the source waveform */
  audioShift?: boolean;
  studio?: StudioOptions;
  onProgress?: (p: number) => void;
}

export async function renderPart(o: RenderPartOpts): Promise<Blob> {
  await ensureAac();
  const input = new Input({ source: new BlobSource(o.file), formats: ALL_FORMATS });
  let studio: Awaited<ReturnType<typeof createStudioProcessor>> | undefined;
  try {
  if (o.studio) studio = await createStudioProcessor(o.studio, o.end - o.start);
  const audioTrack = await input.getPrimaryAudioTrack();
  if (!audioTrack) throw new Error("ဒီဗီဒီယိုမှာ မူရင်းအသံ track မပါလို့ မလုပ်နိုင်ပါ");
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
  const L = o.narration.getChannelData(0);
  const R = o.narration.numberOfChannels > 1 ? o.narration.getChannelData(1) : L;
  const act = o.active;
  const gainAt = (t: number) => {
    for (const [a, b] of act) {
      if (t >= a - 0.25 && t <= b + 0.25) return o.duckDuring;
    }
    return o.duckIdle;
  };
  let tsBase: number | null = null;
  const lp = [0, 0];
  const conversion = await Conversion.init({
    input, output,
    trim: { start: o.start, end: o.end },
    video: { codec: "avc", ...(studio ? { forceTranscode: true, process: studio.process } : {}) },
    audio: {
      codec: "aac", numberOfChannels: 2, sampleRate: OUT_RATE, forceTranscode: true,
      processedNumberOfChannels: 2, processedSampleRate: OUT_RATE,
      process: (s: AudioSample) => {
        const n = s.numberOfFrames;
        const out = new Float32Array(n * 2);
        const tmp = new Float32Array(n);
        // Timestamps may be absolute or trim-relative depending on the source; normalise.
        if (tsBase === null) tsBase = s.timestamp >= o.start - 1 && o.start > 1 ? o.start : 0;
        const t0 = s.timestamp - tsBase;
        const g = gainAt(t0);
        for (let ch = 0; ch < 2; ch++) {
          const srcCh = Math.min(ch, s.numberOfChannels - 1);
          s.copyTo(tmp, { planeIndex: srcCh, format: "f32-planar" });
          const nar = ch === 0 ? L : R;
          const off = Math.round(t0 * OUT_RATE);
          const base = ch * n;
          for (let i = 0; i < n; i++) {
            const j = off + i;
            let x = tmp[i];
            if (o.audioShift) { lp[ch] += 0.35 * (x - lp[ch]); x = 0.8 * x + 0.2 * lp[ch] * (ch === 0 ? 1 : 0.92); }
            const v = x * g + (j >= 0 && j < nar.length ? nar[j] * 1.15 : 0);
            out[base + i] = v > 1 ? 1 : v < -1 ? -1 : v;
          }
        }
        const res = new AudioSample({ data: out, format: "f32-planar", numberOfChannels: 2, sampleRate: OUT_RATE, timestamp: s.timestamp });
        s.close();
        return res;
      },
    },
  });
  if (!conversion.isValid) {
    throw new Error("ဒီဗီဒီယို format ကို မထောက်ပံ့ပါ: " + conversion.discardedTracks.map((d) => d.reason).join(", "));
  }
  conversion.onProgress = (p) => o.onProgress?.(p);
  await conversion.execute();
  const buf = (output.target as BufferTarget).buffer;
  if (!buf) throw new Error("MP4 ဖိုင် ထုတ်မရပါ");
  return new Blob([buf], { type: "video/mp4" });
  } finally { studio?.dispose(); input.dispose(); }
}

/** Parses "[MM:SS] text" / "[H:MM:SS] text" paragraphs. */
export function parseTimedScript(script: string): TimedDialogue[] {
  const re = /\[\s*(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*(?:[-–~]\s*(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?))?\s*\]/g;
  const seconds = (value: string) => value.replace(",", ".").split(":").reduce((total, n) => total * 60 + Number(n), 0);
  const out: TimedDialogue[] = [];
  const marks: { idx: number; len: number; t: number; end?: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(script))) {
    marks.push({ idx: m.index, len: m[0].length, t: seconds(m[1]), end: m[2] ? seconds(m[2]) : undefined });
  }
  marks.forEach((mk, i) => {
    const raw = script.slice(mk.idx + mk.len, marks[i + 1]?.idx ?? script.length);
    const tag = raw.match(/\[(ADULT_MALE|ADULT_FEMALE|MALE|FEMALE|BOY|GIRL|NARRATOR)\]/i)?.[1].toUpperCase();
    const speaker = tag === "MALE" ? "ADULT_MALE" : tag === "FEMALE" ? "ADULT_FEMALE" : tag as SpeakerKind | undefined;
    const text = raw.replace(/\[(?:ADULT_MALE|ADULT_FEMALE|MALE|FEMALE|BOY|GIRL|DIALOGUE|NARRATOR)[^\]]*\]/gi, "").replace(/["“”]/g, "").replace(/\s+/g, " ").trim();
    if (text.length > 1) out.push({ t: mk.t, end: mk.end, text, speaker });
  });
  if (!out.length && script.trim()) out.push({ t: 0, text: script.trim() });
  return out;
}

/** If the AI returned absolute movie times, shift them to part-relative. */
export function toPartRelative(items: TimedDialogue[], partStart: number, partDur: number) {
  const maxT = Math.max(...items.map((i) => i.t));
  const minT = Math.min(...items.map((i) => i.t));
  const absolute = partStart > 0 && maxT > partDur + 5 && minT >= partStart - 10;
  return items.map((i) => ({ ...i, t: Math.max(0, Math.min(partDur - 1, absolute ? i.t - partStart : i.t)), end: i.end === undefined ? undefined : Math.min(partDur, absolute ? i.end - partStart : i.end) }));
}
