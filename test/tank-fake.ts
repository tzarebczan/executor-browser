import { createHash, randomBytes } from "node:crypto";
import type { SealedSessionBundle } from "../src/contracts/session-sync.ts";

/**
 * Local test double for `/v1/computer/browser-sessions`.
 * It imports none of the extension's own schemas, so that a mistake in them is seen.
 */
export const TANK_PATH = "/v1/computer/browser-sessions";

export interface TankRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}
export interface TankReply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}
export interface TankRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly origin: string;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly byteLength: number;
  readonly keyFingerprint?: string;
  readonly sourceDevice?: string;
  readonly hardwarePosture?: string;
  readonly envelope: Record<string, unknown>;
}

export const fingerprintOf = (syncKey: string): string =>
  createHash("sha256").update(syncKey).digest("hex");

const bytesOf = (value: unknown): number =>
  typeof value === "string" && /^[A-Za-z0-9_-]*$/.test(value)
    ? Buffer.from(value, "base64url").length
    : -1;
const matches = (value: unknown, pattern: RegExp): boolean =>
  typeof value === "string" && pattern.test(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, required: string[], optional: string[]) =>
  required.every((key) => key in value) &&
  Object.keys(value).every((key) => [...required, ...optional].includes(key));

const SEAL_FIELDS = ["bundleVersion", "keyId", "digest"];
const MAX_CIPHERTEXT = 512 * 1024;

function validEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  const required = ["v", "workspaceId", "origin", "alg", "kdf", "saltB64", "ivB64"];
  const seal = SEAL_FIELDS.filter((key) => key in value).length;
  return (
    onlyKeys(value, [...required, "ciphertextB64"], SEAL_FIELDS) &&
    value.v === 1 &&
    value.alg === "AES-256-GCM" &&
    value.kdf === "HKDF-SHA-256" &&
    matches(value.workspaceId, /^[A-Za-z0-9._:-]{1,64}$/) &&
    matches(value.origin, /^https?:\/\/[^/?#\s]+$/) &&
    bytesOf(value.saltB64) >= 16 &&
    bytesOf(value.saltB64) <= 32 &&
    bytesOf(value.ivB64) === 12 &&
    bytesOf(value.ciphertextB64) >= 16 &&
    (seal === 0 ||
      (seal === 3 &&
        Number.isSafeInteger(value.bundleVersion) &&
        (value.bundleVersion as number) >= 1 &&
        matches(value.keyId, /^sk1_[a-f0-9]{32}$/) &&
        matches(value.digest, /^sha256:[a-f0-9]{64}$/)))
  );
}

function validPut(value: unknown): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  const optional = ["keyFingerprint", "sourceDevice", "hardwarePosture"];
  return (
    onlyKeys(value, ["envelope", "expectedVersion"], optional) &&
    validEnvelope(value.envelope) &&
    (!("keyFingerprint" in value) || matches(value.keyFingerprint, /^[a-f0-9]{64}$/)) &&
    (!("sourceDevice" in value) || matches(value.sourceDevice, /^[^\p{Cc}]{1,64}$/u)) &&
    (!("hardwarePosture" in value) ||
      matches(value.hardwarePosture, /^(?:verified|simulated|local)$/)) &&
    Number.isSafeInteger(value.expectedVersion) &&
    (value.expectedVersion as number) >= 0
  );
}

export class FakeTank {
  posture = {
    simulated: true,
    confidentialVm: false,
    verified: false,
    verifiedConfidential: false,
  };
  perWorkspace = 64;
  total = 200;
  /** What `keep` gives as the fingerprint of the key. */
  fingerprint: string | undefined;
  readonly token: string;
  #records: TankRecord[] = [];
  #clock: number;
  /** As in Tank: no version is ever used twice. False: a Tank from before that rule. */
  countsOn = true;
  #highestDeleted = 0;

  constructor(options: { readonly token?: string; readonly clock?: number } = {}) {
    this.#clock = options.clock ?? 1_000;
    this.token = options.token ?? "key";
  }

  records = (): readonly TankRecord[] => this.#records;

  /** What is stored, as the extension's own sealed bundles. */
  sealed = (): SealedSessionBundle[] =>
    this.#records.map(({ envelope: e }) => ({
      schema: "tank/session-bundle/v1",
      workspaceId: e.workspaceId as string,
      origin: e.origin as string,
      bundleVersion: e.bundleVersion as number,
      keyId: e.keyId as string,
      salt: e.saltB64 as string,
      iv: e.ivB64 as string,
      ciphertext: e.ciphertextB64 as string,
      digest: e.digest as string,
    }));

  /** Stores these, in place of everything. */
  keep(bundles: readonly SealedSessionBundle[]): void {
    this.#forget(() => true);
    for (const sealed of bundles) {
      const { schema: _schema, salt, iv, ciphertext, ...header } = sealed;
      const envelope = {
        v: 1,
        alg: "AES-256-GCM",
        kdf: "HKDF-SHA-256",
        ...header,
        saltB64: salt,
        ivB64: iv,
        ciphertextB64: ciphertext,
      };
      const keyFingerprint = this.fingerprint;
      const text = JSON.stringify({
        envelope,
        expectedVersion: 0,
        ...(keyFingerprint ? { keyFingerprint } : {}),
      });
      const { status, body } = this.#put(text);
      if (status !== 200) throw new Error(`the fake Tank refused a bundle: ${String(body.code)}`);
    }
  }

  drop(id: string): void {
    this.#forget((record) => record.id === id);
  }

  #forget(which: (record: TankRecord) => boolean): number {
    const gone = this.#records.filter(which);
    this.#records = this.#records.filter((record) => !which(record));
    this.#highestDeleted = Math.max(this.#highestDeleted, ...gone.map(({ version }) => version));
    return gone.length;
  }

  /** As if another browser had stored the same site once more. */
  bump(workspaceId: string, origin: string): void {
    this.#records = this.#records.map((record) =>
      record.workspaceId === workspaceId && record.origin === origin
        ? { ...record, version: record.version + 1 }
        : record,
    );
  }

  handle(request: TankRequest): TankReply {
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      return this.#refuse(401, "session.invalid");
    }
    const [path = "", query] = request.url.split("?");
    const invalid = () => this.#refuse(400, "browser_sessions.invalid_request");
    if (path === TANK_PATH) {
      const fields = [...new URLSearchParams(query ?? "")];
      const names = fields.map(([name]) => name).sort();
      const given = Object.fromEntries(fields);
      if (request.method === "PUT") {
        if (query !== undefined || request.headers["content-type"] !== "application/json") {
          return invalid();
        }
        return this.#put(request.body);
      }
      if (request.method === "GET") {
        if (names.some((name) => name !== "workspaceId" && name !== "origin")) return invalid();
        const bundles = this.#records
          .filter(
            ({ workspaceId, origin }) =>
              (given.workspaceId ?? workspaceId) === workspaceId &&
              (given.origin ?? origin) === origin,
          )
          .map(({ envelope: _envelope, ...summary }) => summary);
        return this.#answer({ bundles, count: bundles.length, limit: this.total });
      }
      if (request.method === "DELETE") {
        const all = names.join() === "all" && given.all === "true";
        if (!all && names.join() !== "workspaceId") return invalid();
        const deletedCount = this.#forget(
          ({ workspaceId }) => all || workspaceId === given.workspaceId,
        );
        return this.#answer({ deletedCount });
      }
      return this.#refuse(405, "method_not_allowed");
    }
    const id = /^\/v1\/computer\/browser-sessions\/(bsess_[a-f0-9]{32})$/.exec(path)?.[1];
    if (!id) return this.#refuse(404, "not_found");
    // As in Tank: a removal names the version it means, and nothing else takes a query.
    const version = Number(/^expectedVersion=([1-9][0-9]*)$/.exec(query ?? "")?.[1]);
    if (request.method === "DELETE" ? !Number.isSafeInteger(version) : query !== undefined) {
      return invalid();
    }
    const found = this.#records.find((record) => record.id === id);
    if (!found) return this.#refuse(404, "browser_sessions.not_found");
    if (request.method === "GET") return this.#answer({ bundle: found });
    if (request.method !== "DELETE") return this.#refuse(405, "method_not_allowed");
    if (found.version !== version) return this.#refuse(409, "browser_sessions.version_conflict");
    this.drop(id);
    return this.#answer({ deleted: true, id });
  }

  #answer = (fields: Record<string, unknown>): TankReply => ({
    status: 200,
    body: { ...this.posture, ...fields },
  });
  #refuse = (status: number, code: string): TankReply => ({
    status,
    body: { code, message: "In Tank's own words.", retryable: false },
  });

  #put(text: string): TankReply {
    const input = JSON.parse(text) as unknown;
    if (isObject(input) && isObject(input.envelope)) {
      if (bytesOf(input.envelope.ciphertextB64) > MAX_CIPHERTEXT) {
        return this.#refuse(413, "browser_sessions.too_large");
      }
    }
    if (!validPut(input)) return this.#refuse(400, "browser_sessions.invalid_request");
    const { envelope, expectedVersion, ...sender } = input as {
      envelope: Record<string, unknown>;
      expectedVersion: number;
    };
    const { workspaceId, origin } = envelope as { workspaceId: string; origin: string };
    const at = this.#records.findIndex(
      (record) => record.workspaceId === workspaceId && record.origin === origin,
    );
    const old = this.#records[at];
    if (expectedVersion !== (old?.version ?? 0)) {
      return this.#refuse(409, "browser_sessions.version_conflict");
    }
    const mine = this.#records.filter((record) => record.workspaceId === workspaceId).length;
    if (!old && (mine >= this.perWorkspace || this.#records.length >= this.total)) {
      return this.#refuse(429, "browser_sessions.limit");
    }
    this.#clock += 1;
    const summary = {
      id: old?.id ?? `bsess_${randomBytes(16).toString("hex")}`,
      workspaceId,
      origin,
      version: (old?.version ?? (this.countsOn ? this.#highestDeleted : 0)) + 1,
      createdAt: old?.createdAt ?? this.#clock,
      updatedAt: this.#clock,
      byteLength: bytesOf(envelope.ciphertextB64),
      ...sender,
    };
    const record: TankRecord = { ...summary, envelope };
    if (old) this.#records[at] = record;
    else this.#records.push(record);
    return this.#answer({ bundle: summary });
  }
}
