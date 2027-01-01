// The numbers were worked out in Python, from MitID's own program for the code, with both sides of SRP, which gave the
// same key. All of them are made up, apart from MitID's own group.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { codeProof, context, hashPassword, passwordProof, start } from "./proof.mjs";

const SALT = "0a1b2c3d4e5f";
const step = { id: "11111111-2222-3333-4444-555555555555", flowKey: "flow-key-1", programHash: "RInf+/hash=" };
const session = { clientHash: "c1".repeat(32), broker: "broker", header: "head", body: "body", service: "Sundhed.dk" };
// randomA is its SHA-256. A short number has a zero byte first, which is left out where it is sent, and not where it is hashed.
const CODES = [
  {"name": "ordinary", "secret": "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb", "randomB": "6e712e628324b94d0667216f90e81667a7738cb87635a6a189cd7bdfc552e5d6ed93ae23c9d738c8c85dc937636e0e6638bc031b8c2565f13ec484a681b5428308ef49473624819512d5ec4fe9b3d879c1b4574a2e9e21de5eeb969ed01e5f93a97358b3fc11744ff8e4bb700d8823284ab120fb0e3ba2615ecda582c7652676b99cba32d78a4a8cbb6332d8317c38cfd37c2fc8d737cdc58d756feaec9502544f6824679131dd64ec0755a1f19fdcbdbd44a8a62c9ec0219d81344916c4899a8e8f375ad83cfdf11316a7d2b637a084452a477cb3203f029f48ad98e39bb64036b1c986e9049e93ed5c4931bcca7e9f9a0c6a5ec808b73448dbb1c3541384e7e42d70a9f70b710ac2a1a004cbcac73c16c3b26d99ff5bd00da6177ef388b0679087725a27ed3404d5afe0ae2d60d04985bc870886018817b22190211b6dc77d51bec82f79f8a816c941bad773c559943524ee4a451ee8273b53f1c0e491ffe276902c529beb35152d151403965a866b89c7dbf108208dc74290865ca29aa3d0", "randomA": "ef91aeb37755502cd03625d3e1842f0fad5a6765aa64cb5f2e90f46b9a79738b", "m1": "fb7fad06963bdaea0bf7e4d36f6bbb442ec22ea859f1b8b4ab42e09bb074d29b", "proof": "da3c2b7fa7bd1192b0410a9fde5788708df1da15a7155c63b1ad3212bc01430e"},
  {"name": "short A", "secret": "ba352a1829c3ee2b0ef88e9a2791f0833c5653ad60014bd411297099638407d5", "randomB": "6e712e628324b94d0667216f90e81667a7738cb87635a6a189cd7bdfc552e5d6ed93ae23c9d738c8c85dc937636e0e6638bc031b8c2565f13ec484a681b5428308ef49473624819512d5ec4fe9b3d879c1b4574a2e9e21de5eeb969ed01e5f93a97358b3fc11744ff8e4bb700d8823284ab120fb0e3ba2615ecda582c7652676b99cba32d78a4a8cbb6332d8317c38cfd37c2fc8d737cdc58d756feaec9502544f6824679131dd64ec0755a1f19fdcbdbd44a8a62c9ec0219d81344916c4899a8e8f375ad83cfdf11316a7d2b637a084452a477cb3203f029f48ad98e39bb64036b1c986e9049e93ed5c4931bcca7e9f9a0c6a5ec808b73448dbb1c3541384e7e42d70a9f70b710ac2a1a004cbcac73c16c3b26d99ff5bd00da6177ef388b0679087725a27ed3404d5afe0ae2d60d04985bc870886018817b22190211b6dc77d51bec82f79f8a816c941bad773c559943524ee4a451ee8273b53f1c0e491ffe276902c529beb35152d151403965a866b89c7dbf108208dc74290865ca29aa3d0", "randomA": "c2686c6976c28f8f6cefc09f09b7785fdfbb81949fc88c9c693ce8388c06cec2", "m1": "24b3e3d157267703d2479e628cca7dbd168027e40cb2d0bd802f53d194a99fb3", "proof": "eb26c6cb0372bc81d2da8c42f5ae9b1721f1936b160e3aa4a33fe568f18e1790"},
  {"name": "short B", "secret": "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb", "randomB": "5133d770ef9488728eab3f6090b26cac9a658833a91eaadd2e21273da7cbbe49c0007d6dbd908d6706fa13a00fd9bef776eb1a5c47c9c7597554c2b17aeadcf462579ed951954fc456aab5c20a016b18c242955f2047cb0df771e4f86a55277fe7305082743d06684ac216973f9063e3f69786fb17385861405ed744277d1b00f38c4695f1d38cfd4b4a7f64660339634998df69ea5b73dc0f299c575aff0d198fd3fea3c428beeb2586b21d0cd95df7db87e1424992aa4583f616855a7f0bfe0a85dae776fa3727b730e7b38a760637cd5f89ff558aaa7646b34a935aea92b8bf3619d04976eedc169d4e6bcdb85e00f2899b58bcbbcbf9f009299675d2eb59eebead74ae840a299f487996d1c1025e3a105eaf14a6ba37ad6ca237951373249681ad8c19bf3e78740bb54bad82abd84b0f4c9d922240ef3ca4d9f4ebfc4ec8df9b4f8eb8338fce3ccd48a64cc5cd51b9f806dc30d6d83d48098675446f1fed7f7af8a2ea8162c6c54fb2eee6ee1e33e89b1a85f2e6850950e9360e23f727", "randomA": "ef91aeb37755502cd03625d3e1842f0fad5a6765aa64cb5f2e90f46b9a79738b", "m1": "2b34cc4a642cb57604ce02f666be4f47ee2f70e136879be7ecfd0992c3dbe927", "proof": "444e02a9d6b338c70e33d7acf214217ab996ab7f4454873f74fe5bdf2457301c"},
];
const PASSWORD = {"name": "password", "secret": "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb", "randomB": "600bd14ae499ad5edc9d3dd19ed8110fb488d239069823447a1df93b3b06394d9bf4c6c630df6305462e98270c546020187f85c4aa60724887bdb25b71ba58daa4f9c53fb0d232581b0a0c1e87441fc05ea534f3dda473614105f8755920d112f7b87f39ecbe00bc0b37e0fd9c671436237ab1cb5c195a6de1555b00d7643e4cfc8521217a31671e5ea72dcc4d424aedda6eb2ee1b4ba1749a9e7d6d15ed1b8e22783b3a9494056a80a9a52bb6fdedb2c543f28fb09142f19a98b811bb8731a83f4f09379a1385aae5d9125497ab044e62cc12888307eca8c401ee1200e9568fb5cef95531c255c1c939f6cfe535695cade1c9ad2ab87da3f5a6b9b086307b7b338efb908afb7cd18ecfc27e81b7511d1588f5aaf06fbbf36531173e34333f6d5d223ea611c21ae03ce117fd2bb47562d2dbddeebbf0400bfcad1fb866be540bb5e762a616db0028c2306ba81cf59d815fd1eb7cb7eb6512a994ef52de1c406693a71d87684368a10a31237bbaf207a8a9e4ad57a0a7ec87807c61cd933d0548", "randomA": "ef91aeb37755502cd03625d3e1842f0fad5a6765aa64cb5f2e90f46b9a79738b", "m1": "59b57b130931f3f26a10618be57aed2822b2e2293d5e187402d4d4e75f5770ec", "proof": "ffbdecac2586cf360d59b2a5d8f12ddac6150686a95ce0162e0a63186cc84e6d", "hashed": "93d084e301db1362edee67ee7681f2f10c309a1108ff04474ec7a6989f1a1970"};
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

for (const { name, secret, randomA, randomB, m1, proof } of CODES)
  test(`the proof of a code, ${name}`, () => {
    const srp = start(Buffer.from(secret, "hex"));
    assert.equal(sha256(srp.randomA), randomA);
    const { m2, ...made } = codeProof(srp, { code: "481516", salt: SALT, randomB, step, session });
    assert.deepEqual(made, { m1, flowValueProof: proof });
  });

test("the proof of a password", () => {
  assert.equal(hashPassword("Opdigtet+kode%ord 9æ", "00ff10"), PASSWORD.hashed);
  const srp = start(Buffer.from(PASSWORD.secret, "hex"));
  const { m2, ...made } = passwordProof(srp, { password: "Opdigtet+kode%ord 9æ", passwordSalt: "00ff10", salt: SALT, randomB: PASSWORD.randomB, step, session });
  assert.deepEqual(made, { m1: PASSWORD.m1, flowValueProof: PASSWORD.proof });
});

test("letters outside ASCII are UTF-8 in what is proved", () => {
  assert.ok(context(step, { ...session, header: "Log på", service: "Læge" }).endsWith(",TG9nIHDDpQ==,Ym9keQ==,TMOmZ2U="));
});

test("the secret is new each time, and can only be used for one proof", () => {
  assert.notEqual(start().randomA, start().randomA);
  const srp = start();
  const use = () => codeProof(srp, { code: "481516", salt: SALT, randomB: CODES[0].randomB, step, session });
  use();
  assert.throws(use, /used/);
  assert.equal(JSON.stringify(srp), JSON.stringify({ randomA: srp.randomA }));
});

test("an answer that is not as it must be is refused", () => {
  const { N } = start;
  for (const wrong of [{ randomB: "0" }, { randomB: N.toString(16) }, { randomB: (N + 5n).toString(16) }, { randomB: "xyz" }, { randomB: undefined }, { salt: undefined }, { salt: "not hex" }, { salt: "" }]) {
    const given = { code: "481516", salt: SALT, randomB: CODES[0].randomB, step, session, ...wrong };
    assert.throws(() => codeProof(start(), given), { name: "TypeError" }, JSON.stringify(Object.keys(wrong)));
  }
  assert.throws(() => hashPassword("x", undefined), { name: "TypeError" });
  assert.throws(() => hashPassword("x", "abc"), { name: "TypeError" });
});
