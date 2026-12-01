import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { randomBytes } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_256s } from "@noble/post-quantum/slh-dsa.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import {
  SuiteRecoveryKey,
  HYBRID_256S_SUITE,
  ML_DSA_44_SUITE,
  verifySuite,
  suitePublicKeyId,
  suiteSizes,
  type SuiteBinding,
} from "../src/quantum/crypto-suite.js";

const deployment: SuiteBinding = {
  programId: Keypair.generate().publicKey.toBase58(),
  configId: Keypair.generate().publicKey.toBase58(),
  domain: randomBytes(32).toString("base64"),
};
const hybridPolicy = { suite: HYBRID_256S_SUITE, binding: deployment };
const mlPolicy = { suite: ML_DSA_44_SUITE, binding: deployment };
const message = randomBytes(313);
let hybrid: SuiteRecoveryKey, ml: SuiteRecoveryKey;
let hybridSignature: string, mlSignature: string;
const cost: Record<string, Record<string, number>> = {};
function timed<T>(f: () => T): [T, number] {
  const start = performance.now();
  const result = f();
  return [result, performance.now() - start];
}
before(() => {
  for (const id of [ML_DSA_44_SUITE, HYBRID_256S_SUITE]) {
    const [key, keygenMs] = timed(() =>
      SuiteRecoveryKey.generate(deployment, id),
    );
    const [signature, signMs] = timed(() => key.sign(message));
    const [valid, verifyMs] = timed(() =>
      verifySuite(key.publicKey, message, signature, {
        suite: id,
        binding: deployment,
      }),
    );
    assert.equal(valid, true);
    cost[id] = {
      keygenMs,
      signMs,
      verifyMs,
      publicEnvelopeBytes: Buffer.byteLength(key.publicKey),
      signatureEnvelopeBytes: Buffer.byteLength(signature),
      backupBytes: Buffer.byteLength(key.export()),
    };
    if (id === HYBRID_256S_SUITE) {
      hybrid = key;
      hybridSignature = signature;
    } else {
      ml = key;
      mlSignature = signature;
    }
  }
});
after(() => {
  hybrid.destroy();
  ml.destroy();
});

test("versioned ML-DSA and hybrid suites sign and restore with exact standard sizes", (t) => {
  assert.equal(verifySuite(ml.publicKey, message, mlSignature, mlPolicy), true);
  assert.equal(
    verifySuite(hybrid.publicKey, message, hybridSignature, hybridPolicy),
    true,
  );
  assert.equal(suiteSizes(HYBRID_256S_SUITE).totalSignature, 32212);
  assert.equal(suiteSizes(HYBRID_256S_SUITE).totalPublicKey, 1376);
  assert.equal(suiteSizes(HYBRID_256S_SUITE).totalSeed, 128);
  assert.deepEqual(ml_dsa44.lengths, {
    secretKey: 2560,
    publicKey: 1312,
    signature: 2420,
    seed: 32,
    signRand: 32,
  });
  assert.equal(slh_dsa_sha2_256s.lengths.publicKey, 64);
  assert.equal(slh_dsa_sha2_256s.lengths.signature, 29792);
  assert.equal(slh_dsa_sha2_256s.lengths.seed, 96);
  for (const [key, policy, signature] of [
    [ml, mlPolicy, mlSignature],
    [hybrid, hybridPolicy, hybridSignature],
  ] as const) {
    const restored = SuiteRecoveryKey.import(key.export(), policy);
    assert.equal(restored.publicKey, key.publicKey);
    assert.equal(
      verifySuite(restored.publicKey, message, signature, policy),
      true,
    );
    restored.destroy();
  }
  t.diagnostic(
    JSON.stringify({
      benchmark: "single cold sample; not a capacity claim",
      runtime: process.version,
      jitless: process.execArgv.includes("--jitless"),
      noble: "0.7.1",
      messageBytes: message.length,
      cost,
    }),
  );
});

test("hybrid verification requires both valid components and refuses downgraded or mixed key pairs", () => {
  const h = JSON.parse(hybridSignature),
    hp = JSON.parse(hybrid.publicKey);
  for (const component of ["mlDsa44", "slhDsaSha2_256s"]) {
    const missing = { ...h };
    delete missing[component];
    assert.equal(
      verifySuite(
        hybrid.publicKey,
        message,
        JSON.stringify(missing),
        hybridPolicy,
      ),
      false,
    );
    const corrupted = { ...h },
      raw = Buffer.from(corrupted[component], "base64");
    raw[20] = raw[20]! ^ 1;
    corrupted[component] = raw.toString("base64");
    assert.equal(
      verifySuite(
        hybrid.publicKey,
        message,
        JSON.stringify(corrupted),
        hybridPolicy,
      ),
      false,
    );
  }
  const relabeled = { ...h, suite: ML_DSA_44_SUITE };
  delete relabeled.slhDsaSha2_256s;
  assert.equal(
    verifySuite(
      hybrid.publicKey,
      message,
      JSON.stringify(relabeled),
      hybridPolicy,
    ),
    false,
  );
  assert.equal(
    verifySuite(ml.publicKey, message, mlSignature, hybridPolicy),
    false,
  );
  assert.equal(
    verifySuite(hybrid.publicKey, message, hybridSignature, mlPolicy),
    false,
  );
  const mixedPublic = { ...hp, mlDsa44: JSON.parse(ml.publicKey).mlDsa44 };
  assert.equal(
    verifySuite(
      JSON.stringify(mixedPublic),
      message,
      hybridSignature,
      hybridPolicy,
    ),
    false,
  );
  const mixedSignature = { ...h, mlDsa44: JSON.parse(mlSignature).mlDsa44 };
  assert.equal(
    verifySuite(
      hybrid.publicKey,
      message,
      JSON.stringify(mixedSignature),
      hybridPolicy,
    ),
    false,
  );
});

test("signatures bind context, deployment, full message, envelope version and complete public keys", () => {
  const changed = Uint8Array.from(message);
  changed[0] = changed[0]! ^ 1;
  assert.equal(
    verifySuite(hybrid.publicKey, changed, hybridSignature, hybridPolicy),
    false,
  );
  for (const field of ["programId", "configId", "domain"] as const) {
    const changedBinding = {
      ...deployment,
      [field]:
        field === "domain"
          ? randomBytes(32).toString("base64")
          : Keypair.generate().publicKey.toBase58(),
    };
    const pub = { ...JSON.parse(hybrid.publicKey), binding: changedBinding };
    const rebound = {
      ...JSON.parse(hybridSignature),
      keyId: suitePublicKeyId(JSON.stringify(pub)),
    };
    assert.equal(
      verifySuite(JSON.stringify(pub), message, hybridSignature, {
        suite: HYBRID_256S_SUITE,
        binding: changedBinding,
      }),
      false,
    );
    assert.equal(
      verifySuite(JSON.stringify(pub), message, JSON.stringify(rebound), {
        suite: HYBRID_256S_SUITE,
        binding: changedBinding,
      }),
      false,
    );
    assert.equal(
      verifySuite(hybrid.publicKey, message, hybridSignature, {
        suite: HYBRID_256S_SUITE,
        binding: changedBinding,
      }),
      false,
    );
  }
  for (const changes of [
    { context: "Solana zer0 quantum v1" },
    { version: 1 },
    { suite: "ML-DSA-44+SLH-DSA-SHA2-128s" },
  ]) {
    assert.equal(
      verifySuite(
        JSON.stringify({ ...JSON.parse(hybrid.publicKey), ...changes }),
        message,
        hybridSignature,
        hybridPolicy,
      ),
      false,
    );
  }
  const signature = JSON.parse(hybridSignature),
    pub = JSON.parse(hybrid.publicKey);
  const frame = (value: Uint8Array) => {
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(value.length);
    return Buffer.concat([prefix, value]);
  };
  const boundTranscript = Buffer.concat([
    Buffer.from("Solana zer0 signing transcript\0"),
    Buffer.from([0, 2]),
    frame(Buffer.from("Solana zer0 quantum suite v2")),
    frame(Buffer.from(HYBRID_256S_SUITE)),
    new PublicKey(deployment.programId).toBuffer(),
    new PublicKey(deployment.configId).toBuffer(),
    Buffer.from(deployment.domain, "base64"),
    frame(Buffer.from(pub.mlDsa44, "base64")),
    frame(Buffer.from(pub.slhDsaSha2_256s, "base64")),
    frame(message),
  ]);
  for (const [primitive, component] of [
    [ml_dsa44, "mlDsa44"],
    [slh_dsa_sha2_256s, "slhDsaSha2_256s"],
  ] as const) {
    assert.equal(
      primitive.verify(
        Buffer.from(signature[component], "base64"),
        boundTranscript,
        Buffer.from(pub[component], "base64"),
        { context: Buffer.from("Solana zer0 quantum suite v2") },
      ),
      true,
    );
    assert.equal(
      primitive.verify(
        Buffer.from(signature[component], "base64"),
        boundTranscript,
        Buffer.from(pub[component], "base64"),
        { context: Buffer.from("Solana zer0 quantum v1") },
      ),
      false,
    );
  }
  // The components are standard context signatures over a bound transcript,
  // never signatures of the unframed caller message.
  assert.equal(
    ml_dsa44.verify(
      Buffer.from(signature.mlDsa44, "base64"),
      message,
      Buffer.from(pub.mlDsa44, "base64"),
      { context: new TextEncoder().encode("Solana zer0 quantum suite v2") },
    ),
    false,
  );
  assert.equal(
    slh_dsa_sha2_256s.verify(
      Buffer.from(signature.slhDsaSha2_256s, "base64"),
      message,
      Buffer.from(pub.slhDsaSha2_256s, "base64"),
      { context: new TextEncoder().encode("Solana zer0 quantum suite v2") },
    ),
    false,
  );
  assert.equal(suitePublicKeyId(hybrid.publicKey), signature.keyId);
});

function rewriteBackup(
  backup: string,
  mutate: (body: Record<string, any>) => void,
  format?: (body: Record<string, any>) => string,
): string {
  const [prefix, encoded] = backup.split(":");
  const body = JSON.parse(Buffer.from(encoded!, "base64url").toString());
  mutate(body);
  const raw = Buffer.from(format ? format(body) : JSON.stringify(body));
  return `${prefix}:${raw.toString("base64url")}:${Buffer.from(sha512(raw).subarray(0, 16)).toString("hex")}`;
}

test("backup import rejects malformed, ambiguous, mislabeled and inconsistent secret envelopes", () => {
  const backup = hybrid.export();
  const bad = [
    backup + " ",
    " " + backup,
    rewriteBackup(backup, (body) => {
      body.extra = true;
    }),
    rewriteBackup(backup, (body) => {
      body.version = 1;
    }),
    rewriteBackup(backup, (body) => {
      body.context = "old";
    }),
    rewriteBackup(backup, (body) => {
      delete body.slhDsaSha2_256sSeed;
    }),
    rewriteBackup(backup, (body) => {
      body.mlDsa44Seed += "=";
    }),
    rewriteBackup(backup, (body) => {
      body.slhDsaSha2_256sSeed = randomBytes(95).toString("base64url");
    }),
    rewriteBackup(backup, (body) => {
      body.slhDsaSha2_256sSeed = randomBytes(96).toString("base64url");
    }),
    rewriteBackup(backup, (body) => {
      body.publicKey.mlDsa44 = JSON.parse(ml.publicKey).mlDsa44;
    }),
    rewriteBackup(
      backup,
      () => {},
      (body) => JSON.stringify(body, null, 2),
    ),
    rewriteBackup(
      backup,
      () => {},
      (body) =>
        JSON.stringify(body).replace('"version":2', '"version":2,"version":2'),
    ),
  ];
  for (const input of bad)
    assert.throws(() => SuiteRecoveryKey.import(input, hybridPolicy));
  assert.throws(
    () => SuiteRecoveryKey.import(backup, mlPolicy),
    /different suite/,
  );
  assert.throws(
    () =>
      SuiteRecoveryKey.import(backup, {
        suite: HYBRID_256S_SUITE,
        binding: { ...deployment, domain: randomBytes(32).toString("base64") },
      }),
    /different suite or deployment/,
  );
  assert.throws(() =>
    SuiteRecoveryKey.generate({ ...deployment, domain: "noncanonical" }),
  );
  assert.throws(
    () => SuiteRecoveryKey.generate(deployment, "unknown" as any),
    /Unsupported/,
  );
});

test("canonical verification rejects extra fields, duplicate keys, trailing data and wrong lengths", () => {
  const s = JSON.parse(hybridSignature);
  for (const signature of [
    hybridSignature + " ",
    JSON.stringify({ ...s, ignored: true }),
    hybridSignature.replace('"version":2', '"version":2,"version":2'),
    JSON.stringify({ ...s, mlDsa44: s.mlDsa44.slice(4) }),
    JSON.stringify({ ...s, slhDsaSha2_256s: s.slhDsaSha2_256s + "=" }),
    JSON.stringify({ ...s, keyId: "anything" }),
  ])
    assert.equal(
      verifySuite(hybrid.publicKey, message, signature, hybridPolicy),
      false,
    );
  assert.equal(
    verifySuite(hybrid.publicKey + " ", message, hybridSignature, hybridPolicy),
    false,
  );
  assert.throws(() => hybrid.sign(new Uint8Array(1024 * 1024 + 1)), /message/);
});

test("independent CSPRNG seeds are wiped after generation and lock prevents secret use", (t) => {
  const original = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  const buffers: Uint8Array[] = [];
  t.mock.method(globalThis.crypto, "getRandomValues", (array: Uint8Array) => {
    original(array);
    buffers.push(array);
    return array;
  });
  const key = SuiteRecoveryKey.generate(deployment);
  t.mock.restoreAll();
  assert.equal(key.suite, HYBRID_256S_SUITE);
  assert.deepEqual(
    buffers.map((buffer) => buffer.length),
    [32, 96],
  );
  assert.ok(buffers.every((buffer) => buffer.every((byte) => byte === 0)));
  const backup = key.export();
  const raw = JSON.parse(
    Buffer.from(backup.split(":")[1]!, "base64url").toString(),
  );
  assert.notEqual(
    raw.mlDsa44Seed,
    Buffer.from(raw.slhDsaSha2_256sSeed, "base64url")
      .subarray(0, 32)
      .toString("base64url"),
  );
  assert.equal(JSON.stringify(key), "{}");
  assert.deepEqual(Object.getOwnPropertyNames(key), []);
  key.destroy();
  key.destroy();
  assert.throws(() => key.sign(message), /locked/);
  assert.throws(() => key.export(), /locked/);
});

test("legacy ML-DSA backup import is explicit, preserves the public key and cannot select a hybrid policy", () => {
  const legacy = RecoveryKey.generate();
  const imported = SuiteRecoveryKey.importLegacy(legacy.export(), deployment);
  assert.equal(imported.suite, ML_DSA_44_SUITE);
  assert.deepEqual(
    Buffer.from(JSON.parse(imported.publicKey).mlDsa44, "base64"),
    Buffer.from(legacy.publicKey),
  );
  assert.equal(
    verifySuite(
      imported.publicKey,
      message,
      imported.sign(message),
      hybridPolicy,
    ),
    false,
  );
  assert.equal(
    verifySuite(imported.publicKey, message, imported.sign(message), mlPolicy),
    true,
  );
  assert.throws(() => SuiteRecoveryKey.import(legacy.export(), mlPolicy));
  assert.throws(() =>
    SuiteRecoveryKey.importLegacy(" " + legacy.export(), deployment),
  );
  assert.equal(
    verifySuite(
      imported.publicKey,
      message,
      Buffer.from(legacy.sign(message)).toString("base64"),
      mlPolicy,
    ),
    false,
  );
  imported.destroy();
  legacy.destroy();
});

test("backup paths work without the Node-only base64url Buffer encoding", (t) => {
  const originalFrom = Buffer.from;
  const originalToString = Buffer.prototype.toString;
  t.mock.method(Buffer, "from", (...args: any[]) => {
    assert.notEqual(args[1], "base64url");
    return Reflect.apply(originalFrom, Buffer, args);
  });
  t.mock.method(
    Buffer.prototype,
    "toString",
    function (this: Buffer, ...args: any[]) {
      assert.notEqual(args[0], "base64url");
      return Reflect.apply(originalToString, this, args);
    },
  );
  const backup = ml.export();
  const restored = SuiteRecoveryKey.import(backup, mlPolicy);
  assert.equal(restored.publicKey, ml.publicKey);
  assert.equal(
    verifySuite(restored.publicKey, message, restored.sign(message), mlPolicy),
    true,
  );
  restored.destroy();
});
