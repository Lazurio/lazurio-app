// @effect-diagnostics-next-line nodeBuiltinImport:off - A synchronous SHA-256 of a few bytes.
import * as NodeCrypto from "node:crypto";
import * as Option from "effect/Option";

// The code a person compares with the one their Admin sees before the Admin approves the device
// (docs/adr/0011, point 7). Both sides make it from the node's current key alone: the first 40 bits
// of SHA-256 over the prefix and the key's 32 bytes, as eight characters of Crockford's base32.

const PREFIX = "lazurio-device-code-v1:";
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const NODE_KEY = /^nodekey:([0-9a-f]{64})$/u;

// None for anything but a node key: a wrong code would be worse than none.
export const deviceCodeOf = (nodeKey: string): Option.Option<string> => {
  const hex = NODE_KEY.exec(nodeKey)?.[1];
  if (hex === undefined) return Option.none();
  const digest = NodeCrypto.createHash("sha256")
    .update(PREFIX, "ascii")
    .update(Buffer.from(hex, "hex"))
    .digest();
  const bits = BigInt(`0x${digest.subarray(0, 5).toString("hex")}`);
  let code = "";
  for (let index = 7; index >= 0; index -= 1) {
    code += ALPHABET.charAt(Number((bits >> BigInt(index * 5)) & 31n));
    if (index === 4) code += "-";
  }
  return Option.some(code);
};
