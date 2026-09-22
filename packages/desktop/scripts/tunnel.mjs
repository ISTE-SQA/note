import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Builds `note-tunnel`, the helper that carries the app's traffic through the university VPN
 * (ADR 0048).
 *
 * It is Go, and this script exists because of what that buys: `GOOS=windows go build` on a Linux
 * machine produces a Windows executable with no C compiler, no cross-toolchain and no native module
 * — which is the same constraint that decided `node:sqlite` over a compiled database driver. A local
 * toolchain is used when there is one, and Docker when there is not, so that this works the same on a
 * developer's machine and inside `infra/docker/Dockerfile.desktop`.
 *
 * Targets are named as electron-builder names them, because that is who reads the output directory:
 *
 *     node scripts/tunnel.mjs            # this machine
 *     node scripts/tunnel.mjs win-x64 linux-x64
 */
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(root, "tunnel");

const goTargets = {
    "win-x64": ["windows", "amd64"],
    "win-arm64": ["windows", "arm64"],
    "linux-x64": ["linux", "amd64"],
    "linux-arm64": ["linux", "arm64"],
    "mac-x64": ["darwin", "amd64"],
    "mac-arm64": ["darwin", "arm64"],
    // The Android app runs the Linux build: a static binary needs nothing from bionic, and Android's
    // kernel is Linux. It names the phone's DNS servers itself (`tunnel/resolvers.go`, ADR 0211).
    "android-arm64": ["linux", "arm64"],
    "android-x64": ["linux", "amd64"]
};

function hostTarget() {
    const os = process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : "linux";
    return `${os}-${process.arch}`;
}

const targets = process.argv.slice(2).length > 0 ? process.argv.slice(2) : [hostTarget()];
for (const target of targets) {
    if (!goTargets[target]) {
        console.error(`Unknown target ${target}. One of: ${Object.keys(goTargets).join(", ")}`);
        process.exit(1);
    }
}

const local = spawnSync("go", ["version"], { stdio: "ignore" });
const useDocker = local.status !== 0;
if (useDocker) {
    console.log("No Go toolchain here; building the tunnel in Docker.");
}

for (const target of targets) {
    const [goos, goarch] = goTargets[target];
    const out = join(source, "bin", target);
    mkdirSync(out, { recursive: true });
    const name = goos === "windows" ? "note-tunnel.exe" : "note-tunnel";

    // `-trimpath` so the binary carries no build machine's paths, and `-s -w` because the symbol
    // table is a third of it and nothing here is debugged from a stack trace in the field.
    const build = ["build", "-trimpath", "-ldflags", "-s -w", "-o", join("bin", target, name), "."];
    const env = { ...process.env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch };

    const result = useDocker
        ? spawnSync(
              "docker",
              [
                  "run",
                  "--rm",
                  "-v",
                  `${source}:/src`,
                  "-w",
                  "/src",
                  "--user",
                  `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
                  "-e",
                  "CGO_ENABLED=0",
                  "-e",
                  `GOOS=${goos}`,
                  "-e",
                  `GOARCH=${goarch}`,
                  "-e",
                  "GOPATH=/tmp/go",
                  "-e",
                  "GOCACHE=/tmp/go/cache",
                  "-e",
                  "GOFLAGS=-mod=mod",
                  process.env.GO_IMAGE ?? "golang:1",
                  "go",
                  ...build
              ],
              { stdio: "inherit" }
          )
        : spawnSync("go", build, { cwd: source, stdio: "inherit", env });

    if (result.status !== 0) {
        console.error(`Could not build the tunnel for ${target}.`);
        process.exit(result.status ?? 1);
    }
    if (!existsSync(join(out, name))) {
        console.error(`The build for ${target} produced nothing.`);
        process.exit(1);
    }
    console.log(`tunnel: ${target}`);
}
