import { describe, expect, it } from "vitest";
import { planMicroParts, subtitleAt } from "./longRecapStudio";

describe("Long Recap minute rendering", () => {
  it("splits 125 seconds into contiguous 60-second parts with a 5-second tail", () => {
    expect(planMicroParts(125)).toEqual([
      { index: 0, start: 0, end: 60 }, { index: 1, start: 60, end: 120 }, { index: 2, start: 120, end: 125 },
    ]);
  });
  it("does not add an empty part at an exact minute boundary", () => {
    expect(planMicroParts(120)).toHaveLength(2);
    expect(planMicroParts(120)[1].end).toBe(120);
  });
  it("shows subtitles at local dialogue times and removes them at their end", () => {
    const items = [{ t: 1.25, end: 3, text: "မင်္ဂလာပါ" }, { t: 4, end: 5, text: "ဟုတ်ကဲ့" }];
    expect(subtitleAt(items, 1.24, 60)).toBeUndefined();
    expect(subtitleAt(items, 1.25, 60)).toBe("မင်္ဂလာပါ");
    expect(subtitleAt(items, 3, 60)).toBeUndefined();
    expect(subtitleAt(items, 4, 60)).toBe("ဟုတ်ကဲ့");
  });
});