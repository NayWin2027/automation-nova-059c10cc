import type { VideoSample } from "mediabunny";

export const MICRO_PART_SECONDS = 60;
export type LogoPosition = "top-left" | "top-right" | "bottom-left" | "bottom-right";
export interface StudioOptions {
  burnSubtitles: boolean;
  subtitles: { t: number; end?: number; text: string }[];
  logo?: Blob;
  logoPosition: LogoPosition;
  logoOpacity: number;
}

export function planMicroParts(duration: number) {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  return Array.from({ length: Math.ceil(duration / MICRO_PART_SECONDS) }, (_, index) => ({
    index, start: index * MICRO_PART_SECONDS, end: Math.min(duration, (index + 1) * MICRO_PART_SECONDS),
  }));
}

export function subtitleAt(items: StudioOptions["subtitles"], t: number, duration: number) {
  return items.find((item, i) => t >= item.t && t < Math.min(item.end ?? item.t + 4.5, items[i + 1]?.t ?? duration, duration))?.text;
}

/** One reusable frame canvas; video timing is never changed. */
export async function createStudioProcessor(options: StudioOptions, duration: number) {
  const logo = options.logo ? await createImageBitmap(options.logo) : undefined;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) { logo?.close(); throw new Error("ဗီဒီယိုပေါ် စာတန်းတင်မရပါ"); }
  const theme = getComputedStyle(document.documentElement);
  const foreground = `hsl(${theme.getPropertyValue("--foreground").trim()})`;
  const outline = `hsl(${theme.getPropertyValue("--background").trim()})`;
  await document.fonts.ready;
  return {
    process(sample: VideoSample) {
      canvas.width = sample.displayWidth;
      canvas.height = sample.displayHeight;
      sample.draw(ctx, 0, 0);
      const w = canvas.width, h = canvas.height;
      const margin = Math.max(12, Math.round(Math.min(w, h) * 0.035));
      if (logo) {
        const width = Math.min(w * 0.18, h * 0.18 * logo.width / logo.height);
        const height = width * logo.height / logo.width;
        const x = options.logoPosition.endsWith("right") ? w - margin - width : margin;
        const y = options.logoPosition.startsWith("bottom") ? h - margin - height : margin;
        ctx.save();
        ctx.globalAlpha = Math.min(1, Math.max(0, options.logoOpacity));
        ctx.drawImage(logo, x, y, width, height);
        ctx.restore();
      }
      const text = options.burnSubtitles ? subtitleAt(options.subtitles, sample.timestamp, duration) : undefined;
      if (text) {
        const size = Math.max(16, Math.round(h * 0.043));
        ctx.font = `700 ${size}px Padauk, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.fillStyle = foreground;
        ctx.strokeStyle = outline;
        ctx.lineWidth = Math.max(3, size * 0.14);
        ctx.lineJoin = "round";
        const lines: string[] = [];
        let line = "";
        for (const char of Array.from(text)) {
          if (line && ctx.measureText(line + char).width > w - margin * 2) { lines.push(line); line = ""; }
          line += char;
        }
        if (line) lines.push(line);
        lines.forEach((value, i) => {
          const y = h - margin - (lines.length - 1 - i) * size * 1.5;
          ctx.strokeText(value, w / 2, y);
          ctx.fillText(value, w / 2, y);
        });
      }
      return canvas;
    },
    dispose() { logo?.close(); canvas.width = canvas.height = 0; },
  };
}