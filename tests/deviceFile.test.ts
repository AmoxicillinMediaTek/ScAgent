import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("../src/platform/promptImages", async (original) => ({
  ...(await original<typeof import("../src/platform/promptImages")>()),
  imageContentFromBytes: vi.fn(async () => ({
    type: "image",
    data: "fixture",
    mimeType: "image/jpeg",
  })),
}));
import { imageContentFromBytes } from "../src/platform/promptImages";
import {
  attachmentFromMediaFile,
  MAX_INSTRUCTION_FILE_BYTES,
  pickAcodeFile,
  pickInstructionFile,
} from "../src/platform/deviceFile";

beforeEach(() => {
  vi.stubGlobal("Bridge", { platformId: "ios" });
  vi.stubGlobal("acode", {
    require: vi.fn(() => {
      throw Error("Acode browser must not open for media");
    }),
  });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

test("iOS media selection turns a photo into an image attachment with the resize setting", async () => {
  const photo = new File([new Uint8Array([1, 2, 3])], "photo.jpg", { type: "image/jpeg" });
  expect(await attachmentFromMediaFile(photo, false)).toMatchObject({
    name: "photo.jpg",
    type: "image",
    data: "fixture",
    uri: undefined,
  });
  expect(imageContentFromBytes).toHaveBeenCalledWith(
    new Uint8Array([1, 2, 3]),
    "photo.jpg",
    "image/jpeg",
    false,
  );
  expect(acode.require).not.toHaveBeenCalled();
});

test("Choose File from the media chooser retains text attachments", async () => {
  const notes = new File(["hello"], "notes.txt", { type: "text/plain" });
  expect(await attachmentFromMediaFile(notes)).toMatchObject({
    name: "notes.txt",
    content: "hello",
    encoding: "text",
    truncated: false,
  });
});

test.each(["ios", "android"])(
  "%s can explicitly attach from the Acode file browser",
  async (platformId) => {
    vi.stubGlobal("Bridge", { platformId });
    const browser = vi.fn(async () => ({ name: "notes.txt", url: "content://files/1" }));
    vi.stubGlobal("acode", {
      require: () => browser,
      fsOperation: () => ({ readFile: async () => new TextEncoder().encode("hello").buffer }),
    });
    expect(await pickAcodeFile()).toMatchObject({
      name: "notes.txt",
      uri: "content://files/1",
      content: "hello",
    });
    expect(browser).toHaveBeenCalledWith("file", "Choose a file to attach", true);
  },
);

function stubInstructionsPicker(name: string, bytes: Uint8Array) {
  const browser = vi.fn(async () => ({ name, url: "content://files/1" }));
  vi.stubGlobal("acode", {
    require: () => browser,
    fsOperation: () => ({ readFile: async () => bytes.buffer }),
  });
  return browser;
}

test("loads instructions from a markdown or text file", async () => {
  const browser = stubInstructionsPicker("rules.md", new TextEncoder().encode("# Rules"));
  expect(await pickInstructionFile()).toBe("# Rules");
  expect(browser).toHaveBeenCalledWith("file", "Choose an instructions file", true);
});

test("rejects instructions files that are not text, too large, or binary", async () => {
  stubInstructionsPicker("rules.pdf", new TextEncoder().encode("nope"));
  await expect(pickInstructionFile()).rejects.toThrow(".txt or .md");

  stubInstructionsPicker("rules.md", new Uint8Array(MAX_INSTRUCTION_FILE_BYTES + 1));
  await expect(pickInstructionFile()).rejects.toThrow("1 MB");

  stubInstructionsPicker("rules.txt", new Uint8Array([104, 105, 0, 1]));
  await expect(pickInstructionFile()).rejects.toThrow("text file");
});

test("cancelling the instructions picker loads nothing", async () => {
  vi.stubGlobal("acode", {
    require: () => async () => {
      throw new Error("cancelled");
    },
  });
  expect(await pickInstructionFile()).toBeUndefined();
});
