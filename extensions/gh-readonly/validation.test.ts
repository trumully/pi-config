import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateReadonlyGhArgs } from "./index.ts";

describe("gh_readonly arguments", () => {
  const contents = "repos/owner/repo/contents/README.md";

  it("adds GET when the method is omitted and preserves explicit GET", () => {
    const args = ["api", contents, "--jq", ".sha"];
    assert.deepEqual(validateReadonlyGhArgs(args), ["api", "--method", "GET", contents, "--jq", ".sha"]);
    assert.deepEqual(args, ["api", contents, "--jq", ".sha"]);

    const explicit = ["api", contents, "--method", "GET"];
    assert.deepEqual(validateReadonlyGhArgs(explicit), explicit);
  });

  it("rejects mutation, custom headers, pagination and non-repository endpoints even when method is omitted", () => {
    for (const args of [
      ["api", "--method", "POST", contents],
      ["api", "--method", "GET", "--method", "GET", contents],
      ["api", contents, "--method"],
      ["api", contents, "--field", "value=true"],
      ["api", contents, "--input", "body.json"],
      ["api", contents, "--header", "Accept: application/vnd.github.raw+json"],
      ["api", contents, "--paginate"],
      ["api", "graphql"],
      ["api", "https://api.github.com/" + contents],
      ["api", contents, "repos/owner/other"],
    ]) assert.throws(() => validateReadonlyGhArgs(args), /gh_readonly rejected arguments:/, args.join(" "));
  });
});
