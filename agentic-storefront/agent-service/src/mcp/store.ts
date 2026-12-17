// Encrypted file store for the MCP OAuth state (registered clients and grants), so assistants stay
// signed in across agent-service restarts. Grants hold users' Commerce tokens, so the file is
// AES-256-GCM encrypted with a key from the environment (AGENT_MCP_STORE_KEY) and written
// owner-only. One file per instance. Without a key, nothing is stored (in-memory only).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const VERSION = "v1";

export class EncryptedStore {
  private readonly key: Buffer;

  constructor(
    readonly file: string,
    keyBase64: string,
  ) {
    this.key = Buffer.from(keyBase64, "base64");
    if (this.key.length !== 32) throw new Error("AGENT_MCP_STORE_KEY must be 32 bytes, base64-encoded");
  }

  /** The stored value, or undefined when there's no file or it can't be read with this key. */
  load(): unknown {
    if (!existsSync(this.file)) return undefined;
    try {
      const [version, iv, tag, data] = readFileSync(this.file, "utf8").trim().split(".");
      if (version !== VERSION || !iv || !tag || !data) throw new Error("unknown format");
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64"));
      decipher.setAuthTag(Buffer.from(tag, "base64"));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8"));
    } catch (err) {
      // Wrong key or a damaged file: start empty (assistants sign in again), never crash.
      console.warn(`[mcp-store] ${this.file} couldn't be read (${err instanceof Error ? err.message : err}); starting with no sign-ins`);
      return undefined;
    }
  }

  /** Writes atomically (temp file + rename), readable by the owner only. */
  save(value: unknown): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    const text = [VERSION, iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
