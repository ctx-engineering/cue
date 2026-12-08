import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM script without type declarations
import { analyzeCommits } from "./analyze.mjs";
// @ts-expect-error -- plain ESM script without type declarations
import { analyze, parseTitle, releaseTypeForCommit } from "./policy.mjs";

describe("release policy", () => {
  it("accepts conventional titles, including multi-package scopes", () => {
    expect(parseTitle("feat(installer): support zed")).toEqual({
      type: "feat",
      scope: "installer",
      breaking: false,
      subject: "support zed",
      title: "feat(installer): support zed",
    });
    expect(parseTitle("feat(core,store,daemon,cli): Ed25519 client identity").scope).toBe("core,store,daemon,cli");
    expect(parseTitle("fix!: remove legacy format").breaking).toBe(true);
  });

  it("rejects titles that cannot guarantee a release", () => {
    expect(() => parseTitle("M4: client identity and safety")).toThrow(/expected/);
    expect(() => parseTitle("Merge pull request #1 from x/y")).toThrow(/expected/);
    expect(() => parseTitle("feature: add hooks")).toThrow(/unsupported type/);
    expect(() => parseTitle("feat: ")).toThrow(/expected/);
  });

  it("maps every non-feature type to a patch release", () => {
    for (const type of ["build", "ci", "chore", "docs", "fix", "perf", "refactor", "revert", "style", "test"]) {
      expect(releaseTypeForCommit({ subject: `${type}: change` }, "0.4.2")).toBe("patch");
    }
  });

  it("uses minor for features and for breaking changes while 0.x, major from 1.0", () => {
    expect(releaseTypeForCommit({ subject: "feat: add adapter" }, "0.4.2")).toBe("minor");
    expect(releaseTypeForCommit({ subject: "fix!: remove option" }, "0.4.2")).toBe("minor");
    expect(releaseTypeForCommit({ subject: "fix: change option", body: "BREAKING CHANGE: option removed" }, "0.4.2")).toBe("minor");
    expect(releaseTypeForCommit({ subject: "feat!: replace config schema" }, "1.2.0")).toBe("major");
  });

  it("selects the highest release and names an invalid commit", async () => {
    expect(analyze([{ subject: "fix: one" }, { subject: "feat: two" }], "0.1.0")).toBe("minor");
    expect(analyze([], "0.1.0")).toBe(null);
    expect(() => analyze([{ hash: "abcdef0123", subject: "unstructured" }], "0.1.0")).toThrow(/abcdef0/);
    const logged: string[] = [];
    const result = await analyzeCommits({}, { commits: [{ subject: "feat!: x" }], lastRelease: { version: "0.9.0" }, logger: { log: (m: string) => logged.push(m) } });
    expect(result).toBe("minor");
    expect(logged[0]).toMatch(/minor release/);
  });
});
