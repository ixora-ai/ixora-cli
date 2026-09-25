import { describe, it, expect, vi, beforeEach } from "vitest";
import { diffManifests, fetchManifest } from "../../src/lib/manifest.js";
import type {
  ComponentKind,
  Manifest,
  ManifestPack,
  ManifestPackComponent,
} from "../../src/lib/manifest.js";
import { CLI_NAME } from "../../src/lib/constants.js";

const execaMock = vi.fn();
vi.mock("execa", () => ({
  execa: (...args: unknown[]) => execaMock(...args),
}));

function comp(
  kind: ComponentKind,
  id: string,
): ManifestPackComponent {
  return { id, kind, label: id, description: "", needs: [], gated_by: null };
}

function pack(
  id: string,
  version: string,
  components: ManifestPackComponent[] = [],
): ManifestPack {
  return {
    id,
    name: id,
    version,
    description: "",
    depends_on: [],
    gated_by: null,
    components,
  };
}

function manifest(...packs: ManifestPack[]): Manifest {
  return { version: 2, packs };
}

describe("diffManifests", () => {
  it("reports no changes for identical manifests", () => {
    const m = manifest(pack("core", "aaa", [comp("agents", "a")]));
    const diff = diffManifests(m, m);
    expect(diff.hasChanges).toBe(false);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
  });

  it("detects an added pack", () => {
    const prev = manifest(pack("core", "aaa"));
    const next = manifest(pack("core", "aaa"), pack("text2sql", "bbb"));
    const diff = diffManifests(prev, next);
    expect(diff.hasChanges).toBe(true);
    expect(diff.added.map((p) => p.id)).toEqual(["text2sql"]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
  });

  it("detects a removed pack", () => {
    const prev = manifest(pack("core", "aaa"), pack("legacy", "ccc"));
    const next = manifest(pack("core", "aaa"));
    const diff = diffManifests(prev, next);
    expect(diff.removed.map((p) => p.id)).toEqual(["legacy"]);
    expect(diff.added).toEqual([]);
    expect(diff.changed).toEqual([]);
  });

  it("detects a changed pack via version bump with component delta", () => {
    const prev = manifest(
      pack("core", "aaa", [comp("agents", "a"), comp("workflows", "w")]),
    );
    const next = manifest(
      pack("core", "bbb", [comp("agents", "a"), comp("agents", "b")]),
    );
    const diff = diffManifests(prev, next);
    expect(diff.changed).toHaveLength(1);
    const change = diff.changed[0];
    expect(change.next.id).toBe("core");
    expect(change.delta.added.map((c) => c.id)).toEqual(["b"]);
    expect(change.delta.removed.map((c) => c.id)).toEqual(["w"]);
  });

  it("flags a version change even when the component set is identical", () => {
    // Catches instruction-only tweaks once the platform hashes them into
    // the version, without any visible roster delta.
    const prev = manifest(pack("core", "aaa", [comp("agents", "a")]));
    const next = manifest(pack("core", "zzz", [comp("agents", "a")]));
    const diff = diffManifests(prev, next);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0].delta.added).toEqual([]);
    expect(diff.changed[0].delta.removed).toEqual([]);
  });

  it("flags a component-set change even when the version string is unchanged", () => {
    // Robust against old hand-versioned ("1.0") images that never bump.
    const prev = manifest(pack("core", "1.0", [comp("agents", "a")]));
    const next = manifest(
      pack("core", "1.0", [comp("agents", "a"), comp("teams", "t")]),
    );
    const diff = diffManifests(prev, next);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0].delta.added.map((c) => c.id)).toEqual(["t"]);
  });

  it("distinguishes same id across different kinds", () => {
    const prev = manifest(pack("core", "aaa", [comp("agents", "x")]));
    const next = manifest(pack("core", "bbb", [comp("teams", "x")]));
    const diff = diffManifests(prev, next);
    expect(diff.changed[0].delta.added.map((c) => c.kind)).toEqual(["teams"]);
    expect(diff.changed[0].delta.removed.map((c) => c.kind)).toEqual(["agents"]);
  });
});

describe("fetchManifest", () => {
  beforeEach(() => {
    execaMock.mockReset();
  });

  it("translates a registry denial into the register hint", async () => {
    // `run` implicitly pulls when the image is absent; a denied pull must
    // surface the recovery command, not a raw engine error.
    execaMock.mockRejectedValue(
      Object.assign(new Error("exited"), {
        stderr: "Error: denied: requested access to the resource is denied",
      }),
    );

    await expect(
      fetchManifest("ghcr.io/ibmi-agi/ixora-api:v1", "docker compose"),
    ).rejects.toThrow(`${CLI_NAME} stack register`);
  });

  it("propagates a non-registry engine error unchanged", async () => {
    const original = Object.assign(new Error("run failed"), {
      stderr: "no space left on device",
    });
    execaMock.mockRejectedValue(original);

    await expect(
      fetchManifest("ghcr.io/ibmi-agi/ixora-api:v1", "docker compose"),
    ).rejects.toBe(original);
  });
});
