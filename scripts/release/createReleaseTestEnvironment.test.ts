import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createReleaseTestEnvironment } from "./createReleaseTestEnvironment.js";

test("uses one isolated workspace directory for test children without changing the parent", () => {
    const environment = { PATH: "/usr/bin", TMPDIR: "/tmp" };
    const child = createReleaseTestEnvironment(environment);
    assert.ok(
        child.TMPDIR?.startsWith(fileURLToPath(new URL("../../.local/tests-", import.meta.url))),
    );
    assert.ok(statSync(child.TMPDIR!).isDirectory());
    assert.equal(child.TMP, child.TMPDIR);
    assert.equal(child.TEMP, child.TMPDIR);
    assert.equal(child.PATH, environment.PATH);
    assert.deepEqual(createReleaseTestEnvironment(child), child);
    assert.equal(environment.TMPDIR, "/tmp");
});
