// Cross-platform unit tests for stopping a running session before committing an update across an SDK change.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import { ModKind, SessionMode, type TgdStatus as LinkTgdStatus } from "../src/gen/tinkerglass-control.ts";
import type { LinkGoggles } from "../src/goggles.ts";
import { install } from "../src/install.ts";
import { Code } from "../src/link.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { watchTiming } from "../src/session.ts";
import { fromLink } from "../src/tgd.ts";

watchTiming.pollMs = 10;

const fw = firmwareInfo("01.00.1600");
const txt = (s: string) => new TextEncoder().encode(s);
const OLD_DIR = "v0.5.0-dev-63d0d18d-7ff3a404";
const OLD_VERSION = "0.5.0-dev-63d0d18d";
const OLD_INDEX = `tinkerglass-index 1\nversion ${OLD_VERSION}\nid 7ff3a404\nsdk 1.6.0\n`;
const EMPTY_OTHER_MODS = "@@VENDOR_ROOT\n@@KNOWN_PATHS\n@@GPS_STATUS\n@@CACHE_CMD\n@@PROCS\n@@END\n";

async function makeBundle(version: string) {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: Uint8Array, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, data);
    return { path, sha256: await sha256Hex(data), size: data.length, mode, label } satisfies FileEntry;
  };
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version, sdk: device.sdk,
    runtime: {
      files: [
        await entry("bin/tgd", txt("tgd " + version), "exec", "0755"),
        await entry("lib/loader.so", txt("loader"), "lib"),
        await entry("boot.rc", txt("boot rc"), "file"),
      ],
    },
    mods: [
      {
        manifest: validateManifest({ schema: 2, id: "core.display", name: "Display", version, summary: "s", build: { preload: { src: ["d.c"] } } }),
        files: [await entry("core/display.so", txt("display " + version), "lib")],
      },
      {
        manifest: validateManifest({ schema: 2, id: "core.link", name: "Link", version, summary: "s", build: { bins: { tinkerglass_link: { src: ["link.c"] } } } }),
        files: [await entry(device.files.link, txt("link " + version), "exec", "0755")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "official");
}

function fakeGoggles(opts: {
  runningIndex: string | null;
  readThrows?: boolean;
  switchWorks?: boolean;
}) {
  const calls: string[] = [];
  const reads: string[] = [];
  let running = true;
  let healthy = true;
  let activeDir = OLD_DIR;
  let activeVersion = OLD_VERSION;
  let tgdPid = 100;
  let uiPid = 200;
  let committedDir = "";

  const protoStatus = (): LinkTgdStatus => ({
    tgd: activeVersion,
    installed: true,
    version: activeVersion,
    dir: activeDir,
    indexError: "",
    mods: [
      { id: "core.display", version: activeVersion, kind: ModKind.CORE },
      { id: "core.link", version: activeVersion, kind: ModKind.CORE },
    ],
    otherVersions: [],
    bootStartInstalled: true,
    bootTrigger: true,
    armed: false,
    disabled: false,
    attempts: 0,
    attemptsMax: 2,
    build: { current: "10.00.67.17", installed: "10.00.67.17" },
    lastBoot: "",
    lastCrash: "",
    session: {
      running,
      info: running ? { mode: SessionMode.START, tgdPid, uiPid, startedMs: Date.now() - 40_000, healthy, dir: activeDir, tgdVersion: activeVersion } : undefined,
      health: running ? { pid: uiPid, loaded: 1, expected: 1, frames: 10, seconds: 30 } : undefined,
    },
    stockUi: running ? "stopped" : "running",
    vendorRo: true,
    ram: false,
    tree: "",
    usb: { enabled: true, active: true, restart: false },
    battery: undefined,
  });

  const g = {
    via: "usb" as const,
    device: () => ({
      sh: async () => ({ code: 0, out: EMPTY_OTHER_MODS }),
    }),
    status: async () => fromLink(protoStatus()),
    log: async () => "",
    link: {
      lost: null as Error | null,
      readWhole: async (path: string) => {
        reads.push(path);
        if (opts.readThrows) throw new Error("read failed");
        if (path === `${device.paths.vendor_root}/${OLD_DIR}/${device.files.index}`) {
          return opts.runningIndex === null ? null : txt(opts.runningIndex);
        }
        return null;
      },
      newStage: async () => { calls.push("newStage"); return "/data/tinkerglass/tmp/stage-1"; },
      writeFile: async () => {},
      discard: async () => { calls.push("discard"); return "discarded"; },
      commit: async () => {
        calls.push("commit");
        committedDir = `${OLD_DIR.slice(0, 1)}${targetVersionPlaceholder}-01234567`;
        return {
          code: Code.OK,
          message: `installed ${committedDir}`,
          committed: { dir: committedDir, installId: "id-1", previous: OLD_DIR },
        };
      },
      journal: async () => { calls.push("journal"); },
      stop: async () => {
        calls.push("stop");
        running = false;
        healthy = false;
        return { message: "stopped", ending: false };
      },
      switchVersion: async () => {
        calls.push("switchVersion");
        if (opts.switchWorks) {
          running = true;
          healthy = true;
          activeDir = committedDir;
          activeVersion = targetVersionPlaceholder;
          uiPid += 1;
        }
      },
      start: async () => {
        calls.push("start");
        running = true;
        healthy = true;
        activeDir = committedDir;
        activeVersion = targetVersionPlaceholder;
        tgdPid += 1;
        uiPid += 1;
        return "started";
      },
      status: async () => ({ tgdStatus: protoStatus(), nowMs: Date.now() }),
      settle: async () => { calls.push("settle"); return "settled"; },
      revert: async () => { calls.push("revert"); return { code: Code.OK, message: "reverted", rolled: { swapped: true } }; },
      close: async () => {},
    },
  };

  let targetVersionPlaceholder = "";
  return {
    g: g as unknown as LinkGoggles,
    calls,
    reads,
    setTargetVersion: (v: string) => { targetVersionPlaceholder = v; },
    setCommittedDir: (d: string) => {
      const origCommit = g.link.commit;
      g.link.commit = async () => {
        const res = await origCommit();
        committedDir = d;
        res.committed.dir = d;
        res.message = `installed ${d}`;
        return res;
      };
    },
  };
}

test("SDK mismatch stops the running session before committing and skips switchVersion", async () => {
  const b = await makeBundle("0.5.0-dev-39918e81");
  const f = fakeGoggles({ runningIndex: OLD_INDEX });
  f.setTargetVersion(b.meta.version);
  const lines: string[] = [];
  let stoppedCalled = false;

  const { makePlan } = await import("../src/plan.ts");
  const expectedDir = (await makePlan(b, { mods: [], bootStart: false }, fw.version, fw.platform)).dir;
  f.setCommittedDir(expectedDir);

  const res = await install(f.g, b, { mods: [], bootStart: false }, {
    firmware: fw,
    target: "vendor",
    healthTimeoutMs: 500,
    log: (s) => lines.push(s),
    stopped: () => { stoppedCalled = true; },
  });

  assert.equal(res.ok, true, res.error);
  assert.ok(lines.some((l) => /the mod SDK changes \(1\.6\.0 -> /.test(l)), lines.join("\n"));
  assert.ok(f.calls.indexOf("stop") >= 0, `expected stop in ${f.calls}`);
  assert.ok(f.calls.indexOf("stop") < f.calls.indexOf("commit"), `expected stop before commit: ${f.calls}`);
  assert.ok(!f.calls.includes("switchVersion"), `did not expect switchVersion in ${f.calls}`);
  assert.ok(f.calls.includes("start"), `expected start in ${f.calls}`);
  assert.equal(stoppedCalled, true);
  assert.ok(f.calls.includes("settle"), `expected settle in ${f.calls}`);
});

test("same SDK keeps the in-place switch without stopping upfront", async () => {
  const b = await makeBundle("0.5.0-dev-39918e81");
  const sameIndex = `tinkerglass-index 1\nversion ${OLD_VERSION}\nid 7ff3a404\nsdk ${device.sdk}\n`;
  const f = fakeGoggles({ runningIndex: sameIndex, switchWorks: true });
  f.setTargetVersion(b.meta.version);
  const { makePlan } = await import("../src/plan.ts");
  f.setCommittedDir((await makePlan(b, { mods: [], bootStart: false }, fw.version, fw.platform)).dir);

  const res = await install(f.g, b, { mods: [], bootStart: false }, {
    firmware: fw,
    target: "vendor",
    healthTimeoutMs: 500,
    log: () => {},
  });

  assert.equal(res.ok, true, res.error);
  assert.ok(!f.calls.includes("stop"), `did not expect stop in ${f.calls}`);
  assert.ok(f.calls.includes("switchVersion"), `expected switchVersion in ${f.calls}`);
  assert.ok(!f.calls.includes("start"), `did not expect start in ${f.calls}`);
});

test("unreadable running index still tries switchVersion and falls back to restart", async () => {
  const b = await makeBundle("0.5.0-dev-39918e81");
  const f = fakeGoggles({ runningIndex: null, switchWorks: false });
  f.setTargetVersion(b.meta.version);
  const { makePlan } = await import("../src/plan.ts");
  f.setCommittedDir((await makePlan(b, { mods: [], bootStart: false }, fw.version, fw.platform)).dir);
  const lines: string[] = [];

  const res = await install(f.g, b, { mods: [], bootStart: false }, {
    firmware: fw,
    target: "vendor",
    healthTimeoutMs: 250,
    log: (s) => lines.push(s),
  });

  assert.equal(res.ok, true, res.error);
  assert.ok(f.calls.includes("switchVersion"), `expected switchVersion in ${f.calls}`);
  assert.ok(f.calls.indexOf("switchVersion") < f.calls.indexOf("stop"), `expected restart stop after switchVersion: ${f.calls}`);
  assert.ok(f.calls.indexOf("stop") < f.calls.indexOf("start"), `expected start after stop: ${f.calls}`);
  assert.ok(lines.some((l) => /did not switch to the new version; restarting it/.test(l)), lines.join("\n"));
});
