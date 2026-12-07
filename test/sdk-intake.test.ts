/// <reference types="node" />
// SDK intake: fixtures only, no registry or Sigstore access.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  authenticateNpm,
  lab,
  labArchive,
  legacyWorkflow,
  protocol,
  provenance,
  registryTarball,
  sdk,
  signerRefs,
  unifiedRelease,
  unifiedWorkflow,
  verifyInstalled,
  verifyIntake,
} from "../scripts/sdk-intake.mjs";

const connect = "https://github.com/mdbase-dev/mdbase-connect";
const commit = "c".repeat(40);
const version = "0.10.0";
const run = `${connect}/actions/runs/123`;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const sri = (bytes: Buffer) => "sha512-" + createHash("sha512").update(bytes).digest("base64");
const trustModule = (environment: string) =>
  Buffer.from(`const metadata = ${JSON.stringify({ environment, assetSha256: "a".repeat(64) })};\nexport default metadata;\n`);

interface Signer {
  workflow: string;
  ref: string;
  commit: string;
  invocation: string;
}
const unified: Signer = { workflow: unifiedWorkflow, ref: `refs/tags/v${version}`, commit, invocation: `${run}/attempts/1` };
const legacy: Signer = { workflow: legacyWorkflow, ref: "refs/heads/main", commit, invocation: `${run}/attempts/1` };

function statement(signer: Signer, subject: { name: string; digest: Record<string, string> }) {
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: [subject],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { ref: signer.ref, repository: connect, path: `.github/workflows/${signer.workflow}` } },
        resolvedDependencies: [{ uri: `git+${connect}@${signer.ref}`, digest: { gitCommit: signer.commit } }],
      },
      runDetails: { builder: { id: "https://github.com/actions/runner/github-hosted" }, metadata: { invocationId: signer.invocation } },
    },
  };
}
const bundle = (value: unknown) => ({
  mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
  dsseEnvelope: { payload: Buffer.from(JSON.stringify(value)).toString("base64"), payloadType: "application/vnd.in-toto+json" },
});
const write = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value));
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Install {
  signer?: Signer;
  release?: unknown;
  sdkManifest?: Record<string, unknown>;
  protocolLock?: Record<string, unknown>;
  labTrust?: string;
}

// An installed tree as the repin leaves it: npm production SDK, the vendored LAB
// original and its bundle, the lock and node_modules.
function install({ signer = unified, release = { commit, candidate: `${version}-rc.2` }, sdkManifest = {}, protocolLock = {}, labTrust = "lab" }: Install = {}) {
  const root = mkdtempSync(join(tmpdir(), "tnext-sdk-intake-"));
  roots.push(root);
  const isUnified = signer.workflow === unifiedWorkflow;
  const dependencies = isUnified
    ? { dependencies: { [protocol]: version }, mdbaseRelease: release }
    : { dependencies: { [protocol]: "file:vendor/protocol.tgz" }, bundleDependencies: [protocol] };
  const labManifest = { name: lab, version, ...dependencies };
  const staging = join(root, "staging");
  write(join(staging, "package/package.json"), labManifest);
  write(join(staging, "package/dist/application/packaged-trust.js"), trustModule(labTrust));
  const archive = labArchive(version);
  mkdirSync(join(root, "vendor"));
  execFileSync("tar", ["-czf", join(root, archive), "-C", staging, "package"]);
  rmSync(staging, { recursive: true });
  const bytes = readFileSync(join(root, archive));
  write(join(root, `${archive}.sigstore.json`), bundle(statement(signer, { name: "sdk-lab.tgz", digest: { sha256: sha256(bytes) } })));

  write(join(root, "package.json"), { name: "tasknotes-browser-extension", dependencies: { [sdk]: version, [lab]: `file:${archive}` } });
  const bundled = isUnified ? {} : { bundleDependencies: [protocol] };
  const packages: Record<string, unknown> = {
    "": { dependencies: { [sdk]: version, [lab]: `file:${archive}` } },
    [`node_modules/${sdk}`]: { version, resolved: registryTarball(sdk, version), integrity: "sha512-c2Rr", ...bundled },
    [`node_modules/${lab}`]: { version, resolved: `file:${archive}`, integrity: sri(bytes), ...bundled },
  };
  if (isUnified) {
    packages[`node_modules/${protocol}`] = { version, resolved: registryTarball(protocol, version), integrity: "sha512-cHJvdG8=", ...protocolLock };
    write(join(root, "node_modules", protocol, "package.json"), { name: protocol, version });
  }
  write(join(root, "package-lock.json"), { lockfileVersion: 3, packages });
  write(join(root, "node_modules", sdk, "package.json"), { name: sdk, version, ...dependencies, ...sdkManifest });
  write(join(root, "node_modules", sdk, "dist/application/packaged-trust.js"), trustModule("production"));
  write(join(root, "node_modules", lab, "package.json"), labManifest);
  write(join(root, "node_modules", lab, "dist/application/packaged-trust.js"), trustModule(labTrust));
  return root;
}

// The registry for an install: each npm package's entry and its provenance.
function registry(root: string, signers: Record<string, Signer> = {}, records: Record<string, unknown> = {}) {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as {
    packages: Record<string, { integrity: string }>;
  };
  const responses = new Map<string, unknown>();
  for (const name of [sdk, protocol]) {
    const integrity = lock.packages[`node_modules/${name}`]?.integrity;
    if (integrity === undefined) continue;
    const signer = signers[name] ?? unified;
    responses.set(`https://registry.npmjs.org/${name}/${version}`, {
      name,
      version,
      dist: { integrity },
      mdbaseRelease: records[name] ?? { commit, candidate: `${version}-rc.2` },
    });
    const subject = {
      name: `pkg:npm/${name.replace("@", "%40")}@${version}`,
      digest: { sha512: Buffer.from(integrity.slice(7), "base64").toString("hex") },
    };
    responses.set(`https://registry.npmjs.org/-/npm/v1/attestations/${encodeURIComponent(name)}@${version}`, {
      attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: bundle(statement(signer, subject)) }],
    });
  }
  return ((url: string) => {
    const body = responses.get(url);
    return Promise.resolve(new Response(JSON.stringify(body ?? {}), { status: body === undefined ? 404 : 200 }));
  }) as typeof fetch;
}

const verified: string[] = [];
const verify = (_bundle: unknown, identity: string) => {
  verified.push(identity);
  return Promise.resolve();
};

describe("SDK intake", () => {
  it("accepts the unified signer only from the exact stable version tag", () => {
    expect(signerRefs(unifiedWorkflow, version)).toEqual([`refs/tags/v${version}`]);
    expect(signerRefs(unifiedWorkflow, `${version}-rc.2`)).toEqual([]);
    expect(signerRefs(legacyWorkflow, "0.9.14")).toEqual(["refs/heads/main", "refs/tags/v0.9.14"]);
    expect(signerRefs("publish-sdk.yml", version)).toEqual([]);
    const subject = { name: "sdk-lab.tgz", digest: { sha256: "0" } };
    expect(provenance(bundle(statement(unified, subject)), subject, version)).toMatchObject({
      workflow: unifiedWorkflow,
      unified: true,
      commit,
      run,
      identity: `${connect}/.github/workflows/${unifiedWorkflow}@refs/tags/v${version}`,
    });
    for (const ref of ["refs/heads/main", `refs/tags/v${version}-rc.2`, `refs/tags/sdk-v${version}`, "refs/tags/v0.9.14"]) {
      expect(() => provenance(bundle(statement({ ...unified, ref }, subject)), subject, version)).toThrow(`ref ${ref} is not accepted`);
    }
    expect(() => provenance(bundle(statement({ ...unified, workflow: "release.yml" }, subject)), subject, version)).toThrow(
      /unknown publisher/u,
    );
    expect(() => provenance(bundle(statement(unified, { ...subject, digest: { sha256: "1" } })), subject, version)).toThrow(
      /subject mismatch/u,
    );
  });

  it("requires a unified stable's release record to name the provenance commit", () => {
    expect(unifiedRelease({ mdbaseRelease: { commit, candidate: `${version}-rc.2` } }, version, commit)).toBe(true);
    for (const record of [
      undefined,
      { commit: "d".repeat(40), candidate: `${version}-rc.2` },
      { commit, candidate: `${version}-rc.0` },
      { commit, candidate: "0.10.1-rc.1" },
      { commit },
    ]) {
      expect(unifiedRelease({ mdbaseRelease: record }, version, commit), JSON.stringify(record)).toBe(false);
    }
    expect(unifiedRelease({ mdbaseRelease: { commit, candidate: `${version}-rc.2` } }, `${version}-rc.2`, commit)).toBe(false);
  });

  it("verifies the extension's own installed SDK", () => {
    const pinned = (JSON.parse(readFileSync("package.json", "utf8")) as { dependencies: Record<string, string> }).dependencies[sdk];
    const { version: installed, signer } = verifyInstalled(process.cwd());
    expect(installed).toBe(pinned);
    expect([legacyWorkflow, unifiedWorkflow]).toContain(signer.workflow);
  });

  it("accepts a legacy install and its npm SDK from the same run", async () => {
    const root = install({ signer: legacy });
    expect(verifyInstalled(root).members).toEqual([]);
    verified.length = 0;
    const result = await verifyIntake(root, { fetchImpl: registry(root, { [sdk]: legacy }), verify });
    expect(result).toMatchObject({ signer: legacyWorkflow, ref: "refs/heads/main", source: commit, run });
    expect(result.authenticated.map((entry) => entry.name)).toEqual([lab, sdk]);
    expect(verified).toEqual([
      `${connect}/.github/workflows/${legacyWorkflow}@refs/heads/main`,
      `${connect}/.github/workflows/${legacyWorkflow}@refs/heads/main`,
    ]);
  });

  it("accepts a unified install whose SDK, LAB original and protocol share one tag run and commit", async () => {
    const root = install();
    const result = await verifyIntake(root, { fetchImpl: registry(root), verify });
    expect(result).toMatchObject({ signer: unifiedWorkflow, ref: `refs/tags/v${version}`, source: commit, run });
    expect(result.authenticated.map((entry) => entry.name)).toEqual([lab, sdk, protocol]);
  });

  it("refuses an install that does not match its vendored LAB original", () => {
    expect(() => verifyInstalled(install({ labTrust: "production" }))).toThrow(/not the LAB environment/u);
    expect(() => verifyInstalled(install({ release: { commit: "d".repeat(40), candidate: `${version}-rc.2` } }))).toThrow(
      /release record does not match/u,
    );
    expect(() => verifyInstalled(install({ sdkManifest: { bundleDependencies: [protocol] } }))).toThrow(/protocol at its own version/u);
    expect(() => verifyInstalled(install({ protocolLock: { version: "0.9.15" } }))).toThrow(/must lock .* of the SDK release/u);
    const root = install();
    const archive = join(root, labArchive(version));
    writeFileSync(archive, Buffer.concat([readFileSync(archive), Buffer.from([0])]));
    expect(() => verifyInstalled(root)).toThrow(/subject mismatch/u);
  });

  it("refuses npm packages from another signer, ref, commit or run", async () => {
    const root = install();
    const { signer } = verifyInstalled(root);
    const cases: [string, Signer][] = [
      [sdk, { ...unified, workflow: legacyWorkflow }],
      [sdk, { ...unified, commit: "d".repeat(40) }],
      [protocol, { ...unified, invocation: `${connect}/actions/runs/456/attempts/1` }],
      [protocol, { ...unified, ref: "refs/heads/main" }],
    ];
    for (const [name, other] of cases) {
      const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as {
        packages: Record<string, { integrity: string }>;
      };
      const integrity = lock.packages[`node_modules/${name}`]?.integrity ?? "";
      await expect(
        authenticateNpm(name, version, integrity, signer, { fetchImpl: registry(root, { [name]: other }), verify }),
        JSON.stringify(other),
      ).rejects.toThrow(/SDK intake refusal/u);
    }
    await expect(
      verifyIntake(root, { fetchImpl: registry(root, {}, { [sdk]: { commit: "d".repeat(40), candidate: `${version}-rc.2` } }), verify }),
    ).rejects.toThrow(/release record does not match/u);
  });

  it("refuses a legacy-signed LAB original beside a unified npm SDK", async () => {
    const root = install({ signer: legacy });
    await expect(verifyIntake(root, { fetchImpl: registry(root, { [sdk]: unified }), verify })).rejects.toThrow(
      /not published by the LAB original's signer/u,
    );
  });
});
