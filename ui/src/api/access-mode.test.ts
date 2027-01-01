import { describe, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
vi.mock("./client", () => ({ api: { get } }));

import { accessApi } from "./access";

describe("board access projection by deployment mode", () => {
  it.each([
    ["authenticated", "/auth/ui-capabilities"],
    ["local_trusted", "/cli-auth/me"],
  ] as const)("uses %s projection", async (mode, endpoint) => {
    await accessApi.getCurrentBoardAccess(mode);

    expect(get).toHaveBeenCalledWith(endpoint);
    get.mockClear();
  });
});
