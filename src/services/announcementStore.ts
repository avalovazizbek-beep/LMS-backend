import fs from "fs"
import path from "path"
import type { ResultSetHeader, RowDataPacket } from "mysql2"
import { pool } from "./db"
import { privateStorageRoot, sanitizeFilename, removeStoredFile } from "./teachingStore"
import { isPushEnabled, pushToOwner } from "./pushService"
import { SINOV_ID_BASE } from "./sinovIds"

export type AnnouncementAudience = "student" | "employee" | "all"
export type AnnouncementMediaKind = "image" | "video" | "file"

export interface AnnouncementFile {
  fileName: string
  originalName: string
  mimeType: string
  size: number
  relativePath: string
  mediaKind: AnnouncementMediaKind
}

export interface AnnouncementRecord {
  id: number
  title: string | null
  message: string | null
  audience: AnnouncementAudience
  /** Xodim javob yozmaguncha e'lon yopilmaydi (faqat audience = employee) */
  requireReply: boolean
  /** Admin ro'yxati uchun — yozilgan javoblar soni */
  replyCount?: number
  isActive: boolean
  /** Rejalashtirish: shu vaqtdan ochiladi / shu vaqtda yopiladi (null — cheklovsiz) */
  startsAt: string | null
  endsAt: string | null
  /** Muhim — ro'yxatda va oynada birinchi turadi, qizil belgi bilan */
  isImportant: boolean
  /** Qoralama — hali chop etilmagan (yoqilganda oddiy e'longa aylanadi) */
  isDraft: boolean
  linkUrl: string | null
  /** Ochilganda qo'ng'iroqcha va telefonga bildirishnoma yuborilsin */
  notify: boolean
  notifiedAt: string | null
  /** Admin ro'yxati uchun — e'lonni ko'rgan foydalanuvchilar soni */
  viewCount?: number
  file: AnnouncementFile | null
  createdByUserId: number
  createdByName: string | null
  createdAt: string
  updatedAt: string
}

const ANNOUNCEMENT_ROOT = path.join(privateStorageRoot(), "announcements")

function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true })
}

export function announcementUploadsDir() {
  ensureDir(ANNOUNCEMENT_ROOT)
  return ANNOUNCEMENT_ROOT
}

export function sanitizeAnnouncementFilename(filename: string) {
  return sanitizeFilename(filename)
}

export function mediaKindFromMime(mime: string): AnnouncementMediaKind {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("video/")) return "video"
  return "file"
}

function isoOrNull(value: unknown): string | null {
  if (!value) return null
  const d = new Date(value as string | Date)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** E'lon hozir foydalanuvchiga ochiqmi: yoqilgan va rejadagi oraliq ichida */
export function isAnnouncementLive(a: Pick<AnnouncementRecord, "isActive" | "startsAt" | "endsAt">, now = Date.now()): boolean {
  if (!a.isActive) return false
  if (a.startsAt && new Date(a.startsAt).getTime() > now) return false
  return !(a.endsAt && new Date(a.endsAt).getTime() <= now)
}

/* NOW() emas, Node soati uzatiladi: starts_at/ends_at ham shu ulanish orqali
   yozilgan — MySQL va Node vaqt mintaqasi farq qilsa ham taqqoslash to'g'ri. */
const LIVE_SQL = "a.is_active = 1 AND (a.starts_at IS NULL OR a.starts_at <= ?) AND (a.ends_at IS NULL OR a.ends_at > ?)"

function mapRow(row: RowDataPacket): AnnouncementRecord {
  const file: AnnouncementFile | null = row.relative_path
    ? {
        fileName: row.file_name,
        originalName: row.original_name,
        mimeType: row.mime_type,
        size: Number(row.file_size ?? 0),
        relativePath: row.relative_path,
        mediaKind: row.media_kind,
      }
    : null

  return {
    id: row.id,
    title: row.title,
    message: row.message,
    audience: row.audience,
    requireReply: !!row.require_reply,
    ...(row.reply_count !== undefined ? { replyCount: Number(row.reply_count ?? 0) } : {}),
    isActive: !!row.is_active,
    startsAt: isoOrNull(row.starts_at),
    endsAt: isoOrNull(row.ends_at),
    isImportant: !!row.is_important,
    isDraft: !!row.is_draft,
    linkUrl: row.link_url || null,
    notify: !!row.notify,
    notifiedAt: isoOrNull(row.notified_at),
    ...(row.view_count !== undefined ? { viewCount: Number(row.view_count ?? 0) } : {}),
    file,
    createdByUserId: row.created_by_user_id,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function listAllForAdmin(): Promise<AnnouncementRecord[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT a.*, (SELECT COUNT(*) FROM lms_announcement_replies r WHERE r.announcement_id = a.id) AS reply_count,
       (SELECT COUNT(*) FROM lms_announcement_views v WHERE v.announcement_id = a.id) AS view_count
     FROM lms_announcements a ORDER BY a.created_at DESC`
  )
  return rows.map(mapRow)
}

export async function getAnnouncement(id: number): Promise<AnnouncementRecord | null> {
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT * FROM lms_announcements WHERE id = ?",
    [id]
  )
  return rows[0] ? mapRow(rows[0]) : null
}

/** Yaratish va tahrirlashda umumiy qo'shimcha sozlamalar */
export interface AnnouncementOptions {
  startsAt?: Date | null
  endsAt?: Date | null
  isImportant?: boolean
  isDraft?: boolean
  linkUrl?: string | null
  notify?: boolean
}

interface CreateInput extends AnnouncementOptions {
  title?: string
  message?: string
  audience: AnnouncementAudience
  requireReply?: boolean
  createdByUserId: number
  createdByName?: string
  file?: AnnouncementFile
}

export async function createAnnouncement(input: CreateInput): Promise<AnnouncementRecord> {
  const file = input.file
  const row: Record<string, unknown> = {
    title: input.title || null,
    message: input.message || null,
    link_url: input.linkUrl || null,
    audience: input.audience,
    require_reply: input.requireReply ? 1 : 0,
    // Qoralama o'chiq holda saqlanadi — yoqilganda chop etiladi
    is_active: input.isDraft ? 0 : 1,
    is_draft: input.isDraft ? 1 : 0,
    starts_at: input.startsAt ?? null,
    ends_at: input.endsAt ?? null,
    is_important: input.isImportant ? 1 : 0,
    notify: input.notify ? 1 : 0,
    file_name: file?.fileName ?? null,
    original_name: file?.originalName ?? null,
    mime_type: file?.mimeType ?? null,
    file_size: file?.size ?? null,
    relative_path: file?.relativePath ?? null,
    media_kind: file?.mediaKind ?? null,
    created_by_user_id: input.createdByUserId,
    created_by_name: input.createdByName || null,
  }
  const columns = Object.keys(row)
  const [result] = await pool.query<ResultSetHeader>(
    `INSERT INTO lms_announcements (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    Object.values(row)
  )
  const record = await getAnnouncement(result.insertId)
  if (!record) throw new Error("E'lon yaratilmadi")
  return record
}

export async function updateAnnouncement(
  id: number,
  patch: AnnouncementOptions & {
    title?: string | null
    message?: string | null
    audience?: AnnouncementAudience
    requireReply?: boolean
    /** true — bildirishnoma yana bir marta yuboriladi */
    renotify?: boolean
  }
): Promise<AnnouncementRecord | null> {
  const sets: string[] = []
  const params: unknown[] = []
  if (patch.title !== undefined) { sets.push("title = ?"); params.push(patch.title) }
  if (patch.message !== undefined) { sets.push("message = ?"); params.push(patch.message) }
  if (patch.audience !== undefined) { sets.push("audience = ?"); params.push(patch.audience) }
  if (patch.requireReply !== undefined) { sets.push("require_reply = ?"); params.push(patch.requireReply ? 1 : 0) }
  if (patch.startsAt !== undefined) { sets.push("starts_at = ?"); params.push(patch.startsAt) }
  if (patch.endsAt !== undefined) { sets.push("ends_at = ?"); params.push(patch.endsAt) }
  if (patch.isImportant !== undefined) { sets.push("is_important = ?"); params.push(patch.isImportant ? 1 : 0) }
  if (patch.linkUrl !== undefined) { sets.push("link_url = ?"); params.push(patch.linkUrl) }
  if (patch.notify !== undefined) { sets.push("notify = ?"); params.push(patch.notify ? 1 : 0) }
  // Qoralamani chop etish / e'lonni qoralamaga qaytarish
  if (patch.isDraft !== undefined) {
    sets.push("is_draft = ?", "is_active = ?")
    params.push(patch.isDraft ? 1 : 0, patch.isDraft ? 0 : 1)
  }
  if (patch.renotify) sets.push("notified_at = NULL")
  if (!sets.length) return getAnnouncement(id)

  params.push(id)
  await pool.query(`UPDATE lms_announcements SET ${sets.join(", ")} WHERE id = ?`, params)
  return getAnnouncement(id)
}

/** Biriktirilgan faylni almashtiradi (file = null — olib tashlaydi); eski fayl diskdan o'chadi. */
export async function replaceAnnouncementFile(id: number, file: AnnouncementFile | null): Promise<AnnouncementRecord | null> {
  const current = await getAnnouncement(id)
  if (!current) return null
  await pool.query(
    `UPDATE lms_announcements
     SET file_name = ?, original_name = ?, mime_type = ?, file_size = ?, relative_path = ?, media_kind = ?
     WHERE id = ?`,
    [file?.fileName ?? null, file?.originalName ?? null, file?.mimeType ?? null, file?.size ?? null, file?.relativePath ?? null, file?.mediaKind ?? null, id]
  )
  if (current.file && current.file.relativePath !== file?.relativePath) removeStoredFile(current.file.relativePath)
  return getAnnouncement(id)
}

/** Avval yopib qo'yganlarga ham e'lon yana ko'rinadi */
export async function clearDismissals(id: number): Promise<void> {
  await pool.query("DELETE FROM lms_announcement_dismissals WHERE announcement_id = ?", [id])
}

export async function toggleActive(id: number): Promise<AnnouncementRecord | null> {
  const current = await getAnnouncement(id)
  if (!current) return null
  const next = !current.isActive
  await pool.query("UPDATE lms_announcements SET is_active = ?, is_draft = IF(?, 0, is_draft) WHERE id = ?", [next, next, id])

  // Qayta yoqilganda (o'chirilgan holatdan faollashtirilganda) — avval "X"
  // bosib yopib qo'ygan foydalanuvchilarga ham yana ko'rinishi uchun ularning
  // yopish yozuvlarini tozalaymiz. Shu bilan admin e'lonni qayta yaratmasdan,
  // faqat o'chirib-yoqib, hammaga yana yuborishi mumkin.
  if (next) await clearDismissals(id)

  return getAnnouncement(id)
}

export async function deleteAnnouncement(id: number): Promise<boolean> {
  const current = await getAnnouncement(id)
  if (!current) return false
  await pool.query("DELETE FROM lms_announcements WHERE id = ?", [id])
  await pool.query("DELETE FROM lms_notifications WHERE dedupe_key = ?", [notificationKey(id)])
  if (current.file) removeStoredFile(current.file.relativePath)
  return true
}

/**
 * Foydalanuvchi hali yopmagan faol e'lonlar. Yopish yozuvi ROL bilan
 * tekshiriladi (talaba 123 va xodim 123 — turli odamlar); eski yozuvlarda
 * user_role = '' bo'lgani uchun ular ikkala rolga ham tegishli hisoblanadi.
 */
export async function listActiveForUser(role: AnnouncementAudience, userId: number): Promise<(AnnouncementRecord & { replied: boolean })[]> {
  const now = new Date()
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT a.*, (r.id IS NOT NULL) AS replied FROM lms_announcements a
     LEFT JOIN lms_announcement_dismissals d
       ON d.announcement_id = a.id AND d.user_id = ? AND (d.user_role = ? OR d.user_role = '')
     LEFT JOIN lms_announcement_replies r
       ON r.announcement_id = a.id AND r.user_role = ? AND r.user_id = ?
     WHERE ${LIVE_SQL} AND (a.audience = 'all' OR a.audience = ?) AND d.id IS NULL
     ORDER BY a.is_important DESC, COALESCE(a.starts_at, a.created_at) DESC`,
    [userId, role, role, userId, now, now, role]
  )
  return rows.map((row) => ({ ...mapRow(row), replied: !!row.replied }))
}

// Yo'riqnoma sahifasi uchun: joriy foydalanuvchi auditoriyasiga mos barcha
// FAOL e'lonlar — foydalanuvchi popup'ni "X" bosib yopgan (dismiss qilgan)
// bo'lishidan qat'iy nazar. listActiveForUser'dan farqi shu — u yerda
// yopilgan e'lon boshqa qaytmaydi (bir martalik popup), bu yerda esa
// Yo'riqnoma doimiy ko'rinib turishi kerak bo'lgani uchun dismiss'ga
// qaramaydi.
export async function listActiveForAudience(role: AnnouncementAudience): Promise<AnnouncementRecord[]> {
  const now = new Date()
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT a.* FROM lms_announcements a
     WHERE ${LIVE_SQL} AND (a.audience = 'all' OR a.audience = ?)
     ORDER BY a.is_important DESC, COALESCE(a.starts_at, a.created_at) DESC`,
    [now, now, role]
  )
  return rows.map(mapRow)
}

/**
 * E'lonlarni yopish. "Javob talab qilinsin" e'loni foydalanuvchi javob
 * yozmaguncha yopilmaydi — bu server tomonda ham tekshiriladi (faqat
 * tugmani yashirish yetarli emas).
 */
export async function dismissForUser(role: string, userId: number, announcementIds: number[]): Promise<void> {
  for (const id of announcementIds) {
    await pool.query(
      `INSERT IGNORE INTO lms_announcement_dismissals (announcement_id, user_role, user_id)
       SELECT a.id, ?, ? FROM lms_announcements a
       LEFT JOIN lms_announcement_replies r ON r.announcement_id = a.id AND r.user_role = ? AND r.user_id = ?
       WHERE a.id = ? AND (a.require_reply = 0 OR r.id IS NOT NULL)`,
      [role, userId, role, userId, id]
    )
  }
}

/** "Ko'rildi" hisobi: foydalanuvchi e'lonni ochgan (bir kishi — bir marta) */
export async function markSeen(role: string, userId: number, announcementIds: number[]): Promise<void> {
  if (!announcementIds.length || !userId) return
  await pool.query(
    `INSERT IGNORE INTO lms_announcement_views (announcement_id, user_role, user_id)
     SELECT id, ?, ? FROM lms_announcements WHERE id IN (?) AND is_active = 1 AND (audience = 'all' OR audience = ?)`,
    [role, userId, announcementIds.slice(0, 100), role]
  )
}

/* ── Bildirishnoma: qo'ng'iroqcha (Xabarnomalar) va telefonga push ─────── */

function notificationKey(id: number): string {
  return `announcement:${id}`
}

let notifying = false

/** Ochilgan (vaqti kelgan) va hali xabari yuborilmagan e'lonlar uchun — har
 *  daqiqada (notificationScheduler) va yangi e'lon chop etilganda chaqiriladi.
 *  Oluvchilar — platformaga kirgan foydalanuvchilar. */
export async function runAnnouncementNotifications(now = new Date()): Promise<void> {
  if (notifying) return
  notifying = true
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT a.* FROM lms_announcements a WHERE a.notify = 1 AND a.notified_at IS NULL AND a.is_draft = 0 AND ${LIVE_SQL}`,
      [now, now]
    )
    for (const row of rows) {
      const a = mapRow(row)
      const [claim] = await pool.query<ResultSetHeader>(
        "UPDATE lms_announcements SET notified_at = ? WHERE id = ? AND notified_at IS NULL", [now, a.id]
      )
      if (!claim.affectedRows) continue
      const roles = a.audience === "all" ? ["student", "employee"] : [a.audience]
      const text = plainText(a.title || a.message || a.file?.originalName || "").slice(0, 180)
      await pool.query(
        `INSERT INTO lms_notifications (user_role, user_id, type, title, body, link, i18n_key, i18n_params, dedupe_key)
         SELECT DISTINCT s.role, s.user_id, 'system', ?, ?, '/yoriqnoma', 'announcementNew', ?, ?
         FROM lms_platform_sessions s WHERE s.role IN (?) AND s.user_id > 0 AND s.user_id < ?
         ON DUPLICATE KEY UPDATE title = VALUES(title), body = VALUES(body), i18n_params = VALUES(i18n_params),
           is_read = 0, created_at = CURRENT_TIMESTAMP`,
        ["Yangi e'lon", text, JSON.stringify({ title: text }), notificationKey(a.id), roles, SINOV_ID_BASE]
      )
      if (isPushEnabled()) void pushAnnouncement(a.id, roles, text)
    }
  } finally {
    notifying = false
  }
}

/** Ilova o'rnatilgan telefonlar — 10 tadan parallel (FCM'ni bosib yubormaslik uchun) */
async function pushAnnouncement(id: number, roles: string[], body: string): Promise<void> {
  try {
    const [owners] = await pool.query<RowDataPacket[]>(
      "SELECT DISTINCT user_role, user_id FROM lms_push_tokens WHERE user_role IN (?)", [roles]
    )
    for (let i = 0; i < owners.length; i += 10) {
      await Promise.all(owners.slice(i, i + 10).map((o) =>
        pushToOwner({ role: String(o.user_role), userId: Number(o.user_id) }, { title: "Yangi e'lon", body, link: "/yoriqnoma", tag: notificationKey(id) })
      ))
    }
  } catch (err) {
    console.warn("[announcement] push yuborilmadi:", (err as Error)?.message ?? err)
  }
}

/** Matndagi qalin/qiya belgilarini (**, *, `) bildirishnoma uchun olib tashlaydi */
export function plainText(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*(?!\*)/g, "$1")
    .replace(/(?<![\p{L}\p{N}*])\*(\S(?:[^*\n]*?\S)?)\*/gu, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

export interface AnnouncementReply {
  id: number
  userRole: string
  userId: number
  fullName: string | null
  body: string
  createdAt: string
}

/** Javobni saqlaydi (qayta yozsa — yangilanadi) va e'lonni shu foydalanuvchi uchun yopadi. */
export async function saveReply(
  announcementId: number,
  role: string,
  userId: number,
  fullName: string | null,
  body: string
): Promise<void> {
  await pool.query(
    `INSERT INTO lms_announcement_replies (announcement_id, user_role, user_id, full_name, body)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE body = VALUES(body), full_name = VALUES(full_name), created_at = CURRENT_TIMESTAMP`,
    [announcementId, role, userId, fullName, body]
  )
  await markSeen(role, userId, [announcementId])
  await pool.query(
    "INSERT IGNORE INTO lms_announcement_dismissals (announcement_id, user_role, user_id) VALUES (?, ?, ?)",
    [announcementId, role, userId]
  )
}

export async function listReplies(announcementId: number): Promise<AnnouncementReply[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, user_role, user_id, full_name, body, created_at
     FROM lms_announcement_replies WHERE announcement_id = ?
     ORDER BY created_at DESC`,
    [announcementId]
  )
  return rows.map((r) => ({
    id: Number(r.id),
    userRole: String(r.user_role),
    userId: Number(r.user_id),
    fullName: r.full_name ? String(r.full_name) : null,
    body: String(r.body),
    createdAt: new Date(r.created_at).toISOString(),
  }))
}
