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

  it("accepts a bounded commit history query for a nested file", () => {
    const endpoint = "repos/owner/repo/commits?path=docs/guide/README.md&per_page=10&page=2";
    const args = ["api", "--method", "GET", endpoint];
    assert.deepEqual(validateReadonlyGhArgs(args), args);
  });

  it("keeps the slash exception scoped to safe relative paths on the commits collection", () => {
    for (const endpoint of [
      "repos/owner/repo/commits?path=/docs/README.md",
      "repos/owner/repo/commits?path=docs//README.md",
      "repos/owner/repo/commits?path=docs/./README.md",
      "repos/owner/repo/commits?path=docs/../README.md",
      "repos/owner/repo/commits?path=docs%2FREADME.md",
      "repos/owner/repo/commits?path=docs\\README.md",
      "repos/owner/repo/commits?path=docs/README.md&sha=feature/topic",
      "repos/owner/repo/commits/main?path=docs/README.md",
      contents + "?path=docs/README.md",
    ]) assert.throws(() => validateReadonlyGhArgs(["api", endpoint]), /gh_readonly rejected arguments:/, endpoint);
  });

  it("allows bounded repository search and normalizes the historical spelling", () => {
    const flags = ["example", "--limit", "3", "--json", "fullName,url", "--jq", ".[].url"];
    for (const subcommand of ["repos", "repositories"]) {
      assert.deepEqual(validateReadonlyGhArgs(["search", subcommand, ...flags]), ["search", "repos", ...flags]);
    }
    for (const flags of [["--limit", "101"], ["--web"], ["--template", "{{.}}"]]) {
      assert.throws(() => validateReadonlyGhArgs(["search", "repos", "example", ...flags]), /gh_readonly rejected arguments:/);
    }
  });
});
