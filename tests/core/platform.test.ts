import { describe, expect, it } from "vitest";
import { isLinuxLike, isWindowsMountPath, isWsl, platformKind } from "../../src/core/platform.js";

describe("platformKind", () => {
  it("Given darwin, When classified, Then it is macos whatever the environment says", () => {
    expect(platformKind("darwin", { WSL_DISTRO_NAME: "Ubuntu" })).toBe("macos");
  });

  it("Given linux with WSL_DISTRO_NAME, When classified, Then it is wsl", () => {
    expect(platformKind("linux", { WSL_DISTRO_NAME: "Ubuntu-24.04" })).toBe("wsl");
  });

  it("Given linux with only WSL_INTEROP, When classified, Then it is wsl", () => {
    expect(platformKind("linux", { WSL_INTEROP: "/run/WSL/1_interop" })).toBe("wsl");
  });

  it("Given linux without WSL variables or with empty ones, When classified, Then it is linux", () => {
    expect(platformKind("linux", {})).toBe("linux");
    expect(platformKind("linux", { WSL_DISTRO_NAME: "" })).toBe("linux");
  });

  it("Given win32, When classified, Then it is other and not linux-like", () => {
    expect(platformKind("win32", {})).toBe("other");
    expect(isLinuxLike("other")).toBe(false);
    expect(isLinuxLike("macos")).toBe(false);
    expect(isLinuxLike("wsl")).toBe(true);
    expect(isLinuxLike("linux")).toBe(true);
  });
});

describe("isWsl", () => {
  it("Given an empty environment, When asked, Then it is false", () => {
    expect(isWsl({})).toBe(false);
  });
});

describe("isWindowsMountPath", () => {
  it("Given paths under /mnt/<drive>, When tested, Then they count; ext4 homes and /mnt/wsl do not", () => {
    expect(isWindowsMountPath("/mnt/c/Users/x/.wa-agent")).toBe(true);
    expect(isWindowsMountPath("/mnt/d")).toBe(true);
    expect(isWindowsMountPath("/home/x/.wa-agent")).toBe(false);
    expect(isWindowsMountPath("/mnt/wsl/shared")).toBe(false);
    expect(isWindowsMountPath("/mnt")).toBe(false);
  });
});
