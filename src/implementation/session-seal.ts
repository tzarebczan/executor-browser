import { Option, Schema } from "effect";
import {
  SESSION_BUNDLE_SCHEMA,
  SessionBundle,
  SessionSyncError,
  type SealedSessionBundle,
} from "../contracts/session-sync.ts";
import { coversPublicSuffix } from "./public-suffix.ts";

type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();
const KEY_BYTES = 32;
const SYNC_KEY_PREFIX = "tank-sync-1.";
const SEAL_PURPOSE = "tank/session-bundle/v1/seal";
const KEY_ID_PURPOSE = "tank/session-bundle/v1/key-id";

const SUFFIX_COOKIE = "That session holds a cookie for a whole public suffix, such as co.uk.";

const utf8 = (text: string): Bytes => encoder.encode(text) as Bytes;

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Bytes {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const toHex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export async function sha256Digest(text: string): Promise<string> {
  return `sha256:${toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text))))}`;
}

/** The root key as text the user carries to Tank. It never goes through the server. */
export const createSyncKey = (): string =>
  SYNC_KEY_PREFIX + toBase64Url(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));

function rootBytes(syncKey: string): Bytes {
  try {
    const bytes = fromBase64Url(syncKey.trim().slice(SYNC_KEY_PREFIX.length));
    if (syncKey.trim().startsWith(SYNC_KEY_PREFIX) && bytes.length === KEY_BYTES) return bytes;
  } catch {
    /* reported below, without the text that was given */
  }
  throw new SessionSyncError({ code: "invalid", message: "That is not a sync key." });
}

/** The key in its one regular spelling, or null when it is none. Base64url allows others. */
export function regularSyncKey(syncKey: string): string | null {
  try {
    return SYNC_KEY_PREFIX + toBase64Url(rootBytes(syncKey));
  } catch {
    return null;
  }
}

/** For a key that is entered: another spelling has another fingerprint in Desk, so it is a typo. */
export const isSyncKey = (syncKey: string): boolean => regularSyncKey(syncKey) === syncKey.trim();

const importRoot = (syncKey: string) =>
  crypto.subtle.importKey("raw", rootBytes(syncKey), "HKDF", false, ["deriveBits", "deriveKey"]);

const sha256Hex = async (bytes: Bytes) =>
  toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));

/**
 * SHA-256 of the key's text, as Tank's `keyFingerprint` and exactly as Desk makes it. It can't be
 * turned back. It is made from the bytes, so a pasted space does not change it.
 */
export const syncKeyFingerprint = async (syncKey: string): Promise<string> =>
  sha256Hex(utf8(SYNC_KEY_PREFIX + toBase64Url(rootBytes(syncKey))));

/**
 * Every fingerprint that means this key. Up to 0.1.1 the extension hashed the key's 32 bytes, and
 * what it stored then must still count as the user's own.
 */
export const syncKeyFingerprints = async (syncKey: string): Promise<ReadonlySet<string>> =>
  new Set([await syncKeyFingerprint(syncKey), await sha256Hex(rootBytes(syncKey))]);

/** Names a key without telling anything about it. */
export async function syncKeyId(syncKey: string): Promise<string> {
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(KEY_ID_PURPOSE) },
    await importRoot(syncKey),
    128,
  );
  return `sk1_${toHex(new Uint8Array(bits))}`;
}

const sealingKey = async (syncKey: string, workspaceId: string, salt: Bytes) =>
  crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: utf8(JSON.stringify([SEAL_PURPOSE, workspaceId])),
    },
    await importRoot(syncKey),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );

type Header = Pick<
  SealedSessionBundle,
  "schema" | "workspaceId" | "origin" | "bundleVersion" | "keyId"
>;

/** A JSON array in fixed order: one header has exactly one encoding. */
const canonicalAad = (header: Header): string =>
  JSON.stringify([
    header.schema,
    header.workspaceId,
    header.origin,
    header.bundleVersion,
    header.keyId,
  ]);

const digestOf = (sealed: Omit<SealedSessionBundle, "digest">) =>
  sha256Digest(JSON.stringify([canonicalAad(sealed), sealed.salt, sealed.iv, sealed.ciphertext]));

export async function sealSessionBundle(
  syncKey: string,
  bundle: SessionBundle,
  bundleVersion: number,
): Promise<SealedSessionBundle> {
  if (!Number.isSafeInteger(bundleVersion) || bundleVersion < 1) {
    throw new SessionSyncError({ code: "invalid", message: "The bundle version is not valid." });
  }
  if (bundle.cookies.some(coversPublicSuffix)) {
    throw new SessionSyncError({ code: "invalid", message: SUFFIX_COOKIE });
  }
  const header: Header = {
    schema: SESSION_BUNDLE_SCHEMA,
    workspaceId: bundle.workspaceId,
    origin: bundle.origin,
    bundleVersion,
    keyId: await syncKeyId(syncKey),
  };
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8(canonicalAad(header)) },
    await sealingKey(syncKey, bundle.workspaceId, salt),
    utf8(JSON.stringify(bundle)),
  );
  const sealed = {
    ...header,
    salt: toBase64Url(salt),
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(new Uint8Array(ciphertext)),
  };
  return { ...sealed, digest: await digestOf(sealed) };
}

const tampered = () =>
  new SessionSyncError({
    code: "tampered",
    message: "A synced session did not open: it was changed on the way.",
  });

export async function openSessionBundle(
  syncKey: string,
  sealed: SealedSessionBundle,
  workspaceId: string,
): Promise<SessionBundle> {
  if (sealed.workspaceId !== workspaceId) {
    throw new SessionSyncError({
      code: "wrong_workspace",
      message: "That session belongs to another workspace.",
    });
  }
  if (sealed.keyId !== (await syncKeyId(syncKey))) {
    throw new SessionSyncError({
      code: "wrong_key",
      message: "That session was sealed with another sync key.",
    });
  }
  let parsed: unknown;
  try {
    if ((await digestOf(sealed)) !== sealed.digest) throw tampered();
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromBase64Url(sealed.iv),
        additionalData: utf8(canonicalAad(sealed)),
      },
      await sealingKey(syncKey, workspaceId, fromBase64Url(sealed.salt)),
      fromBase64Url(sealed.ciphertext),
    );
    parsed = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw tampered();
  }
  const bundle = Option.getOrNull(Schema.decodeUnknownOption(SessionBundle)(parsed));
  if (!bundle || bundle.origin !== sealed.origin || bundle.workspaceId !== workspaceId) {
    throw tampered();
  }
  if (bundle.cookies.some(coversPublicSuffix)) {
    throw new SessionSyncError({ code: "invalid_bundle", message: SUFFIX_COOKIE });
  }
  return bundle;
}
