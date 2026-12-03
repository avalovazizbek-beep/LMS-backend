/**
 * FAQAT O'QIYDI — hech narsa o'zgartirmaydi. "Telefonda admin bo'limi
 * chiqmadi" holati uchun: admin huquqi qaysi HEMIS ID'ga berilgan va shu
 * odamning so'nggi kirishlari (sayt / telefon) qaysi ID bilan yozilgan.
 *
 *   npx ts-node -P scripts/tsconfig.json scripts/admin-diagnostika.ts
 *
 * /api/admin/check token ichidagi userId (yoki id) ni FIXED_ADMIN_HEMIS_ID
 * va lms_permissions.hemis_id bilan solishtiradi. Agar telefondagi kirish
 * boshqa ID bilan yozilgan bo'lsa (masalan manfiy zaxira ID — HEMIS xodim
 * qidiruvi yiqilganda beriladi), admin bo'limi ko'rinmaydi.
 */
import "dotenv/config"
import type mysql from "mysql2/promise"
import { pool } from "../src/services/db"
import { ADMIN_PANEL_ROLES } from "../src/services/permissionsStore"

async function rows(sql: string, params: unknown[] = []) {
  const [r] = await pool.query<mysql.RowDataPacket[]>(sql, params)
  return r
}

function device(ua: unknown): string {
  const s = String(ua ?? "")
  if (!s) return "?"
  if (/okhttp|Dalvik|Expo/i.test(s)) return "ilova"
  if (/Android|iPhone|iPad|Mobile/i.test(s)) return "telefon brauzeri"
  return "kompyuter"
}

function fmt(d: unknown): string {
  return new Date(String(d)).toLocaleString("uz-UZ", { timeZone: "Asia/Tashkent" })
}

async function main() {
  const fixed = String(process.env.FIXED_ADMIN_HEMIS_ID ?? "").trim()
  console.log(`FIXED_ADMIN_HEMIS_ID = ${fixed || "(bo'sh)"}`)

  const grants = await rows(
    "SELECT hemis_id, lms_role, hemis_role FROM lms_permissions WHERE lms_role IN (?) ORDER BY hemis_id",
    [[...ADMIN_PANEL_ROLES]]
  )
  const adminIds = new Set<string>(grants.map((g) => String(g.hemis_id)))
  if (fixed) adminIds.add(fixed)

  console.log(`\nAdmin panel huquqi bor ID'lar (${adminIds.size}):`)
  for (const id of adminIds) {
    const g = grants.find((x) => String(x.hemis_id) === id)
    const last = (await rows(
      "SELECT full_name FROM lms_platform_sessions WHERE user_id = ? AND full_name <> '' ORDER BY login_at DESC LIMIT 1",
      [id]
    ))[0]
    const who = last?.full_name ? String(last.full_name) : "(kirish yozuvi yo'q)"
    console.log(`  ${id}  ${id === fixed ? "FIXED admin" : `${g?.lms_role} (hemis_role=${g?.hemis_role || "-"})`}  ${who}`)
  }

  // Har bir admin ismi bo'yicha: so'nggi kirishlar qaysi user_id bilan yozilgan
  console.log("\nAdmin ismlari bo'yicha so'nggi kirishlar (boshqa ID bo'lsa — muammo shu):")
  for (const id of adminIds) {
    const name = (await rows(
      "SELECT full_name FROM lms_platform_sessions WHERE user_id = ? AND full_name <> '' ORDER BY login_at DESC LIMIT 1",
      [id]
    ))[0]?.full_name
    if (!name) continue
    const recent = await rows(
      `SELECT user_id, role, login_at, user_agent FROM lms_platform_sessions
       WHERE full_name = ? ORDER BY login_at DESC LIMIT 8`,
      [String(name)]
    )
    console.log(`  ${name}:`)
    for (const r of recent) {
      const sameId = String(r.user_id) === id
      console.log(
        `    ${fmt(r.login_at)}  user_id=${r.user_id}${sameId ? "" : "  <-- BOSHQA ID"}  role=${r.role}  ${device(r.user_agent)}`
      )
    }
  }

  // Mobil ilova kirishlari: qurilma kaliti faqat ilova /oauth/mobile/redeem
  // qilganda yaratiladi — kalitdagi ID token ichidagi userId bilan bir xil
  console.log("\nMobil ilova kirishlari (oxirgi 15, qurilma kaliti bo'yicha):")
  const mobile = await rows(
    "SELECT user_key, created_at, last_used_at, revoked_at FROM lms_mobile_sessions ORDER BY id DESC LIMIT 15"
  )
  if (!mobile.length) console.log("  (yozuv yo'q)")
  for (const m of mobile) {
    const key = String(m.user_key)
    const id = key.split(":")[1] ?? ""
    const name = (await rows(
      "SELECT full_name FROM lms_platform_sessions WHERE user_id = ? AND full_name <> '' ORDER BY login_at DESC LIMIT 1",
      [id]
    ))[0]?.full_name
    const admin = key.startsWith("employee:") && adminIds.has(id) ? "  ADMIN" : ""
    console.log(
      `  ${fmt(m.created_at)}  ${key}${admin}  ${name ?? "(ism topilmadi)"}${m.revoked_at ? "  (chiqqan)" : ""}`
    )
  }
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => void pool.end())
