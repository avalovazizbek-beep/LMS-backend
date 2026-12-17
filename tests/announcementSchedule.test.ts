import { stubDb, token, startApp } from "./helpers"
import { test } from "node:test"
import assert from "node:assert/strict"
import { isAnnouncementLive, listActiveForUser, plainText } from "../src/services/announcementStore"
import { normalizeWinterValue, resetSiteEffectsCache } from "../src/services/siteEffects"
import siteRoutes from "../src/routes/site"
import announcementsRoutes from "../src/routes/announcements"

/* E'lonni rejalashtirish (ochilish/tugash vaqti) va qor bezagi sozlamasi */

const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString()

test("rejalashtirilgan e'lon faqat o'z oralig'ida ochiq", () => {
  const live = (startsAt: string | null, endsAt: string | null, isActive = true) => isAnnouncementLive({ isActive, startsAt, endsAt })
  assert.equal(live(null, null), true, "cheklovsiz — avvalgidek ko'rinadi")
  assert.equal(live(at(10), null), false, "hali ochilmagan")
  assert.equal(live(at(-10), at(10)), true)
  assert.equal(live(at(-20), at(-10)), false, "tugagan")
  assert.equal(live(null, at(-1)), false)
  assert.equal(live(at(-10), at(10), false), false, "o'chirilgan e'lon oraliqda ham ko'rinmaydi")
})

test("foydalanuvchi ro'yxati vaqt oralig'i bilan so'raladi", async () => {
  let seen: { sql: string; params: unknown[] } | null = null
  stubDb((sql, params) => { seen = { sql, params }; return [] })
  await listActiveForUser("student", 7)
  assert.match(seen!.sql, /starts_at <= \?/)
  assert.match(seen!.sql, /ends_at > \?/)
  assert.equal((seen!.sql.match(/\?/g) ?? []).length, seen!.params.length, "joylar soni parametrlarga teng")
  assert.ok(seen!.params[4] instanceof Date && seen!.params[5] instanceof Date)
})

test("muddati tugagan e'lon fayli foydalanuvchiga berilmaydi", async () => {
  stubDb((sql) => {
    if (/FROM lms_announcements/.test(sql)) {
      return [{ id: 5, audience: "all", is_active: 1, starts_at: null, ends_at: new Date(Date.now() - 60_000), relative_path: "announcements/x.pdf", original_name: "x.pdf", file_name: "x.pdf", mime_type: "application/pdf", media_kind: "file" }]
    }
    return []
  })
  const app = await startApp((a) => a.use("/api/announcements", announcementsRoutes))
  try {
    const res = await fetch(`${app.base}/api/announcements/5/file`, { headers: { authorization: `Bearer ${token({ id: 7, userId: 7, role: "student", hemisToken: "t" })}` } })
    assert.equal(res.status, 403)
  } finally { await app.close() }
})

test("qor sozlamasi: tezlik 1..10, boshqasi rad etiladi", () => {
  for (const ok of ["1", "5", "10"]) assert.equal(normalizeWinterValue("winter_speed", ok), ok)
  for (const bad of ["0", "11", "2.5", "", "tez"]) assert.equal(normalizeWinterValue("winter_speed", bad), null, bad)
  assert.equal(normalizeWinterValue("winter_enabled", "false"), "0")
  assert.equal(normalizeWinterValue("winter_enabled", "1"), "1")
})

test("/api/site/effects tokensiz o'qiladi; baza xatosida bezak o'chiq", async () => {
  const app = await startApp((a) => a.use("/api/site", siteRoutes))
  try {
    resetSiteEffectsCache()
    stubDb(() => { throw new Error("baza yo'q") })
    assert.deepEqual((await (await fetch(`${app.base}/api/site/effects`)).json()).data.winter.enabled, false)
    stubDb(() => [{ key_name: "winter_enabled", value: "1" }, { key_name: "winter_speed", value: "8" }])
    assert.deepEqual((await (await fetch(`${app.base}/api/site/effects`)).json()).data, { winter: { enabled: true, speed: 8 } })
  } finally { await app.close() }
})

test("bildirishnoma matnidan qalin/qiya belgilar olib tashlanadi", () => {
  assert.equal(plainText("**Google Meet** orqali *dars*\n`a@b.uz`"), "Google Meet orqali dars a@b.uz")
  assert.equal(plainText("2 * 3 * 4"), "2 * 3 * 4", "ko'paytirish belgisi buzilmaydi")
})
