import { EventEmitter } from "node:events";
import { type ChildProcess, spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  recoveryFailureDiagnostic,
  runFirestoreRecovery,
} from "./run-recovery.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
afterEach(() => vi.resetAllMocks());

describe("recovery process lifecycle", () => {
  it("isolates each phase and waits for close before starting the next", async () => {
    const children: ChildProcess[] = [];
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter() as ChildProcess;
      children.push(child);
      return child;
    });
    const result = runFirestoreRecovery({
      PATH: process.env.PATH,
      FIRESTORE_RECOVERY_PROJECT_ID: "demo-recovery-lifecycle",
      GOOGLE_CLOUD_PROJECT: "production-must-not-inherit",
    });
    const directories: string[] = [];
    const ports: number[] = [];
    let exportPath: string | undefined;
    for (let index = 0; index < 3; index++) {
      await vi.waitFor(() => expect(children).toHaveLength(index + 1));
      const [, rawArgs, rawOptions] = vi.mocked(spawn).mock.calls[index]!;
      const args = rawArgs as string[];
      const options = rawOptions as { cwd: string; env: NodeJS.ProcessEnv };
      directories.push(options.cwd);
      expect(options.env.GOOGLE_CLOUD_PROJECT).toBe("demo-recovery-lifecycle");
      const configPath = args[args.indexOf("--config") + 1]!;
      const config = JSON.parse(await readFile(configPath, "utf8"));
      ports.push(
        config.emulators.firestore.port,
        config.emulators.firestore.websocketPort,
        config.emulators.hub.port,
        config.emulators.logging.port,
      );
      if (index === 0) exportPath = args[args.indexOf("--export-on-exit") + 1];
      if (index === 1) {
        expect(args).not.toContain("--import");
        expect(args).not.toContain("--export-on-exit");
      }
      if (index === 2)
        expect(args[args.indexOf("--import") + 1]).toBe(exportPath);
      children[index]!.emit("exit", 0, null);
      await setImmediate();
      expect(children).toHaveLength(index + 1);
      children[index]!.emit("close", 0, null);
    }
    await result;
    expect(new Set(ports).size).toBe(12);
    expect(new Set(directories).size).toBe(3);
    expect(
      directories.map((dir) => dir.slice(dir.lastIndexOf("/") + 1)),
    ).toEqual(["seed", "empty", "recovered"]);
    await expect(
      readFile(join(dirname(directories[0]!), "local-credential.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails without starting another phase and exposes only safe diagnostics", async () => {
    const child = new EventEmitter() as ChildProcess;
    vi.mocked(spawn).mockReturnValue(child);
    const result = runFirestoreRecovery({
      FIRESTORE_RECOVERY_PROJECT_ID: "demo-failed-recovery",
    });
    const rejected = expect(result).rejects.toThrow(
      /seed exited with code 2.*EADDRINUSE.*Server.listen/,
    );
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const options = vi.mocked(spawn).mock.calls[0]![2] as { cwd: string };
    await writeFile(
      join(options.cwd, "firebase-debug.log"),
      "Error: listen EADDRINUSE with secret-content\n    at Server.listen (/private/path.js:1:2)\n",
    );
    child.emit("close", 2, null);
    await rejected;
    expect(spawn).toHaveBeenCalledTimes(1);
    await expect(
      readFile(join(options.cwd, "firebase-debug.log")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not copy log bodies, credentials or paths into diagnostics", () => {
    const result = recoveryFailureDiagnostic(
      "Bearer private-token\nError: secret-note ENOENT\n    at startPhase (/private/user/path.ts:1:2)\n",
    );
    expect(result).toBe("System codes: ENOENT. Stack functions: startPhase.");
    expect(
      recoveryFailureDiagnostic("private text without system errors"),
    ).toBe("");
  });
});
