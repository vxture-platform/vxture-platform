/**
 * Ephemeral-key interoperability and refusal regressions for offline signing.
 * @package @vxture/registry-tools
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { countersign, countersignFiles } from "./countersign.mjs";

function fixture() {
  const registry = generateKeyPairSync("ed25519"),
    publisher = generateKeyPairSync("ed25519");
  const pem = (key) => key.export({ type: "spki", format: "pem" });
  const checksums = Buffer.from("a".repeat(64) + "  ruyin.product.yaml\n");
  return {
    registry,
    publisher,
    input: {
      checksums,
      publisher: "vxture",
      publisherSignature: sign(null, checksums, publisher.privateKey).toString(
        "base64",
      ),
      expectedSha256: createHash("sha256").update(checksums).digest("hex"),
      trust: {
        version: 1,
        registryKey: pem(registry.publicKey),
        publisherKeys: { vxture: pem(publisher.publicKey) },
      },
      registryPrivateKey: registry.privateKey.export({
        type: "pkcs8",
        format: "pem",
      }),
    },
  };
}

// ============================================================================
// Verify against independently constructed Ruyin payload, not our own helper.
// ============================================================================
test("Ruyin v1 verifies both signatures against exact CHECKSUMS bytes", () => {
  const f = fixture(),
    result = countersign(f.input);
  const payload = Buffer.from(
    JSON.stringify([
      "ruyinpkg-registry-ed25519-v1",
      "vxture",
      f.input.expectedSha256,
      f.input.publisherSignature,
    ]),
  );
  assert(
    verify(
      null,
      payload,
      f.registry.publicKey,
      Buffer.from(result.registrySignature, "base64"),
    ),
  );
  assert(
    verify(
      null,
      f.input.checksums,
      f.publisher.publicKey,
      Buffer.from(result.publisherSignature, "base64"),
    ),
  );
  assert.deepEqual(Object.keys(result), [
    "version",
    "publisher",
    "publisherSignature",
    "registrySignature",
  ]);
});
for (const kind of [
  "tamper",
  "wrong-digest",
  "untrusted-publisher",
  "bad-author-signature",
  "noncanonical-signature",
  "wrong-registry-key",
  "same-authority",
  "wrong-key-type",
])
  test(`refuses ${kind}`, () => {
    const f = fixture(),
      i = f.input;
    if (kind === "tamper") i.checksums = Buffer.from("changed");
    if (kind === "wrong-digest") i.expectedSha256 = "0".repeat(64);
    if (kind === "untrusted-publisher") i.publisher = "other";
    if (kind === "bad-author-signature")
      i.publisherSignature = sign(
        null,
        Buffer.from("other"),
        f.publisher.privateKey,
      ).toString("base64");
    if (kind === "noncanonical-signature")
      i.publisherSignature = i.publisherSignature.trimEnd().replace(/=$/, "");
    if (kind === "wrong-registry-key")
      i.registryPrivateKey = generateKeyPairSync("ed25519").privateKey.export({
        type: "pkcs8",
        format: "pem",
      });
    if (kind === "same-authority")
      i.trust.publisherKeys.vxture = i.trust.registryKey;
    if (kind === "wrong-key-type")
      i.trust.registryKey = generateKeyPairSync("ec", {
        namedCurve: "prime256v1",
      }).publicKey.export({ type: "spki", format: "pem" });
    assert.throws(() => countersign(i));
  });
test("only creates a new envelope and never replaces existing files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "p7-sign-")),
    f = fixture();
  try {
    const options = {
      checksums: join(dir, "CHECKSUMS"),
      publisher: "vxture",
      publisherSignature: join(dir, "publisher.sig"),
      trust: join(dir, "trust.json"),
      registryKey: join(dir, "registry.pem"),
      sha256: f.input.expectedSha256,
      out: join(dir, "SIGNATURE"),
    };
    await writeFile(options.checksums, f.input.checksums);
    await writeFile(options.publisherSignature, f.input.publisherSignature);
    await writeFile(options.trust, JSON.stringify(f.input.trust));
    await writeFile(options.registryKey, f.input.registryPrivateKey, {
      mode: 0o600,
    });
    await countersignFiles(options);
    const bytes = await readFile(options.out);
    await assert.rejects(() => countersignFiles(options));
    assert.deepEqual(await readFile(options.out), bytes);
    assert.deepEqual(await readFile(options.checksums), f.input.checksums);
  } finally {
    assert.equal(
      resolve(dir).startsWith(resolve(tmpdir()) + "\\") ||
        resolve(dir).startsWith(resolve(tmpdir()) + "/"),
      true,
    );
    assert.match(dir, /p7-sign-/);
    await rm(dir, { recursive: true, force: true });
  }
});
