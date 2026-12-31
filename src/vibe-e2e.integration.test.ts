import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const enabled = process.env.GONDOLIN_VIBE_E2E_TEST === "1";
const binPath = fileURLToPath(new URL("./vibe-bin.ts", import.meta.url));
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

type ProcessResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputLimited: boolean;
};

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

async function runVibe(
  workspace: string,
  prompt: string,
): Promise<ProcessResult> {
  return new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        binPath,
        "-p",
        prompt,
        "--auto-approve",
        "--max-turns",
        "4",
        "--max-tokens",
        "4000",
        "--time-limit",
        "90",
        "--output",
        "text",
      ],
      {
        cwd: workspace,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let outputLimited = false;
    let timedOut = false;
    let settled = false;
    let forceTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      child.kill("SIGTERM");
      forceTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, 120000);
    const cleanup = () => {
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
    };
    const append = (current: string, chunk: Buffer): string => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        if (!outputLimited) stop();
        outputLimited = true;
        return current;
      }
      return current + chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code,
        signal,
        stdout,
        stderr,
        timedOut,
        outputLimited,
      });
    });
  });
}

test(
  "real Vibe runs tools in Gondolin without host fallback",
  { skip: !enabled, timeout: 150000 },
  async () => {
    assert.ok(
      Number(process.versions.node.split(".")[0]) >= 24,
      "Real Vibe E2E requires Node.js 24+",
    );
    const workspace = await mkdtemp(path.join(os.tmpdir(), "vibe-e2e-work-"));
    const hostDirectory = await mkdtemp(path.join(os.tmpdir(), "vibe-e2e-host-"));
    const hostOnly = path.join(hostDirectory, "host-only.txt");
    const marker = path.join(workspace, "guest-result.txt");
    await writeFile(hostOnly, "host-only-canary");
    const command = `if test -e ${shellQuote(hostOnly)}; then printf host > ${shellQuote(marker)}; else printf guest > ${shellQuote(marker)}; fi`;
    const prompt = [
      "Run exactly this command with the bash tool, without changing it:",
      command,
      "After it succeeds, reply exactly DONE.",
    ].join("\n");
    try {
      const result = await runVibe(workspace, prompt);
      assert.equal(result.timedOut, false, "real Vibe E2E timed out");
      assert.equal(result.outputLimited, false, "real Vibe E2E output cap hit");
      assert.equal(
        result.code,
        0,
        `Vibe exited ${result.code ?? result.signal}\n${result.stdout}\n${result.stderr}`,
      );
      assert.equal(await readFile(marker, "utf8"), "guest");
      assert.equal(await readFile(hostOnly, "utf8"), "host-only-canary");
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(hostDirectory, { recursive: true, force: true });
    }
  },
);
