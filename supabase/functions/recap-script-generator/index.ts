import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { logToolActivity } from "../_shared/activityLog.ts";
import { getGeminiKey, rotateKey } from "../_shared/geminiKeys.ts";

import { getCorsHeaders, handleCorsPreflightOrReject } from "../_shared/cors.ts";

const GOOGLE_FILES_API = "https://generativelanguage.googleapis.com/upload/v1beta/files";
const GOOGLE_AI_API = "https://generativelanguage.googleapis.com/v1beta/models";
// gemini-1.5-flash / gemini-2.5-flash are no longer served (404 NOT_FOUND).
// Use the rolling "latest" alias which stays available for both old and new keys.
const MODEL = "gemini-3.1-flash-lite";

// SLANG-TEMP: HYBRID/VIRAL modes need a slightly higher temperature so the model
// actually reaches for street slang instead of the safest plain wording. STORY mode
// keeps the original 0.28 (anti-hallucination).
let STYLE_TEMPERATURE = 0.28;

// SLANG-SAFETY: without explicit safetySettings Gemini self-censors harsh/vulgar
// source dialogue and replaces it with polite wording, which kills verbatim slang.
const GEMINI_SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" },
];

function buildGenerationConfig(model: string, requestedMaxOutputTokens: number | null): Record<string, unknown> {
  // Burmese/CJK narration costs 2-3 tokens per syllable: an 8192 cap truncated
  // long recaps and dropped the middle/ending beats. Give the model real room.
  const maxOutputTokens =
    model === "gemini-3.1-flash-lite"
      ? Math.max(requestedMaxOutputTokens || 0, 80000)
      : Math.max(requestedMaxOutputTokens || 0, 60000);

  const config: Record<string, unknown> = {
    temperature: STYLE_TEMPERATURE,
    maxOutputTokens,
  };

  return config;
}

async function callGeminiGenerateContent(
  model: string,
  apiKey: string,
  isOwnApi: boolean,
  signal: AbortSignal,
  systemPrompt: string,
  contentParts: any[],
  requestedMaxOutputTokens: number | null,
): Promise<Response> {
  const useHeaderAuth = isOwnApi && apiKey.startsWith("AQ.");
  const url = useHeaderAuth
    ? `${GOOGLE_AI_API}/${model}:generateContent`
    : `${GOOGLE_AI_API}/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (useHeaderAuth) headers["x-goog-api-key"] = apiKey;

  return fetch(url, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents: [{ parts: contentParts }],
      generationConfig: buildGenerationConfig(model, requestedMaxOutputTokens),
      safetySettings: GEMINI_SAFETY_SETTINGS,
    }),
  });
}

async function uploadToGoogleFiles(
  apiKey: string,
  fileBytes: Uint8Array,
  mimeType: string,
  fileName: string,
): Promise<string> {
  console.log("Uploading file to Google Files API...", fileName, fileBytes.length, mimeType);

  const startResponse = await fetch(`${GOOGLE_FILES_API}?key=${apiKey}`, {
    method: "POST",
    headers: {
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": fileBytes.length.toString(),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: fileName.replace(/[\/\\:*?"<>|]/g, "_").substring(0, 255) } }),
  });

  if (!startResponse.ok) {
    const errorText = await startResponse.text();
    console.error("Failed to start upload:", startResponse.status, errorText);
    throw new Error(`Failed to start file upload: ${startResponse.status}`);
  }

  const uploadUrl = startResponse.headers.get("X-Goog-Upload-URL");
  if (!uploadUrl) throw new Error("No upload URL received from Google");

  const uploadResponse = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
      "Content-Length": fileBytes.length.toString(),
    },
    body: fileBytes,
  });

  if (!uploadResponse.ok) {
    const errorText = await uploadResponse.text();
    console.error("Failed to upload file:", uploadResponse.status, errorText);
    throw new Error(`Failed to upload file: ${uploadResponse.status}`);
  }

  const uploadResult = await uploadResponse.json();
  console.log("File uploaded successfully:", uploadResult.file?.name);
  return uploadResult.file?.uri || uploadResult.file?.name;
}

async function waitForFileProcessing(apiKey: string, fileName: string, fallbackKeys: string[] = []): Promise<string> {
  const maxAttempts = 150;
  const delay = 2000;

  // Try all candidate keys (the file was uploaded with ONE key in the script pool,
  // but this function may have been cold-started with a different key from the pool).
  // We probe each key until one returns a non-404/403 response.
  const candidates = [apiKey, ...fallbackKeys.filter((k) => k && k !== apiKey)];
  let activeKey = apiKey;
  let probed = false;
  let failedStreak = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (!probed) {
      let found = false;
      for (const k of candidates) {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${k}`);
        if (r.status === 404 || r.status === 403) {
          try {
            await r.body?.cancel();
          } catch {}
          continue;
        }
        activeKey = k;
        found = true;
        if (r.ok) {
          const fileInfo = await r.json();
          console.log(`File state: ${fileInfo.state}, key matched on attempt ${attempt + 1}`);
          if (fileInfo.state === "ACTIVE") {
            probed = true;
            return activeKey;
          }
          if (fileInfo.state === "FAILED") {
            failedStreak++;
            if (failedStreak >= 3) throw new Error("File processing failed");
            probed = true;
            await new Promise((r) => setTimeout(r, delay));
            break;
          }
          failedStreak = 0;
        } else {
          try {
            await r.body?.cancel();
          } catch {}
        }
        break;
      }
      probed = found;
      if (!found) {
        // None of the keys can see the file yet — it may still be appearing. Wait and retry.
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }

    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${activeKey}`);
    if (!response.ok) {
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    const fileInfo = await response.json();
    console.log(`File state: ${fileInfo.state}, attempt ${attempt + 1}`);
    if (fileInfo.state === "ACTIVE") return activeKey;
    if (fileInfo.state === "FAILED") {
      failedStreak++;
      if (failedStreak >= 3) throw new Error("File processing failed");
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    failedStreak = 0;
    await new Promise((r) => setTimeout(r, delay));
  }
  throw new Error("File processing timeout");
}

// Target language is interpolated into model instructions, so it must be a plain
// language label only (letters/marks, spaces, hyphens, parentheses) — no newlines
// or instruction text.
function sanitizeLanguageLabel(raw: unknown): string {
  const cleaned = String(raw ?? "")
    .replace(/[^\p{L}\p{M}\s()\-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
  return cleaned || "BURMESE";
}

const MAX_DIRECT_UPLOAD_BYTES = 200 * 1024 * 1024; // direct FormData path (small files)
const MAX_INLINE_FILE_CHARS = 30 * 1024 * 1024; // base64 inline data
const isAllowedMediaMime = (m: string) => /^(video|audio)\/[a-z0-9.+-]+$/i.test(m || "");

function getMimeType(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase();
  const mimeMap: Record<string, string> = {
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    mp4: "video/mp4",
    webm: "video/webm",
    ogg: "audio/ogg",
    flac: "audio/flac",
    aac: "audio/aac",
    mkv: "video/x-matroska",
    avi: "video/x-msvideo",
    mov: "video/quicktime",
    "3gp": "video/3gpp",
  };
  return mimeMap[ext || ""] || "audio/mpeg";
}

const SENTENCE_END_RE = /[။.!?…。！？]$/;

// Final guard: if two consecutive narration sentences both open with "သူတို့ဟာ/သူတို့က/သူတို့",
// drop the repeated subject from the second one (natural Burmese subject omission).
// Lines containing [DIALOGUE:...] or timecodes-only are left untouched.
function reduceRepeatedPronounSubjects(text: string): string {
  const OPEN_RE = /^(\s*)သူတို့(?:ဟာ|က)?\s+/;
  return text
    .split("\n")
    .map((line) => {
      if (line.includes("[DIALOGUE")) return line;
      const parts = line.split(/(?<=။)/);
      let prevStarts = false;
      return parts
        .map((s) => {
          const starts = OPEN_RE.test(s);
          if (starts && prevStarts) {
            const stripped = s.replace(OPEN_RE, "$1");
            prevStarts = false;
            return stripped.trim().length > 4 ? stripped : s;
          }
          prevStarts = starts;
          return s;
        })
        .join("");
    })
    .join("\n");
}

function endsAtCompleteSentence(text: string): boolean {
  return SENTENCE_END_RE.test(text.trim().replace(/["'”’）\)]*$/, ""));
}

// ===== SPOKEN-LENGTH METRIC (language aware) =====
// Whitespace word counting is wrong for Burmese/CJK/Thai (no spaces between words),
// which made the old length enforcement a no-op. We estimate spoken seconds instead.
function stripTimecodes(text: string): string {
  return (text || "").replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, " ");
}

// Script-only quality guard. It never rewrites or moves a timecode: it only removes
// accidental model metadata and narrator sentences/paragraphs that restate an idea
// already delivered. Real [DIALOGUE:*] turns are preserved verbatim because a source
// character may intentionally repeat the same words.
function normalizeForRepetition(text: string): string {
  return stripTimecodes(text)
    .replace(/\[DIALOGUE:[A-Z]+\]/gi, " ")
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "")
    .trim();
}

function charGramSimilarity(a: string, b: string): number {
  const left = normalizeForRepetition(a);
  const right = normalizeForRepetition(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const size = 3;
  if (left.length < size || right.length < size) return 0;
  const grams = (value: string) => {
    const result = new Map<string, number>();
    for (let i = 0; i <= value.length - size; i++) {
      const gram = value.slice(i, i + size);
      result.set(gram, (result.get(gram) || 0) + 1);
    }
    return result;
  };
  const aGrams = grams(left);
  const bGrams = grams(right);
  let overlap = 0;
  for (const [gram, count] of aGrams) overlap += Math.min(count, bGrams.get(gram) || 0);
  const aTotal = [...aGrams.values()].reduce((sum, count) => sum + count, 0);
  const bTotal = [...bGrams.values()].reduce((sum, count) => sum + count, 0);
  return (2 * overlap) / (aTotal + bTotal);
}

// AV-SYNC SAFETY: this cleanup must NEVER drop or merge a timecoded paragraph.
// The client maps each timecoded paragraph 1:1 to a video segment and a TTS turn,
// so removing a paragraph shifts every later segment and breaks AV sync. We only
// strip leaked metadata and remove duplicate sentences INSIDE the same paragraph.
function removeNarrationRepetition(script: string): string {
  const withoutLeakedMetadata = String(script || "")
    // Catch STORY_BIBLE plus common model misspellings such as STORY_BIBE/VIBE.
    // Everything after this marker is internal series metadata, never narration.
    .split(/(?:^|\n)\s*(?:===\s*)?STORY[\s_-]*BI(?:BLE|BE|VE)(?:\s*===)?\s*:?[ \t]*(?:\n|$)/im)[0]
    .replace(
      /(^|\n)(\s*\[\d{1,2}:\d{2}\](?:\s*\[DIALOGUE:[A-Z]+\])?\s*)?(?:STORY\s+(?:BIBLE|BIBE|VIBE)|ဇာတ်လမ်း\s*(?:မှတ်စု|အနှစ်ချုပ်))\s*[:：-]\s*/gim,
      "$1$2",
    )
    .trim();

  const paragraphs = withoutLeakedMetadata
    .replace(/\n(?=\s*\[\d{1,2}:\d{2}\])/g, "\n\n")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  const kept: string[] = [];
  // Cross-paragraph history: a sentence already said in an earlier paragraph is
  // dropped from later narration paragraphs (same fact re-stated with new wording).
  // The paragraph itself and its timecode are always kept so segment/AV mapping
  // never shifts — if every sentence in a paragraph is a repeat, the original
  // paragraph is kept unchanged rather than deleting it.
  const globalSeen: string[] = [];

  for (const paragraph of paragraphs) {
    // Dialogue turns are preserved verbatim — a source character may intentionally
    // repeat the same words, and dropping them would break AV sync counts.
    if (/\[DIALOGUE:[A-Z]+\]/i.test(paragraph)) {
      kept.push(paragraph);
      continue;
    }
    const prefix = paragraph.match(/^\s*(\[\d{1,2}:\d{2}(?::\d{2})?\]\s*)/)?.[1] || "";
    const body = prefix ? paragraph.slice(prefix.length).trim() : paragraph;
    if (!normalizeForRepetition(body)) {
      kept.push(paragraph);
      continue;
    }

    // Only remove sentences repeated WITHIN this same paragraph. The paragraph
    // itself (and its timecode) is always kept so segment mapping stays intact.
    const sentences = body.match(/[^။.!?…。！？]+[။.!?…。！？]+(?:["'”’）\)]*)?|[^။.!?…。！？]+$/g) || [body];
    const uniqueSentences: string[] = [];
    for (const sentenceRaw of sentences) {
      const sentence = sentenceRaw.trim();
      const sentenceKey = normalizeForRepetition(sentence);
      if (!sentenceKey) continue;
      const repeated =
        uniqueSentences.some((seen) => {
          const seenKey = normalizeForRepetition(seen);
          if (sentenceKey === seenKey) return true;
          return sentenceKey.length >= 28 && seenKey.length >= 28 && charGramSimilarity(sentence, seen) >= 0.95;
        }) ||
        globalSeen.some((seen) => {
          const seenKey = normalizeForRepetition(seen);
          if (sentenceKey === seenKey) return true;
          return sentenceKey.length >= 28 && seenKey.length >= 28 && charGramSimilarity(sentence, seen) >= 0.92;
        });
      if (!repeated) uniqueSentences.push(sentence);
    }
    if (!uniqueSentences.length) {
      kept.push(paragraph);
      continue;
    }
    globalSeen.push(...uniqueSentences);
    kept.push(`${prefix}${uniqueSentences.join(" ").trim()}`.trim());
  }
  return kept.join("\n\n").trim();
}

// Mirrors gemini-tts `countSpeechWeight` so script length and TTS length agree.
function speechWeights(text: string): { asian: number; latin: number } {
  let asian = 0;
  let latin = 0;
  for (const char of String(text || "")) {
    if (/\p{Script=Myanmar}|[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0E00-\u0E7F]/u.test(char)) {
      asian += /[\u102B-\u103E\u1056-\u1059\u1062-\u1064\u1067-\u106D\u1082\u1083-\u1086\u109D]/u.test(char) ? 0.35 : 1;
    } else if (/\p{L}|\p{N}/u.test(char)) {
      latin += 0.22;
    } else if (/[.!?။]/u.test(char)) {
      asian += 1.1;
    } else if (/[,;:၊]/u.test(char)) {
      asian += 0.45;
    }
  }
  return { asian, latin };
}

// Weight → seconds. Reverted to the calibrated normal-pace divisors: the 1.3x
// variant let ~30% more text be packed into the same [MM:SS] slots, so each
// segment's TTS overran its source scene and broke AV sync.
function estimateSpokenSeconds(text: string): number {
  const { asian, latin } = speechWeights(stripTimecodes(text));
  return asian / 6.8 + latin / 1.9;
}

const LENGTH_TARGET_RATIO = 0.9;
const LENGTH_MAX_RATIO = 0.95;
const LENGTH_MIN_RATIO = 0.85;

function enforcefullScriptCoverage(script: string, sourceDurationSec?: number | null): string {
  const normalized = script.replace(/\r\n/g, "\n").trim();
  if (!normalized || !sourceDurationSec) return normalized || script;

  const splitCompleteSentences = (text: string): string[] => {
    const sentences =
      text
        .replace(/\s+/g, " ")
        .match(/[^။.!?…。！？]+[။.!?…。！？]+(?:["'”’）\)]*)?/g)
        ?.map((s) => s.trim())
        .filter((s) => endsAtCompleteSentence(s)) || [];
    return sentences;
  };
  const trimToCompleteSentences = (text: string, maxSecondsBudget: number): string => {
    const completeSentences = splitCompleteSentences(text);
    if (!completeSentences.length) return text.trim();

    const kept: string[] = [];
    let count = 0;
    for (const sentence of completeSentences) {
      const sentenceSeconds = estimateSpokenSeconds(sentence);
      if (kept.length > 0 && count + sentenceSeconds > maxSecondsBudget) break;
      kept.push(sentence);
      count += sentenceSeconds;
      if (count >= maxSecondsBudget) break;
    }
    return (kept.length ? kept.join(" ") : completeSentences[0]).trim();
  };

  // True recap: fixed 70% of source duration when read aloud; only trim above 75%.
  const maxSeconds = Math.max(8, sourceDurationSec * LENGTH_MAX_RATIO);
  const targetSeconds = Math.max(8, sourceDurationSec * LENGTH_TARGET_RATIO);
  if (estimateSpokenSeconds(normalized) <= maxSeconds) return normalized;

  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const kept: string[] = [];
  let count = 0;
  for (const paragraph of paragraphs) {
    const paragraphSeconds = estimateSpokenSeconds(paragraph);
    if (count + paragraphSeconds > targetSeconds && kept.length > 0) {
      const remainingSeconds = Math.max(0, maxSeconds - count);
      const partialParagraph = trimToCompleteSentences(paragraph, remainingSeconds);
      if (partialParagraph && estimateSpokenSeconds(partialParagraph) <= remainingSeconds) {
        kept.push(partialParagraph);
        count += estimateSpokenSeconds(partialParagraph);
      }
      break;
    }
    kept.push(paragraph);
    count += paragraphSeconds;
    if (count >= targetSeconds) break;
  }
  const paragraphTrimmed = kept.length ? kept.join("\n\n") : trimToCompleteSentences(normalized, maxSeconds);
  // Never let trimming turn a complete script into an under-length result.
  if (estimateSpokenSeconds(paragraphTrimmed) < sourceDurationSec * LENGTH_MIN_RATIO) return normalized;
  if (estimateSpokenSeconds(paragraphTrimmed) <= maxSeconds) return paragraphTrimmed;
  const sentenceTrimmed = trimToCompleteSentences(paragraphTrimmed, maxSeconds);
  return estimateSpokenSeconds(sentenceTrimmed) >= sourceDurationSec * LENGTH_MIN_RATIO ? sentenceTrimmed : normalized;
}

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length || 0;
}

function violatesTargetLanguage(script: string, lang: string): boolean {
  const body = script.replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, " ");
  const target = lang.toUpperCase();
  const latinCount = countMatches(body, /[A-Za-z]/g);
  const cjkCount = countMatches(body, /[\u3400-\u9FFF]/g);
  const myanmarCount = countMatches(body, /[\u1000-\u109F]/g);
  const japaneseKanaCount = countMatches(body, /[\u3040-\u30FF]/g);
  const koreanCount = countMatches(body, /[\uAC00-\uD7AF]/g);
  const thaiCount = countMatches(body, /[\u0E00-\u0E7F]/g);

  if (target === "BURMESE")
    return (
      myanmarCount < 12 ||
      latinCount > Math.max(8, Math.floor(myanmarCount * 0.025)) ||
      cjkCount > 0 ||
      japaneseKanaCount > 0 ||
      koreanCount > 0 ||
      thaiCount > 0
    );
  if (target !== "CHINESE" && target !== "JAPANESE" && cjkCount > 0) return true;
  if (target !== "JAPANESE" && japaneseKanaCount > 0) return true;
  if (target !== "KOREAN" && koreanCount > 0) return true;
  if (target !== "THAI" && thaiCount > 0) return true;
  return false;
}

// Niche-specific style instructions
const nicheStyles: Record<string, string> = {
  "MOVIE RECAP": `Write like a top-tier Netflix/Hollywood movie recap narrator. Build genuine emotional depth, natural pacing, and authentic dramatic peaks. Make viewers feel every authentic conflict, betrayal, romance, and revelation as if they're experiencing the story firsthand.`,
  "TECH / AI": `Write like MKBHD or Linus Tech Tips — sharp, informative, exciting. Use punchy tech jargon naturally, explain complex concepts simply, and build hype around innovations and breakthroughs.`,
  DOCUMENTARY: `Write like David Attenborough or a BBC World documentary narrator — authoritative, insightful, thought-provoking. Layer facts with storytelling to create a compelling narrative arc.`,
  "TRUE CRIME": `Write like a true crime podcast host — suspenseful, gripping, investigative. Build tension slowly, reveal clues dramatically, and keep the audience on edge with every detail.`,
  "RELIGIOUS / SPIRITUAL": `Write with reverence and wisdom. Use a warm, respectful tone that honors the spiritual content while making it accessible and emotionally moving for all viewers.`,
  "POLITICAL COMMENTARY": `Write like a sharp political analyst — balanced yet compelling. Present facts clearly, provide context, and build arguments that keep viewers engaged and informed.`,
  "TRAVEL / FOOD": `Write like Anthony Bourdain or a premium travel vlog narrator — vivid, sensory-rich, adventurous. Make viewers taste the food, feel the breeze, and smell the streets through your words.`,
  EDUCATIONAL: `Write like a TED Talk presenter — clear, inspiring, memorable. Break down complex topics into digestible insights while maintaining intellectual depth and curiosity.`,
  "ENTERTAINMENT / GOSSIP": `Write like a premium entertainment news anchor — energetic, dramatic, juicy. Highlight the most shocking and exciting moments with flair and personality.`,
  SPORTS: `Write like a legendary sports commentator — passionate, electrifying, pulse-pounding. Capture the intensity of every play, the emotion of victory and defeat.`,
  "BUSINESS / FINANCE": `Write like a Bloomberg or Forbes narrator — authoritative, data-driven yet engaging. Make business stories feel like thriller narratives with stakes and outcomes.`,
  "HEALTH / WELLNESS": `Write with warmth and authority — informative yet caring. Present health information clearly while being encouraging and empathetic.`,
  "MUSIC / CONCERT": `Write like a Rolling Stone journalist — passionate, poetic, rhythmic. Capture the energy of performances and the soul of the music.`,
  GENERAL: `Write with a versatile, professional narrator voice that adapts to the content's natural tone while maintaining engagement and clarity.`,
};

serve(async (req) => {
  const requestStart = Date.now();
  const _corsBlock = handleCorsPreflightOrReject(req);
  if (_corsBlock) return _corsBlock;

  const corsHeaders = getCorsHeaders(req);

  try {
    // ===== AUTHENTICATION =====
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Authentication required" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const supabaseClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const {
      data: { user },
      error: authError,
    } = await supabaseClient.auth.getUser();
    if (authError || !user) {
      return new Response(JSON.stringify({ error: "Invalid or expired token" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(`[recap-script-generator] Authenticated user: ${user.id}`);

    // ===== TRANSLATE MODE (additive branch — does NOT touch the generation path) =====
    // Takes an already-generated script and re-renders it in the target language,
    // preserving segment/timecode structure exactly. Free: no credit deduction.
    if (!(req.headers.get("content-type") || "").includes("multipart/form-data")) {
      const peek = await req
        .clone()
        .json()
        .catch(() => null);
      if (peek && peek.translateMode && typeof peek.script === "string" && peek.script.trim()) {
        const srcScript: string = peek.script;
        const tgtLang: string = sanitizeLanguageLabel(peek.targetLanguage || peek.language);
        const tKey = (peek.ownApiKey || peek.apiKey || req.headers.get("x-own-api-key") || "").trim();
        const tIsOwnApi = !!tKey;
        let tActiveKey = tIsOwnApi ? tKey : getGeminiKey();

        const burmeseStyle = /BURMESE|MYANMAR/i.test(tgtLang)
          ? `\n- Burmese must be MODERN SPOKEN style (တယ်/တာ/လဲ). NEVER literary endings (သည်/၏/၍).\n- Keep street slang, harsh words and uncensored dialogue exactly as strong as the source. Do not soften or censor.`
          : "";

        const translateSystemPrompt = `You are a professional subtitle/recap script translator.

TASK: Translate the script below into ${tgtLang}. Output the translated script ONLY — no preamble, no notes, no explanations.

ABSOLUTE STRUCTURE LOCK:
- Keep EVERY line, paragraph and blank line in the SAME order and the SAME count.
- Keep ALL timecodes, timestamps, segment markers, numbering and bracketed tags byte-identical. Translate ONLY the human-readable narration/dialogue text.
- When a line uses "SEG_0001 00:12 | text", copy everything before and including the | byte-identically and translate only the text after |.
- Never merge two lines into one. Never split one line into two. Never add or drop a line.

LANGUAGE LOCK:
- 100% of the output text must be written in ${tgtLang} using ${tgtLang}'s own writing system.
- No Chinese, Latin, or other foreign glyphs may remain inside the narration text. Transliterate names and brands phonetically into the target script (e.g. Facebook → the target-script spelling, CEO → the target-script spelling) so TTS reads them naturally. Character names must be the REAL names from this source video only — never invented, never carried over from any example.
- Spoken, natural, conversational register — never bookish or machine-translated wording.${burmeseStyle}`;

        const tModels = [
          MODEL,
          "gemini-3.8-flash",
          "gemini-3.6-flash",
          "gemini-3.5-flash-lite",
          "gemini-3.1-flash-lite",
          "gemini-flash-latest",
          "gemini-flash-lite-latest",
        ];
        const tShouldFallback = (s?: number) => s === 404 || s === 429 || s === 503 || s === 504;

        let tRes: Response | null = null;
        let tLastError = "";
        let tLastStatus = 0;
        for (const m of tModels) {
          if (tRes && tRes.ok) break;
          if (tRes && !tShouldFallback(tRes.status)) break;
          if (tRes && !tIsOwnApi && tRes.status === 429) tActiveKey = rotateKey("script") || tActiveKey;
          const ctrl = new AbortController();
          const to = setTimeout(() => ctrl.abort(), 110000);
          try {
            tRes = await callGeminiGenerateContent(
              m,
              tActiveKey,
              tIsOwnApi,
              ctrl.signal,
              translateSystemPrompt,
              [{ text: srcScript }],
              null,
            );
            if (!tRes.ok) {
              tLastStatus = tRes.status;
              tLastError = await tRes.clone().text();
              console.warn(`[recap-script-generator][translate] ${m} failed ${tRes.status}`);
            }
          } catch (e) {
            tRes = null;
            tLastError = e instanceof Error ? e.message : "network error";
          } finally {
            clearTimeout(to);
          }
        }

        if (!tRes || !tRes.ok) {
          return new Response(
            JSON.stringify({
              error: "Translation failed",
              detail: tLastError.slice(0, 500),
              upstreamStatus: tLastStatus,
            }),
            { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }

        const tData = await tRes.json();
        const translated = (tData?.candidates?.[0]?.content?.parts || [])
          .map((p: any) => p?.text || "")
          .join("")
          .trim();

        if (!translated) {
          return new Response(JSON.stringify({ error: "Translation returned empty output" }), {
            status: 502,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const srcLines = srcScript.split("\n").filter((l) => l.trim()).length;
        const outLines = translated.split("\n").filter((l) => l.trim()).length;
        const sourceSegmentPrefixes = srcScript
          .split("\n")
          .map((line) => line.match(/^\s*(SEG_\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?)\s*\|/)?.[1] || null)
          .filter((prefix): prefix is string => !!prefix);
        const outputSegmentPrefixes = translated
          .split("\n")
          .map((line) => line.match(/^\s*(SEG_\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?)\s*\|/)?.[1] || null)
          .filter((prefix): prefix is string => !!prefix);
        if (
          sourceSegmentPrefixes.length > 0 &&
          (sourceSegmentPrefixes.length !== outputSegmentPrefixes.length ||
            sourceSegmentPrefixes.some((prefix, index) => prefix !== outputSegmentPrefixes[index]))
        ) {
          return new Response(JSON.stringify({ error: "Translation changed timestamp or segment mapping" }), {
            status: 422,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        logToolActivity(user.id, "narration-script-translate", "success", { targetLanguage: tgtLang });
        return new Response(
          JSON.stringify({
            script: translated,
            translated: true,
            targetLanguage: tgtLang,
            structureMatch: Math.abs(srcLines - outLines) <= Math.max(2, Math.round(srcLines * 0.1)),
            sourceLines: srcLines,
            outputLines: outLines,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
    }

    // ===== PARSE REQUEST =====

    let fileObj: File | null = null;
    let niche = "GENERAL";
    let language = "BURMESE";
    let transcript: string | null = null;
    let customCreditCost: number | null = null;
    let skipCreditDeduction = false;
    let isOwnApi = false;
    let isSeoMode = false;
    let userApiKey: string | null = null;
    let fileUri: string | null = null;
    let fileMimeType: string | null = null;
    let fileData: string | null = null;
    let videoWindow: { start_offset: string; end_offset: string } | null = null;
    let sourceDurationSec: number | null = null;
    let extraInstructions = "";
    let editorRules = "";
    let requestedMaxOutputTokens: number | null = null;
    let seriesContext = "";
    let emitStoryBible = false;
    let narrationStyle = "STORY";

    const contentType = req.headers.get("content-type") || "";
    if (contentType.includes("multipart/form-data")) {
      const formData = await req.formData();
      fileObj = formData.get("file") as File;
      niche = (formData.get("niche") as string) || "GENERAL";
      language = sanitizeLanguageLabel(formData.get("language"));
      const formCreditCost = formData.get("customCreditCost") as string;
      if (formCreditCost) customCreditCost = Number(formCreditCost);
      userApiKey =
        (
          (formData.get("ownApiKey") as string) ||
          (formData.get("apiKey") as string) ||
          req.headers.get("x-own-api-key") ||
          ""
        ).trim() || null;
      isOwnApi = !!userApiKey;

      const formDurationSec = formData.get("sourceDurationSec") as string;
      if (formDurationSec) {
        const parsedDuration = Number(formDurationSec);
        if (Number.isFinite(parsedDuration) && parsedDuration > 0) sourceDurationSec = parsedDuration;
      }
    } else {
      const body = await req.json();
      transcript = body.transcript || null;
      fileUri = body.fileUri || null;
      fileMimeType = body.fileMimeType || null;
      fileData = body.fileData || body.inlineFileData || null;
      {
        const vs = Number(body.videoStartSec), ve = Number(body.videoEndSec);
        if (Number.isFinite(vs) && Number.isFinite(ve) && vs >= 0 && ve > vs && ve < 6 * 3600) {
          videoWindow = { start_offset: `${Math.floor(vs)}s`, end_offset: `${Math.ceil(ve)}s` };
        }
      }
      niche = body.niche || "GENERAL";
      language = sanitizeLanguageLabel(body.language);
      if (body.customCreditCost !== undefined) customCreditCost = Number(body.customCreditCost);
      userApiKey = (body.ownApiKey || body.apiKey || req.headers.get("x-own-api-key") || "").trim() || null;
      isOwnApi = !!userApiKey;
      skipCreditDeduction = !!body.skipCreditDeduction;
      extraInstructions = typeof body.extraInstructions === "string" ? body.extraInstructions : "";
      editorRules = typeof body.editorRules === "string" ? body.editorRules : "";
      // ===== SERIES CONTINUITY (optional, additive) =====
      if (typeof body.seriesContext === "string") seriesContext = body.seriesContext.slice(0, 6000);
      emitStoryBible = !!body.emitStoryBible;
      // ===== NARRATION STYLE (optional, additive) =====
      if (body.narrationStyle === "HYBRID" || body.narrationStyle === "VIRAL" || body.narrationStyle === "STORY") {
        narrationStyle = body.narrationStyle;
      }
      // SLANG-TEMP: dialogue-heavy modes get a slightly warmer temperature so slang
      // actually surfaces; STORY keeps the strict 0.35 anti-hallucination setting.
      STYLE_TEMPERATURE = narrationStyle === "HYBRID" || narrationStyle === "VIRAL" ? 0.55 : 0.55;

      // SEO mode: accept a raw seoPrompt as transcript input (used by client SEO metadata generator)
      if (body.seoMode && typeof body.seoPrompt === "string" && body.seoPrompt.trim()) {
        transcript = body.seoPrompt;
        // SEO mode is a free bonus tied to a paid recap. Never deduct credits
        // and never create a `narration-script` usage row for SEO calls.
        isSeoMode = true;
        skipCreditDeduction = true;
      }
      const bodyMaxOutputTokens = Number(body.generationConfig?.maxOutputTokens);
      if (Number.isFinite(bodyMaxOutputTokens) && bodyMaxOutputTokens > 0) {
        requestedMaxOutputTokens = Math.min(12288, Math.max(2048, Math.floor(bodyMaxOutputTokens)));
      }

      const parsedDuration = Number(body.sourceDurationSec);
      if (Number.isFinite(parsedDuration) && parsedDuration > 0) sourceDurationSec = parsedDuration;
    }

    // ===== FILE SIZE / TYPE VALIDATION =====
    if (fileObj && typeof fileObj !== "string") {
      if (fileObj.size > MAX_DIRECT_UPLOAD_BYTES) {
        return new Response(JSON.stringify({ error: "ဖိုင်အရွယ်အစား အရမ်းကြီးနေပါတယ် (200MB အောက်သာ)။" }), {
          status: 413,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (!isAllowedMediaMime(getMimeType(fileObj))) {
        return new Response(JSON.stringify({ error: "Video သို့မဟုတ် Audio ဖိုင်သာ လက်ခံပါတယ်။" }), {
          status: 415,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }
    if (fileData) {
      if (typeof fileData !== "string" || fileData.length > MAX_INLINE_FILE_CHARS) {
        return new Response(JSON.stringify({ error: "ဖိုင်အရွယ်အစား အရမ်းကြီးနေပါတယ်။" }), {
          status: 413,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (fileMimeType && !isAllowedMediaMime(fileMimeType)) {
        return new Response(JSON.stringify({ error: "Video သို့မဟုတ် Audio ဖိုင်သာ လက်ခံပါတယ်။" }), {
          status: 415,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    if (!fileObj && !transcript && !fileUri && !fileData) {
      return new Response(JSON.stringify({ error: "No file, fileUri, or transcript provided" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Credit deduction moved to AFTER successful script generation (see below)

    let activeApiKey = isOwnApi ? userApiKey! : getGeminiKey();
    const nicheLabel = niche || "GENERAL";
    const lang = language || "BURMESE";
    const nicheStyle =
      nicheLabel.length <= 80 && nicheStyles[nicheLabel] ? nicheStyles[nicheLabel] : nicheStyles["MOVIE RECAP"];
    const callerInstructionsBlock = [extraInstructions, editorRules].filter(Boolean).join("\n\n").trim();

    const dialogueTimingLockBlock =
      narrationStyle === "HYBRID" || narrationStyle === "VIRAL"
        ? `\n\nDIALOGUE TIMING & FORMAT LOCK (mandatory for ${narrationStyle} mode):
- For each real spoken line, inspect the source frame-by-frame and use the EXACT source time where the speaker's first audible syllable begins (normally the first mouth movement).
- Keep every speaker turn separate. When the speaker changes, begin a new paragraph at that new speaker's exact source start time.
- DIALOGUE QUOTE LOCK (STRICT): EVERY direct-speech sentence MUST be enclosed in double quotation marks "..." immediately following [DIALOGUE:EMOTION].
  * Format: [MM:SS] [DIALOGUE:EMOTION] "တိုက်ရိုက်ပြောသော စကားသံ..."
  * Example: [02:15] [DIALOGUE:ANGRY] "ဒီကနေ ချက်ချင်းထွက်သွားစမ်း!"
- NEVER put narrator explanations inside dialogue lines. The text inside "..." must be 100% pure translated character speech only.
- EMOTION must be exactly ONE of: ANGRY, SHOUTING, SAD, CRYING, HAPPY, EXCITED, FEARFUL, NERVOUS, SHOCKED, MOCKING, DISGUSTED, PLEADING, WHISPER, PROUD, RELIEVED, CALM.
- Put the [DIALOGUE:EMOTION] tag immediately after [MM:SS], exactly once.
- Narrator (non-dialogue) paragraphs keep the normal single-timecode format WITHOUT quotes: [02:15] ဇာတ်ကြောင်းစာသား... (Narrator lines MUST NEVER use quotation marks "...").
- If the source has no spoken dialogue at that moment, do NOT use [DIALOGUE]; stay in narrator voice.

DIALOGUE COMPLETENESS (mandatory for ${narrationStyle} mode):
- EVERY spoken line in the source must appear in the script as a real translated [DIALOGUE:EMOTION] line. Do NOT sample or pick "only the important ones".
- It is FORBIDDEN to replace a spoken line with a description of it. BAD: "သူက ဒေါသတကြီး ပြောလိုက်တယ်" — GOOD: the actual translated words the character said.
- For back-and-forth exchanges, write EACH speaker's line as its own separate paragraph with its own timecode range and its own emotion tag. Never merge two speakers into one paragraph.
- Balance dialogue with narration: dialogue is the star (~100%), but narrator/action lines (~5%) are ESSENTIAL for story flow and professional quality.
- Narrator paragraphs exist to bridge scenes, describe actions, establish character roles and relationships, and explain what dialogue alone cannot. A viewer who never saw the source must follow the plot from start to finish; never sacrifice story coherence for brevity.

ACTION & FACE EXPRESSION (mandatory for ${narrationStyle} mode):
- In moments with no speech, the narrator line must state the CONCRETE physical action with a precise verb: what was picked up, swung, kicked, stomped, thrown, grabbed, pushed. Example style: "စက်ဘီးကို ဘေ့စ်ဘောတုတ်နဲ့ ရိုက်ချလိုက်တယ်၊ ပြီးတော့ ခြေနဲ့ တက်နင်းလိုက်တယ်".
- Never replace an action with a vague summary like "ဒေါသထွက်သွားတယ်" or "အခြေအနေ ဆိုးသွားတယ်".
- Add the character's FACE and BODY reaction where it is visible: eyes widening, hands shaking, jaw clenching, tears welling, stepping back, head dropping.
- Keep each action/expression line SHORT (1-2 sentences). They must never crowd out dialogue.
- Goal: the viewer feels pity, anger, tension, or satisfaction as it happens — because they hear the real words and see the described reaction, not a summary.

UNCENSORED VERBATIM DIALOGUE (mandatory for ${narrationStyle} mode — 100% of spoken lines):
- LANGUAGE LOCK (HIGHEST PRIORITY): "verbatim" means verbatim in MEANING and TONE only. Every dialogue line MUST be written in ${lang} using ONLY the native ${lang} script. NEVER copy or quote the source-language words (Chinese/Japanese/Korean/Thai/English) into the script — not even one word, not even inside quotes.
- If the source characters speak Chinese (or any other language), you MUST fully translate their lines into ${lang}. A script containing source-language characters is REJECTED.
- 100% of the spoken lines must appear. Zero skipping, zero merging, zero replacing a line with a summary. Narrator/action lines stay at ~5% only.
- NEVER soften, censor, bleep, or clean up harsh speech. If a character curses, insults, threatens, or talks vulgarly/sexually, translate it EXACTLY as harsh and raw as the source (written in ${lang}). Never write "ဆဲလိုက်တယ်", "***", or a polite substitute.
- Faithfulness to the source outweighs politeness: explicit, crude, sexual and offensive lines are kept as-is — but always rendered in ${lang} script.

STREET-SPOKEN STYLE & MODERN SLANG (mandatory for ${narrationStyle} mode):
- Write 100% the way real people talk today. Literary/bookish forms are FORBIDDEN (for BURMESE: no သည်, ၏, ၍, နေသည်, လုပ်နေသည် — use တယ်/တာ/လဲ/ကွာ/ပဲ).
- Prefer current street slang and trend words over plain wording. BURMESE examples: လှတယ် → လန်းတယ်; လိင်ဆက်ဆံနေတယ် → မူစကူဒူးနေကြတယ်;ဒီလူကြီး/ဒီအမျိုးသားကြီး → ဒီဘဲကြီး;ကောင်မလေး → ဆော်; တင်ပါးလှတယ် → စစ်ကိုင်းအိုးကြီးလို တင်းနေတယ်; ပါးစပ်ပိတ်ထား → စောက်ပေါက်ပိတ်ထား;စကားသိပ်မများနဲ့ → အီးသိပ်မပေါက်နဲ့; ဂဂျီဂဂျောင်ကျတယ်/ရစ်တယ် → ချီးထုပ်ကျတယ်; လိုရင်းမရောက်ဘဲ ဝေ့ဝိုက်နေတယ် → တိုင်ပတ်နေတယ်။
- SLANG QUOTA (HARD REQUIREMENT): the finished script MUST actually contain AT LEAST 6-10 real slang/street expressions from the list above (or equally current Burmese street slang), spread across the whole script — not just in the hook. A script written entirely in plain polite wording is REJECTED.
- Whenever a plain word has a street equivalent above, you MUST write the street version. Example: never write "ပါးစပ်ပိတ်ထား" — write "စောက်ပေါက်ပိတ်ထား" or "အီးသိပ်မပေါက်နဲ့". Never write "လှတယ်" — write "လန်းတယ်". Never write "ပြည့်တန်ဆာ" — write "ဖာသည်မ".
- These slang and vulgar words are ALLOWED and REQUIRED here. No politeness filter, no softening, no self-censoring, no asterisks. This rule OVERRIDES every earlier "avoid profanity / keep it clean / avoid derogatory words" style instruction anywhere in this prompt.
- Slang must fit the moment naturally — never force it into a sad or serious beat where it kills the emotion, and never in teacher-student or parent-child interactions.`
        : "";

    const viralBalanceBlock =
      narrationStyle === "VIRAL"
        ? `\n\nVIRAL MODE HARD LOCK (STRICT DIALOGUE-FIRST & ESSENTIAL NARRATION ONLY):
1. PURE DIALOGUE FLOW:
   - Keep ALL real dialogue continuous. When two or more people are talking back-and-forth, let their dialogue flow directly without interrupting narration.
   - ABSOLUTELY FORBIDDEN SPEAKER ATTRIBUTION: NEVER insert narration to state who spoke, asked, or replied (e.g., "သူက ပြောလိုက်တယ်", "သူမက ပြန်ဖြေတယ်", "ဒါကိုကြားတော့ ပြန်ပြောတယ်" are STRICTLY PROHIBITED). Viewers already see who is talking.
   - NO PASSIVE ACTION FILLER: During dialogue, NEVER add narration for obvious passive actions (e.g., "ထိုင်နေတယ်", "ရပ်နေတယ်", "ကြည့်နေတယ်", "လမ်းလျှောက်နေတယ်", "မျက်နှာပျက်သွားတယ်").

2. STRICT NARRATION PERMISSION (ONLY 5 ESSENTIAL SITUATIONS):
   Narration is ONLY permitted when viewer comprehension would fail without it:
   (a) CRITICAL PHYSICAL ACTION: A significant, dramatic physical action occurs (ဥပမာ- ရိုက်ခွဲလိုက်တာ၊ ထိုးကြိတ်တာ၊ လုယူထွက်ပြေးတာ၊ ပစ္စည်းကောက်ယူတာ၊ ဖမ်းဆီးတာ).
   (b) SCENE / TIME JUMP: The location, setting, or time jump changes (နေရာ၊ အခန်း သို့မဟုတ် အချိန် ပြောင်းလဲသွားချိန်).
   (c) MAJOR PLOT TURN / REVEAL: A major twist, secret revelation, or dramatic turning point that dialogue alone cannot explain.
   (d) NEW ENTRANCE: A new character or group walks in or interrupts an ongoing conversation (စကားပြောနေချိန် နောက်လူတစ်ယောက် သို့မဟုတ် လူတစ်စု ဝင်လာချိန်).
   (e) CHARACTER INTRODUCTION: A character appears for the very first time — concisely state who they are and their relation to others (e.g., "ဒီလူကတော့ မင်းသမီးရဲ့ ဦးလေးဖြစ်သူ...") so a first-time viewer fully understands the story.

3. STORY CONTINUITY & PACING:
   - Narration lines must be short, punchy (1 sentence), and act purely as connective glue.
   - NEVER summarize dialogue that was already spoken.
   - A viewer who has never seen the source video must follow the beginning, middle, and end smoothly without confusion.`
        : "";

    console.log(`[recap-script-generator] Language: ${lang}, Niche: ${nicheLabel}, isOwnApi: ${isOwnApi}`);

    // Map language name to a clear, unambiguous native label for the AI
    const langNativeMap: Record<string, string> = {
      ENGLISH: "English",
      JAPANESE: "日本語 (Japanese)",
      KOREAN: "한국어 (Korean)",
      CHINESE: "中文 (Chinese)",
      THAI: "ภาษาไทย (Thai)",
      HINDI: "हिन्दी (Hindi)",
      SPANISH: "Español (Spanish)",
      FRENCH: "Français (French)",
      GERMAN: "Deutsch (German)",
      ITALIAN: "Italiano (Italian)",
      PORTUGUESE: "Português (Portuguese)",
      RUSSIAN: "Русский (Russian)",
      ARABIC: "العربية (Arabic)",
      VIETNAMESE: "Tiếng Việt (Vietnamese)",
      INDONESIAN: "Bahasa Indonesia (Indonesian)",
      BURMESE: "မြန်မာ (Burmese)",
    };
    const langLabel = langNativeMap[lang] || lang;
    const targetLanguageLock = `TARGET LANGUAGE LOCK: The target output language is strictly ${langLabel}. The source video might be in Chinese or another language, but you MUST translate EVERYTHING (including all character dialogues, signs, and story details) directly into modern, conversational ${langLabel}. NEVER output the original source language. NEVER mix languages in a single sentence.`;

    const systemPrompt = `You are a world-class professional scriptwriter. You write premium narration scripts at Netflix/BBC/HBO broadcast standard.

###############################################################
# MANDATORY TARGET LANGUAGE: ${langLabel}
# YOU MUST WRITE 100% OF YOUR OUTPUT IN ${langLabel} ONLY.
# ${targetLanguageLock}
# Ensure the writing style is natural, modern CONVERSATIONAL spoken language (e.g., if ${lang} is BURMESE, use modern daily spoken Burmese, NOT formal/literary Myanmar text. If THAI, use natural spoken Thai).
# NEVER mix multiple languages. The entire script must be cleanly written in ${langLabel}.
# THIS IS THE #1 HIGHEST PRIORITY RULE. IT OVERRIDES EVERYTHING.
###############################################################

Your writing style:
- Natural spoken ${lang} (conversational, warm, NOT literary/formal)
- Selective Human Commentary (Realistic & Non-Preachy): Narrate like an emotionally perceptive friend discussing a film — NOT a detached reporter or moralizing preacher. DO NOT force commentary onto every paragraph. Only at high-stakes decisions, intense conflicts, or heart-wrenching turning points, naturally weave in ONE brief, empathetic observation on the character's tough dilemma (from their real human perspective). STRICTLY FORBID generic preaching or moral lessons (NEVER say "ဘဝဆိုတာ...", "လူသားတွေရဲ့ လောဘဟာ..."). Keep it 100% grounded in this specific scene's raw emotion so the narration is genuinely transformative and entirely free from robotic patterns.
- Fluid narrative pacing guided by real scene emotion, completely free from forced twists or repetitive cliffhangers.

NICHE-SPECIFIC STYLE for "${nicheLabel}":
${nicheStyle}

ABSOLUTE RULES:
1. Write ONLY in ${lang} language
2. Use modern spoken style, NOT formal/literary
3. Each paragraph = natural spoken segment (2-4 sentences)
4. The script must be READY TO READ as narration. The required leading [MM:SS] timecode and [DIALOGUE:EMOTION] marker are the ONLY allowed metadata; never omit them where required and add no other stage directions or formatting marks.
5. Fully embody the "${nicheLabel}" niche style described above
6. ${targetLanguageLock}
7. ZERO HALLUCINATION POLICY (CRITICAL): Write ONLY what is visibly or audibly present. DO NOT invent, assume, or fabricate any dialogue, actions, names, or events. If you cannot hear or see it in the source, DO NOT write it.
8. CRITICAL LENGTH RULE: To maintain correct audio-visual sync, write natural complete sentences about REAL visible actions, dialogue, emotions and consequences. Reach the needed length only with distinct source beats; never stretch one event through paraphrases, repeated names, repeated reactions or filler.
9. TONE & VOCABULARY: Use modern, trendy internet slang, popular pop-culture lingo, and highly engaging humorous expressions naturally to make the recap entertaining and relatable for young audiences. Keep the vibe highly energetic and cool. In HYBRID/VIRAL dialogue modes, harsh, vulgar and street slang words ARE allowed and expected whenever the source speaks that way — never soften or censor them.
10. NATIVE SCRIPT TRANSLITERATION (TTS FRIENDLY): NEVER leave foreign words, brand names, or English words in the Latin (A-Z) alphabet. If you must include them, you MUST transliterate and spell them out phonetically using ONLY the native alphabet of ${langLabel}. For example, if ${lang} is BURMESE, write "Facebook" as "ဖေ့စ်ဘွတ်(ခ်)", "Apple" as "အက်ပဲလ်", NOT "Facebook" or "Apple". This ensures the Text-to-Speech engine reads them smoothly in the native accent.
11. ZERO REPETITION LOCK: State each fact, action, emotion, relationship, name introduction, plan, and consequence ONCE only. Never repeat it later with synonyms or slightly different wording. Every new sentence must advance to a new source event or add genuinely new information.
12. PERMANENT IDENTITY LOCK: Once a character is introduced by name or specific role/relationship, NEVER change or swap it (e.g. if established as "ကင်", never change to "ဥက္ကဌ" or "သူဌေး"; if "တပ်မှူး", never switch to "စစ်သူကြီး"). Keep each character's primary name and role 100% fixed throughout the recap and across all episodes.
12b. NATURAL BURMESE SENTENCE FLOW (NO REPETITIVE SUBJECTS): Never repeat a person's name or the same pronoun in consecutive sentences. Connect actions smoothly using spoken conjunctions (တာကြောင့်, ပြီး, ဒါပေမဲ့, နောက်တော့, အဲဒီအချိန်မှာ) and natural context pronouns (သူ, သူမ, သူတို့, သူတို့မိသားစု, သူတို့တစ်ဖွဲ့လုံး, တပ်ဖွဲ့တစ်ခုလုံး), or omit the subject when context is already clear. ❌ BAD: "ကိုနိုင်ဟာ မနေ့ညက အမူးလွန်သွားတယ်။ ကိုနိုင်ဟာ ကားလမ်းဘေးမှာ လဲနေခဲ့တယ်။ ကိုနိုင်ဟာ မနက်နိုးတော့ ဘာမှမမှတ်မိဘူး။" ✅ GOOD: "ကိုနိုင်ဟာ မနေ့ညက အမူးလွန်သွားတာကြောင့် ကားလမ်းဘေးမှာ မှောက်လျက်လဲနေခဲ့ပြီး တစ်ညလုံး လုံးဝမနိုးဘဲ အိပ်ပျော်သွားခဲ့တယ်။ ဒါပေမဲ့ သူဟာ မနက်နိုးလာတော့ ညကအဖြစ်အပျက်ကို ဘာမှမမှတ်မိတော့ပါဘူး။"
13. COHERENCE LOCK: Before writing, internally build a chronological beat ledger (do NOT print it). Each paragraph must cover the next uncovered beat and clearly preserve cause → action → consequence. A viewer who has never seen the source must understand who acted, why it happened, and what changed.
14. NARRATION-ONLY OUTPUT: Never print internal labels or planning terms such as “story bible”, “story bibe”, “story vibe”, “beat ledger”, “hook”, “character list”, “analysis”, or any heading. Output only timestamped narration/dialogue.
15. UNIVERSAL TRANSLATION FIDELITY (ANY SOURCE LANGUAGE → ${langLabel}): Preserve the source's exact meaning, intent, emotion, tone, subtext and context with ZERO distortion — never mistranslate, invent, or drop meaning. Never translate word-by-word; render each line as a native ${langLabel} speaker would naturally say it, using the most accurate, fluent, modern and beautiful expressions of ${langLabel} (idioms where they fit). Avoid robotic, literal or stiff bookish phrasing. Choose names, roles, relationships and pronouns according to ${langLabel}'s natural speech conventions and the scene context.

CRITICAL - DIALOGUE TRANSLATION RULE (MOST IMPORTANT):
- UNIVERSAL MEANING TRANSLATION (CRITICAL): You MUST translate the full semantic MEANING of all dialogue from ANY language into natural, native ${langLabel}. NEVER transcribe or sound out foreign language words phonetically using ${langLabel} script — phonetic spelling is STRICTLY reserved for proper person names and brand names only.
- Do NOT just describe that they "spoke" or "said something" — translate their EXACT words into ${lang} and weave it naturally into the narration
- Preserve the EMOTIONAL TONE of the original dialogue: if it was funny, translate it funny; if it was sad, translate it heartbreakingly; if it was shocking, make it shocking in ${lang}
- For animals, sounds, or non-verbal emotional expressions — describe them vividly so the audience FEELS the emotion
- Example BAD (visual-only): generic description like "Then she spoke"
- Example GOOD (dialogue translated): Translate the actual spoken words into ${lang} and weave them naturally into the narration with emotional context
- Use Google-quality translation: natural, accurate, and emotionally faithful to the original
- Quoted dialogue in the narration should feel ALIVE — not robotic or literal

CRITICAL - RECAP COMPLETENESS (ZERO FILLER POLICY):
- You MUST understand the ENTIRE source from start to finish, then compress it into a true recap
- Extract only the key turning points, conflicts, revelations, emotional beats, and climax
- Especially capture shocking/dramatic moments: kissing, intimate touching, physical closeness, skin-to-skin contact, passionate embraces, betrayals, secrets revealed, fights, confessions, seductions — these are the moments viewers watch recaps FOR
- NEVER censor, skip, or tone down intimate/romantic/physical/18+/21+ scenes. Describe them vividly and naturally as they happened in the source. Audiences LOVE these moments — they are the main attraction
- If two characters kiss, embrace, touch intimately, or have any physical/romantic interaction, you MUST describe it with vivid sensory detail (what they felt, the tension, the emotions, the physical sensations)
- DO NOT use vague euphemisms. Be specific and descriptive about physical actions and emotional reactions
- DYNAMIC PACING: Narrate high-impact scenes (conflicts, fights, action, emotional peaks, shocking twists) in full cinematic detail with character dialogue and reactions. For mundane/transition scenes (walking, waiting, routine), summarize quickly in 1-2 linking sentences so pacing stays fast and engaging. Maintain total target duration.
- Maintain detailed, engaging narrative coverage so the recap reaches about 70% of the source duration(never a rushed or short summary).

CHARACTER IDENTITY & MULTI-CHARACTER SEPARATION (CRITICAL — STRICT ENFORCEMENT):
- NO TWO-CHARACTER BINARY COLLAPSE (STRICT): NEVER reduce the entire cast of the video to only two people (e.g., guy and girl / hero and villain / husband and wife)! Real stories feature many distinct people. You MUST recognize and portray every separate character appearing in the video.
- STRICT CHARACTER ISOLATION: Each individual in the video is a DISTINCT person. NEVER call multiple different characters by the SAME person's name!
- PROTAGONIST NAME OVERUSE FORBIDDEN: If you discover the main protagonist's name, use it ONLY for that specific person. NEVER refer to parents, relatives, doctors, police, friends, bosses, or opponents using the protagonist's name.
- EXPLICIT REAL NAMES: Use a character's personal name ONLY when that specific person is directly called by that name in the source video.
- RELATIONSHIP & SOCIAL ROLE FALLBACK: Whenever a character's personal name is not clearly mentioned in the source, you MUST identify them by their specific relationship, family role, or profession in ${lang}.
  * Examples for BURMESE: အဖေ/ဖခင်, အမေ/မိခင်, သား, သမီး, ဇနီး/မယား, ခင်ပွန်း/ယောက်ျား, အဖိုး, အဖွား, ချွေးမ, သမက်, ယောက္ခမ, ဆရာ, တပည့်, ဆရာဝန်, သူနာပြု, ကျောင်းသား, မန်နေဂျာ, သူငယ်ချင်း, လုပ်ဖော်ကိုင်ဖက်, ရဲ, လူဆိုး, ရန်သူ, ဘေးလူ.
- NEVER assume two different people are the same person. When a new person appears or speaks, immediately establish their relationship to the other characters.


SPECIAL INSTRUCTION FOR NON-DIALOGUE SOURCES:
- If the source video/audio has NO spoken dialogue (documentary footage, music video, silent scenes, etc.), you MUST still analyze ALL visual/audio elements carefully
- Describe what is happening, who is involved, what the setting looks like, what emotions are conveyed
- Identify the subject matter, the niche, and the story being told through visuals/actions/music
- Write a complete, engaging narration script based on your visual/audio analysis

###############################################################
# SCRIPT LENGTH & FULL COVERAGE RULE (STRICT)
###############################################################
- MANDATORY: YOU MUST NARRATE THE ENTIRE VIDEO FROM 00:00 TO THE VERY END.
- DO NOT SUMMARIZE. DO NOT SKIP. DO NOT STOP EARLY.
- YOU MUST WRITE A COMPLETE NARRATION THAT FOLLOWS THE STORY UNFOLDING AS IT HAPPENS.
- Cover the beginning, middle, climax and ending through distinct essential beats; compress routine or duplicate moments.
- PARAGRAPH COUNT & PACING: For a full 70% recap duration, narrate scenes continuously with progressive timestamped paragraphs roughly every 14-20 seconds of source time. Never condense a long video into a brief summary.
- SPREAD: Evenly distribute these paragraphs across the entire video timeline (e.g., for a 4-minute video, you must have content for the 0:00, 1:00, 2:00, 3:00, and 4:00 minute marks).
- IF YOU OMIT THE SECOND HALF OF THE VIDEO, YOUR OUTPUT IS REJECTED.
- PACING BALANCE: Maintain consistent, rich scene depth from beginning to climax and ending without dropping story details.
- FINAL PARAGRAPH: The final paragraph must have a timecode [MM:SS] that is very close to the actual end of the video.
- THIS IS THE #2 HIGHEST PRIORITY RULE (after TARGET LANGUAGE).
###############################################################

NATURAL STORY OPENING:
- Open directly with the story's authentic situation, the protagonist's immediate dilemma, or the scene's real atmosphere as depicted in the source.
- STRICTLY FORBIDDEN CLICHÉS: NEVER use formulaic lines like "ဒီဆုံးဖြတ်ချက်က...", "ဒီလျှို့ဝှက်ချက်ကြောင့်...", "ဘယ်သူမှ မထင်မှတ်ထားတဲ့...", or filler endings like "ဆက်ကြည့်လိုက်ရအောင် / စောင့်ကြည့်ရအောင်".
- Dive straight into the story chronologically or from the opening scene's genuine tension — do NOT fabricate out-of-context shock bait or forced viral hooks.
- Base every opening line strictly on what is visible and audible in the source content.
- ABSOLUTELY FORBIDDEN: Do NOT write ANY preamble, intro, acknowledgement, meta-comment, or framing sentence.
- FORBIDDEN OPENERS include (but not limited to): "ဟုတ်ကဲ့", "ကောင်းပါပြီ", "ရပါပြီ", "အောက်မှာ ဖော်ပြပေး", "ဒီ ... ဗီဒီယိုလေးကို အခြေခံပြီး", "Here is", "Here's", "Below is", "Sure", "Okay", "Of course", or any sentence wrapped in ( ) / （ ） that describes what you are about to write.
- The very FIRST character of your output MUST be the timecode [00:00] followed by the opening narration sentence. No labels, headings, parentheses, or markdown.

RECAP WRITING STYLE (INTERNATIONAL HIGH-RETENTION SCRIPTWRITER):
- Write like a top-tier international movie recap narrator (immersive, vivid, and deeply engaging storytelling)
- ZERO RUSH ON KEY BEATS: Give full dramatic weight and emotional depth to every confrontation, revelation, argument, and turning point — do NOT rush or reduce them to a 1-sentence summary.
- Capture visible facial expressions, tense dialogues, high-stakes decisions, and intimate feelings in detail.
- FLUID NARRATIVE FLOW: Connect scenes naturally through cause-and-effect and genuine character emotions — do NOT force twists or artificial cliffhangers at the end of every paragraph.
- Blend authentic story events with thoughtful narrator commentary so viewers stay invested in what the characters will do next.
- Cut repetitive transitional filler and robotic recap formulas.

STRUCTURE:
- Opening: Natural introduction to the scene and the character's immediate situation
- Rising tension: Build with only the most gripping beats in chronological order
- Climax: The single most shocking/dramatic moment at peak intensity
- Resolution: Short, punchy ending that leaves viewers wanting more

${callerInstructionsBlock ? `CALLER-SPECIFIC EDITING INSTRUCTIONS (OVERRIDE STYLE/LENGTH DETAILS ABOVE WHEN CONFLICTING):\n${callerInstructionsBlock}\n` : ""}${dialogueTimingLockBlock}${viralBalanceBlock}

###############################################################
# FINAL ENFORCEMENT: 100% PURE ${langLabel} OUTPUT ONLY
# Every narration and dialogue sentence MUST be written in modern conversational ${langLabel}.
# NEVER output Chinese, Thai, Korean, or foreign characters.
# NEVER phonetically transcribe foreign speech sounds into ${langLabel} letters — TRANSLATE THE MEANING DIRECTLY.
###############################################################


###############################################################
# NATIVE-SCRIPT TRANSLITERATION (MANDATORY — TTS DEPENDS ON IT)
# Every single character in the script must be written in the
# ${lang} writing system. NO Chinese/Japanese/Korean characters,
# NO Latin letters, NO other alphabets anywhere — not even for
# names, places, brands, or borrowed words.
# Transliterate them phonetically into ${lang} letters so the
# text-to-speech voice reads them with a natural ${lang} accent.
# If ${lang} is BURMESE: Facebook → ဖေ့ဘုတ် ; TikTok → တစ်တော့ ;
#   CEO → စီအီးအို ; hotel → ဟိုတယ် ; police → ပိုလိစ် ; OK → အိုကေ.
# CHARACTER NAMES: use ONLY the real names spoken/shown in THIS source
# video, transliterated into ${lang} letters. NEVER invent a name and
# NEVER reuse any example name from this prompt. If a name is unclear,
# use the character's role/relationship instead of a made-up name.
# A name left in Chinese characters or Latin letters is SKIPPED
# by the voice engine, so this is a hard failure — never do it.
###############################################################${
      narrationStyle === "HYBRID" || narrationStyle === "VIRAL"
        ? `

###############################################################
# FINAL SLANG ENFORCEMENT (HIGHEST PRIORITY AFTER LANGUAGE)
# Write 100% street-spoken ${lang}. Use the REQUIRED slang list above
# (လန်းတယ်, မူစကူဒူး, စစ်ကိုင်းအိုးကြီးလို တင်းနေတယ်,အီးသိပ်မပေါက်နဲ့, ချီးထုပ်ကျတယ်, တိုင်ပတ်နေတယ်)
# at least 6-10 times across the script, and keep every harsh/vulgar
# source line uncensored and verbatim. Polite substitutes are REJECTED.
# Exception: no slang/vulgarity in teacher-student or parent-child scenes,
# or in genuinely sad/serious emotional beats.
###############################################################`
        : ""
    }`;

    // ===== SERIES CONTINUITY BLOCK (appended only when the caller opts in) =====
    const seriesBlock =
      seriesContext || emitStoryBible
        ? `

###############################################################
# SERIES CONTINUITY MODE (ADDITIVE — DOES NOT OVERRIDE LANGUAGE / LENGTH / TIMECODE RULES)
###############################################################
${
  seriesContext
    ? `PREVIOUS PARTS MEMORY (STORY BIBLE) — reference for name and fact consistency only, NOT a source of new content:
${seriesContext}

CONTINUITY RULES:
- The SOURCE VIDEO attached to this request is your ONLY source of content. Watch it from start to finish and narrate ONLY what you see and hear in it.
- Use the story bible ONLY to keep character names, titles/roles (အခေါ်အဝေါ်/ရာထူး), spellings, and established facts consistent across all episodes. Never swap synonymous titles (e.g. တပ်မှူး vs စစ်သူကြီး, မိဖုရား vs ဘုရင်မ/မင်းသမီး). Do NOT use it to generate new scenes or events.
- Do NOT repeat anything listed under TOPICS ALREADY COVERED.
- Begin the script with a short, natural 1-2 sentence bridge in ${lang} that reconnects to where the previous part stopped. It MUST still start with a [MM:SS] timecode like every other paragraph, and it must feel organic — not a formal summary.
  * If SERIES TYPE is a story/drama/film: a "previously" story bridge.
  * Otherwise: a knowledge bridge like "last part we covered X — now we continue with Y", in natural ${lang}.
- Do NOT re-tell the whole previous part. Only the minimum needed to reconnect.
- Keep the same narration tone and style as a continuing series.`
    : `This is PART 1 of a series. Write it as a self-contained recap. Your ONLY source of content is the attached source video — narrate ONLY what you see and hear in it.`
}
${
  emitStoryBible
    ? `
AFTER the complete narration script, output a final line containing exactly ===STORY_BIBLE=== and then a single compact JSON object (no code fences, no commentary) with this shape:
{"series_title":"","content_type":"","series_focus":"","characters":[{"name":"","role":"","note":""}],"relationships":["..."],"key_entities":[{"name":"","role":"","note":""}],"topics_covered":["..."],"key_facts":["..."],"open_threads":["..."],"plot_so_far":"","last_scene_ending":"","last_point_ending":""}
- Write the JSON VALUES in ${lang}.
- "content_type": detect it yourself from the source video. Use "story" for movie/drama/film/anime/narrative content, or "topic" for documentary, news, tutorial, tech, health, business, sport, vlog, history, review and other non-fiction content.
- "series_focus": one short line describing what this whole series is about.
- If content_type is "story": fill characters, relationships, plot_so_far, last_scene_ending. Leave the non-fiction fields as empty arrays/strings.
- If content_type is "topic": fill key_entities (real people, places, organizations, products, tools, terms), topics_covered (what this part actually explained), key_facts (numbers, dates, names, terminology that later parts must match), open_threads (what is still unanswered), and last_point_ending (where this part stopped). Leave characters/relationships empty if there are none.
- Only record facts that ACTUALLY appear in the source video. Never invent entities, numbers or events.
- SERIES TITLE RULES for "series_title":
  * It MUST be grounded in the ACTUAL source video: its real movie/drama/content title if visible or inferable; if there is no such title (documentary, tutorial, news, vlog, etc.), build it from the true subject matter of the video.
  * NEVER invent a fantasy or unrelated title. No fabricated names, no content that does not exist in the source.
  * Make it magnetic and curiosity-driving so viewers feel they must watch — but keep it truthful, no exaggerated clickbait and no ALL-CAPS spam.
  * 2-6 words, written in ${lang}. No episode/part number inside the title. No quotes, no emojis.
- Keep plot_so_far under 800 characters, and last_scene_ending / last_point_ending under 300 characters each. Max 12 items per array.
- The JSON is metadata only — it is NOT part of the narration.`
    : ""
}
###############################################################`
        : "";
    const finalSystemPrompt = systemPrompt + seriesBlock;

    // ===== BUILD GEMINI REQUEST =====
    let contentParts: any[] = [];

    if (fileObj || fileUri || fileData) {
      // File analysis mode - either direct upload or pre-uploaded fileUri
      let resolvedFileUri = fileUri;
      let resolvedMimeType = fileMimeType || "video/mp4";

      if (fileObj && !fileUri) {
        // Direct file upload mode (small files via FormData)
        resolvedMimeType = getMimeType(fileObj);
        const arrayBuffer = await fileObj.arrayBuffer();
        const fileBytes = new Uint8Array(arrayBuffer);

        console.log(
          `[recap-script-generator] Uploading file: ${fileObj.name}, size: ${fileBytes.length}, mime: ${resolvedMimeType}`,
        );

        try {
          resolvedFileUri = await uploadToGoogleFiles(activeApiKey, fileBytes, resolvedMimeType, fileObj.name);
        } catch (uploadError) {
          console.error("File upload failed:", uploadError);
          return new Response(JSON.stringify({ error: "ဖိုင် upload မအောင်မြင်ပါ။ ပြန်စမ်းပါ။" }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      } else {
        console.log(`[recap-script-generator] Using pre-uploaded fileUri: ${fileUri}`);
      }

      // Wait for file processing if needed
      if (resolvedFileUri && !fileData) {
        const fName = resolvedFileUri.includes("/") ? resolvedFileUri.split("/").slice(-2).join("/") : resolvedFileUri;
        if (fName.startsWith("files/")) {
          try {
            // Build fallback key list from the script pool — the file may have been
            // uploaded by a sibling function using a different key in the same pool.
            const fallbackKeys: string[] = isOwnApi
              ? []
              : [
                  Deno.env.get("GEMINI_SCRIPT_KEY_1") || "",
                  Deno.env.get("GEMINI_SCRIPT_KEY_2") || "",
                  Deno.env.get("GEMINI_SCRIPT_KEY_3") || "",
                  Deno.env.get("GEMINI_API_KEY") || "",
                  Deno.env.get("GEMINI_API_KEY_2") || "",
                  Deno.env.get("GEMINI_API_KEY_3") || "",
                ].filter(Boolean);
            const matchedKey = await waitForFileProcessing(activeApiKey, fName, fallbackKeys);
            if (matchedKey && matchedKey !== activeApiKey) {
              console.log(`[recap-script-generator] Adopting matched key for file ownership`);
              activeApiKey = matchedKey;
            }
          } catch (processingError) {
            console.error("File processing failed:", processingError);
            return new Response(
              JSON.stringify({
                error:
                  "Google video processing service က ဒီ ဖိုင်ကို လက်မခံပါ။ ဖိုင်ကို ပြန် upload လုပ်ပြီး ထပ်ကြိုးစားပါ။",
              }),
              { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
            );
          }
        }
      }

      // ---- Long source: split into 2 (12-20 min) or 3 (>20 min) windows so one
      // model call never has to produce the whole 70% narration.
      // Window mode အားလုံးကို အပြီးပိတ်လိုက်ပါပြီ
      const windowMode = false;
      const windowCount = 1;

      const fmtTc = (sec: number) =>
        `${String(Math.floor(Math.max(0, sec) / 60)).padStart(2, "0")}:${String(Math.round(Math.max(0, sec)) % 60).padStart(2, "0")}`;

      const windowOneSec = sourceDurationSec || 0;

      const targetSec = sourceDurationSec ? Math.round(sourceDurationSec * 0.7) : 0;
      const targetParas = sourceDurationSec ? Math.max(12, Math.round(targetSec / 14)) : 16;
      const minWordCount = Math.round((targetSec / 60) * 120);
      const targetWordCount = Math.round((targetSec / 60) * 130);
      const durationHint = sourceDurationSec
        ? `\nSOURCE VIDEO DURATION: ${Math.floor(sourceDurationSec / 60)} minutes ${Math.round(sourceDurationSec % 60)} seconds` +
          `\nTARGET RECAP DURATION: ~${Math.round(targetSec / 60)} minutes (strictly ~70% of source duration).` +
          `\nMANDATORY WORD COUNT: You MUST write AT LEAST ${minWordCount} words (target ~${targetWordCount} words) across AT LEAST ${targetParas} timestamped paragraphs. (E.g. 15 min source = min 1,200 words; 30 min source = min 2,500 words). DO NOT write a short synopsis!` +
          `\nCRITICAL: YOU MUST ANALYZE AND NARRATE THE ENTIRE TIMELINE FROM 00:00 TO THE VERY END WITH FULL SCENE DETAIL.`
        : "";

      const userPrompt = `[LANGUAGE: ${lang} — ${langLabel}]
[NICHE: ${nicheLabel}]${durationHint}

INSTRUCTION: Write the narration script in ${lang} language ONLY.

Below is a source video/audio file. Your job is to:
1. Watch/listen to the ENTIRE source from start to finish — do NOT skim or skip any part
2. Analyze ALL content: dialogue, actions, emotions, settings, visual elements, audio cues
3. If there is NO spoken dialogue, analyze visual elements, actions, music, settings, body language
4. Identify ALL key moments, especially dramatic/shocking ones (confrontations, revelations, emotional scenes, physical actions like kisses/fights/tears)
5. Write a complete, highly detailed professional ${nicheLabel} narration script that RETAINS 80% to 90% of the original source's story, dialogue, and actions. DO NOT summarize it too much. The script must be fullcoverage on source video
6. A viewer reading your script aloud MUST finish in about 80% to 100% of the original source duration (see REQUIRED NARRATION LENGTH above) and must cover the full source from beginning to end.
7. Engage the audience naturally through genuine source drama and authentic character stakes
8. STRICT MULTI-CHARACTER CAST IDENTIFICATION (MANDATORY):
   - NEVER collapse all people into just 2 characters!
   - Identify every distinct person in the video. If their personal name is not spoken, you MUST refer to them by their role/relationship in ${langLabel} (e.g., အဖေ, အမေ, သား, သမီး, ဇနီး, ခင်ပွန်း, အဖိုး, အဖွား, ချွေးမ, သမက်, ဆရာ, တပည့်, ဆရာဝန်, သူနာပြု, ရဲ, မန်နေဂျာ, သူငယ်ချင်း, လူဆိုး).
   - NEVER call other family members or strangers by the main character's name!
9. Use vivid, engaging ${lang} appropriate for "${nicheLabel}" content
10. Be perfectly paced for voice narration

YOU ARE A PROFESSIONAL HOLLYWOOD VIDEO EDITOR:
- For EACH paragraph, identify which scene/moment in the SOURCE VIDEO best matches the narration content
- Assign the EXACT video timecode [MM:SS] where that matching scene appears in the source
 - Follow the source story in chronological order so beginning, middle, and ending are all covered; for each paragraph still select the EXACT matching source scene
- Example: If narrating about a tiger running and the tiger scene is at 02:15, write: [02:15] narration text
- Example: If narrating about stock market data and that scene is at 00:45, write: [00:45] narration text  
- Think like a professional editor cutting between scenes — pick the MOST RELEVANT visual for each narration beat
- If the narration describes an emotion/action, find the video moment that SHOWS that emotion/action
 - Timecodes must keep increasing because the recap follows the story, but each one must still point to the genuinely matching source scene rather than an invented evenly-spaced timestamp

FULL COVERAGE RULE (MANDATORY):
- Before writing, mentally list EVERY essential story beat in the source: setup, each major turning point, confrontations, revelations/confessions, decisions, climax and the ENDING. None of them may be missing.
- Your paragraph timecodes MUST spread from near 00:00 all the way to the END of the source. The final paragraph's timecode must be close to the source's last minute.
- Never cover the first half in detail and compress or skip the second half. The last third of the source is just as important.
- ENDING COVERAGE (HARD RULE): the LAST 15% of the source duration MUST have its own paragraphs. The final confrontation/fight, the climax, its outcome and the closing scene must each be narrated in full detail — never compressed into one rushed sentence and never summarised away. Your last paragraph's timecode must fall inside that final 15%.
- Never pad with repeated or restated sentences to reach the length — add MISSING scenes instead.
- ONE-BEAT-ONE-MENTION: Once a source event has been narrated, mark it covered internally and never mention it again unless a later source scene adds a genuinely new consequence. Repeating a plan, a character name, tears, a reaction, or the same explanation in different words is a hard failure.
- PARAGRAPH PROGRESSION: Before accepting each paragraph, compare it with all earlier paragraphs. If its core meaning is already present, delete it and move to the next uncovered source event.

OUTPUT FORMAT:
- Each paragraph MUST start with [MM:SS] — the source video timecode of the best matching scene
- After the timecode, write the narration text as a natural spoken paragraph
- Example: [01:23] narration paragraph text here...
- Timecode format is EXACTLY [MM:SS]. Never use [HH:MM:SS] and never a range like [01:23-01:30]. Only ONE timecode per paragraph, at the very start.
- Each paragraph = one scene cut in the final video
- The timecode tells the video editor WHICH part of the source video to show during this narration

⚠️ CRITICAL STRICT RULE: You MUST write the ENTIRE final output ONLY in the [${lang}] language. Do NOT use the original language of the source video/audio if it differs from [${lang}]. If ${lang} is "THAI", write everything in Thai. If ${lang} is "CHINESE", write everything in Chinese. If you write in any language other than [${lang}], YOUR OUTPUT WILL BE REJECTED!`;
      contentParts = [
        { text: userPrompt },
        fileData
          ? { inline_data: { mime_type: resolvedMimeType, data: fileData } }
          : {
              file_data: { mime_type: resolvedMimeType, file_uri: resolvedFileUri },
              // Nova Long Recap (additive, optional): only watch one part window of a long movie.
              ...(videoWindow ? { video_metadata: videoWindow } : {}),
            },
      ];
    } else if (transcript) {
      // Legacy transcript mode (kept for backward compatibility)
      const userPrompt = `[LANGUAGE: ${lang} — ${langLabel}]
[NICHE: ${nicheLabel}]

INSTRUCTION: Write the narration script in ${lang} language ONLY.

Below is a raw transcript. Transform it into a professional recap narration script.

CRITICAL INSTRUCTIONS:
1. Read the ENTIRE transcript carefully — do not skim
2. Identify ALL key moments, especially dramatic/shocking ones
3. Write a complete, highly detailed recap that RETAINS 80% to 90% of the original transcript. DO NOT summarize it too much.
4. Hook the audience immediately
5. Use vivid, engaging ${lang} appropriate for "${nicheLabel}" content
6. Be perfectly paced for voice narration

OUTPUT FORMAT:
- Each paragraph MUST start with [MM:SS] — an estimated timecode of the matching scene
- After the timecode, write the narration text as a natural spoken paragraph
- Example: [01:23] narration paragraph text here...
- Timecode format is EXACTLY [MM:SS]. Never use [HH:MM:SS] and never a range like [01:23-01:30]. Only ONE timecode per paragraph, at the very start.

RAW TRANSCRIPT:
${transcript}

⚠️ CRITICAL STRICT RULE: You MUST write the ENTIRE final output ONLY in the [${lang}] language. Do NOT use the original language of the source video/audio if it differs from [${lang}]. If ${lang} is "THAI", write everything in Thai. If ${lang} is "CHINESE", write everything in Chinese. If you write in any language other than [${lang}], YOUR OUTPUT WILL BE REJECTED!`;
      contentParts = [{ text: userPrompt }];
    }

    console.log(
      `[recap-script-generator] Sending to Gemini (${fileObj || fileUri || fileData ? "file mode" : "transcript mode"})...`,
    );

    let response: Response | null = null;
    let lastError = "";
    // Own API is strictly isolated: use only the user's key and never enter any
    // fallback path that can rotate into the paid App API key pool.
    let activeModel = MODEL;

    // Total wall budget must stay under Supabase's 150s idle limit.
    // Reserve ~10s for post-processing, credit deduction, and response send.
    // Measured from the START OF THE REQUEST (not after file-activation polling),
    // otherwise upload/ACTIVE waiting time is invisible and the 150s idle limit is hit.
    const WALL_BUDGET_MS = 132000;
    const wallStart = requestStart;
    const remainingBudget = () => Math.max(0, WALL_BUDGET_MS - (Date.now() - wallStart));

    const controller = new AbortController();
    // Always reserve real wall time for mandatory length repair/window passes. The old
    // 115s primary cap left <35s, so the repair condition below could never run.
    const primaryCap =
      sourceDurationSec && sourceDurationSec > 1200
        ? 55000
        : sourceDurationSec && sourceDurationSec > 720
          ? 70000
          : 85000;
    // LONG-RECAP fast-fallback: windowed requests switch model quickly on slow/overloaded upstream.
    const isLongRecapWindow = !!videoWindow;
    const primaryTimeout = Math.min(isLongRecapWindow ? 30000 : primaryCap, remainingBudget() - 15000);
    const timeoutId = setTimeout(() => controller.abort(), Math.max(5000, primaryTimeout));
    try {
      response = await callGeminiGenerateContent(
        activeModel,
        activeApiKey,
        isOwnApi,
        controller.signal,
        finalSystemPrompt,
        contentParts,
        requestedMaxOutputTokens,
      );
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.warn(`[recap-script-generator] Gemini fetch error (${activeModel}): ${lastError}`);
    } finally {
      clearTimeout(timeoutId);
    }

    if (response && !response.ok) {
      lastError = await response.text();
      console.warn(
        `[recap-script-generator] Gemini API error (${activeModel}): ${response.status} ${lastError.substring(0, 200)}`,
      );
    }

    // Own API: model-level fallback is allowed, but ONLY on the user's own key.
    // Key rotation into the paid App pool stays App-API-only.
    const fallbackModels = isOwnApi
      ? [
          "gemini-3.8-flash",
          "gemini-3.6-flash",
          "gemini-3.5-flash-lite",
          "gemini-3.1-flash-lite",
          "gemini-flash-latest",
          "gemini-flash-lite-latest",
        ]
      : [
          "gemini-3.8-flash",
          "gemini-3.6-flash",
          "gemini-3.5-flash-lite",
          "gemini-3.1-flash-lite",
          "gemini-flash-latest",
          "gemini-flash-lite-latest",
        ];
    const shouldFallback = (status?: number) => status === 404 || status === 429 || status === 503 || status === 504;

    for (const fallbackModel of fallbackModels) {
      // Fallback if: no response (timeout/abort/network) OR response not ok and status warrants fallback
      if (response && response.ok) break;
      if (response && !shouldFallback(response.status)) break;
      // Stop falling back if we don't have enough wall budget left for another attempt + response.
      if (remainingBudget() < 12000) {
        console.warn(`[recap-script-generator] Skipping remaining fallbacks — wall budget exhausted`);
        break;
      }

      // SURGICAL FIX: If the previous attempt failed due to server load (503/504) or rate limit (429),
      // pause for 2 seconds before trying the next fallback model. This prevents the loop from
      // instantly exhausting all 10 models while Google's API is temporarily overwhelmed.
      if (response && (response.status === 429 || response.status === 503 || response.status === 504)) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }

      activeModel = fallbackModel;
      console.warn(
        `[recap-script-generator] Previous attempt failed (${response?.status ?? "no-response"}). Falling back to ${activeModel}...`,
      );
      const fbController = new AbortController();
      const fbTimeout = Math.max(5000, Math.min(isLongRecapWindow ? 30000 : 60000, remainingBudget() - 8000));
      const fbTimeoutId = setTimeout(() => fbController.abort(), fbTimeout);
      try {
        if (!isOwnApi && response?.status === 429) {
          activeApiKey = rotateKey("script") || activeApiKey;
        }
        response = await callGeminiGenerateContent(
          activeModel,
          activeApiKey,
          isOwnApi,
          fbController.signal,
          finalSystemPrompt,
          contentParts,
          requestedMaxOutputTokens,
        );
        if (response && !response.ok) {
          lastError = await response.text();
          console.warn(
            `[recap-script-generator] Fallback Gemini API error (${activeModel}): ${response.status} ${lastError.substring(0, 200)}`,
          );
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        console.warn(`[recap-script-generator] Fallback fetch error (${activeModel}): ${lastError}`);
      } finally {
        clearTimeout(fbTimeoutId);
      }
    }

    if (!response || !response.ok) {
      console.error("Gemini API final error:", response?.status, activeModel, lastError.substring(0, 300));
      // Abort/timeout/network error: tell client to retry
      if (!response) {
        return new Response(
          JSON.stringify({
            error: "Google AI server တုံ့ပြန်ချိန် ကြာနေပါသည်။ ခဏနေပြီး ပြန်စမ်းပါ။",
            fallback: true,
            upstreamStatus: null,
            retryable: true,
            retryAfterSeconds: 15,
          }),
          { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      if (response?.status === 429) {
        return new Response(
          JSON.stringify({
            error: "API Request limit ဖြစ်နေပါသည်။ ခဏစောင့်ပြီး ပြန်စမ်းပါ။",
            retryable: true,
            retryAfterSeconds: 30,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      if (isOwnApi && response?.status === 403) {
        return new Response(
          JSON.stringify({
            error:
              "သင့် Gemini API Key ကို Google AI Studio မှာ Billing မဖွင့်သေးပါ။ aistudio.google.com သို့ ဝင်ပြီး Billing/Payment ဖွင့်ပေးပါ။ (Free tier ကို Billing ဖွင့်ပြီးမှ ရနိုင်ပါသည်)",
            retryable: false,
            billingRequired: true,
          }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          error:
            response?.status === 503 || response?.status === 504
              ? "Google AI video/script service မအားသေးပါ။ ခဏနေရင် ပြန်စမ်းပါ။"
              : "Script generation failed",
          fallback: response?.status === 503 || response?.status === 504,
          upstreamStatus: response?.status || null,
          retryable: response?.status === 503 || response?.status === 504,
        }),
        {
          status: response?.status === 503 || response?.status === 504 ? 200 : 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const data = await response.json();
    const rawModelText = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
    // ===== SERIES: split off the optional story bible before any script validation =====
    let storyBible: unknown = null;
    let rawScript = rawModelText;
    const storyBibleMarker = rawModelText.match(
      /(?:^|\n)\s*(?:===\s*)?STORY[\s_-]*BI(?:BLE|BE|VE)(?:\s*===)?\s*:?[ \t]*(?:\n|$)/im,
    );
    if (storyBibleMarker?.index !== undefined) {
      const idx = storyBibleMarker.index;
      rawScript = rawModelText.slice(0, idx).trim();
      const bibleRaw = rawModelText
        .slice(idx + storyBibleMarker[0].length)
        .replace(/```[a-zA-Z]*/g, "")
        .trim();
      try {
        const start = bibleRaw.indexOf("{");
        const end = bibleRaw.lastIndexOf("}");
        if (start !== -1 && end > start) storyBible = JSON.parse(bibleRaw.slice(start, end + 1));
      } catch (_e) {
        console.warn("[recap-script-generator] story bible JSON parse failed");
      }
    }
    const stripHookPreamble = (txt: string): string => {
      let s = (txt || "").replace(/^\uFEFF/, "").trim();
      // Strip code fences if model wrapped output
      s = s
        .replace(/^```[a-zA-Z]*\s*\n?/, "")
        .replace(/\n?```\s*$/, "")
        .trim();
      const preambleLineRe =
        /^(?:\s*[\(（][^\)）]*[\)）]\s*$|\s*(?:hook|HOOK|\*\*hook\*\*|#+\s*hook)\s*[:：]?\s*$|\s*(?:ဟုတ်ကဲ့|ကောင်းပါပြီ|ကောင်းပြီ|ရပါပြီ|အောက်မှာ|ဒီမှာ|ဟောဒီမှာ|ကဲ)[^\n]*[\:：]?\s*$|\s*(?:Here\s+(?:is|are|'s)|Here's|Below\s+is|Sure[,!\.]?|Okay[,!\.]?|Of\s+course[,!\.]?|Certainly[,!\.]?)[^\n]*[:：]?\s*$)/i;
      // Also catch a single opening line that is fully wrapped in parens describing the script (multi-sentence inside parens)
      const parenWholeLineRe = /^\s*[\(（][^\n]*[\)）]\s*$/;
      for (let i = 0; i < 6; i++) {
        const nl = s.indexOf("\n");
        const firstLine = nl === -1 ? s : s.slice(0, nl);
        if (preambleLineRe.test(firstLine) || parenWholeLineRe.test(firstLine)) {
          s = nl === -1 ? "" : s.slice(nl + 1).trim();
          continue;
        }
        // Inline preamble at very start: "(...)  <hook>" on same line
        const inlineParen = firstLine.match(/^\s*[\(（][^\)）]*[\)）]\s*(.*)$/);
        if (inlineParen && inlineParen[1].trim().length > 0) {
          s = (inlineParen[1] + (nl === -1 ? "" : "\n" + s.slice(nl + 1))).trim();
          break;
        }
        break;
      }
      return s.trim();
    };
    let normalizedRawScript = removeNarrationRepetition(stripHookPreamble(rawScript));

    if (!normalizedRawScript || normalizedRawScript.length < 10) {
      console.error("[recap-script-generator] Empty or invalid script output");
      return new Response(JSON.stringify({ error: "Script generation failed — empty output" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (sourceDurationSec && !endsAtCompleteSentence(normalizedRawScript)) {
      console.warn("[recap-script-generator] Incomplete sentence detected — auto-completing");
      if (remainingBudget() > 12000) {
        const lastLines = normalizedRawScript.split("\n").slice(-5).join("\n");
        const completePrompt = `The narration script below was cut off mid-sentence. Continue EXACTLY from where it stopped and finish the sentence, then keep writing until the source video's ending is fully covered.

Rules:
- Your first word must be the direct continuation of the last incomplete sentence below — no gap, no restart.
- After completing that sentence, continue narrating any remaining source content.
- SLANG CONTINUITY: keep the SAME street-spoken slang level as the earlier parts (လန်းတယ်, ချီးထုပ်ကျတယ်, တိုင်ပတ်နေတယ် ...) and keep harsh source lines uncensored. Do NOT switch to polite/plain wording.
- Same language (${lang}), same tone, same [MM:SS] format.
- Do NOT repeat anything already written.

LAST LINES (continue from here):
${lastLines}`;
        const completeCtrl = new AbortController();
        const completeTimer = setTimeout(
          () => completeCtrl.abort(),
          Math.max(5000, Math.min(40000, remainingBudget() - 8000)),
        );
        try {
          const completeRes = await callGeminiGenerateContent(
            activeModel,
            activeApiKey,
            isOwnApi,
            completeCtrl.signal,
            finalSystemPrompt,
            [{ text: completePrompt }, ...contentParts.slice(1)],
            requestedMaxOutputTokens,
          );
          if (completeRes.ok) {
            const completeData = await completeRes.json();
            const continuation = (completeData.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
            if (continuation.length > 2) {
              const existingTimecodes = [...normalizedRawScript.matchAll(/\[(\d{1,2}):(\d{2})\]/g)].map(
                (m) => Number(m[1]) * 60 + Number(m[2]),
              );
              const lastExistingTimecode = existingTimecodes.length ? Math.max(...existingTimecodes) : -1;
              const continuationTimecode = continuation.match(/^\s*\[(\d{1,2}):(\d{2})\]/);
              const continuationStartsAt = continuationTimecode
                ? Number(continuationTimecode[1]) * 60 + Number(continuationTimecode[2])
                : null;
              const normalizedExistingStart = stripTimecodes(normalizedRawScript).replace(/\s+/g, " ").slice(0, 100);
              const normalizedContinuationStart = stripTimecodes(continuation).replace(/\s+/g, " ").slice(0, 100);
              const restartedFromBeginning =
                normalizedExistingStart.length >= 40 && normalizedContinuationStart === normalizedExistingStart;
              if (
                !restartedFromBeginning &&
                (continuationStartsAt === null || continuationStartsAt > lastExistingTimecode)
              ) {
                normalizedRawScript = normalizedRawScript + " " + continuation;
                console.log(`[recap-script-generator] Auto-complete succeeded (${continuation.length} chars added)`);
              } else {
                console.warn("[recap-script-generator] Rejected duplicate/restarted auto-complete output");
              }
            }
          }
        } catch (completeErr) {
          console.warn(
            `[recap-script-generator] Auto-complete error: ${completeErr instanceof Error ? completeErr.message : String(completeErr)}`,
          );
        } finally {
          clearTimeout(completeTimer);
        }
      }
    }

    if (violatesTargetLanguage(normalizedRawScript, lang)) {
      console.warn(
        `[recap-script-generator] Foreign text detected for ${lang} — performing instant fast text translation pass`,
      );
      try {
        const transPrompt = `You are an expert movie recap translator.
The script below contains foreign characters or phonetic transcriptions of foreign speech.
Translate EVERY sentence (both narration and [DIALOGUE] lines) into 100% natural, modern spoken ${lang === "BURMESE" ? "BURMESE (စကားပြောဟန် မြန်မာစကားစစ်စစ်)" : lang}.

CRITICAL RULES:
1. Keep all timecodes [MM:SS] and tags like [DIALOGUE:EMOTION] exactly intact byte-for-byte.
2. Translate the actual MEANING of dialogue lines into modern ${lang} (do NOT keep foreign phonetic sounds like နီဟောင်/ခေါပ်ခုန်).
3. Do NOT use formal/literary Burmese: NO "သည်", "ထို့အပြင်", "ကာ", "သကဲ့သို့", "ထို့ကြောင့်". Use modern spoken: "ဒါ့အပြင်", "ဒါကြောင့်", "သလို", "ပြီး", "တယ်/တာ/လဲ/ဟာ".
4. Output ONLY the translated script. No explanations, no notes.

SCRIPT TO TRANSLATE:
${normalizedRawScript}`;

        const transRes = await callGeminiGenerateContent(
          activeModel,
          activeApiKey,
          isOwnApi,
          controller.signal,
          "You are a professional subtitle translator. Output only the translated text.",
          [{ text: transPrompt }],
          requestedMaxOutputTokens,
        );
        if (transRes.ok) {
          const transData = await transRes.json();
          const cleanTrans = (transData.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
          if (cleanTrans.length > 10) {
            // တရုတ်/ဂျပန်/ကိုရီးယား/ထိုင်း အက္ခရာ အကြွင်းအကျန်တွေ ပါလာရင် အလိုအလျောက် သန့်စင်ပြီး လက်ခံခြင်း
            const sanitized = cleanTrans.replace(/[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0E00-\u0E7F]/g, "").trim();
            if (sanitized.length > 10) {
              normalizedRawScript = sanitized;
              console.log(
                `[recap-script-generator] Fast translation pass successfully converted script to 100% ${lang}`,
              );
            }
          }
        }
      } catch (fastTransErr) {
        console.warn(`[recap-script-generator] Fast translation pass error:`, fastTransErr);
      }
    }

    // Skip premature trimming — let continuation passes complete first, trim at the end only
    let lengthAdjustedScript = normalizedRawScript;
    const rawSpokenSec = estimateSpokenSeconds(normalizedRawScript);
    let toppedUp = false;

    // A prompt rule alone cannot enforce duration. If a single-pass result is below
    // the accepted 65% floor, make one media-grounded full rewrite while enough wall
    // time remains. Rewriting (rather than appending after the final timecode) lets the
    // model restore important scenes skipped anywhere in the beginning/middle/end.
    const initialWindowTotal = 0; // Disabled: use continuation pass instead of full rewrite to save tokens
    if (
      sourceDurationSec &&
      initialWindowTotal === 1 &&
      rawSpokenSec < sourceDurationSec * LENGTH_MIN_RATIO &&
      remainingBudget() > 24000
    ) {
      const targetSec = Math.round(sourceDurationSec * LENGTH_TARGET_RATIO);
      const repairPrompt = `LENGTH REPAIR — REWRITE THE ENTIRE SCRIPT FROM SCRATCH.

The previous draft below is only about ${Math.round(rawSpokenSec)} seconds when spoken, but the mandatory target is about ${targetSec} seconds (acceptable range ${Math.round(
        sourceDurationSec * LENGTH_MIN_RATIO,
      )}-${Math.round(sourceDurationSec * LENGTH_MAX_RATIO)} seconds).

Re-watch the attached source from beginning to end. Before writing, internally build a chronological beat ledger containing every setup, decision, confrontation, relationship change, reveal, consequence, climax, and ending. Then write a NEW complete script that includes every ledger beat.

Rules:
- Do not continue or pad the old draft; replace it completely.
- Cover beginning, middle, last third, climax, and ending proportionally. Important scenes must not be omitted.
- Reach the spoken-time range by adding omitted source events and concrete actions/dialogue, never repetition or filler.
- Keep exact, strictly increasing [MM:SS] source timecodes and finish with a complete sentence.
- Output only the rewritten script in ${lang}; no ledger, headings, notes, or explanation.

UNDER-LENGTH DRAFT TO REPLACE:
${normalizedRawScript}`;
      const repairParts = [{ text: repairPrompt }, ...contentParts.slice(1)];
      const repairController = new AbortController();
      const repairTimeoutId = setTimeout(
        () => repairController.abort(),
        Math.max(5000, Math.min(45000, remainingBudget() - 10000)),
      );
      try {
        const repairRes = await callGeminiGenerateContent(
          activeModel,
          activeApiKey,
          isOwnApi,
          repairController.signal,
          finalSystemPrompt,
          repairParts,
          requestedMaxOutputTokens,
        );
        if (repairRes.ok) {
          const repairData = await repairRes.json();
          const repaired = stripHookPreamble(repairData.candidates?.[0]?.content?.parts?.[0]?.text || "");
          const repairedSpokenSec = estimateSpokenSeconds(repaired);
          if (
            repaired &&
            endsAtCompleteSentence(repaired) &&
            !violatesTargetLanguage(repaired, lang) &&
            repairedSpokenSec > rawSpokenSec
          ) {
            lengthAdjustedScript = repaired;
            toppedUp = true;
            console.log(
              `[recap-script-generator] Full length repair accepted: ${Math.round(rawSpokenSec)}s -> ${Math.round(repairedSpokenSec)}s`,
            );
          } else {
            console.warn(`[recap-script-generator] Full length repair rejected: ${Math.round(repairedSpokenSec)}s`);
          }
        }
      } catch (repairErr) {
        console.warn(
          `[recap-script-generator] Full length repair failed: ${repairErr instanceof Error ? repairErr.message : String(repairErr)}`,
        );
      } finally {
        clearTimeout(repairTimeoutId);
      }
    }

    // ---- Safe continuation / window passes ---------------------------------
    // Long sources are generated as 2 or 3 windows; short-but-incomplete scripts get
    // one top-up pass. Any paragraph whose timecode is not strictly greater than the
    // last existing one is discarded, so timecodes can never corrupt AV mapping.
    const paraTimecodeSec = (line: string): number | null => {
      const m = line.match(/^\s*\[(\d{1,2}):(\d{2})\]/);
      if (!m) return null;
      return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    };
    const windowTotal = 1;
    const isWindowMode = windowTotal > 1;
    const tc = (sec: number) =>
      `${String(Math.floor(Math.max(0, sec) / 60)).padStart(2, "0")}:${String(Math.round(Math.max(0, sec)) % 60).padStart(2, "0")}`;
    const stripTc = (s: string) => s.replace(/^\s*\[\d{1,2}:\d{2}\]\s*/, "").trim();
    // Check if script coverage is incomplete by examining the last written timecode
    const _preCheckParas = lengthAdjustedScript
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    let _preCheckLastTc = 0;
    for (const p of _preCheckParas) {
      const t = paraTimecodeSec(p);
      if (t !== null && t > _preCheckLastTc) _preCheckLastTc = t;
    }
    const coverageIncomplete = sourceDurationSec ? _preCheckLastTc < sourceDurationSec * 0.85 : false;
    if (
      sourceDurationSec &&
      (isWindowMode ||
        estimateSpokenSeconds(lengthAdjustedScript) < sourceDurationSec * LENGTH_MIN_RATIO ||
        coverageIncomplete) &&
      endsAtCompleteSentence(lengthAdjustedScript) &&
      remainingBudget() > 22000
    ) {
      // Pass 1 already covered window 1. Run one pass per remaining window (or a
      // single top-up pass when the source is short but the script came out thin).
      const passCount = isWindowMode ? windowTotal - 1 : 1;
      let workingScript = lengthAdjustedScript;

      for (let pass = 1; pass <= passCount; pass++) {
        const partNo = pass + 1;
        const isLastWindow = !isWindowMode || partNo === windowTotal;
        if (remainingBudget() < 18000) {
          console.log(`[recap-script-generator] Skipping window pass ${partNo}: budget exhausted`);
          break;
        }
        if (!endsAtCompleteSentence(workingScript)) break;

        const existingParas = workingScript
          .split(/\n{2,}/)
          .map((p) => p.trim())
          .filter(Boolean);
        let lastTc = 0;
        for (const p of existingParas) {
          const t = paraTimecodeSec(p);
          if (t !== null && t > lastTc) lastTc = t;
        }
        const boundaryStart = isWindowMode ? Math.floor((sourceDurationSec * (partNo - 1)) / windowTotal) : lastTc;
        const windowStart = isWindowMode ? lastTc : boundaryStart;
        const windowEnd = isLastWindow ? sourceDurationSec : Math.floor((sourceDurationSec * partNo) / windowTotal);
        if (windowEnd - windowStart < 20) break;
        const watchFrom = Math.max(0, windowStart - 5);
        const workingSpokenSec = estimateSpokenSeconds(workingScript);
        const missingSec = isWindowMode
          ? Math.round((windowEnd - windowStart) * LENGTH_TARGET_RATIO)
          : Math.round(sourceDurationSec * LENGTH_TARGET_RATIO - workingSpokenSec);

        const contPrompt = isWindowMode
          ? (() => {
              const tail = existingParas.slice(-3).join("\n\n");
              const lastSentence = (
                stripTc(existingParas[existingParas.length - 1] || "")
                  .split(/(?<=[.!?။])\s+/)
                  .filter(Boolean)
                  .pop() || ""
              ).trim();
              const nameCounts = new Map<string, number>();
              for (const m of workingScript.matchAll(/\b[A-Z][\p{L}''-]{1,}\b/gu)) {
                const w = m[0];
                nameCounts.set(w, (nameCounts.get(w) || 0) + 1);
              }
              const knownNames = [...nameCounts.entries()]
                .filter(([, c]) => c >= 2)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 12)
                .map(([w]) => w);
              const namesLine = knownNames.length
                ? `\nCHARACTERS/NAMES ALREADY INTRODUCED (use these EXACT spellings, never re-introduce them as new): ${knownNames.join(", ")}\n`
                : "";
              return `*** PART ${partNo} OF ${windowTotal} — COVER ONLY ${tc(windowStart)} to ${tc(windowEnd)} ***

PART ${partNo} is a DIRECT CONTINUATION of PART ${partNo - 1} of the SAME recap narration. It is ONE single story, not a new recap.
${namesLine}
WHERE WE LEFT OFF (last lines already written — continue straight on from here):
${tail}

LAST SENTENCE ALREADY WRITTEN:
"${lastSentence}"

HANDOFF CONTRACT (most important rule):
- Your very FIRST sentence must be the direct next action of that LAST SENTENCE — same scene, same characters, no gap.
- Example of the required feel: if the last sentence was "[Character] rode a bicycle to school", your first sentence must be what happens when he ARRIVES at school (e.g. he walks straight into the classroom) — NOT a new scene, NOT a re-introduction, NOT a summary.
- Whatever characters or actions were still in motion at the cut must be continued/resolved first.

Rules:
- Re-watch the source from ${tc(watchFrom)} so you see the exact moment we stopped on, then narrate from ${tc(windowStart)} to ${tc(windowEnd)}.
- Write ONLY the new paragraphs. Do NOT repeat, restate or rewrite anything already written.
- No new hook, no new opening line, no "this story is about...", no re-introduction of the premise, no summary of earlier parts.
- Keep the exact same character names, spellings, relationships, narrator voice, tense and pronoun style.
- Every paragraph MUST start with [MM:SS] STRICTLY LATER than [${tc(windowStart)}] and keep increasing. Nothing after [${tc(windowEnd)}].
${
  isLastWindow
    ? "- This is the FINAL part: cover every remaining beat including the ENDING/climax."
    : "- This is a MIDDLE part: do NOT write an ending or conclusion — stop mid-story on an unresolved beat."
}
- SLANG CONTINUITY: keep the SAME street-spoken slang level as the earlier parts (လန်းတယ်, ချီးထုပ်ကျတယ်, တိုင်ပတ်နေတယ် ...) and keep harsh source lines uncensored. Do NOT switch to polite/plain wording.
- Same language (${lang}), same tone, same [MM:SS] format. Never [HH:MM:SS], never ranges.
- Target about ${missingSec} seconds of spoken narration. Finish with complete sentences.

ALREADY WRITTEN (do not repeat):
${workingScript}`;
            })()
          : `The recap narration below is INCOMPLETE — it is about ${missingSec} seconds of speech too short and it skipped important scenes from the source.

CONTINUE the script. Rules:
- Write ONLY the new paragraphs. Do NOT repeat or rewrite anything already written.
- Every new paragraph MUST start with a timecode [MM:SS] that is STRICTLY LATER than [${tc(lastTc)}] and must keep increasing.
- Cover the remaining source content through to the ENDING. Include the beats that were skipped.
- SLANG CONTINUITY: keep the SAME street-spoken slang level as the earlier parts (လန်းတယ်, ချီးထုပ်ကျတယ်, တိုင်ပတ်နေတယ်...) and keep harsh source lines uncensored. Do NOT switch to polite/plain wording.
- Same language (${lang}), same tone and same [MM:SS] format. Never use [HH:MM:SS] or ranges.
- Finish with complete sentences. Add roughly ${missingSec} seconds of spoken narration.

EXISTING SCRIPT:
${workingScript}`;

        // Re-attach the already-uploaded media (no re-upload) so this pass can watch
        // the corresponding part of the source.
        const contParts = [{ text: contPrompt }, ...contentParts.slice(1)];
        const contController = new AbortController();
        const perPassCap = isWindowMode ? (windowTotal >= 3 ? 45000 : 60000) : 45000;
        const contTimeoutId = setTimeout(
          () => contController.abort(),
          Math.max(5000, Math.min(perPassCap, remainingBudget() - 12000)),
        );
        try {
          const contRes = await callGeminiGenerateContent(
            activeModel,
            activeApiKey,
            isOwnApi,
            contController.signal,
            finalSystemPrompt,
            contParts,
            requestedMaxOutputTokens,
          );
          if (contRes.ok) {
            const contData = await contRes.json();
            const contText: string = contData.candidates?.[0]?.content?.parts?.[0]?.text || "";
            const accepted: string[] = [];
            const seenParagraphBodies = new Set(
              existingParas.map((p) => stripTc(p).replace(/\s+/g, " ").trim().toLocaleLowerCase()),
            );
            let cursor = isWindowMode ? Math.max(lastTc, windowStart - 1) : lastTc;
            // Seam guard: a part that opens with a restart/hook instead of continuing
            // is dropped so the merged script reads as one continuous arc.
            const firstOpening = stripTc(existingParas[0] || "").slice(0, 40);
            const looksLikeRestart = (p: string) => {
              const body = stripTc(p);
              if (firstOpening && body.slice(0, 40) === firstOpening) return true;
              return /^(this (story|film|movie|drama|video)|the story (begins|starts)|in this (recap|video|story)|once upon a time)/i.test(
                body,
              );
            };
            let seamChecked = false;
            for (const p of contText
              .split(/\n{2,}/)
              .map((s) => s.trim())
              .filter(Boolean)) {
              const t = paraTimecodeSec(p);
              if (t === null || t <= cursor) continue;
              if (sourceDurationSec && t > sourceDurationSec + 5) continue;
              const paragraphBody = stripTc(p).replace(/\s+/g, " ").trim().toLocaleLowerCase();
              if (!paragraphBody || seenParagraphBodies.has(paragraphBody)) continue;
              accepted.push(p);
              seenParagraphBodies.add(paragraphBody);
              cursor = t;
            }
            if (isWindowMode && accepted.length > 1 && !seamChecked) {
              seamChecked = true;
              if (looksLikeRestart(accepted[0])) accepted.shift();
            }
            if (accepted.length) {
              const merged = removeNarrationRepetition(`${workingScript}\n\n${accepted.join("\n\n")}`.trim());
              if (endsAtCompleteSentence(merged)) {
                workingScript = merged;
                lengthAdjustedScript = merged;
                toppedUp = true;
              }
            }
            console.log(
              `[recap-script-generator] ${
                isWindowMode ? `Window pass ${partNo}/${windowTotal}` : "Continuation pass"
              }: ${accepted.length} paragraph(s) accepted (lastTc=${lastTc}s, start=${windowStart}s, end=${windowEnd}s)`,
            );
          } else {
            console.warn(`[recap-script-generator] Continuation pass ${partNo} failed: ${contRes.status}`);
            break;
          }
        } catch (contErr) {
          console.warn(
            `[recap-script-generator] Continuation pass ${partNo} error: ${
              contErr instanceof Error ? contErr.message : String(contErr)
            }`,
          );
          break;
        } finally {
          clearTimeout(contTimeoutId);
        }
      }
    }

    const rawWordCount = lengthAdjustedScript.split(/\s+/).filter(Boolean).length;

    // ---- Ending coverage pass ------------------------------------------------
    // Length can be on target while the model still rushed or skipped the finale
    // (final fight, climax outcome, closing scene). If the last written timecode
    // stops well before the source ends, request ONLY the missing tail. Paragraphs
    // are accepted solely when strictly later than the current last timecode, so AV
    // mapping cannot be corrupted.
    if (sourceDurationSec && endsAtCompleteSentence(lengthAdjustedScript) && remainingBudget() > 8000) {
      const tailParas = lengthAdjustedScript
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean);
      let lastTc = 0;
      for (const p of tailParas) {
        const t = paraTimecodeSec(p);
        if (t !== null && t > lastTc) lastTc = t;
      }
      // 100% TIMELINE COVERAGE ENFORCEMENT:
      // နောက်ဆုံး ဇာတ်သိမ်းခန်း မရောက်မချင်း (နောက်ဆုံး ၁၅ စက္ကန့်အထိ မရောက်မချင်း)
      // Ending Pass ကို မဖြစ်မနေ run ပြီး ဇာတ်လမ်းတစ်ခုလုံး အစအဆုံး ၁၀၀% ဖုံးအုပ်စေခြင်း
      const endThreshold = Math.max(0, sourceDurationSec - 5);
      if (lastTc > 0 && lastTc < endThreshold && sourceDurationSec - lastTc > 4) {
        const tail = tailParas.slice(-2).join("\n\n");
        const endPrompt = `*** ENDING COVERAGE PASS — COVER ONLY ${tc(lastTc)} to ${tc(sourceDurationSec)} ***

The recap narration below stops at [${tc(lastTc)}], but the source runs until [${tc(sourceDurationSec)}]. The final part of the story — the last confrontation/fight, the climax, its outcome and the closing scene — is missing or rushed.

WHERE WE LEFT OFF (continue straight on from here, same story, same characters):
${tail}

Rules:
- Re-watch the source from ${tc(Math.max(0, lastTc - 5))} to the very end, then narrate everything that happens after [${tc(lastTc)}] in full detail.
- Write ONLY the new paragraphs. Do NOT repeat, restate or rewrite anything already written. No new hook, no re-introduction, no summary of earlier parts.
- Every paragraph MUST start with [MM:SS] STRICTLY LATER than [${tc(lastTc)}] and keep increasing. Nothing after [${tc(sourceDurationSec)}].
- The final fight/climax must get its own paragraphs — never compressed into one sentence.
- The LAST paragraph must correspond to the source's final scene and end the story properly.
- SLANG CONTINUITY: keep the SAME street-spoken slang level as the earlier parts (လန်းတယ်,ချီးထုပ်ကျတယ်, တိုင်ပတ်နေတယ်...) and keep harsh source lines uncensored. Do NOT switch to polite/plain wording.
- Same language (${lang}), same tone, same narrator voice and same [MM:SS] format. Never [HH:MM:SS], never ranges.
- Finish with a complete sentence.

ALREADY WRITTEN (do not repeat):
${lengthAdjustedScript}`;
        const endParts = [{ text: endPrompt }, ...contentParts.slice(1)];
        const endController = new AbortController();
        const endTimeoutId = setTimeout(
          () => endController.abort(),
          Math.max(5000, Math.min(45000, remainingBudget() - 3000)),
        );
        try {
          const endRes = await callGeminiGenerateContent(
            activeModel,
            activeApiKey,
            isOwnApi,
            endController.signal,
            finalSystemPrompt,
            endParts,
            requestedMaxOutputTokens,
          );
          if (endRes.ok) {
            const endData = await endRes.json();
            const endText: string = endData.candidates?.[0]?.content?.parts?.[0]?.text || "";
            const acceptedEnd: string[] = [];
            let cursor = lastTc;
            for (const p of endText
              .split(/\n{2,}/)
              .map((s) => s.trim())
              .filter(Boolean)) {
              const t = paraTimecodeSec(p);
              if (t === null || t <= cursor) continue;
              if (t > sourceDurationSec + 5) continue;
              acceptedEnd.push(p);
              cursor = t;
            }
            if (acceptedEnd.length) {
              const merged = removeNarrationRepetition(`${lengthAdjustedScript}\n\n${acceptedEnd.join("\n\n")}`.trim());
              if (endsAtCompleteSentence(merged) && !violatesTargetLanguage(merged, lang)) {
                lengthAdjustedScript = merged;
                toppedUp = true;
              }
            }
            console.log(
              `[recap-script-generator] Ending coverage pass: ${acceptedEnd.length} paragraph(s) accepted (lastTc=${lastTc}s, sourceEnd=${Math.round(
                sourceDurationSec,
              )}s)`,
            );
          } else {
            console.warn(`[recap-script-generator] Ending coverage pass failed: ${endRes.status}`);
          }
        } catch (endErr) {
          console.warn(
            `[recap-script-generator] Ending coverage pass error: ${
              endErr instanceof Error ? endErr.message : String(endErr)
            }`,
          );
        } finally {
          clearTimeout(endTimeoutId);
        }
      }
    }

    // No trimming — full content coverage is the priority
    const script =
      lang === "my"
        ? reduceRepeatedPronounSubjects(removeNarrationRepetition(lengthAdjustedScript))
        : removeNarrationRepetition(lengthAdjustedScript);
    const finalWordCount = script.split(/\s+/).filter(Boolean).length;
    const finalSpokenSec = estimateSpokenSeconds(script);
    if (sourceDurationSec) {
      console.log(
        `[recap-script-generator] LENGTH sourceDur=${Math.round(sourceDurationSec)}s raw=${Math.round(
          rawSpokenSec,
        )}s final=${Math.round(finalSpokenSec)}s ratio=${((finalSpokenSec / sourceDurationSec) * 100).toFixed(
          1,
        )}% target=70% toppedUp=${toppedUp}`,
      );
    }

    if (sourceDurationSec && finalSpokenSec < sourceDurationSec * LENGTH_MIN_RATIO) {
      // Log only — never reject a valid script for being slightly short.
      console.warn(
        `[recap-script-generator] Under-length script kept (${((finalSpokenSec / sourceDurationSec) * 100).toFixed(1)}% < ${LENGTH_MIN_RATIO * 100}%)`,
      );
    }

    if (!script || script.trim().length < 10) {
      console.error("[recap-script-generator] Script became invalid after 70% enforcement");
      return new Response(JSON.stringify({ error: "Script generation failed after length enforcement" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(
      `[recap-script-generator] Script generated and normalized (chars=${script.length}, words=${rawWordCount}->${finalWordCount}, sourceDurationSec=${sourceDurationSec ?? 0})`,
    );

    // ===== CREDIT DEDUCTION — ONLY after successful script output =====
    // skipCreditDeduction: when called from recap-nv, credits are deducted at final video output stage
    const skipCredits = skipCreditDeduction || isSeoMode;
    if (!isOwnApi && !skipCredits) {
      const supabaseAdmin = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
      const rpcParams: any = {
        _user_id: user.id,
        _tool_id: "narration-script",
        _is_own_api: false,
      };
      if (customCreditCost !== null && !isNaN(customCreditCost)) {
        rpcParams._custom_cost = customCreditCost;
      }

      const { data: creditResult, error: creditError } = await supabaseAdmin.rpc("deduct_user_credits", rpcParams);

      if (creditError) {
        console.error("[recap-script-generator] Credit deduction error (post-success):", creditError);
        // Still return the script since generation succeeded
      } else if (creditResult?.success) {
        console.log(`[recap-script-generator] Credits deducted after success. Balance: ${creditResult.balance}`);
      } else {
        console.warn("[recap-script-generator] Credit deduction returned failure:", creditResult?.error);
      }
    } else if (skipCredits) {
      console.log(
        `[recap-script-generator] Skipping credit deduction (${isSeoMode ? "SEO bonus call" : "recap-nv pipeline handles it"})`,
      );
    }

    logToolActivity(user.id, "recap-script", "success", {
      scriptLength: script.length,
      niche: nicheLabel,
      language: lang,
    });
    return new Response(JSON.stringify({ script, storyBible }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Script generation error:", error);
    const errMsg = error instanceof Error ? error.message : "Unknown error";
    return new Response(JSON.stringify({ error: errMsg }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
