import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Runs the VPN helper's own tests (ADR 0048).
 *
 * Separate from `npm test` because it needs a Go toolchain, and Docker when there is not one — which
 * `npm run check` must not start depending on. What it runs is worth having anyway: the suite stands
 * up a gateway that speaks the real AnyConnect exchange and carries real TCP over the real framing,
 * so it is the thing that says the protocol implementation still works.
 */
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tunnel = join(root, "packages", "desktop", "tunnel");

const local = spawnSync("go", ["version"], { stdio: "ignore" });
const result =
    local.status === 0
        ? spawnSync("go", ["test", "-count=1", "./..."], { cwd: tunnel, stdio: "inherit" })
        : spawnSync(
              "docker",
              [
                  "run",
                  "--rm",
                  "-v",
                  `${tunnel}:/src`,
                  "-w",
                  "/src",
                  "--user",
                  `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
                  "-e",
                  "GOPATH=/tmp/go",
                  "-e",
                  "GOCACHE=/tmp/go/cache",
                  "-e",
                  "GOFLAGS=-mod=mod",
                  process.env.GO_IMAGE ?? "golang:1",
                  "go",
                  "test",
                  "-count=1",
                  "./..."
              ],
              { stdio: "inherit" }
          );

process.exit(result.status ?? 1);
