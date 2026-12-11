import { describe, expect, it } from "vitest";
import { errorMessage, preview } from "../src/text.js";

describe("preview", () => {
  it("returns short text unchanged, without an ellipsis", () => {
    expect(preview("hello", 10)).toBe("hello");
  });

  it("returns text of exactly the limit unchanged", () => {
    expect(preview("12345", 5)).toBe("12345");
  });

  it("cuts longer text at the limit and appends an ellipsis", () => {
    expect(preview("123456", 5)).toBe("12345...");
  });

  it("defaults to a limit of 50 characters", () => {
    expect(preview("a".repeat(50))).toBe("a".repeat(50));
    expect(preview("a".repeat(51))).toBe(`${"a".repeat(50)}...`);
  });

  it("counts a surrogate pair as one character and never splits it", () => {
    const notes = "\u{1F3B5}\u{1F3B6}\u{1F3B7}"; // three characters, six UTF-16 code units
    expect(preview(notes, 3)).toBe(notes);
    expect(preview(notes, 2)).toBe("\u{1F3B5}\u{1F3B6}...");
  });
});

describe("errorMessage", () => {
  it("returns the message of an Error, not its stack", () => {
    expect(errorMessage(new Error("device unplugged"))).toBe("device unplugged");
  });

  it("returns a thrown string as it is", () => {
    expect(errorMessage("plain failure")).toBe("plain failure");
  });

  it.each([undefined, null, 42, { message: "not an Error" }])("returns a generic message for %j", (thrown) => {
    expect(errorMessage(thrown)).toBe("Unknown error");
  });
});
