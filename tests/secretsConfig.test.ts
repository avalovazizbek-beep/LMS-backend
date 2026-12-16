import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import path from "node:path"

/* config/secrets modulini alohida jarayonda yuklaydi: JWT_SECRET yo'q yoki
   zaif bo'lsa modul xato tashlashi (server ishga tushmasligi) kerak. */
function loadWith(env: Record<string, string | undefined>) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
  for (const k of ["JWT_SECRET", "MEETING_JWT_SECRET", "HEMIS_CREDENTIALS_KEY", "ZOOM_STATE_SECRET", "GOOGLE_STATE_SECRET"]) delete cleanEnv[k]
  for (const [k, v] of Object.entries(env)) if (v !== undefined) cleanEnv[k] = v
  return spawnSync(
    process.execPath,
    ["--require", "ts-node/register/transpile-only", "-e", "const s=require('./src/config/secrets'); console.log(s.HEMIS_CREDENTIALS_KEY === s.JWT_SECRET ? 'fallback' : 'own')"],
    { cwd: path.resolve(__dirname, ".."), env: cleanEnv, encoding: "utf8" }
  )
}

test("secrets: JWT_SECRET bo'lmasa modul yuklanmaydi", () => {
  const r = loadWith({})
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /JWT_SECRET/)
})

test("secrets: 'secret' kabi oddiy yoki qisqa qiymat rad etiladi", () => {
  assert.notEqual(loadWith({ JWT_SECRET: "secret" }).status, 0)
  assert.notEqual(loadWith({ JWT_SECRET: "short-123" }).status, 0)
  assert.notEqual(loadWith({ JWT_SECRET: "lms_super_secret_key_2024" }).status, 0)
})

test("secrets: kuchli JWT_SECRET bilan yuklanadi, qolganlari undan olinadi", () => {
  const r = loadWith({ JWT_SECRET: "a".repeat(20) + "-strong-test-key" })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), "fallback")
})

test("secrets: alohida HEMIS_CREDENTIALS_KEY berilsa o'shasi ishlatiladi", () => {
  const r = loadWith({ JWT_SECRET: "b".repeat(32), HEMIS_CREDENTIALS_KEY: "c".repeat(32) })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), "own")
})
