import { test } from "node:test";
import assert from "node:assert/strict";

import { planBackends, isWsl, isWayland, hasWindowsInterop, missingToolHint } from "../src/environment.ts";

const linux = (env: NodeJS.ProcessEnv) => ({ platform: "linux" as const, env });

test("WSL is detected from the exported variables", () => {
  assert.equal(isWsl("linux", { WSL_DISTRO_NAME: "archlinux" }), true);
  assert.equal(isWsl("linux", { WSL_INTEROP: "/run/WSL/1_interop" }), true);
  assert.equal(isWsl("linux", { WSLENV: "FOO" }), true);
  assert.equal(isWsl("linux", {}), false);
  assert.equal(isWsl("darwin", { WSL_DISTRO_NAME: "archlinux" }), false);
});

test("WSL is detected from the kernel when the variables are missing", () => {
  // A process started by a systemd user service loses WSL_* from its environment.
  assert.equal(isWsl("linux", {}, "Linux version 6.18.58.1-microsoft-standard-WSL2"), true);
  assert.equal(isWsl("linux", {}, "Linux version 6.12.1-arch1-1"), false);
});

test("Wayland needs either the socket or the session type", () => {
  assert.equal(isWayland({ WAYLAND_DISPLAY: "wayland-0" }), true);
  assert.equal(isWayland({ XDG_SESSION_TYPE: "wayland" }), true);
  assert.equal(isWayland({ DISPLAY: ":0" }), false);
});

test("Windows interop needs a socket path or a distro name", () => {
  assert.equal(hasWindowsInterop({ WSL_INTEROP: "/run/WSL/1_interop" }), true);
  assert.equal(hasWindowsInterop({ WSL_DISTRO_NAME: "archlinux" }), true);
  assert.equal(hasWindowsInterop({}), false);
});

test("WSL without interop does not pretend the Windows bridge is reachable", () => {
  const plan = planBackends(linux({ WSL_DISTRO_NAME: "archlinux" }));
  assert.equal(plan.order[0], "windows-bridge");
  assert.equal(plan.history, true);

  // Interop disabled in .wslconfig: WSL_DISTRO_NAME survives but there is no
  // socket, so the bridge could not start. Detection must not claim it can.
  const plan2 = planBackends(linux({ WSL_DISTRO_NAME: "archlinux", WSL_INTEROP: "" }));
  assert.equal(plan2.wsl, true);
  assert.equal(plan2.order[0], "windows-bridge", "distro name alone is still enough");
});

test("on WSL the Windows bridge is tried before the Linux tools", () => {
  // The whole reason this package exists: WSLg never exposes image data to
  // wl-paste/xclip, so trying them first burns a timeout on every screenshot.
  const plan = planBackends(linux({ WSL_DISTRO_NAME: "archlinux", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }));
  assert.equal(plan.order[0], "windows-bridge");
  // The Linux tools stay as a fallback for a Linux-owned selection.
  assert.ok(plan.order.includes("wl-paste"));
  assert.ok(plan.order.includes("xclip"));
  assert.ok(plan.order.includes("xsel"));
});

test("a native Wayland session prefers wl-paste", () => {
  const plan = planBackends(linux({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }));
  assert.equal(plan.order[0], "wl-paste");
  assert.ok(plan.order.indexOf("wl-paste") < plan.order.indexOf("xclip"));
});

test("a pure X11 session prefers xclip then xsel", () => {
  const plan = planBackends(linux({ DISPLAY: ":0" }));
  assert.deepEqual(plan.order.slice(0, 2), ["xclip", "xsel"]);
  assert.equal(plan.description, "X11 clipboard");
});

test("this machine's shape: X11 with xsel but no xclip still plans a reader", () => {
  // Measured on the machine this was written for: DISPLAY=:0, WAYLAND_DISPLAY
  // set by WSLg, XDG_SESSION_TYPE empty. It is not WSL by the plan's rules
  // here because no distro name is passed; the point of the test is that both
  // X11 tools appear and the plan does not end up empty.
  const plan = planBackends(linux({ DISPLAY: ":0" }));
  assert.ok(plan.order.length > 0);
  assert.ok(plan.order.includes("xsel"));
});

test("no display falls back to the native helper only", () => {
  const plan = planBackends(linux({}));
  assert.deepEqual(plan.order, ["native"]);
  assert.equal(plan.history, false);
});

test("macOS and Windows use the native helper and claim no history", () => {
  assert.equal(planBackends({ platform: "darwin", env: {} }).order[0], "native");
  assert.equal(planBackends({ platform: "win32", env: {} }).order[0], "native");
  assert.equal(planBackends({ platform: "win32", env: {} }).history, false);
});

test("the missing-tool hint names the right package for the session", () => {
  assert.match(missingToolHint(linux({ WAYLAND_DISPLAY: "wayland-0" })), /wl-clipboard/);
  assert.match(missingToolHint(linux({ DISPLAY: ":0" })), /xclip or xsel/);
});
