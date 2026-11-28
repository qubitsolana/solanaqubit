import { readFile } from "node:fs/promises";
import type { MessageSigner } from "./vault.js";

export class TransitSigner implements MessageSigner {
  constructor(
    readonly publicKey: string,
    readonly address: string,
    readonly keyName: string,
    readonly tokenFile: string,
  ) {
    const url = new URL(address);
    if (
      url.protocol !== "https:" &&
      !["localhost", "127.0.0.1"].includes(url.hostname)
    )
      throw new Error("Remote signer requires HTTPS");
    if (!/^[A-Za-z0-9_-]+$/.test(keyName))
      throw new Error("Invalid signer key name");
  }
  async sign(message: Uint8Array): Promise<Uint8Array> {
    const token = (await readFile(this.tokenFile, "utf8")).trim();
    const r = await fetch(
      `${this.address.replace(/\/$/, "")}/v1/transit/sign/${this.keyName}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Vault-Token": token },
        body: JSON.stringify({
          input: Buffer.from(message).toString("base64"),
        }),
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      },
    );
    if (!r.ok) throw new Error("Signing service rejected the request");
    const body = (await r.json()) as { data?: { signature?: string } };
    const match = /^vault:v[0-9]+:([A-Za-z0-9+/=]+)$/.exec(
      body.data?.signature ?? "",
    );
    if (!match) throw new Error("Invalid signer response");
    const result = Buffer.from(match[1]!, "base64");
    if (result.length !== 64) throw new Error("Invalid signature length");
    return result;
  }
}
