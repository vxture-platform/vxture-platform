/**
 * Offline Registry countersigning of an explicitly approved CHECKSUMS digest.
 * @package @vxture/registry-tools
 * @layer Infrastructure
 * @category security
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import { readFile, writeFile, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// ============================================================================
// Existing Ruyin v1 wire shape. This does not provision trust or sign a catalog.
// ============================================================================
function publicKey(pem) {
  if (typeof pem !== "string" || !pem.startsWith("-----BEGIN PUBLIC KEY-----"))
    throw new Error("Invalid public trust");
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519")
    throw new Error("Ed25519 trust required");
  return key;
}
function signatureBytes(value) {
  if (typeof value !== "string" || value.length !== 88)
    throw new Error("Invalid publisher signature");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 64 || bytes.toString("base64") !== value)
    throw new Error("Invalid publisher signature");
  return bytes;
}
export function registryPayload(publisher, checksums, publisherSignature) {
  return Buffer.from(
    JSON.stringify([
      "ruyinpkg-registry-ed25519-v1",
      publisher,
      createHash("sha256").update(checksums).digest("hex"),
      publisherSignature,
    ]),
  );
}

/** Verify the publisher before countersigning exact approved bytes; never generates keys. */
export function countersign({
  checksums,
  publisher,
  publisherSignature,
  expectedSha256,
  trust,
  registryPrivateKey,
}) {
  if (
    !Buffer.isBuffer(checksums) ||
    !checksums.length ||
    checksums.length > 4 * 1024 * 1024
  )
    throw new Error("Invalid CHECKSUMS size");
  if (
    typeof publisher !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(publisher)
  )
    throw new Error("Invalid publisher");
  if (
    typeof expectedSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(expectedSha256) ||
    createHash("sha256").update(checksums).digest("hex") !== expectedSha256
  )
    throw new Error("Approved digest mismatch");
  if (
    !trust ||
    trust.version !== 1 ||
    !trust.publisherKeys ||
    typeof trust.publisherKeys !== "object" ||
    Array.isArray(trust.publisherKeys) ||
    !Object.hasOwn(trust.publisherKeys, publisher)
  )
    throw new Error("Untrusted publisher");
  const registry = publicKey(trust.registryKey),
    author = publicKey(trust.publisherKeys[publisher]);
  const privateKey = createPrivateKey(registryPrivateKey);
  if (
    privateKey.asymmetricKeyType !== "ed25519" ||
    !createPublicKey(privateKey)
      .export({ type: "spki", format: "der" })
      .equals(registry.export({ type: "spki", format: "der" }))
  )
    throw new Error("Registry key does not match public trust");
  if (
    author
      .export({ type: "spki", format: "der" })
      .equals(registry.export({ type: "spki", format: "der" }))
  )
    throw new Error("Publisher and Registry keys must be distinct");
  if (!verify(null, checksums, author, signatureBytes(publisherSignature)))
    throw new Error("Publisher verification failed");
  return {
    version: 1,
    publisher,
    publisherSignature,
    registrySignature: sign(
      null,
      registryPayload(publisher, checksums, publisherSignature),
      privateKey,
    ).toString("base64"),
  };
}

// ============================================================================
// Exclusive output: operator-provided approved digest and existing external keys.
// ============================================================================
async function boundedRead(file, max) {
  const info = await stat(file);
  if (!info.isFile() || info.size > max) throw new Error("Invalid input file");
  const bytes = await readFile(file);
  if (bytes.length > max) throw new Error("Invalid input file");
  return bytes;
}
export async function countersignFiles(options) {
  for (const field of [
    "checksums",
    "publisher",
    "publisherSignature",
    "trust",
    "registryKey",
    "sha256",
    "out",
  ])
    if (typeof options[field] !== "string" || !options[field])
      throw new Error("All signing inputs are required");
  const envelope = countersign({
    checksums: await boundedRead(options.checksums, 4 * 1024 * 1024),
    publisher: options.publisher,
    publisherSignature: (await boundedRead(options.publisherSignature, 128))
      .toString("utf8")
      .trim(),
    expectedSha256: options.sha256,
    trust: JSON.parse(
      (await boundedRead(options.trust, 1024 * 1024)).toString("utf8"),
    ),
    registryPrivateKey: await boundedRead(options.registryKey, 16384),
  });
  // Only an envelope is produced. Package assembly and full archive preflight
  // remain the existing Ruyin release tool's responsibility.
  await writeFile(options.out, JSON.stringify(envelope) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return {
    publisher: envelope.publisher,
    checksumsSha256: options.sha256,
    format: "ruyinpkg-registry-ed25519-v1",
  };
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    const { values } = parseArgs({
      options: Object.fromEntries(
        [
          "checksums",
          "publisher",
          "publisher-signature",
          "trust",
          "registry-key",
          "sha256",
          "out",
        ].map((name) => [name, { type: "string" }]),
      ),
    });
    console.log(
      JSON.stringify(
        await countersignFiles({
          ...values,
          publisherSignature: values["publisher-signature"],
          registryKey: values["registry-key"],
        }),
      ),
    );
  } catch {
    console.error(
      "registry_countersign_failed: verify approved inputs, trust and new output path",
    );
    process.exitCode = 1;
  }
}
