import { describe, expect, it, vi } from "vitest";
import {
  buildNarrationTrack, parseTimedScript, toPartRelative, resolveDialogueVoice,
  DEFAULT_MALE_VOICE, DEFAULT_FEMALE_VOICE, type DialogueVoices,
} from "./longRecapEngine";

const voices: DialogueVoices = {
  auto: true, male: DEFAULT_MALE_VOICE, female: DEFAULT_FEMALE_VOICE, narrator: DEFAULT_MALE_VOICE,
};

describe("Long Recap speaker voices", () => {
  it("defaults adult male to Thiha at natural pitch and rate", () => {
    expect(resolveDialogueVoice("ADULT_MALE", voices)).toEqual({ voice: "my-MM-ThihaNeural", pitch: "+0Hz", rate: "+0%" });
  });
  it("defaults adult female to Ava, not original Nilar", () => {
    expect(resolveDialogueVoice("ADULT_FEMALE", voices)).toEqual({ voice: "en-US-AvaMultilingualNeural", pitch: "+0Hz", rate: "+0%" });
  });
  it("respects independently selected male voice", () => {
    expect(resolveDialogueVoice("ADULT_MALE", { ...voices, male: "en-US-BrianMultilingualNeural" }).voice).toBe("en-US-BrianMultilingualNeural");
  });
  it("respects independently selected female voice", () => {
    expect(resolveDialogueVoice("ADULT_FEMALE", { ...voices, female: "en-US-EmmaMultilingualNeural" }).voice).toBe("en-US-EmmaMultilingualNeural");
  });
  it("routes boy to selected male with child adjustment", () => {
    expect(resolveDialogueVoice("BOY", voices)).toEqual({ voice: "my-MM-ThihaNeural", pitch: "+25Hz", rate: "+0%" });
  });
  it("routes girl to selected female with child adjustment", () => {
    expect(resolveDialogueVoice("GIRL", voices)).toEqual({ voice: "en-US-AvaMultilingualNeural", pitch: "+25Hz", rate: "+0%" });
  });
  it("retains one selected voice when auto routing is off", () => {
    expect(resolveDialogueVoice("GIRL", { ...voices, auto: false }).voice).toBe("my-MM-ThihaNeural");
  });
});

describe("Long Recap dialogue timing", () => {
  it("parses fractional start/end and strips all speaker tags from spoken text", () => {
    const items = parseTimedScript('[01:12.400 - 01:14.800] [ADULT_FEMALE] မင်္ဂလာပါ။\n[01:15.050 - 01:17.000] [BOY] အမေ။');
    expect(items).toEqual([
      { t: 72.4, end: 74.8, speaker: "ADULT_FEMALE", text: "မင်္ဂလာပါ။" },
      { t: 75.05, end: 77, speaker: "BOY", text: "အမေ။" },
    ]);
  });
  it("preserves speaker and end while shifting absolute window timestamps", () => {
    expect(toPartRelative([{ t: 612.4, end: 615.2, text: "အမေ။", speaker: "BOY" }], 600, 600)[0]).toMatchObject({ t: 12.399999999999977, end: 15.200000000000045, speaker: "BOY" });
  });
  it("keeps normal playback and exact starts even when a previous line runs long", async () => {
    const sources: { playbackRate: { value: number }; start: ReturnType<typeof vi.fn> }[] = [];
    class FakeOfflineContext {
      destination = {};
      createGain() { return { gain: { value: 0 }, connect: vi.fn() }; }
      createBufferSource() {
        const source = { playbackRate: { value: 0 }, start: vi.fn(), connect: (gain: unknown) => gain, buffer: null };
        sources.push(source);
        return source;
      }
      async startRendering() { return {}; }
    }
    vi.stubGlobal("OfflineAudioContext", FakeOfflineContext);
    try {
      const result = await buildNarrationTrack([
        { start: 1.25, buffer: { duration: 4 } as AudioBuffer },
        { start: 3.5, buffer: { duration: 2 } as AudioBuffer },
      ], 10);
      expect(sources.map((s) => s.playbackRate.value)).toEqual([1, 1]);
      expect(sources[0].start).toHaveBeenCalledWith(1.25);
      expect(sources[1].start).toHaveBeenCalledWith(3.5);
      expect(result.active).toEqual([[1.25, 5.25], [3.5, 5.5]]);
    } finally { vi.unstubAllGlobals(); }
  });
});
import { originalSoundGains, voiceForLanguage } from "./longRecapEngine";
describe("Long Recap original sound levels", () => {
  it("uses the chosen dialogue level", () => { expect(originalSoundGains(10, true).duckDuring).toBe(0.1); });
  it("never lets dialogue level exceed 15%", () => { expect(originalSoundGains(40, true).duckDuring).toBe(0.15); });
  it("allows fully silencing original sound during dialogue", () => { expect(originalSoundGains(0, false).duckDuring).toBe(0); });
  it("lowers idle original sound when copyright protection is on", () => { expect(originalSoundGains(10, true).duckIdle).toBeLessThan(1); });
  it("swaps Burmese-only voices for other languages", () => { expect(voiceForLanguage("my-MM-ThihaNeural", "THAI")).not.toMatch(/^my-MM/); });
  it("keeps Burmese voices for Burmese", () => { expect(voiceForLanguage("my-MM-ThihaNeural", "BURMESE")).toBe("my-MM-ThihaNeural"); });
});
