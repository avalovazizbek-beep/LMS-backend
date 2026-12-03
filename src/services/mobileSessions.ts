import { createHash, randomBytes } from "crypto"
import type { RowDataPacket } from "mysql2"
import { pool } from "./db"

/* ── Mobil ilova qurilma sessiyalari ─────────────────────────────────────
   Talaba / xodim ilovaga HEMIS orqali BIR MARTA kiradi; keyin ilova faqat PIN
   (yoki barmoq izi) bilan ochiladi. LMS tokeni (30 kun) tugaganda ilova shu
   qurilma kaliti bilan yangisini oladi — HEMIS'ga qayta yo'naltirilmaydi.
   Kalit faqat telefonning himoyalangan xotirasida; serverda uning SHA-256
   xeshi saqlanadi. "Chiqish" bosilganda kalit bekor qilinadi. */

const SESSION_TTL_DAYS = 365

const hash = (token: string) => createHash("sha256").update(token).digest("hex")

/** Token egasining barqaror kaliti: "student:12345" / "employee:678" */
export function mobileUserKey(payload: Record<string, unknown>): string | null {
  const role = typeof payload.role === "string" ? payload.role : null
  const raw = payload.userId ?? payload.id ?? payload.hemisLogin
  const id = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? String(raw).trim() : null
  if (!id || (role !== "student" && role !== "employee")) return null
  return `${role}:${id}`.slice(0, 80)
}

export async function createMobileSession(userKey: string): Promise<string> {
  const token = randomBytes(32).toString("base64url")
  await pool.query("INSERT INTO lms_mobile_sessions (user_key, token_hash) VALUES (?, ?)", [userKey, hash(token)])
  return token
}

/** Kalit shu foydalanuvchiniki, bekor qilinmagan va muddati o'tmagan bo'lsa — true */
export async function useMobileSession(token: unknown, userKey: string): Promise<boolean> {
  if (typeof token !== "string" || token.length < 20 || token.length > 200) return false
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id FROM lms_mobile_sessions
      WHERE token_hash = ? AND user_key = ? AND revoked_at IS NULL
        AND created_at > (NOW() - INTERVAL ${SESSION_TTL_DAYS} DAY)
      LIMIT 1`,
    [hash(token), userKey]
  )
  const id = rows[0]?.id as number | undefined
  if (!id) return false
  await pool.query("UPDATE lms_mobile_sessions SET last_used_at = NOW() WHERE id = ?", [id])
  return true
}

export async function revokeMobileSession(token: unknown): Promise<void> {
  if (typeof token !== "string" || !token) return
  await pool.query("UPDATE lms_mobile_sessions SET revoked_at = NOW() WHERE token_hash = ? AND revoked_at IS NULL", [hash(token)])
}
