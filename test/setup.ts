import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach } from "vitest"

// The logger writes under LOG_DIR, which defaults to the user's real tracker
// home. Point it at a temp dir before any module reads the config, so tests
// never add records to the real logs.
const logDir = mkdtempSync(join(tmpdir(), "tracker-test-logs-"))
process.env.LOG_DIR = logDir

afterAll(() => {
    rmSync(logDir, { recursive: true, force: true })
})

// Env-dependent modules (config.ts, index.ts) and vi.doMock-based module
// re-imports (tracker-gate.test.ts) require a clean module registry per test.
afterEach(() => {
    vi.resetModules()
})
