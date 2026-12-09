import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { moneyToneClass } from "../../lib/portal/money-tone";

describe("moneyToneClass: positive green, negative red, zero neutral", () => {
  test("positive is the statement green", () => {
    assert.equal(moneyToneClass(27500), "text-green");
    assert.equal(moneyToneClass(1), "text-green");
  });
  test("negative is red", () => {
    assert.equal(moneyToneClass(-21600), "text-red");
  });
  test("zero, null and undefined keep the element's neutral color", () => {
    assert.equal(moneyToneClass(0), "text-white");
    assert.equal(moneyToneClass(null), "text-white");
    assert.equal(moneyToneClass(undefined), "text-white");
    assert.equal(moneyToneClass(0, "text-white/90"), "text-white/90");
  });
});
