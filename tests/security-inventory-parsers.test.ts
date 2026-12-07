import { describe, expect, it } from "vitest";
import { DomainError } from "../packages/core/src/errors.js";
import {
  inventoryFormatFor,
  parseBunLock,
  parseCargoLock,
  parseCycloneDx,
  parseDpkgQuery,
  parseGoSum,
  parsePackageLock,
  parsePnpmLock,
  parsePurl,
  parseRequirements,
} from "../packages/core/src/inventory/index.js";

const pick = (components: { name: string; version: string }[]) =>
  components.map((c) => `${c.name}@${c.version}`);

describe("inventory parsers", () => {
  it("reads bun.lock with trailing commas, scoped names and skipped workspaces", () => {
    const text = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "app",
      "dependencies": { "hono": "^4.6.0", },
      "devDependencies": { "@types/node": "^22.0.0", },
    },
    "packages/lib": { "name": "@app/lib", },
  },
  "packages": {
    "@app/lib": ["@app/lib@workspace:packages/lib"],
    "@types/node": ["@types/node@22.10.1", "", { "dependencies": { "undici-types": "~6.20.0" } }, "sha512-x"],
    "hono": ["hono@4.6.13", "", {}, "sha512-y"],
    "undici-types": ["undici-types@6.20.0", "", {}, "sha512-z"],
    "left": ["left@github:owner/left#abc", {}],
    "hono/nested": ["nested@1.0.0", "", {}, "sha512-w"],
  },
}`;
    const components = parseBunLock(text);
    expect(pick(components)).toEqual([
      "@types/node@22.10.1",
      "hono@4.6.13",
      "nested@1.0.0",
      "undici-types@6.20.0",
    ]);
    expect(components.find((c) => c.name === "hono")).toMatchObject({
      scope: "runtime",
      direct: true,
    });
    expect(components.find((c) => c.name === "@types/node")).toMatchObject({
      scope: "development",
      direct: true,
    });
    expect(components.find((c) => c.name === "undici-types")).toMatchObject({
      scope: "unknown",
      direct: false,
    });
  });

  it("reads package-lock.json v3 with dev flags and nested paths", () => {
    const text = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "app", dependencies: { express: "^4" }, devDependencies: { vitest: "^2" } },
        "node_modules/express": { version: "4.21.1" },
        "node_modules/vitest": { version: "2.1.8", dev: true },
        "node_modules/express/node_modules/debug": { version: "2.6.9" },
        "node_modules/@scope/pkg": { version: "1.0.0" },
        "node_modules/local": { resolved: "packages/local", link: true },
        "packages/local": { version: "0.0.1" },
      },
    });
    const components = parsePackageLock(text);
    expect(pick(components)).toEqual([
      "@scope/pkg@1.0.0",
      "debug@2.6.9",
      "express@4.21.1",
      "vitest@2.1.8",
    ]);
    expect(components.find((c) => c.name === "vitest")).toMatchObject({
      scope: "development",
      direct: true,
    });
    expect(components.find((c) => c.name === "debug")).toMatchObject({ direct: false });
  });

  it("reads pnpm-lock.yaml v6 and v9 keys", () => {
    const v6 = `lockfileVersion: '6.0'

dependencies:
  express:
    specifier: ^4.21.0
    version: 4.21.1

devDependencies:
  typescript:
    specifier: ^5
    version: 5.7.2

packages:

  /express@4.21.1:
    resolution: {integrity: sha512-a}
    dev: false

  /typescript@5.7.2:
    resolution: {integrity: sha512-b}
    dev: true

  /@babel/core@7.26.0(supports-color@8.1.1):
    resolution: {integrity: sha512-c}
    dev: true
`;
    const first = parsePnpmLock(v6);
    expect(pick(first)).toEqual(["@babel/core@7.26.0", "express@4.21.1", "typescript@5.7.2"]);
    expect(first.find((c) => c.name === "express")).toMatchObject({
      scope: "runtime",
      direct: true,
    });
    expect(first.find((c) => c.name === "@babel/core")).toMatchObject({
      scope: "development",
      direct: false,
    });
    const v9 = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@hono/node-server':
        specifier: ^1
        version: 1.13.7
    devDependencies:
      vitest:
        specifier: ^2
        version: 2.1.8

  packages/a:
    dependencies:
      zod:
        specifier: ^3
        version: 3.24.1

packages:

  '@hono/node-server@1.13.7':
    resolution: {integrity: sha512-d}

  vitest@2.1.8:
    resolution: {integrity: sha512-e}

  zod@3.24.1:
    resolution: {integrity: sha512-f}

  local@file:packages/local:
    resolution: {directory: packages/local}

snapshots:

  vitest@2.1.8: {}
`;
    const second = parsePnpmLock(v9);
    expect(pick(second)).toEqual(["@hono/node-server@1.13.7", "vitest@2.1.8", "zod@3.24.1"]);
    expect(second.find((c) => c.name === "vitest")).toMatchObject({
      scope: "development",
      direct: true,
    });
    expect(second.find((c) => c.name === "zod")).toMatchObject({ scope: "unknown", direct: false });
  });

  it("keeps only exact pins from requirements.txt", () => {
    const text = `# pinned
Django==4.2.16 \\
    --hash=sha256:abc
requests[socks]==2.32.3 ; python_version >= "3.8"
flask>=2.0
-r other.txt
-e git+https://example.org/x.git#egg=x
urllib3 == 2.2.3  # trailing comment
`;
    expect(pick(parseRequirements(text))).toEqual([
      "Django@4.2.16",
      "requests@2.32.3",
      "urllib3@2.2.3",
    ]);
  });

  it("reads Cargo.lock registry packages and go.sum modules", () => {
    const cargo = `version = 3

[[package]]
name = "app"
version = "0.1.0"
dependencies = [
 "serde",
]

[[package]]
name = "serde"
version = "1.0.215"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "abc"

[[package]]
name = "forked"
version = "0.2.0"
source = "git+https://github.com/example/forked#deadbeef"
`;
    expect(pick(parseCargoLock(cargo))).toEqual(["serde@1.0.215"]);
    const sum = `golang.org/x/net v0.30.0 h1:abc=
golang.org/x/net v0.30.0/go.mod h1:def=
github.com/gin-gonic/gin v1.10.0/go.mod h1:ghi=
`;
    expect(pick(parseGoSum(sum))).toEqual([
      "github.com/gin-gonic/gin@v1.10.0",
      "golang.org/x/net@v0.30.0",
    ]);
  });

  it("maps CycloneDX purls to OSV ecosystems, with Debian source packages", () => {
    const sbom = JSON.stringify({
      bomFormat: "CycloneDX",
      specVersion: "1.6",
      components: [
        { type: "library", name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20" },
        { type: "library", name: "core", purl: "pkg:npm/%40angular/core@17.0.0" },
        { type: "library", purl: "pkg:pypi/django@4.2.0" },
        { type: "library", purl: "pkg:cargo/serde@1.0.0" },
        { type: "library", purl: "pkg:golang/golang.org/x/net@v0.30.0" },
        { type: "library", purl: "pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1" },
        { type: "library", purl: "pkg:apk/alpine/musl@1.2.4-r2?arch=x86_64" },
        {
          type: "library",
          name: "libssl3",
          purl: "pkg:deb/debian/libssl3@3.0.11-1~deb12u2?arch=amd64&distro=debian-12",
          properties: [
            { name: "aquasecurity:trivy:SrcName", value: "openssl" },
            { name: "aquasecurity:trivy:SrcVersion", value: "3.0.11-1~deb12u2" },
          ],
        },
        { type: "library", purl: "pkg:deb/ubuntu/bash@5.1-6ubuntu1?epoch=1" },
        { type: "library", purl: "pkg:unknown/thing@1.0" },
        { type: "application", name: "no-purl" },
      ],
    });
    const components = parseCycloneDx(sbom).map((c) => `${c.ecosystem}|${c.name}|${c.version}`);
    expect(components).toEqual([
      "Alpine|musl|1.2.4-r2",
      "Debian|openssl|3.0.11-1~deb12u2",
      "Go|golang.org/x/net|v0.30.0",
      "Maven|org.apache.logging.log4j:log4j-core|2.14.1",
      "PyPI|django|4.2.0",
      "Ubuntu|bash|1:5.1-6ubuntu1",
      "crates.io|serde|1.0.0",
      "npm|@angular/core|17.0.0",
      "npm|lodash|4.17.20",
    ]);
    expect(parsePurl("pkg:npm/%40scope/name@1.0.0?x=y#sub")).toMatchObject({
      type: "npm",
      namespace: "@scope",
      name: "name",
      version: "1.0.0",
    });
  });

  it("reads dpkg-query output with optional source columns", () => {
    const text =
      "bash\t5.2.15-2+b7\nlibssl3:amd64\t3.0.15-1~deb12u1\topenssl\t3.0.15-1~deb12u1\n\n";
    expect(parseDpkgQuery(text).map((c) => `${c.ecosystem}|${c.name}|${c.version}`)).toEqual([
      "Debian|bash|5.2.15-2+b7",
      "Debian|openssl|3.0.15-1~deb12u1",
    ]);
    expect(parseDpkgQuery("bash\t5.1-6ubuntu1\n", "Ubuntu")[0]?.ecosystem).toBe("Ubuntu");
  });

  it("rejects malformed and oversized input with fixed codes", () => {
    expect(() => parseBunLock("{ not json")).toThrow(DomainError);
    expect(() => parseCycloneDx(JSON.stringify({ bomFormat: "SPDX" }))).toThrow(
      expect.objectContaining({ code: "INVENTORY_INVALID" }),
    );
    const many = Array.from({ length: 20_001 }, (_, i) => `pkg${i}\t1.0-${i}`).join("\n");
    expect(() => parseDpkgQuery(many)).toThrow(
      expect.objectContaining({ code: "INVENTORY_TOO_LARGE" }),
    );
    expect(() => parseGoSum("x".repeat(32 * 1024 * 1024 + 1))).toThrow(
      expect.objectContaining({ code: "INVENTORY_TOO_LARGE" }),
    );
  });

  it("guesses formats from lockfile names", () => {
    expect(inventoryFormatFor("repo/bun.lock")).toBe("bun.lock");
    expect(inventoryFormatFor("requirements-dev.txt")).toBe("requirements.txt");
    expect(inventoryFormatFor("image.cdx.json")).toBe("cyclonedx");
    expect(inventoryFormatFor("README.md")).toBeNull();
  });
});
