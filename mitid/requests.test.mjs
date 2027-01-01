import assert from "node:assert/strict";
import { test } from "node:test";

import { forms } from "./requests.mjs";

test("the hidden fields of a form, as a browser would send them", () => {
  const url = new URL("https://login.example/a/b");
  const text = `<FORM method="post" action='&#x2f;next?x=1&amp;y=2'><input type="hidden" name="SAMLResponse" value="PHM+&#xE6;&#43;&quot;" /><input type=hidden name=RelayState value=abc><input name="typed" value="no"><input type="hidden" name="empty"></FORM>`;
  const [{ to, fields }] = forms({ url, text });
  assert.equal(to.href, "https://login.example/next?x=1&y=2");
  assert.deepEqual(fields, { SAMLResponse: 'PHM+æ+"', RelayState: "abc", empty: "" });
});
