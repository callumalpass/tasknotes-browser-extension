// Verifies the mdbase SDK the extension installs. Production comes from npm at an
// exact version. The LAB original is vendored at the same version, with the
// Sigstore bundle Connect's publisher signed it with
// (`vendor/mdbase-dev-sdk-lab-<version>.tgz.sigstore.json`).
//
// The committed LAB bundle names the publisher: its workflow, ref, source commit
// and run. The npm SDK and every other member of the release must have been
// published by that same run from that same commit.
//
// Two Connect publishers are accepted:
// - `publish-sdk-npm.yml` signed every legacy release, from main or the exact
//   `v<version>` tag. It stays valid for those releases after its deletion.
// - `publish-npm.yml`, the unified publisher, only from exactly
//   `refs/tags/v<version>` and only for a stable version. A unified stable keeps
//   the record of the qualified RC it was promoted from (`mdbaseRelease`), whose
//   commit must equal the provenance commit. It depends on the protocol from npm
//   at its own version instead of bundling it, and the protocol must come from
//   the same tag run and commit.
//
// `npm test` runs the offline checks against the installed tree;
// `npm run check:sdk` adds the npm provenance and Sigstore signature checks.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const repository = "mdbase-dev/mdbase-connect";
export const sdk = "@mdbase-dev/sdk";
export const lab = "@mdbase-dev/sdk-lab";
export const protocol = "@mdbase-dev/connect-protocol";
// Packages the unified publisher releases at the SDK's version. Any the
// extension installs must come from the same run as the SDK.
export const releaseMembers = Object.freeze([protocol, "@mdbase-dev/ui", "@mdbase-dev/i18n"]);
export const legacyWorkflow = "publish-sdk-npm.yml";
export const unifiedWorkflow = "publish-npm.yml";
const predicateType = "https://slsa.dev/provenance/v1";
const registry = "https://registry.npmjs.org";
const stable = /^\d+\.\d+\.\d+$/u;
const exact = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u;

const need = (ok, message) => {
  if (!ok) throw new Error("SDK intake refusal: " + message);
};
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sri = (bytes) => "sha512-" + createHash("sha512").update(bytes).digest("base64");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
export const labArchive = (version) => `vendor/mdbase-dev-sdk-lab-${version}.tgz`;
export const registryTarball = (name, version) => `${registry}/${name}/-/${name.split("/")[1]}-${version}.tgz`;

/** The refs a signer may publish `version` from; none for an unknown signer or a unified pre-release. */
export function signerRefs(workflow, version) {
  if (workflow === unifiedWorkflow) return stable.test(version) ? [`refs/tags/v${version}`] : [];
  if (workflow === legacyWorkflow) return ["refs/heads/main", `refs/tags/v${version}`];
  return [];
}

/** A unified stable keeps the record of the `<version>-rc.N` candidate it was promoted from. */
export function unifiedRelease(manifest, version, commit) {
  const record = manifest?.mdbaseRelease;
  return (
    stable.test(version) &&
    /^[a-f0-9]{40}$/u.test(commit ?? "") &&
    record?.commit === commit &&
    typeof record.candidate === "string" &&
    new RegExp(`^${version.replaceAll(".", "\\.")}-rc\\.[1-9][0-9]*$`, "u").test(record.candidate)
  );
}

/**
 * The publisher an SLSA provenance statement names, checked against one subject.
 * `run` is the workflow run without its attempt, so a retried job stays the same run.
 */
export function provenance(bundle, subject, version) {
  need(typeof bundle?.dsseEnvelope?.payload === "string", `${subject.name} provenance is not a DSSE bundle`);
  const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8"));
  need(statement.predicateType === predicateType, `${subject.name} provenance type mismatch`);
  need(
    statement.subject?.length === 1 &&
      statement.subject[0]?.name === subject.name &&
      Object.entries(subject.digest).every(([algorithm, value]) => statement.subject[0]?.digest?.[algorithm] === value),
    `${subject.name} provenance subject mismatch`,
  );
  const definition = statement.predicate?.buildDefinition;
  const workflow = definition?.externalParameters?.workflow;
  need(workflow?.repository === `https://github.com/${repository}`, `${subject.name} provenance repository mismatch`);
  const name = [legacyWorkflow, unifiedWorkflow].find((candidate) => workflow.path === `.github/workflows/${candidate}`);
  need(name, `${subject.name} was signed by an unknown publisher`);
  need(signerRefs(name, version).includes(workflow.ref), `${subject.name} publisher ref ${workflow.ref} is not accepted for ${version}`);
  const sources = (definition.resolvedDependencies ?? []).filter(
    (source) => source.uri === `git+https://github.com/${repository}@${workflow.ref}`,
  );
  need(sources.length === 1 && /^[a-f0-9]{40}$/u.test(sources[0].digest?.gitCommit ?? ""), `${subject.name} provenance source missing`);
  const identity = `https://github.com/${repository}/${workflow.path}@${workflow.ref}`;
  const run = /^(https:\/\/github\.com\/mdbase-dev\/mdbase-connect\/actions\/runs\/[0-9]+)\/attempts\/[0-9]+$/u.exec(
    statement.predicate.runDetails?.metadata?.invocationId ?? "",
  )?.[1];
  need(run, `${subject.name} provenance run missing`);
  return { workflow: name, unified: name === unifiedWorkflow, ref: workflow.ref, commit: sources[0].digest.gitCommit, run, identity };
}

/** Same signer, ref, commit and run. */
export function samePublisher(a, b) {
  return a.workflow === b.workflow && a.ref === b.ref && a.commit === b.commit && a.run === b.run && a.identity === b.identity;
}

const archiveMember = (archive, path) =>
  execFileSync("tar", ["-xOzf", archive, `package/${path}`], { maxBuffer: 16 * 1024 * 1024 });
function trustEnvironment(module) {
  const match = /^const metadata = (\{.*\});$/mu.exec(module.toString());
  need(match, "packaged trust metadata missing");
  return JSON.parse(match[1]).environment;
}

// Offline: manifest, vendored LAB original and its bundle, lock and installed packages agree.
export function verifyInstalled(root = process.cwd()) {
  root = resolve(root);
  const dependencies = json(join(root, "package.json")).dependencies ?? {};
  const version = dependencies[sdk];
  need(exact.test(version ?? ""), "production SDK must be an exact npm version");
  const archivePath = labArchive(version);
  need(dependencies[lab] === `file:${archivePath}`, "LAB original must be the vendored archive at the production version");
  need(existsSync(join(root, `${archivePath}.sigstore.json`)), "LAB original requires its Sigstore bundle");
  const archive = readFileSync(join(root, archivePath));
  const bundle = json(join(root, `${archivePath}.sigstore.json`));
  const signer = provenance(bundle, { name: "sdk-lab.tgz", digest: { sha256: sha256(archive) } }, version);

  const archived = JSON.parse(archiveMember(join(root, archivePath), "package.json").toString());
  need(archived.name === lab && archived.version === version, "LAB archive package identity mismatch");
  const labTrust = archiveMember(join(root, archivePath), "dist/application/packaged-trust.js");
  need(trustEnvironment(labTrust) === "lab", "vendored LAB original is not the LAB environment");

  // Locked integrity: npm ci installs exactly these bytes.
  const lock = json(join(root, "package-lock.json"));
  const importer = lock.packages?.[""]?.dependencies ?? {};
  need(importer[sdk] === version && importer[lab] === dependencies[lab], "SDK lock importer differs from package.json");
  const sdkLock = lock.packages?.[`node_modules/${sdk}`];
  need(
    sdkLock?.version === version && sdkLock.resolved === registryTarball(sdk, version) && /^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(sdkLock.integrity ?? ""),
    "SDK lock entry must be the npm release",
  );
  const labLock = lock.packages?.[`node_modules/${lab}`];
  need(labLock?.version === version && labLock.resolved === dependencies[lab] && labLock.integrity === sri(archive), "LAB lock integrity mismatch");

  // Installed name, version and environment.
  const installedSdk = json(join(root, "node_modules", sdk, "package.json"));
  need(installedSdk.name === sdk && installedSdk.version === version, "installed SDK name/version mismatch");
  need(
    trustEnvironment(readFileSync(join(root, "node_modules", sdk, "dist/application/packaged-trust.js"))) === "production",
    "installed SDK is not the production environment",
  );
  const installedLab = json(join(root, "node_modules", lab, "package.json"));
  need(installedLab.name === lab && installedLab.version === version, "installed LAB SDK name/version mismatch");
  need(
    readFileSync(join(root, "node_modules", lab, "dist/application/packaged-trust.js")).equals(labTrust),
    "installed LAB SDK trust differs from the vendored original",
  );

  const members = [];
  if (signer.unified) {
    for (const manifest of [installedSdk, archived]) {
      need(unifiedRelease(manifest, version, signer.commit), `${manifest.name} release record does not match the provenance commit`);
      need(
        manifest.dependencies?.[protocol] === version &&
          !manifest.bundleDependencies?.includes(protocol) &&
          !manifest.bundledDependencies?.includes(protocol),
        `${manifest.name} must take the protocol at its own version from npm`,
      );
    }
    // Every installed copy of a release member is the release's own tarball.
    for (const name of releaseMembers) {
      const entries = Object.entries(lock.packages).filter(([path]) => path.endsWith(`node_modules/${name}`));
      need(name !== protocol || entries.length > 0, "protocol lock entry missing");
      for (const [path, entry] of entries) {
        need(
          entry.version === version && entry.resolved === registryTarball(name, version) && /^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(entry.integrity ?? ""),
          `${path} must lock ${name} of the SDK release`,
        );
        need(json(join(root, path, "package.json")).version === version, `${path} installed version mismatch`);
      }
      const integrities = new Set(entries.map(([, entry]) => entry.integrity));
      need(integrities.size <= 1, `${name} lock integrity differs between installs`);
      if (integrities.size === 1) members.push({ name, integrity: [...integrities][0] });
    }
  } else {
    for (const [manifest, entry] of [[installedSdk, sdkLock], [archived, labLock]]) {
      need(
        manifest.bundleDependencies?.includes(protocol) && entry.bundleDependencies?.includes(protocol),
        `legacy ${manifest.name} must bundle its protocol`,
      );
    }
  }
  return { version, signer, sdkIntegrity: sdkLock.integrity, bundle, members };
}

async function publicJson(url, fetchImpl) {
  const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  need(response.ok, `${url} unavailable (${response.status})`);
  return response.json();
}

// The sigstore npm itself signs and verifies provenance with. npm may live
// outside `npm root --global` (a system npm with a user prefix), so also
// resolve it from the npm on PATH.
function npmSigstore() {
  const candidates = [join(execFileSync("npm", ["root", "--global"], { encoding: "utf8" }).trim(), "npm/package.json")];
  try {
    candidates.push(realpathSync(execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim()));
  } catch {
    // npm is not on PATH.
  }
  for (const from of candidates) {
    try {
      return createRequire(from)("sigstore");
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error("SDK intake refusal: npm's sigstore is unavailable");
}

export async function verifyBundle(bundle, identity) {
  await npmSigstore().verify(bundle, {
    certificateIssuer: "https://token.actions.githubusercontent.com",
    certificateIdentityURI: identity,
    tlogThreshold: 1,
    ctLogThreshold: 1,
    timeout: 15_000,
    retry: { retries: 0 },
  });
}

/** An npm release at the locked integrity, published by the same signer, ref, commit and run as the LAB original. */
export async function authenticateNpm(name, version, integrity, signer, { fetchImpl = fetch, verify = verifyBundle } = {}) {
  const entry = await publicJson(`${registry}/${name}/${version}`, fetchImpl);
  need(entry.name === name && entry.version === version && entry.dist?.integrity === integrity, `exact npm ${name} version/integrity mismatch`);
  if (signer.unified) need(unifiedRelease(entry, version, signer.commit), `${name} release record does not match the provenance commit`);
  const attestations = await publicJson(`${registry}/-/npm/v1/attestations/${encodeURIComponent(name)}@${version}`, fetchImpl);
  const proofs = (attestations.attestations ?? []).filter((item) => item.predicateType === predicateType);
  need(proofs.length === 1, `exactly one npm provenance attestation is required for ${name}`);
  const subject = {
    name: `pkg:npm/${name.split("/").map(encodeURIComponent).join("/")}@${version}`,
    digest: { sha512: Buffer.from(integrity.slice(7), "base64").toString("hex") },
  };
  const source = provenance(proofs[0].bundle, subject, version);
  need(samePublisher(source, signer), `${name} was not published by the LAB original's signer, ref, commit and run`);
  await verify(proofs[0].bundle, source.identity);
  return { name, version, signer: source.workflow, ref: source.ref, source: source.commit, run: source.run };
}

export async function verifyIntake(root = process.cwd(), { online = true, fetchImpl = fetch, verify = verifyBundle } = {}) {
  const { version, signer, sdkIntegrity, bundle, members } = verifyInstalled(root);
  const result = { version, signer: signer.workflow, ref: signer.ref, source: signer.commit, run: signer.run, authenticated: [] };
  if (!online) return result;
  await verify(bundle, signer.identity);
  result.authenticated.push({ name: lab, version, signer: signer.workflow, ref: signer.ref, source: signer.commit, run: signer.run });
  result.authenticated.push(await authenticateNpm(sdk, version, sdkIntegrity, signer, { fetchImpl, verify }));
  for (const member of members) {
    result.authenticated.push(await authenticateNpm(member.name, version, member.integrity, signer, { fetchImpl, verify }));
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const offline = process.argv.includes("--offline");
  console.log(JSON.stringify(await verifyIntake(process.cwd(), { online: !offline }), null, 2));
}
