export interface Publisher {
  readonly workflow: string;
  readonly unified: boolean;
  readonly ref: string;
  readonly commit: string;
  readonly run: string;
  readonly identity: string;
}

export interface Authenticated {
  readonly name: string;
  readonly version: string;
  readonly signer: string;
  readonly ref: string;
  readonly source: string;
  readonly run: string;
}

export interface VerifyOptions {
  readonly fetchImpl?: typeof fetch;
  readonly verify?: (bundle: unknown, identity: string) => Promise<void>;
}

export const repository: string;
export const sdk: string;
export const lab: string;
export const protocol: string;
export const releaseMembers: readonly string[];
export const legacyWorkflow: string;
export const unifiedWorkflow: string;
export function labArchive(version: string): string;
export function registryTarball(name: string, version: string): string;
export function signerRefs(workflow: string, version: string): string[];
export function unifiedRelease(manifest: unknown, version: string, commit: string): boolean;
export function provenance(
  bundle: unknown,
  subject: { readonly name: string; readonly digest: Readonly<Record<string, string>> },
  version: string,
): Publisher;
export function samePublisher(a: Publisher, b: Publisher): boolean;
export function verifyInstalled(root?: string): {
  readonly version: string;
  readonly signer: Publisher;
  readonly sdkIntegrity: string;
  readonly bundle: unknown;
  readonly members: readonly { readonly name: string; readonly integrity: string }[];
};
export function verifyBundle(bundle: unknown, identity: string): Promise<void>;
export function authenticateNpm(
  name: string,
  version: string,
  integrity: string,
  signer: Publisher,
  options?: VerifyOptions,
): Promise<Authenticated>;
export function verifyIntake(
  root?: string,
  options?: VerifyOptions & { readonly online?: boolean },
): Promise<{
  readonly version: string;
  readonly signer: string;
  readonly ref: string;
  readonly source: string;
  readonly run: string;
  readonly authenticated: readonly Authenticated[];
}>;
