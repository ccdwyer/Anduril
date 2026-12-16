// oxlint-disable effecttsgo/node-builtin-import -- P-384 keys and signatures for setup grants.
import * as NodeCrypto from "node:crypto";

/**
 * A setup grant is a P-384 key pair (ML-DSA needs Node 24.7, newer than the server supports). The owner's CLI keeps the private key in a 0600 file and
 * sends the server only the public key, so nothing that crosses the wire, lands in a log or a
 * tool's traced arguments, or sits in the database can be replayed. Each call signs its own MCP
 * session, which ends with the command, together with the thread and the project.
 */
export interface SetupGrantProofInput {
  readonly grantId: string;
  readonly sessionId: string;
  readonly threadId: string | null;
  readonly projectId: string;
}

const message = (input: SetupGrantProofInput) =>
  Buffer.from(
    [
      "anduril-setup-grant/v1",
      input.grantId,
      input.sessionId,
      input.threadId ?? "",
      input.projectId,
    ].join("\n"),
  );

export const newSetupGrantId = () => `setup-grant:${NodeCrypto.randomUUID()}`;

export const generateSetupGrantKeys = () => {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "P-384",
  });
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
};

export const isSetupGrantPublicKey = (publicKey: string) => {
  try {
    const key = NodeCrypto.createPublicKey({
      key: Buffer.from(publicKey, "base64"),
      format: "der",
      type: "spki",
    });
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "secp384r1";
  } catch {
    return false;
  }
};

export const signSetupGrantUse = (privateKey: string, input: SetupGrantProofInput) =>
  NodeCrypto.sign("sha384", message(input), privateKey).toString("base64");

export const verifySetupGrantUse = (
  publicKey: string,
  proof: string,
  input: SetupGrantProofInput,
) => {
  try {
    return NodeCrypto.verify(
      "sha384",
      message(input),
      { key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" },
      Buffer.from(proof, "base64"),
    );
  } catch {
    return false;
  }
};
