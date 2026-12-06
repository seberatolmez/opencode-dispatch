import test from "node:test";
import assert from "node:assert/strict";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../dist/index.js";

test("package metadata is exported", () => {
  assert.equal(PACKAGE_NAME, "opencode-dispatch");
  assert.equal(PACKAGE_VERSION, "0.1.0");
});
