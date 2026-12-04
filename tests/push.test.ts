import "./setup"
import crypto from "crypto"
import fs from "fs"
import os from "os"
import path from "path"

// Soxta Firebase service account (sinov kaliti) — pushService yuklanishidan oldin
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "push-test-")), "sa.json")
fs.writeFileSync(keyFile, JSON.stringify({
  project_id: "sinov-loyiha",
  client_email: "push@sinov-loyiha.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  token_uri: "https://oauth2.example.test/token",
}))
process.env.FCM_SERVICE_ACCOUNT_FILE = keyFile

import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { stubDb, token, startApp } from "./helpers"
import pushRoutes from "../src/routes/push"
import { pushToOwner, isPushEnabled } from "../src/services/pushService"

const GOOD = "fcm-token_ABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789"
const DEAD = "fcm-token_dead_ABCDEFGHIJKLMNOPQRSTUVWX:9876543210"

let app: Awaited<ReturnType<typeof startApp>>
let sqlLog: { sql: string; params: unknown[] }[] = []

before(async () => {
  stubDb((sql, params) => {
    sqlLog.push({ sql, params })
    if (sql.includes("INSERT INTO lms_push_tokens")) return []
    if (sql.includes("DELETE FROM lms_push_tokens")) return []
    if (sql.includes("SELECT token FROM lms_push_tokens")) return [{ token: GOOD }, { token: DEAD }]
    return undefined
  })
  app = await startApp((a) => { a.use("/api/push", pushRoutes) })
})
after(async () => { await app.close() })

const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${app.base}${p}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) })

test("register: kirmagan foydalanuvchi 401, noto'g'ri token 400", async () => {
  assert.equal((await post("/api/push/register", { token: GOOD })).status, 401)
  const auth = { Authorization: `Bearer ${token({ id: 500, role: "employee" })}` }
  assert.equal((await post("/api/push/register", { token: "x" }, auth)).status, 400)
  assert.equal((await post("/api/push/register", { token: "bad token with spaces and more chars" }, auth)).status, 400)
})

test("register: token egasi (rol + ID) bilan yoziladi", async () => {
  sqlLog = []
  const auth = { Authorization: `Bearer ${token({ id: 500, role: "employee" })}` }
  const res = await post("/api/push/register", { token: GOOD, platform: "android", lang: "uz" }, auth)
  assert.equal(res.status, 200)
  const insert = sqlLog.find((q) => q.sql.includes("INSERT INTO lms_push_tokens"))
  assert.ok(insert, "INSERT bo'lmadi")
  assert.equal(insert.params[0], "employee")
  assert.equal(insert.params[2], GOOD)
})

test("unregister: sessiyasiz ham token bo'yicha o'chiradi", async () => {
  sqlLog = []
  const res = await post("/api/push/unregister", { token: GOOD })
  assert.equal(res.status, 200)
  assert.ok(sqlLog.some((q) => q.sql.includes("DELETE FROM lms_push_tokens") && q.params[0] === GOOD))
})

test("pushToOwner: imzolangan JWT bilan token oladi, FCM'ga yuboradi, o'lik tokenni o'chiradi", async () => {
  assert.equal(isPushEnabled(), true)
  const calls: { url: string; body: string; headers: Record<string, string> }[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, body: String(init?.body ?? ""), headers: (init?.headers ?? {}) as Record<string, string> })
    if (url === "https://oauth2.example.test/token") {
      return new Response(JSON.stringify({ access_token: "sinov-access", expires_in: 3600 }), { status: 200 })
    }
    const msg = JSON.parse(String(init?.body)) as { message: { token: string } }
    if (msg.message.token === DEAD) {
      return new Response(JSON.stringify({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }), { status: 404 })
    }
    return new Response(JSON.stringify({ name: "projects/sinov-loyiha/messages/1" }), { status: 200 })
  }) as typeof fetch
  try {
    sqlLog = []
    await pushToOwner({ role: "student", userId: 42 }, { title: "Yangi topshiriq", body: "Matematika", link: "/topshiriqlar", tag: "g1" })
  } finally {
    globalThis.fetch = realFetch
  }

  // JWT: RS256, service account kaliti bilan imzolangan, FCM scope
  const oauth = calls.find((c) => c.url === "https://oauth2.example.test/token")
  assert.ok(oauth)
  const assertion = new URLSearchParams(oauth.body).get("assertion") as string
  const [h, c, sig] = assertion.split(".")
  assert.ok(crypto.createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(sig, "base64url")))
  const claims = JSON.parse(Buffer.from(c, "base64url").toString()) as { scope: string; iss: string }
  assert.equal(claims.scope, "https://www.googleapis.com/auth/firebase.messaging")

  // Ikkala tokenga yuborildi, xabar to'g'ri tuzilgan
  const sends = calls.filter((x) => x.url.startsWith("https://fcm.googleapis.com/v1/projects/sinov-loyiha/messages:send"))
  assert.equal(sends.length, 2)
  const first = JSON.parse(sends[0].body) as { message: { notification: { title: string }; data: { link: string }; android: { notification: { tag: string; channel_id: string } } } }
  assert.equal(first.message.notification.title, "Yangi topshiriq")
  assert.equal(first.message.data.link, "/topshiriqlar")
  assert.equal(first.message.android.notification.tag, "g1")
  assert.equal(first.message.android.notification.channel_id, "default")
  assert.equal(sends[0].headers.Authorization, "Bearer sinov-access")

  // Faqat o'lik token o'chirildi, egasi bo'yicha so'raldi
  const select = sqlLog.find((q) => q.sql.includes("SELECT token FROM lms_push_tokens"))
  assert.deepEqual(select?.params, ["student", 42])
  const deletes = sqlLog.filter((q) => q.sql.includes("DELETE FROM lms_push_tokens"))
  assert.equal(deletes.length, 1)
  assert.equal(deletes[0].params[0], DEAD)
})
