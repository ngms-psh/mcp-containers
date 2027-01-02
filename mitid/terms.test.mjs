import assert from "node:assert/strict";
import { test } from "node:test";

import { fakeSite } from "./fake.mjs";
import { documents, readable, termsOf } from "./terms.mjs";

test("the document is only from MitID's own addresses, and nothing else can be read", async (t) => {
  const site = await fakeSite();
  t.after(() => site.close());
  const read = documents({ tunnel: site.tunnel, trust: { rejectUnauthorized: false } });
  assert.deepEqual(await read({ link: "https://www.mitid.dk/vilkaar" }), { type: "text/plain", text: "Vilkår\nKoden er kun din." });
  site.pages["www.mitid.dk/files/Vilk%C3%A5r.pdf"] = () => ({ html: "%PDF-1.6 x", type: "application/pdf" });
  assert.deepEqual(await read({ link: "https://www.mitid.dk/files/Vilkår.pdf" }), { type: "application/pdf", data: Buffer.from("%PDF-1.6 x").toString("base64") });
  const before = site.asked.length;
  for (const link of ["", "x", "http://www.mitid.dk/vilkaar", "https://www.mitid.dk:444/vilkaar", "https://mitid.dk.example.com/", "https://www.sundhed.dk/medicin", "https://a@www.mitid.dk/"]) {
    assert.match((await read({ link })).missing, /address/, link);
  }
  assert.equal(site.asked.length, before);
  site.pages["www.mitid.dk/vilkaar"] = () => ({ to: "https://www.sundhed.dk/medicin" });
  assert.deepEqual(await read({ link: "https://www.mitid.dk/vilkaar" }), { missing: "address at www.sundhed.dk" });
  assert.ok(!site.asked.includes("www.sundhed.dk/medicin"));
  assert.deepEqual(await read({ link: "https://www.mitid.dk/findes-ikke" }), { missing: "status 404" });
});

test("a text can be by itself or in an object, and strange ones are left out", () => {
  const { title, summary, consent, link } = termsOf({ type: "a", title: "En", summary: { text: " To " }, link: 7 });
  assert.deepEqual([title, summary, consent, link], ["En", "To", "", ""]);
  assert.deepEqual([termsOf(null), termsOf({ type: "a b" })], [null, null]);
  assert.equal(readable("<ul><li>A</li><li>B&nbsp;</li></ul><style>p{}</style>"), "A\nB");
});
