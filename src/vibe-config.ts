import { readFile } from "node:fs/promises";
import type { BuildConfig } from "@earendil-works/gondolin";
import { loadBuildConfig } from "./build-config.ts";
import { assertHostDependencies } from "./dependencies.ts";
import { rebuildImage } from "./images.ts";
import { createSandbox } from "./sandbox.ts";
import { loadUserConfig, type UserConfig } from "./user-config.ts";
import { GondolinVibeSandbox } from "./vibe-sandbox.ts";

type Notify = (message: string, level: "info" | "warning" | "error") => void;

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export async function createConfiguredVibeSandbox(options: {
  configDir: string;
  notify: Notify;
}): Promise<GondolinVibeSandbox> {
  const localCwd = process.cwd();
  let config: BuildConfig | null = null;
  let configError: Error | undefined;
  try {
    config = await loadBuildConfig(options.configDir);
  } catch (error) {
    configError = asError(error);
  }

  let userConfig: UserConfig | null = null;
  let userConfigError: Error | undefined;
  let instructions: string | undefined;
  try {
    userConfig = await loadUserConfig(options.configDir);
    if (userConfig?.sandboxAgentsFile) {
      instructions = (await readFile(userConfig.sandboxAgentsFile, "utf8")).replace(
        /^\uFEFF/,
        "",
      );
    }
  } catch (error) {
    userConfigError = asError(error);
  }

  const sandbox = createSandbox(
    localCwd,
    config,
    userConfig?.mounts ?? [],
    configError?.message,
    userConfigError?.message,
    userConfig?.secrets,
    userConfig?.guestOnlyDirectories,
    userConfig?.mountGitWorktreeMetadata,
    {
      notify: options.notify,
      updateCommand: "gondolin-vibe --gondolin-update-image",
    },
  );
  return new GondolinVibeSandbox({
    localCwd,
    ensureVm: () => sandbox.ensureVm(),
    closeVm: () => sandbox.close(),
    ...(instructions === undefined ? {} : { instructions }),
  });
}

export async function updateGondolinImage(
  configDir: string,
  _notify: Notify,
  options: {
    listSessions?: () => Promise<readonly { alive: boolean }[]>;
  } = {},
): Promise<string | null> {
  const config = await loadBuildConfig(configDir);
  if (!config) return null;
  const listSessions =
    options.listSessions ??
    (await import("@earendil-works/gondolin")).listSessions;
  if ((await listSessions()).some((session) => session.alive)) {
    throw new Error(
      "Gondolin sessions are active. Close all Gondolin sessions, then run `gondolin-vibe --gondolin-update-image` again.",
    );
  }
  await assertHostDependencies({
    buildImage: true,
    buildConfig: config,
    arch: config.arch,
    vmm: process.env.GONDOLIN_VMM,
  });
  return rebuildImage(config, configDir);
}
