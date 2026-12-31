import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, mock, test } from "node:test";
import type { BuildConfig } from "@earendil-works/gondolin";
import type { UserConfig } from "./user-config.ts";

type Notify = (message: string, level: "info" | "warning" | "error") => void;
type SandboxOptions = {
  localCwd: string;
  ensureVm: () => Promise<unknown>;
  closeVm: () => Promise<void>;
  instructions?: string;
};

const state = {
  buildConfig: null as BuildConfig | null,
  buildError: undefined as Error | undefined,
  userConfig: null as UserConfig | null,
  userError: undefined as Error | undefined,
  running: undefined as unknown,
  sessions: [] as { alive: boolean }[],
  sessionError: undefined as Error | undefined,
  dependencyError: undefined as Error | undefined,
  listCalls: 0,
  ensureCalls: 0,
  closeCalls: 0,
  createSandboxCalls: [] as unknown[][],
  dependencyCalls: [] as unknown[][],
  rebuildCalls: [] as unknown[][],
  sandboxOptions: [] as SandboxOptions[],
};

class FakeGondolinVibeSandbox {
  constructor(options: SandboxOptions) {
    state.sandboxOptions.push(options);
  }
}

mock.module("./build-config.ts", {
  namedExports: {
    loadBuildConfig: async (_configDir: string) => {
      if (state.buildError) throw state.buildError;
      return state.buildConfig;
    },
  },
});
mock.module("./user-config.ts", {
  namedExports: {
    loadUserConfig: async (_configDir: string) => {
      if (state.userError) throw state.userError;
      return state.userConfig;
    },
  },
});
mock.module("./sandbox.ts", {
  namedExports: {
    createSandbox: (...args: unknown[]) => {
      state.createSandboxCalls.push(args);
      return {
        ensureVm: async () => {
          state.ensureCalls++;
          return state.running;
        },
        close: async () => {
          state.closeCalls++;
        },
      };
    },
  },
});
mock.module("./dependencies.ts", {
  namedExports: {
    assertHostDependencies: async (...args: unknown[]) => {
      state.dependencyCalls.push(args);
      if (state.dependencyError) throw state.dependencyError;
    },
  },
});
mock.module("./images.ts", {
  namedExports: {
    rebuildImage: async (...args: unknown[]) => {
      state.rebuildCalls.push(args);
      return "/cache/image";
    },
  },
});
mock.module("./vibe-sandbox.ts", {
  namedExports: { GondolinVibeSandbox: FakeGondolinVibeSandbox },
});

const { createConfiguredVibeSandbox, updateGondolinImage } = await import(
  "./vibe-config.ts"
);

beforeEach(() => {
  state.buildConfig = null;
  state.buildError = undefined;
  state.userConfig = null;
  state.userError = undefined;
  state.running = undefined;
  state.sessions = [];
  state.sessionError = undefined;
  state.dependencyError = undefined;
  state.listCalls = 0;
  state.ensureCalls = 0;
  state.closeCalls = 0;
  state.createSandboxCalls.length = 0;
  state.dependencyCalls.length = 0;
  state.rebuildCalls.length = 0;
  state.sandboxOptions.length = 0;
});

const notify: Notify = () => {};

async function listSessions() {
  state.listCalls++;
  if (state.sessionError) throw state.sessionError;
  return state.sessions;
}

test("Vibe config forwards mounts, secrets, instructions, and update command", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vibe-config-test-"));
  try {
    const instructionsPath = path.join(directory, "INSTRUCTIONS.md");
    await writeFile(instructionsPath, "\uFEFFGuest instructions\n");
    state.buildConfig = { arch: "x86_64" } as BuildConfig;
    state.userConfig = {
      _version: 0,
      mounts: ["/shared"],
      secrets: { TOKEN: { hostEnv: "HOST_TOKEN" } },
      guestOnlyDirectories: ["node_modules"],
      mountGitWorktreeMetadata: true,
      sandboxAgentsFile: instructionsPath,
      toggleHotkey: "ctrl+alt+g",
    };
    state.running = { vm: { id: 1 }, mountRoots: ["/shared"] };
    const sandbox = await createConfiguredVibeSandbox({
      configDir: "/cfg",
      notify,
    });
    assert.ok(sandbox instanceof FakeGondolinVibeSandbox);
    const options = state.sandboxOptions[0];
    assert.equal(options.localCwd, process.cwd());
    assert.equal(options.instructions, "Guest instructions\n");
    assert.equal(await options.ensureVm(), state.running);
    await options.closeVm();
    assert.equal(state.ensureCalls, 1);
    assert.equal(state.closeCalls, 1);

    const args = state.createSandboxCalls[0];
    assert.equal(args[0], process.cwd());
    assert.equal(args[1], state.buildConfig);
    assert.deepEqual(args[2], ["/shared"]);
    assert.equal(args[3], undefined);
    assert.equal(args[4], undefined);
    assert.deepEqual(args[5], state.userConfig.secrets);
    assert.deepEqual(args[6], ["node_modules"]);
    assert.equal(args[7], true);
    const runtime = args[8] as { notify: Notify; updateCommand: string };
    assert.equal(runtime.notify, notify);
    assert.equal(
      runtime.updateCommand,
      "gondolin-vibe --gondolin-update-image",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Vibe config preserves build and user errors for sandbox startup", async () => {
  state.buildError = new Error("invalid build config");
  state.userError = new Error("invalid user config");
  await createConfiguredVibeSandbox({ configDir: "/cfg", notify });
  const args = state.createSandboxCalls[0];
  assert.equal(args[1], null);
  assert.deepEqual(args[2], []);
  assert.equal(args[3], "invalid build config");
  assert.equal(args[4], "invalid user config");
  assert.equal(state.sandboxOptions[0].instructions, undefined);
});

test("Vibe image update without config does not query sessions", async () => {
  assert.equal(
    await updateGondolinImage("/cfg", notify, { listSessions }),
    null,
  );
  assert.equal(state.listCalls, 0);
  assert.equal(state.dependencyCalls.length, 0);
  assert.equal(state.rebuildCalls.length, 0);
});

test("Vibe image update blocks on live sessions and query failure", async () => {
  state.buildConfig = { arch: "x86_64" } as BuildConfig;
  state.sessions = [{ alive: true }];
  await assert.rejects(
    updateGondolinImage("/cfg", notify, { listSessions }),
    /gondolin-vibe --gondolin-update-image/,
  );
  assert.equal(state.dependencyCalls.length, 0);
  assert.equal(state.rebuildCalls.length, 0);

  state.sessions = [];
  state.sessionError = new Error("session query failed");
  await assert.rejects(
    updateGondolinImage("/cfg", notify, { listSessions }),
    /session query failed/,
  );
  assert.equal(state.dependencyCalls.length, 0);
  assert.equal(state.rebuildCalls.length, 0);
});

test("Vibe image update checks dependencies before atomic rebuild", async () => {
  state.buildConfig = { arch: "arm64" } as BuildConfig;
  state.sessions = [{ alive: false }];
  assert.equal(
    await updateGondolinImage("/cfg", notify, { listSessions }),
    "/cache/image",
  );
  assert.equal(state.listCalls, 1);
  assert.equal(state.dependencyCalls.length, 1);
  assert.deepEqual(state.dependencyCalls[0][0], {
    buildImage: true,
    buildConfig: state.buildConfig,
    arch: "arm64",
    vmm: process.env.GONDOLIN_VMM,
  });
  assert.deepEqual(state.rebuildCalls[0], [state.buildConfig, "/cfg"]);
});

test("Vibe image update does not rebuild when dependencies are missing", async () => {
  state.buildConfig = { arch: "x86_64" } as BuildConfig;
  state.dependencyError = new Error("missing qemu-img");
  await assert.rejects(
    updateGondolinImage("/cfg", notify, { listSessions }),
    /missing qemu-img/,
  );
  assert.equal(state.dependencyCalls.length, 1);
  assert.equal(state.rebuildCalls.length, 0);
});
