import { describe, expect, it } from "vitest";
import { commentWaitWhenNoBlockers, explicitCommentWait } from "./issue-comment-wait";

describe("explicitCommentWait", () => {
  it("recognizes a direct statement of waiting", () => {
    expect(explicitCommentWait("Ждём CMP-2829. После этого продолжим.")).toBe("CMP-2829");
    expect(explicitCommentWait("Waiting for CMP-42 to finish.")).toBe("CMP-42");
  });
  it.each(["CMP-2829", "> Ждём CMP-2829", "Не ждём CMP-2829", "Ждём CMP-2829, больше не ждём", '"Ждём CMP-2829"'])
    ("ignores a mention, quotation, negation or released wait: %s", text => expect(explicitCommentWait(text)).toBeNull());
});

describe("commentWaitWhenNoBlockers", () => {
  it("requires a complete confirmation that there are no formal blockers", () => {
    expect(commentWaitWhenNoBlockers("Ждём CMP-2829", undefined)).toBeNull();
    expect(commentWaitWhenNoBlockers("Ждём CMP-2829", { complete: false, roots: [] })).toBeNull();
    expect(commentWaitWhenNoBlockers("Ждём CMP-2829", { complete: true, roots: [{}] })).toBeNull();
    expect(commentWaitWhenNoBlockers("Ждём CMP-2829", { complete: true, roots: [] })).toBe("CMP-2829");
  });
});
