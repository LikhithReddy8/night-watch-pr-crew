import { execFile } from "node:child_process";

export type GhRunner = (args: readonly string[]) => Promise<string>;

/** Run the GitHub CLI and return stdout. A failure carries gh's own stderr. */
export function createGh(bin: string): GhRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(bin, [...args], { maxBuffer: 256 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || error.message;
          reject(new Error(`${bin} ${args.slice(0, 2).join(" ")} failed: ${detail}`));
          return;
        }
        resolve(stdout);
      });
    });
}
