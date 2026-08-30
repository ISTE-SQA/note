import { describe, expect, it } from "vitest";
import { channelDigest, releaseKey } from "../src/releases/service.js";

/**
 * Reading electron-updater's channel file (ADR 0101).
 *
 * The digest in that file is what the server checks the uploaded artefact against, so the parsing has
 * to be right about the two shapes electron-builder emits — a top-level `path`/`sha512` pair, and a
 * `files:` list of `url`/`sha512` pairs — and, more importantly, has to answer *nothing* rather than
 * something plausible when the file describes a different build. A wrong digest refuses a good
 * upload; a digest read off the wrong entry accepts a bad one.
 */
const real = `version: 0.1.0
files:
  - url: Note-0.1.0.AppImage
    sha512: DWdc9HTS9yELjj5TIaFAIeObGs7E7i1tE5K7GfSmqcv=
    size: 141821907
path: Note-0.1.0.AppImage
sha512: DWdc9HTS9yELjj5TIaFAIeObGs7E7i1tE5K7GfSmqcv=
releaseDate: '2026-08-30T10:18:46.226Z'
`;

describe("a release's channel file", () => {
    it("finds the digest for the artefact it names", () => {
        expect(channelDigest(real, "Note-0.1.0.AppImage")).toBe("DWdc9HTS9yELjj5TIaFAIeObGs7E7i1tE5K7GfSmqcv=");
    });

    it("answers nothing for a file the channel does not mention", () => {
        // The upload is then accepted on its own computed digest rather than refused, which is right:
        // the check is "these two agree", and there is nothing to agree with.
        expect(channelDigest(real, "Note Setup 0.1.0.exe")).toBeUndefined();
    });

    /**
     * The failure this is really guarding: two artefacts in one channel file, where a naive scan
     * would return the first digest it saw for whichever name it was asked about.
     */
    it("does not hand back another artefact's digest", () => {
        const two = `version: 0.1.0
files:
  - url: Note Setup 0.1.0.exe
    sha512: FIRST=
    size: 1
  - url: Note-0.1.0.AppImage
    sha512: SECOND=
    size: 2
path: Note Setup 0.1.0.exe
sha512: FIRST=
`;
        expect(channelDigest(two, "Note Setup 0.1.0.exe")).toBe("FIRST=");
        expect(channelDigest(two, "Note-0.1.0.AppImage")).toBe("SECOND=");
        expect(channelDigest(two, "Note-0.2.0.AppImage")).toBeUndefined();
    });

    it("keys an object by what it is, not by what it hashes to", () => {
        // Content addressing is right everywhere else in this system and wrong here: the updater asks
        // for the file the channel file named, by that name (ADR 0101).
        expect(releaseKey("0.1.0", "win-x64", "Note Setup 0.1.0.exe")).toBe(
            "releases/0.1.0/win-x64/Note Setup 0.1.0.exe"
        );
    });
});
