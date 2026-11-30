declare const __PACKAGE_VERSION__: string | undefined;
declare const __BUILD_ID__: string | undefined;

/** This package's version: the build's, or a placeholder when running from
 * source (tests), which no comparison treats as newer than a release. */
export const PACKAGE_VERSION: string =
  typeof __PACKAGE_VERSION__ === "string" ? __PACKAGE_VERSION__ : "0.0.0-dev";

/** `<version>+g<git describe --always --dirty>`, fixed at build time. */
export const BUILD_ID: string =
  typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : `${PACKAGE_VERSION}+gunknown`;

/** Where the package records the build it installed. */
export const PACKAGED_BUILD_INFO = "/usr/lib/mindgraph-mcp/build-info.json";
/** The installed package's manifest; its `version` is the packaged version. */
export const PACKAGED_MANIFEST = "/usr/lib/mindgraph-mcp/package.json";

/** `major.minor.patch` of a version or build id; undefined when unparseable. */
export function parseVersion(value: string | undefined): [number, number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(value?.trim() ?? "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** True when `a` is an older release than `b`. Unparseable is never older. */
export function versionOlder(a: string, b: string): boolean {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return false;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i];
  }
  return false;
}
