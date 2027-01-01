import assert from "node:assert/strict";
import { test } from "node:test";

import { Cookies, forms } from "./requests.mjs";

test("the hidden fields of a form, as a browser would send them", () => {
  const url = new URL("https://login.example/a/b");
  const text = `<FORM method="post" action='&#x2f;next?x=1&amp;y=2'><input type="hidden" name="SAMLResponse" value="PHM+&#xE6;&#43;&quot;" /><input type=hidden name=RelayState value=abc><input name="typed" value="no"><input type="hidden" name="empty"></FORM>`;
  const [{ to, fields }] = forms({ url, text });
  assert.equal(to.href, "https://login.example/next?x=1&y=2");
  assert.deepEqual(fields, { SAMLResponse: 'PHM+æ+"', RelayState: "abc", empty: "" });
});

test("a cookie only goes to the site that set it, and not when it is too old", () => {
  const cookies = new Cookies();
  const at = (address) => cookies.for(new URL(address)).map(({ name }) => name);
  const lines = ["own=1; Path=/login", "wide=1; Domain=.sundhed.dk", "other=1; Domain=example.com", "all=1; Domain=dk", "old=1; Max-Age=0", "past=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT"];
  cookies.keep(new URL("https://www.sundhed.dk/"), lines, ["sundhed.dk", "mitid.dk"]);
  assert.deepEqual(at("https://www.sundhed.dk/login/x"), ["own", "wide"]);
  assert.deepEqual(at("https://www.sundhed.dk/loginx"), ["wide"]);
  assert.deepEqual(at("https://login.sundhed.dk/login"), ["wide"]);
  assert.deepEqual(at("https://www.mitid.dk/"), []);
  cookies.keep(new URL("https://www.sundhed.dk/"), ["wide=; Domain=sundhed.dk; Max-Age=0"], ["sundhed.dk"]);
  assert.deepEqual(at("https://login.sundhed.dk/"), []);
});
