import { describe, expect, it } from "vitest";
import { latestVisibleResourceHold, resourceHoldAge } from "./issue-resource-hold";

const comment = (id: string, body: string, createdAt: string) => ({ id, body, createdAt, deletedAt: null });
describe("latestVisibleResourceHold", () => {
  it("uses the message time when no measurement time is present", () => {
    expect(latestVisibleResourceHold([comment("a", "RESOURCE HOLD: disk low", "2026-12-20T10:00:00Z")]))
      .toEqual({ commentId: "a", at: "2026-12-20T10:00:00Z", source: "message" });
  });
  it("uses a newer explicit measurement, and ignores quoted repeats", () => {
    expect(latestVisibleResourceHold([
      comment("a", "RESOURCE HOLD: disk low\nMeasurement: 2026-12-20T09:30:00Z", "2026-12-20T10:00:00Z"),
      comment("b", "> RESOURCE HOLD: disk low", "2026-12-20T11:00:00Z"),
      comment("quoted-code", "```\nRESOURCE HOLD: disk low\n```", "2026-12-20T11:15:00Z"),
      comment("c", "RESOURCE HOLD: disk low\nMeasurement: 2026-12-20T16:30:00+05:00", "2026-12-20T12:00:00Z"),
    ])).toEqual({ commentId: "c", at: "2026-12-20T16:30:00+05:00", source: "measurement" });
  });
  it("does not replace a newer measurement with an older repeated measurement", () => {
    expect(latestVisibleResourceHold([
      comment("a", "RESOURCE HOLD: disk low\nMeasurement: 2026-12-20T09:30:00Z", "2026-12-20T10:00:00Z"),
      comment("b", "RESOURCE HOLD: disk low\nMeasurement: 2026-12-20T08:00:00Z", "2026-12-20T11:00:00Z"),
    ])).toEqual({ commentId: "a", at: "2026-12-20T09:30:00Z", source: "measurement" });
  });
  it("recognizes an explicit Russian resource hold", () => {
    expect(latestVisibleResourceHold([comment("r", "Ресурсный HOLD: диск", "2026-12-20T10:00:00Z")])?.commentId).toBe("r");
  });
  it("stops showing a hold after an explicit release", () => {
    expect(latestVisibleResourceHold([
      comment("a", "RESOURCE HOLD: disk low", "2026-12-20T10:00:00Z"),
      comment("b", "RESOURCE HOLD released", "2026-12-20T11:00:00Z"),
    ])).toBeNull();
  });
  it.each(["RESOURCE HOLD: not released", "Ресурсный HOLD: не снят"])(
    "does not treat a negated release as a release: %s", (body) => {
      expect(latestVisibleResourceHold([
        comment("a", "RESOURCE HOLD: disk low", "2026-12-20T10:00:00Z"),
        comment("b", body, "2026-12-20T11:00:00Z"),
      ])).not.toBeNull();
    },
  );
  it("does not revive a released hold from an older repeated measurement", () => {
    expect(latestVisibleResourceHold([
      comment("a", "RESOURCE HOLD: disk low\nMeasurement: 2026-12-20T09:30:00Z", "2026-12-20T10:00:00Z"),
      comment("b", "RESOURCE HOLD released", "2026-12-20T11:00:00Z"),
      comment("c", "RESOURCE HOLD: disk low\nMeasurement: 2026-12-20T09:30:00Z", "2026-12-20T12:00:00Z"),
    ])).toBeNull();
  });
  it("shows a new measurement after a release", () => {
    expect(latestVisibleResourceHold([
      comment("a", "RESOURCE HOLD released", "2026-12-20T11:00:00Z"),
      comment("b", "RESOURCE HOLD: disk low\nMeasurement: 2026-12-20T11:30:00Z", "2026-12-20T12:00:00Z"),
    ])).toEqual({ commentId: "b", at: "2026-12-20T11:30:00Z", source: "measurement" });
  });
  it("computes age from the instant across UTC offsets", () => {
    expect(resourceHoldAge("2026-12-20T11:30:00+05:00", "2026-12-20T08:30:00Z")).toBe("2h ago");
  });
});
