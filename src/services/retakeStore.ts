import type mysql from "mysql2/promise"
import { pool, fromMysqlDate, toMysqlDate } from "./db"
import { listSubmissions } from "./teachingStore"
import { isExamPassed } from "./examStore"
import { notifySafe } from "./notificationStore"

export type RetakeGrantStatus = "active" | "used" | "revoked"

export interface RetakeGrantRecord {
  id: number
  contentId: number
  studentUserId: number
  status: RetakeGrantStatus
  grantedBy: string | null
  reason: string | null
  grantedAt: string
  usedAt: string | null
  revokedAt: string | null
  /** 1 — oddiy qayta ochish, 2 — 2-qayta topshirish (oraliq / mustaqil ish) */
  round: number
  /** Shu paytdan keyin ruxsat amal qilmaydi; null — muddatsiz */
  expiresAt: string | null
}

function mapRow(row: mysql.RowDataPacket): RetakeGrantRecord {
  return {
    id: Number(row.id),
    contentId: Number(row.content_id),
    studentUserId: Number(row.student_user_id),
    status: row.status as RetakeGrantStatus,
    grantedBy: row.granted_by ?? null,
    reason: row.reason ?? null,
    grantedAt: fromMysqlDate(row.granted_at),
    usedAt: row.used_at ? fromMysqlDate(row.used_at) : null,
    revokedAt: row.revoked_at ? fromMysqlDate(row.revoked_at) : null,
    round: Number(row.retake_round ?? 1) || 1,
    expiresAt: row.expires_at ? fromMysqlDate(row.expires_at) : null,
  }
}

/** Faol ruxsat sharti: holati 'active' va muddati (bo'lsa) o'tmagan.
    Vaqt Node'dan parametr bo'lib boradi — MySQL NOW() vaqt mintaqasiga
    bog'lanib qolmaslik uchun (sanalar toMysqlDate bilan yoziladi). */
export function activeGrantSql(alias: string, graceMs = 0): { sql: string; params: string[] } {
  return {
    sql: `${alias}.status = 'active' AND (${alias}.expires_at IS NULL OR ${alias}.expires_at > ?)`,
    params: [toMysqlDate(new Date(Date.now() - graceMs))],
  }
}

/** graceMs — muddat shuncha oldin tugagan ruxsat ham hisoblanadi: talaba
    testni muddat tugashidan oldin boshlab, keyin topshirsa ishi yo'qolmasin */
export async function getActiveRetakeGrant(contentId: number, studentUserId: number, graceMs = 0): Promise<RetakeGrantRecord | null> {
  const active = activeGrantSql("g", graceMs)
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT * FROM lms_exam_retake_grants g WHERE g.content_id = ? AND g.student_user_id = ? AND ${active.sql}
     ORDER BY g.id DESC LIMIT 1`,
    [contentId, studentUserId, ...active.params]
  )
  return rows.length ? mapRow(rows[0]) : null
}

/** Berilgan imtihonlardagi faol ruxsatlar — `${contentId}:${studentUserId}` to'plami */
export async function getActiveGrantKeys(contentIds: number[], studentUserId?: number): Promise<Set<string>> {
  if (!contentIds.length) return new Set()
  const active = activeGrantSql("g")
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT g.content_id, g.student_user_id FROM lms_exam_retake_grants g
     WHERE ${active.sql} AND g.content_id IN (?)${studentUserId != null ? " AND g.student_user_id = ?" : ""}`,
    studentUserId != null ? [...active.params, contentIds, studentUserId] : [...active.params, contentIds]
  )
  return new Set(rows.map((r) => `${Number(r.content_id)}:${Number(r.student_user_id)}`))
}

/** Nazoratdagi faol ruxsatlar: talaba id → qachongacha (null — muddatsiz) */
export async function getActiveGrantExpiries(contentId: number): Promise<Map<number, string | null>> {
  const active = activeGrantSql("g")
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT g.student_user_id, g.expires_at FROM lms_exam_retake_grants g WHERE ${active.sql} AND g.content_id = ? ORDER BY g.id ASC`,
    [...active.params, contentId]
  )
  return new Map(rows.map((r) => [Number(r.student_user_id), r.expires_at ? fromMysqlDate(r.expires_at) : null]))
}

/** Talabaning faol ruxsatlari: nazorat id → bosqich va tugash vaqti
    (talaba kartasida "2-qayta topshirish · … gacha" ko'rsatish uchun) */
export async function getMyActiveGrants(contentIds: number[], studentUserId: number): Promise<Map<number, { round: number; expiresAt: string | null }>> {
  if (!contentIds.length) return new Map()
  const active = activeGrantSql("g")
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT g.content_id, g.retake_round, g.expires_at FROM lms_exam_retake_grants g
     WHERE ${active.sql} AND g.content_id IN (?) AND g.student_user_id = ?
     ORDER BY g.id ASC`,
    [...active.params, contentIds, studentUserId]
  )
  return new Map(rows.map((r) => [Number(r.content_id), {
    round: Number(r.retake_round ?? 1) || 1,
    expiresAt: r.expires_at ? fromMysqlDate(r.expires_at) : null,
  }]))
}

/** 2-qayta topshirish ruxsati berilgan talabalar (ishlatgan yoki hali faol,
    muddati o'tib ketgan bo'lsa ham) — bu imkoniyat har talabaga bir marta.
    Admin bekor qilgan (revoked) ruxsat hisoblanmaydi. */
export async function secondRetakeUsedIds(contentId: number): Promise<Set<number>> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT DISTINCT student_user_id FROM lms_exam_retake_grants
     WHERE content_id = ? AND retake_round = 2 AND status IN ('active','used')`,
    [contentId]
  )
  return new Set(rows.map((r) => Number(r.student_user_id)))
}

export interface GrantOptions {
  /** 2 — 2-qayta topshirish */
  round?: number
  /** Ruxsat shu paytgacha amal qiladi (2-qayta topshirishda va admin o'zi ochganda majburiy) */
  expiresAt?: Date | null
}

/** Idempotent: agar shu talaba uchun faol ruxsat allaqachon bo'lsa, mavjudini qaytaradi. */
export async function grantRetake(contentId: number, studentUserId: number, grantedBy: string | null, reason?: string | null, opts: GrantOptions = {}): Promise<RetakeGrantRecord> {
  const existing = await getActiveRetakeGrant(contentId, studentUserId)
  if (existing) return existing
  await pool.query(
    "INSERT INTO lms_exam_retake_grants (content_id, student_user_id, granted_by, reason, retake_round, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    [contentId, studentUserId, grantedBy, reason?.trim().slice(0, 500) || null, opts.round === 2 ? 2 : 1, opts.expiresAt ? toMysqlDate(opts.expiresAt) : null]
  )
  const created = await getActiveRetakeGrant(contentId, studentUserId)
  if (!created) throw new Error("Retake grant saqlanmadi")
  return created
}

export async function consumeRetakeGrant(contentId: number, studentUserId: number): Promise<void> {
  await pool.query(
    "UPDATE lms_exam_retake_grants SET status='used', used_at=CURRENT_TIMESTAMP WHERE content_id=? AND student_user_id=? AND status='active'",
    [contentId, studentUserId]
  )
}

export async function revokeRetakeGrant(contentId: number, studentUserId: number): Promise<void> {
  await pool.query(
    "UPDATE lms_exam_retake_grants SET status='revoked', revoked_at=CURRENT_TIMESTAMP WHERE content_id=? AND student_user_id=? AND status='active'",
    [contentId, studentUserId]
  )
}

/** 15.12.2026 18:00 — server vaqti bo'yicha (bildirishnoma matni uchun) */
function shortDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Tanlangan talabalarga bir martalik qo'shimcha urinish beradi — admin
    paneli ham, o'qituvchi ham shu yo'ldan foydalanadi. Testdan allaqachon
    o'tgan talaba o'tkazib yuboriladi (bahosi pasayib ketmasligi uchun).
    Yangi ruxsat olgan talabaga bildirishnoma boradi. Nechta talabaga
    ruxsat berilganini qaytaradi. */
export async function grantRetakesForContent(
  content: { id: number; title: string; maxScore: number | null },
  studentUserIds: number[],
  grantedBy: string | null,
  reason?: string | null,
  opts: GrantOptions = {}
): Promise<number> {
  const submissions = await listSubmissions(content.id)
  const byStudent = new Map(submissions.map((s) => [s.studentUserId, s]))
  const second = opts.round === 2
  const usedSecond = second ? await secondRetakeUsedIds(content.id) : new Set<number>()
  let granted = 0
  for (const studentId of new Set(studentUserIds)) {
    const sub = byStudent.get(studentId)
    if (sub && isExamPassed(sub.grade, content.maxScore)) continue
    if (usedSecond.has(studentId)) continue
    const already = await getActiveRetakeGrant(content.id, studentId)
    await grantRetake(content.id, studentId, grantedBy, reason, opts)
    granted++
    if (!already) {
      const until = opts.expiresAt ? shortDate(opts.expiresAt) : null
      notifySafe({
        role: "student",
        userId: studentId,
        type: "teacher",
        title: until ? (second ? "2-qayta topshirish ruxsati berildi" : "Qayta topshirish ochildi") : "Qayta urinish ruxsati berildi",
        body: until ? `${content.title}: ${until} gacha topshiring` : `${content.title}: sizga yana bir urinish berildi`,
        i18nKey: until ? (second ? "retakeGranted2" : "retakeGrantedUntil") : "retakeGranted",
        i18nParams: until ? { title: content.title, date: until } : { title: content.title },
      })
    }
  }
  return granted
}
