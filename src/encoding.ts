const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function decode58(value: string, maxEncodedLength = 180): Buffer {
  if (
    !value ||
    value.length > maxEncodedLength ||
    [...value].some((x) => !alphabet.includes(x))
  )
    throw new Error("Invalid base58");
  let n = 0n;
  for (const char of value) n = n * 58n + BigInt(alphabet.indexOf(char));
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  let zeros = 0;
  while (value[zeros] === "1") zeros++;
  return Buffer.concat([Buffer.alloc(zeros), body]);
}
export function signatureBytes(value: string): Buffer {
  if (typeof value !== "string" || value.length > 100)
    throw new Error("Invalid signature");
  const b = Buffer.from(value, "base64");
  if (b.length === 64 && b.toString("base64") === value) return b;
  const decoded = decode58(value);
  if (decoded.length !== 64) throw new Error("Invalid signature");
  return decoded;
}
