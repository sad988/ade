import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ OS: "web" }));
vi.mock("react-native", () => ({ Platform: platform }));

import { takeAppStart } from "../client/web";

/** A page that was opened at `url` and has been there for `age` milliseconds. */
const page = (url: string, age = 2_000) =>
  vi.stubGlobal("performance", { now: () => age, getEntriesByType: () => [{ name: url }] });

describe("takeAppStart", () => {
  beforeEach(() => {
    platform.OS = "web";
    vi.stubGlobal("adeOpenedAtStart", undefined);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["paseo://app/", "paseo://app", "https://app.paseo.sh/", "http://localhost:8081/index.html?x=1"])("opens ADE when the app starts at %s", (url) => {
    page(url);
    expect(takeAppStart()).toBe(true);
  });

  it("does it once, also when the plugin is reloaded", () => {
    page("paseo://app/");
    expect([takeAppStart(), takeAppStart()]).toEqual([true, false]);
  });

  it("leaves a page alone that was opened at a place of its own, or long ago", () => {
    page("paseo://app/h/srv_1/workspace/wks_1");
    expect(takeAppStart()).toBe(false);
    vi.stubGlobal("adeOpenedAtStart", undefined);
    page("paseo://app/", 120_000);
    expect(takeAppStart()).toBe(false);
  });

  it("does nothing in the phone apps", () => {
    platform.OS = "ios";
    page("paseo://app/");
    expect(takeAppStart()).toBe(false);
  });
});
