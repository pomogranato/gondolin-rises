import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import type { BuildConfig } from "@earendil-works/gondolin";

const state = { vmCreates: 0, closes: 0 };

class FakeRealFSProvider {
  rootPath: string;

  constructor(hostPath: string) {
    this.rootPath = path.resolve(hostPath);
  }
}

class FakeShadowProvider {}

const fakeVm = {
  fs: { mkdir: async () => {} },
  close: async () => {
    state.closes++;
  },
};

mock.module("@earendil-works/gondolin", {
  namedExports: {
    RealFSProvider: FakeRealFSProvider,
    ShadowProvider: FakeShadowProvider,
    VM: {
      create: async (_options: unknown) => {
        state.vmCreates++;
        return fakeVm;
      },
    },
    createHttpHooks: () => {
      throw new Error("unexpected HTTP hooks");
    },
    getDefaultBuildConfig: () => ({ arch: "x86_64" }),
    loadAssetManifest: () => null,
    buildAssets: async () => {
      throw new Error("unexpected image build");
    },
    getAssetVersion: () => "v0.15.0",
    loadGuestAssets: () => ({}),
    validateBuildConfig: () => true,
    verifyAssets: () => true,
  },
});
mock.module("./dependencies.ts", {
  namedExports: { assertHostDependencies: async () => {} },
});
mock.module("./git-worktree.ts", {
  namedExports: {
    findLinkedWorktree: async () => null,
    verifyLinkedWorktree: async () => {},
  },
});
mock.module("./operations.ts", {
  namedExports: {
    guestWorkspacePath: (hostPath: string) => path.resolve(hostPath),
  },
});
mock.module("./ownership-provider.ts", {
  namedExports: { createOwnershipProvider: (provider: unknown) => provider },
});

const { getStartupImage } = await import("./images.ts");
const { createSandbox } = await import("./sandbox.ts");

let directory = "";
let workspace = "";
let previousCacheHome: string | undefined;
let previousGuestDir: string | undefined;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "vibe-runtime-test-"));
  workspace = path.join(directory, "workspace");
  await mkdir(workspace);
  previousCacheHome = process.env.XDG_CACHE_HOME;
  previousGuestDir = process.env.GONDOLIN_GUEST_DIR;
  process.env.XDG_CACHE_HOME = path.join(directory, "cache");
  delete process.env.GONDOLIN_GUEST_DIR;
  state.vmCreates = 0;
  state.closes = 0;
});

afterEach(async () => {
  if (previousCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = previousCacheHome;
  if (previousGuestDir === undefined) delete process.env.GONDOLIN_GUEST_DIR;
  else process.env.GONDOLIN_GUEST_DIR = previousGuestDir;
  await rm(directory, { recursive: true, force: true });
});

const config = { arch: "x86_64" } as BuildConfig;

test("Vibe runtime receives notices and its image update command", async () => {
  const notices: { message: string; level: string }[] = [];
  const sandbox = createSandbox(
    workspace,
    config,
    [],
    undefined,
    undefined,
    {},
    [],
    false,
    {
      notify: (message, level) => notices.push({ message, level }),
      updateCommand: "gondolin-vibe --gondolin-update-image",
    },
  );
  try {
    await sandbox.ensureVm();
    assert.equal(state.vmCreates, 1);
    assert.ok(
      notices.some(
        ({ message, level }) =>
          level === "warning" &&
          message.includes("gondolin-vibe --gondolin-update-image"),
      ),
      JSON.stringify(notices),
    );
    assert.ok(
      notices.some(
        ({ message, level }) =>
          level === "info" && message.includes("Gondolin VM ready"),
      ),
      JSON.stringify(notices),
    );
  } finally {
    await sandbox.close();
  }
  assert.equal(state.closes, 1);
});

test("startup image warning accepts a Vibe update command", async () => {
  const notices: string[] = [];
  const image = await getStartupImage(
    config,
    (message) => notices.push(message),
    undefined,
    path.join(directory, "images"),
    "gondolin-vibe --gondolin-update-image",
  );
  assert.equal(image, undefined);
  assert.match(
    notices.join("\n"),
    /gondolin-vibe --gondolin-update-image/,
  );
  assert.doesNotMatch(notices.join("\n"), /pi --update-gondolin-image/);
});

test("startup image warning preserves the Pi update command by default", async () => {
  const notices: string[] = [];
  const image = await getStartupImage(
    config,
    (message) => notices.push(message),
    undefined,
    path.join(directory, "images"),
  );
  assert.equal(image, undefined);
  assert.match(notices.join("\n"), /pi --update-gondolin-image --print/);
});
