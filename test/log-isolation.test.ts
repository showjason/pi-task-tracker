import { existsSync, readdirSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

describe("test log isolation", () => {
    it("writes logger output to a temp dir instead of the real tracker home", async () => {
        const logDir = process.env.LOG_DIR!
        expect(logDir.startsWith(tmpdir())).toBe(true)

        const { trackerConfig } = await import("../src/config.ts")
        const { summaryLogger } = await import("../src/logger.ts")
        summaryLogger.info("summary_noop", { cause: "log-isolation-probe" })

        expect(trackerConfig.logDir).toBe(logDir)
        expect(trackerConfig.logDir.startsWith(join(homedir(), ".pi"))).toBe(false)
        expect(existsSync(join(logDir, "summary"))).toBe(true)
        expect(readdirSync(join(logDir, "summary")).length).toBeGreaterThan(0)
    })
})
