// #219: the server decides what it may ask of the extension from the features the extension
// declares in hello, so the extension must declare every feature the server checks.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EXTENSION_FEATURES, featuresOfExtension, MAX_MESSAGE_BYTES, missingFeatures } from "../../src/bridge.js";
// @ts-expect-error plain JS module of the extension, without types
import { CHUNK_MAX_CHARS, NATIVE_MAX_MESSAGE_BYTES } from "../../extension/chunks.js";
// @ts-expect-error plain JS module of the extension, without types
import { CAPABILITIES } from "../../extension/features.js";

describe("#219: the extension's declared features", () => {
  it("the extension declares every feature the server checks", () => {
    expect([...CAPABILITIES.features].sort()).toEqual(Object.keys(EXTENSION_FEATURES).sort());
  });

  it("#169: declares the server's own limit, 64 MiB, as the largest message it takes, and joins the native host's chunks up to it", () => {
    expect(CAPABILITIES.maxMessageBytes).toBe(64 * 1024 * 1024);
    expect(CAPABILITIES.maxMessageBytes).toBe(MAX_MESSAGE_BYTES);
    expect(CHUNK_MAX_CHARS).toBe(CAPABILITIES.maxMessageBytes);
    // Chrome's fixed native-messaging cap: src/bridge.ts says both transports take the same, so a
    // MAX_MESSAGE_BYTES above it would no longer be true on the native connection.
    expect(MAX_MESSAGE_BYTES).toBe(NATIVE_MAX_MESSAGE_BYTES);
  });

  it("starts with cancelSend and sizeCheck", () => {
    expect(CAPABILITIES.features).toEqual(expect.arrayContaining(["cancelSend", "sizeCheck"]));
  });

  it("an extension that declares none is taken to have the features its version had", () => {
    const none = { features: [], maxMessageBytes: null };
    expect(featuresOfExtension({ version: "0.2.12", capabilities: none })).toEqual([]);
    expect(featuresOfExtension({ version: "0.2.13", capabilities: none })).toEqual(["cancelSend"]);
    expect(featuresOfExtension({ version: "0.3.78" })).toEqual(["cancelSend", "sizeCheck"]);
    expect(featuresOfExtension({ version: "dev" })).toEqual([]);
  });

  it("an extension that declares features is taken at its word, whatever its version", () => {
    expect(featuresOfExtension({ version: "0.3.79", capabilities: { features: ["sizeCheck"], maxMessageBytes: null } })).toEqual(["sizeCheck"]);
    expect(missingFeatures({ version: "0.0.1", capabilities: { features: [...CAPABILITIES.features], maxMessageBytes: null } })).toEqual([]);
  });

  it("#311: an extension released before send_to_self lacks sendToSelf, whether it declares features or not", () => {
    expect(CAPABILITIES.features).toContain("sendToSelf");
    expect(missingFeatures({ version: "1.2.5", capabilities: { features: ["cancelSend", "sizeCheck"], maxMessageBytes: null } })).toEqual(["sendToSelf"]);
    expect(missingFeatures({ version: "0.3.79" })).toEqual(["sendToSelf"]);
  });
});

// ADR 0003: a dev-only, additive answer field the server never checks needs no feature string.
describe("#335: api_traffic's tokenUsers", () => {
  it("isn't a feature: a web store copy of 1.6.0 lacks nothing, so get_version tells no store user to update", () => {
    expect(CAPABILITIES.features).not.toContain("tokenUsers");
    expect(Object.keys(EXTENSION_FEATURES)).not.toContain("tokenUsers");
    expect(missingFeatures({ version: "1.6.0" })).toEqual([]);
    expect(missingFeatures({ version: "1.6.0", capabilities: { features: ["cancelSend", "sizeCheck", "sendToSelf"], maxMessageBytes: null } })).toEqual([]);
  });
});

describe("#311: send_to_self's length cap", () => {
  it("is the same 4,000 characters in the server's schema and in the extension", () => {
    const cap = (file: string) => /const SELF_NOTE_MAX_CHARS = ([\d_]+);/.exec(readFileSync(file, "utf8"))?.[1];
    expect(cap("src/tools.ts")).toBe("4_000");
    expect(cap("extension/background.js")).toBe("4_000");
  });
});
