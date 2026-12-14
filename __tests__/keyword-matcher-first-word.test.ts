import { describe, it, expect } from "vitest";
import { matchKeywords } from "../lib/utils/keyword-matcher";

const kw = ["film", "films"];

describe("matchKeywords first word only", () => {
  it.each([
    "film",
    "Film !",
    "FILMS please",
    "🎬 film",
    "  film?",
    "@generathon film",
    "@a.b @c_d film stp",
  ])("matches %s", (text) => {
    expect(matchKeywords(text, kw, true, true).matched).toBe(true);
  });

  it.each([
    "super film",
    "le film est trop propre",
    "j'adore ce film",
    "filmmaker",
    "@generathon super film",
  ])("ignores %s", (text) => {
    expect(matchKeywords(text, kw, true, true).matched).toBe(false);
  });

  it("keeps anywhere matching when the option is off", () => {
    expect(matchKeywords("super film", kw, true, false).matched).toBe(true);
  });

  it("does not touch partial matching", () => {
    expect(matchKeywords("super filmmaker", kw, false, true).matched).toBe(true);
  });
});
