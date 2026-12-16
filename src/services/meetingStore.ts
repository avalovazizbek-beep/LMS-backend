import { MEETING_JWT_SECRET } from "../config/secrets"
import fs from "fs"
import path from "path"
import jwt from "jsonwebtoken"
import type mysql from "mysql2/promise"
import { fromMysqlDate, pool, toMysqlDate } from "./db"
import { sanitizeFilename } from "./teachingStore"
import { normalizeTrainingType } from "./trainingType"

export type MeetingRole = "admin" | "teacher" | "student"
export type MeetingStatus = "scheduled" | "live" | "ended" | "cancelled"

export interface MeetingSettings {
  allowCamera: boolean
  allowMicrophone: boolean
  allowScreenShare: boolean
  allowChat: boolean
}

export interface MeetingPermissions extends MeetingSettings {
  canManageMeeting: boolean
}

export interface MeetingUser {
  id: number
  fullName: string
  role: MeetingRole
  groupId: number | null
  teacherGroupIds: number[]
}

export interface MeetingRecord {
  id: number
  title: string
  description: string | null
  subjectName: string | null
  createdByUserId: number
  startTime: string
  endTime: string
  status: MeetingStatus
  groupIds: number[]
  groupNames: string[]
  settings: MeetingSettings
  /** Dars tashqi havola (Zoom/Meet) orqali o'tadi — talabalar shu havoladan kiradi */
  externalUrl: string | null
  /** Havolani yaratgan mavzu qatori (lms_teacher_content.id) */
  contentId: number | null
}

export interface MeetingResponse extends MeetingRecord {
  permissions: MeetingPermissions
  canJoinNow: boolean
}

export interface AttendanceSession {
  sessionId: number
  joinedAt: string | null
  leftAt: string | null
  totalSeconds: number
  totalMinutes: number
  totalDurationLabel: string
  status: "live" | "left"
}

export interface AttendanceSummary {
  attendanceId: number
  meetingId: number
  userId: number
  groupId: number | null
  fullName: string
  firstJoinedAt: string | null
  lastLeftAt: string | null
  totalSeconds: number
  totalMinutes: number
  totalDurationLabel: string
  sessionCount: number
  currentlyInMeeting: boolean
  isPresent: boolean
  syncedToMainBackend: boolean
  sessions: AttendanceSession[]
}

export interface AuthLikeUser {
  id?: string | number
  userId?: string | number
  username?: string
  fullName?: string
  role?: string
  groupId?: string | number | null
  teacherGroupIds?: Array<string | number>
}

export interface CreateMeetingInput {
  title: string
  description?: string | null
  subjectName?: string | null
  startTime: string
  endTime: string
  groupIds: Array<number | string>
  settings?: Partial<MeetingSettings>
  externalUrl?: string | null
  contentId?: number | null
}

const JWT_SECRET = MEETING_JWT_SECRET

/** Davomat vaqti (DAQIQA): talaba meetingga birinchi kirganidan keyin shuncha
 *  vaqt ichida Face ID orqali davomat olinadi, so'ng ("Avtomatik" rejimda)
 *  kamera va mikrofoni o'chiriladi. Admin panelidan (Sozlamalar) o'zgartiriladi,
 *  lms_settings jadvalida "meeting_attendance_minutes" kaliti bilan saqlanadi. */
const DEFAULT_ATTENDANCE_MINUTES = 2
/** "Keldi" bo'lishi uchun davomat vaqtining kamida shuncha qismida yuz ko'rinishi kerak */
const ATTENDANCE_FACE_SHARE = 0.5
const MIN_ATTENDANCE_FACE_SECONDS = 30
/** Bitta face-ping so'rovida qo'shiladigan maksimal soniya (suiiste'mol/soxta so'rovlardan himoya) */
const MAX_FACE_PING_SECONDS = 60

export async function getAttendanceThresholdSeconds(): Promise<number> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT value FROM lms_settings WHERE key_name = 'meeting_attendance_minutes' LIMIT 1"
  )
  const minutes = Number(rows[0]?.value)
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_ATTENDANCE_MINUTES) * 60
}

/** Admin panelidan tanlangan davomat rejimi: "auto" (standart — Face ID
 *  orqali kamerada ko'ringan vaqt nisbatiga qarab) yoki "manual" (o'qituvchi
 *  meeting ichida o'zi "Davomat" tugmasi orqali bor/yo'q belgilaydi). */
export async function getAttendanceMode(): Promise<"auto" | "manual"> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT value FROM lms_settings WHERE key_name = 'attendance_mode' LIMIT 1"
  )
  return rows[0]?.value === "manual" ? "manual" : "auto"
}

const defaultSettings: MeetingSettings = {
  allowCamera: true,
  allowMicrophone: true,
  allowScreenShare: false,
  allowChat: true,
}


/* ── Helpers ───────────────────────────────────────────────────────── */
export function parseNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

export function stableNumericId(value: unknown, fallback: number) {
  const direct = parseNumber(value)
  if (direct !== null) return direct
  const text = String(value ?? "")
  if (!text) return fallback
  let hash = 0
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0
  return hash || fallback
}

function normalizeRole(role?: string): MeetingRole {
  if (role === "teacher" || role === "employee") return "teacher"
  if (role === "student") return "student"
  return "admin"
}

function normalizeSettings(value: unknown): MeetingSettings {
  let parsed: Partial<MeetingSettings> = {}
  if (typeof value === "string" && value.trim()) {
    try { parsed = JSON.parse(value) } catch { parsed = {} }
  } else if (value && typeof value === "object") {
    parsed = value as Partial<MeetingSettings>
  }
  return { ...defaultSettings, ...parsed }
}

function secondsBetween(startIso: string | null, endIso: string | null) {
  if (!startIso) return 0
  const start = new Date(startIso).getTime()
  const end   = endIso ? new Date(endIso).getTime() : Date.now()
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0
  return Math.floor((end - start) / 1000)
}

function durationLabel(totalSeconds: number) {
  const hours   = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return [hours, minutes, seconds].map((n) => String(n).padStart(2, "0")).join(":")
}

/* ── DB helpers ────────────────────────────────────────────────────── */
async function teacherGroupIds(userId: number): Promise<number[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT group_id FROM lms_teacher_groups WHERE user_id = ? ORDER BY group_id", [userId]
  )
  return rows.map(r => Number(r.group_id))
}

async function meetingGroupIds(meetingId: number): Promise<number[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT group_id FROM lms_meeting_groups WHERE meeting_id = ? ORDER BY group_id", [meetingId]
  )
  return rows.map(r => Number(r.group_id))
}

async function meetingGroupNames(meetingId: number): Promise<string[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT mg.group_id, g.name FROM lms_meeting_groups mg
     LEFT JOIN lms_groups g ON g.id = mg.group_id
     WHERE mg.meeting_id = ? ORDER BY COALESCE(g.name, mg.group_id)`,
    [meetingId]
  )
  return rows.map(r => r.name ? String(r.name) : `Guruh ${r.group_id}`)
}

async function mapMeeting(row: mysql.RowDataPacket): Promise<MeetingRecord> {
  const id = Number(row.id)
  const [gids, gnames] = await Promise.all([meetingGroupIds(id), meetingGroupNames(id)])
  return buildMeeting(row, gids, gnames)
}

function buildMeeting(row: mysql.RowDataPacket, gids: number[], gnames: string[]): MeetingRecord {
  const id = Number(row.id)
  return {
    id,
    title:           String(row.title),
    description:     row.description ?? null,
    subjectName:     row.subject_name ?? null,
    createdByUserId: Number(row.created_by_user_id),
    startTime:       fromMysqlDate(row.start_time),
    endTime:         fromMysqlDate(row.end_time),
    status:          row.status as MeetingStatus,
    groupIds:        gids,
    groupNames:      gnames,
    settings:        normalizeSettings(row.settings_json),
    externalUrl:     row.external_url ? String(row.external_url) : null,
    contentId:       row.content_id == null ? null : Number(row.content_id),
  }
}

function mapUser(row: mysql.RowDataPacket, groups: number[]): MeetingUser {
  return {
    id:             Number(row.id),
    fullName:       String(row.full_name),
    role:           normalizeRole(row.role),
    groupId:        row.group_id == null ? null : Number(row.group_id),
    teacherGroupIds: groups,
  }
}

/* ── Users ─────────────────────────────────────────────────────────── */
export async function resolveMeetingUser(authUser?: AuthLikeUser): Promise<MeetingUser> {
  const role    = normalizeRole(authUser?.role)
  const directId = authUser?.userId ?? authUser?.id
  const id      = stableNumericId(directId, role === "student" ? 9101 : 9001)

  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT * FROM lms_meeting_users WHERE id = ? LIMIT 1", [id]
  )
  if (rows.length) {
    if (rows[0].role === "teacher") {
      const freshGroups = authUser?.teacherGroupIds
        ?.map(item => parseNumber(item))
        .filter((item): item is number => item !== null) ?? []
      for (const gid of freshGroups) {
        await pool.query(
          "INSERT IGNORE INTO lms_teacher_groups (user_id, group_id) VALUES (?, ?)", [id, gid]
        )
      }
      return mapUser(rows[0], await teacherGroupIds(id))
    }
    // Guruh birinchi kirishda saqlanadi — talaba boshqa guruhga o'tsa (yoki
    // eski noto'g'ri ID bilan yozilgan bo'lsa) tokendagi joriy guruh ustun
    const freshGroupId = parseNumber(authUser?.groupId)
    if (freshGroupId !== null && Number(rows[0].group_id) !== freshGroupId) {
      await pool.query("UPDATE lms_meeting_users SET group_id = ? WHERE id = ?", [freshGroupId, id])
      rows[0].group_id = freshGroupId
    }
    return mapUser(rows[0], [])
  }

  // Guruhi noma'lum foydalanuvchiga taxminiy guruh berilmaydi (ilgari 501/502
  // — HEMIS'dagi begona eski guruhlar — qo'yilardi)
  const groupId = parseNumber(authUser?.groupId)
  const teacherGroups =
    authUser?.teacherGroupIds
      ?.map(item => parseNumber(item))
      .filter((item): item is number => item !== null) ?? []
  const fullName = authUser?.fullName || authUser?.username || "LMS User"

  await pool.query(
    "INSERT IGNORE INTO lms_meeting_users (id, full_name, role, group_id) VALUES (?, ?, ?, ?)",
    [id, fullName, role, groupId]
  )
  for (const gid of teacherGroups) {
    await pool.query(
      "INSERT IGNORE INTO lms_teacher_groups (user_id, group_id) VALUES (?, ?)", [id, gid]
    )
  }

  return { id, fullName, role, groupId, teacherGroupIds: teacherGroups }
}

/* ── Tokens ────────────────────────────────────────────────────────── */
export function signAccessToken(user: MeetingUser) {
  return jwt.sign(
    { id: user.id, userId: user.id, username: user.fullName, fullName: user.fullName,
      role: user.role, groupId: user.groupId, teacherGroupIds: user.teacherGroupIds },
    JWT_SECRET, { expiresIn: "7d" }
  )
}

export function signJoinToken(meeting: MeetingRecord, user: MeetingUser) {
  return jwt.sign(
    { type: "meeting-join", meetingId: meeting.id, userId: user.id,
      fullName: user.fullName, role: user.role, groupId: user.groupId },
    JWT_SECRET, { expiresIn: "5m" }
  )
}

export function verifyJoinToken(token: string) {
  return jwt.verify(token, JWT_SECRET) as {
    type: "meeting-join"; meetingId: number; userId: number
    fullName: string; role: MeetingRole; groupId: number | null
  }
}

/* ── Permissions ───────────────────────────────────────────────────── */
// MUHIM: faqat meeting'ni YARATGAN o'qituvchi (yoki admin) uni ko'ra/
// boshqara oladi — guruh mos kelishi kifoya emas. Ilgari shu guruhga
// (boshqa fandan) dars beradigan HAR QANDAY o'qituvchi ham uni "egasi"
// sifatida ko'rar edi (canManageMeeting true qaytarardi), ya'ni bir-biriga
// aloqasi yo'q o'qituvchilarning meeting'lari bir-biriga ko'rinib qolardi.
export function canManageMeeting(user: MeetingUser, meeting?: MeetingRecord) {
  if (user.role === "admin") return true
  if (user.role !== "teacher") return false
  if (!meeting) return true
  return meeting.createdByUserId === user.id
}

export function canViewMeeting(user: MeetingUser, meeting: MeetingRecord) {
  if (canManageMeeting(user, meeting)) return true
  if (user.role !== "student" || user.groupId === null) return false
  return meeting.groupIds.includes(user.groupId)
}

export function getPermissions(user: MeetingUser, meeting: MeetingRecord): MeetingPermissions {
  const canManage = canManageMeeting(user, meeting)
  return {
    allowCamera:      meeting.settings.allowCamera,
    allowMicrophone:  meeting.settings.allowMicrophone,
    allowScreenShare: meeting.settings.allowScreenShare || canManage,
    allowChat:        meeting.settings.allowChat,
    canManageMeeting: canManage,
  }
}

export function canJoinNow(meeting: MeetingRecord) {
  const start   = new Date(meeting.startTime).getTime()
  const end     = new Date(meeting.endTime).getTime()
  const current = Date.now()
  return meeting.status === "live" || (meeting.status === "scheduled" && current >= start && current <= end)
}

export function toMeetingResponse(meeting: MeetingRecord, user: MeetingUser): MeetingResponse {
  return { ...meeting, permissions: getPermissions(user, meeting), canJoinNow: canJoinNow(meeting) }
}

/* ── CRUD ──────────────────────────────────────────────────────────── */
/* Avval BARCHA meeting'lar yuklanib, har biriga 2 ta so'rov (guruh ID/nom)
   yuborilib, keyin JS'da filtrlanardi — 500 ta meeting bo'lsa bitta sahifa
   ochilishi ~1000 so'rov edi; dars boshida 2000+ talaba bir vaqtda kirsa
   baza tiqilib qolardi. Endi rol bo'yicha SQL'da filtrlanadi, guruhlar esa
   bitta so'rov bilan olinadi (natija avvalgisi bilan bir xil). */
export async function listMeetingsForUser(user: MeetingUser): Promise<MeetingRecord[]> {
  let rows: mysql.RowDataPacket[]
  if (user.role === "student") {
    if (user.groupId === null) return []
    ;[rows] = await pool.query<mysql.RowDataPacket[]>(
      `SELECT m.* FROM lms_meetings m
         JOIN lms_meeting_groups mg ON mg.meeting_id = m.id
        WHERE mg.group_id = ? AND m.status <> 'cancelled'
        ORDER BY m.start_time DESC`,
      [user.groupId]
    )
  } else if (user.role === "teacher") {
    ;[rows] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT * FROM lms_meetings WHERE status <> 'cancelled' AND created_by_user_id = ? ORDER BY start_time DESC",
      [user.id]
    )
  } else {
    ;[rows] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT * FROM lms_meetings WHERE status <> 'cancelled' ORDER BY start_time DESC"
    )
  }
  if (!rows.length) return []

  const ids = rows.map(r => Number(r.id))
  const [groupRows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT mg.meeting_id, mg.group_id, g.name FROM lms_meeting_groups mg
       LEFT JOIN lms_groups g ON g.id = mg.group_id
      WHERE mg.meeting_id IN (?)`,
    [ids]
  )
  const groupsByMeeting = new Map<number, { id: number; name: string | null }[]>()
  for (const g of groupRows) {
    const list = groupsByMeeting.get(Number(g.meeting_id)) ?? []
    list.push({ id: Number(g.group_id), name: g.name ? String(g.name) : null })
    groupsByMeeting.set(Number(g.meeting_id), list)
  }

  return rows
    .map(row => {
      const groups = groupsByMeeting.get(Number(row.id)) ?? []
      // mapMeeting bilan bir xil tartib: ID'lar raqam bo'yicha, nomlar nom (yo'q bo'lsa ID) bo'yicha
      const gids = groups.map(g => g.id).sort((a, b) => a - b)
      const gnames = [...groups]
        .sort((a, b) => (a.name ?? String(a.id)).localeCompare(b.name ?? String(b.id)))
        .map(g => g.name ?? `Guruh ${g.id}`)
      return buildMeeting(row, gids, gnames)
    })
    .filter(meeting => canViewMeeting(user, meeting))
}

export async function getMeeting(id: number): Promise<MeetingRecord | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT * FROM lms_meetings WHERE id = ? LIMIT 1", [id]
  )
  return rows.length ? mapMeeting(rows[0]) : null
}

export async function createMeeting(input: CreateMeetingInput, user: MeetingUser): Promise<MeetingRecord> {
  const groupIds = input.groupIds.map(parseNumber).filter((n): n is number => n !== null)
  const settings = { ...defaultSettings, ...(input.settings ?? {}) }
  const [result] = await pool.query<mysql.ResultSetHeader>(
    `INSERT INTO lms_meetings (title, description, subject_name, created_by_user_id, start_time, end_time, status, settings_json, external_url, content_id)
     VALUES (?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)`,
    [
      input.title.trim(),
      input.description?.trim() || null,
      input.subjectName?.trim() || null,
      user.id,
      toMysqlDate(new Date(input.startTime)),
      toMysqlDate(new Date(input.endTime)),
      JSON.stringify(settings),
      input.externalUrl?.trim() || null,
      input.contentId ?? null,
    ]
  )
  for (const gid of groupIds) {
    await pool.query("INSERT INTO lms_meeting_groups (meeting_id, group_id) VALUES (?, ?)", [result.insertId, gid])
  }
  const meeting = await getMeeting(result.insertId)
  if (!meeting) throw new Error("Meeting saqlanmadi")
  return meeting
}

export async function startMeeting(meeting: MeetingRecord): Promise<MeetingRecord> {
  if (meeting.status !== "ended" && meeting.status !== "cancelled") {
    await pool.query("UPDATE lms_meetings SET status = 'live' WHERE id = ?", [meeting.id])
    meeting.status = "live"
  }
  return meeting
}

export async function endMeeting(meeting: MeetingRecord): Promise<MeetingRecord> {
  await pool.query("UPDATE lms_meetings SET status = 'ended' WHERE id = ?", [meeting.id])
  await pool.query(
    `UPDATE lms_meeting_attendance_sessions s
     JOIN lms_meeting_attendance a ON a.id = s.attendance_id
     SET s.left_at = NOW()
     WHERE a.meeting_id = ? AND s.left_at IS NULL`,
    [meeting.id]
  )
  meeting.status = "ended"

  // Kirgan talabalarni lms_attendance ga avtomatik ko'chirish — faqat admin
  // "Avtomatik" rejimni tanlagan bo'lsa. "Qo'lda" rejimda o'qituvchi davomatni
  // meeting ichidagi "Davomat" tugmasi orqali o'zi belgilab saqlagan bo'ladi
  // (POST /api/teaching/attendance), shuni Face-ID asosidagi hisob-kitob
  // bilan qayta ustidan yozib qo'ymaslik uchun bu yerda o'tkazib yuboriladi.
  if (await getAttendanceMode() === "auto") {
    await syncMeetingAttendanceToMain(meeting)
  }

  return meeting
}

/** Meeting mavzu ichidan (Fan resurslari → mavzu → "Meeting") yaratilgan
 *  bo'lsa — o'sha mavzuning mashg'ulot turi (ma'ruza/amaliy...), aks holda ''
 *  (turi noma'lum). Davomat varag'i shu tur bo'yicha tanlanadi. */
async function meetingTrainingType(meetingId: number): Promise<string> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT COALESCE(NULLIF(mk.training_type, ''), NULLIF(c.training_type, '')) AS tt
     FROM lms_teacher_content c
     LEFT JOIN lms_teacher_content mk
       ON mk.topic_key = c.topic_key AND mk.type = 'mavzu' AND mk.kind = 'topic'
      AND mk.teacher_user_id = c.teacher_user_id AND mk.is_active = 1
     WHERE c.kind = 'meeting' AND c.meeting_link = ? AND c.is_active = 1
     ORDER BY tt IS NULL, c.id DESC
     LIMIT 1`,
    [String(meetingId)]
  )
  return normalizeTrainingType(rows[0]?.tt)
}

/** Meeting tugaganda barcha kirgan talabalarni (group_id bor) lms_attendance ga yozadi.
 *  "Keldi" faqat kamerada yuzi admin belgilagan chegara (daqiqa,
 *  meeting_attendance_minutes) yoki undan ko'proq vaqt ko'rinib turgan bo'lsa
 *  qo'yiladi — faqat join qilingani (kamerasiz/kamera oldida o'tirmasdan)
 *  yetarli emas. Meeting shu chegaradan qisqa bo'lib qolsa (masalan darsning
 *  o'zi 40 daqiqa, chegara 70 bo'lsa), hech kim "kelmadi" bo'lib qolmasligi
 *  uchun chegara meetingning haqiqiy davomiyligidan oshmaydi. */
async function syncMeetingAttendanceToMain(meeting: MeetingRecord): Promise<void> {
  if (!meeting.subjectName) return

  const lessonDate = new Date(meeting.startTime).toISOString().slice(0, 10)
  const subjectName = meeting.subjectName
  const trainingType = await meetingTrainingType(meeting.id)
  const durationSeconds = Math.max(60, Math.round((Date.now() - new Date(meeting.startTime).getTime()) / 1000))
  // Davomat vaqti (masalan 2 daqiqa) ichida yuz kamida yarim vaqt ko'rinishi
  // kerak (har 15 s tekshiriladi — bitta-ikkita o'tkazib yuborilgan kadr
  // talabani "kelmadi" qilib qo'ymasin)
  const windowSeconds = await getAttendanceThresholdSeconds()
  const requiredSeconds = Math.min(
    Math.max(MIN_ATTENDANCE_FACE_SECONDS, Math.round(windowSeconds * ATTENDANCE_FACE_SHARE)),
    durationSeconds
  )

  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT user_id, group_id, full_name, face_visible_seconds
     FROM lms_meeting_attendance
     WHERE meeting_id = ? AND group_id IS NOT NULL`,
    [meeting.id]
  )

  // O'qituvchi shu varaqni allaqachon qo'lda saqlagan (qulflangan) guruhlar
  // o'tkazib yuboriladi — qulflangan davomat faqat admin ruxsati bilan o'zgaradi.
  // Meeting turi noma'lum bo'lsa — shu kuni istalgan turdagi varaq saqlangan
  // bo'lsa ham (qaysi mashg'ulot ekanini bilmaymiz, ikki marta sanalmasin).
  const groupIds = [...new Set(rows.map((r) => Number(r.group_id)))]
  const lockedGroupIds = new Set<number>()
  if (groupIds.length) {
    const [lockedRows] = await pool.query<mysql.RowDataPacket[]>(
      `SELECT DISTINCT group_id FROM lms_attendance
       WHERE subject_name = ? AND lesson_date = ? AND marked_by_user_id <> 0 AND group_id IN (?)
       ${trainingType ? "AND training_type = ?" : ""}`,
      trainingType ? [subjectName.trim(), lessonDate, groupIds, trainingType] : [subjectName.trim(), lessonDate, groupIds]
    )
    for (const r of lockedRows) lockedGroupIds.add(Number(r.group_id))
  }

  for (const row of rows) {
    if (lockedGroupIds.has(Number(row.group_id))) continue
    const facePresent = Number(row.face_visible_seconds) >= requiredSeconds
    const status = facePresent ? "present" : "absent"
    const comment = facePresent
      ? "Meeting orqali (Face ID tasdiqlandi)"
      : "Meeting'ga kirdi, lekin Face ID orqali davomat tasdiqlanmadi"
    await pool.query(
      `INSERT INTO lms_attendance
         (group_id, subject_name, lesson_date, training_type, student_user_id, student_full_name,
          status, comment, marked_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON DUPLICATE KEY UPDATE
         status            = VALUES(status),
         comment           = VALUES(comment),
         student_full_name = VALUES(student_full_name)`,
      [Number(row.group_id), subjectName, lessonDate, trainingType, Number(row.user_id), String(row.full_name), status, comment]
    )
  }

  if (rows.length) {
    await pool.query(
      "UPDATE lms_meeting_attendance SET synced_to_main_backend = TRUE WHERE meeting_id = ? AND group_id IS NOT NULL",
      [meeting.id]
    )
  }
}

/** Talabaning meeting davomida kamerada yuzi ko'ringan vaqtini qo'shadi
 *  (frontend har necha soniyada face-api.js orqali tekshirib yuboradi). */
export async function recordFacePresence(
  meetingId: number,
  userId: number,
  visible: boolean,
  intervalSeconds: number
): Promise<void> {
  if (!visible) return
  const seconds = Math.max(1, Math.min(MAX_FACE_PING_SECONDS, Math.round(intervalSeconds) || 0))
  if (!seconds) return
  await pool.query(
    `UPDATE lms_meeting_attendance SET face_visible_seconds = face_visible_seconds + ?
     WHERE meeting_id = ? AND user_id = ?`,
    [seconds, meetingId, userId]
  )
}

/** Talaba meetingga BIRINCHI kirganidan beri o'tgan soniyalar (qayta
 *  ulanishda davomat vaqti boshidan boshlanmasin). Vaqt bazada hisoblanadi —
 *  vaqt zonasi farqi bo'lmasin. */
export async function attendanceElapsedSeconds(meetingId: number, userId: number): Promise<number> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT TIMESTAMPDIFF(SECOND, created_at, NOW()) AS elapsed FROM lms_meeting_attendance WHERE meeting_id = ? AND user_id = ? LIMIT 1",
    [meetingId, userId]
  )
  return Math.max(0, Number(rows[0]?.elapsed) || 0)
}

export async function joinMeeting(meeting: MeetingRecord, user: MeetingUser): Promise<AttendanceSummary | null> {
  await pool.query(
    `INSERT INTO lms_meeting_attendance (meeting_id, user_id, group_id, full_name)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE full_name = VALUES(full_name), group_id = VALUES(group_id)`,
    [meeting.id, user.id, user.groupId, user.fullName]
  )
  const [attRows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT id FROM lms_meeting_attendance WHERE meeting_id = ? AND user_id = ? LIMIT 1",
    [meeting.id, user.id]
  )
  const attendanceId = Number(attRows[0].id)
  const [liveRows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT id FROM lms_meeting_attendance_sessions WHERE attendance_id = ? AND left_at IS NULL LIMIT 1",
    [attendanceId]
  )
  if (!liveRows.length) {
    await pool.query(
      "INSERT INTO lms_meeting_attendance_sessions (attendance_id, joined_at) VALUES (?, NOW())", [attendanceId]
    )
  }

  // Eslatma: bu yerda darhol lms_attendance'ga "keldi" deb yozilmaydi —
  // yakuniy davomat holati faqat meeting tugaganda, Face ID orqali kamerada
  // ko'ringan vaqt nisbati asosida syncMeetingAttendanceToMain() da hisoblanadi.

  const summaries = await getAttendance(meeting.id)
  return summaries.find(s => s.userId === user.id) ?? null
}

export async function leaveMeeting(meetingId: number, userId: number): Promise<AttendanceSummary | null> {
  await pool.query(
    `UPDATE lms_meeting_attendance_sessions s
     JOIN lms_meeting_attendance a ON a.id = s.attendance_id
     SET s.left_at = NOW()
     WHERE a.meeting_id = ? AND a.user_id = ? AND s.left_at IS NULL`,
    [meetingId, userId]
  )
  const summaries = await getAttendance(meetingId)
  return summaries.find(s => s.userId === userId) ?? null
}

export async function getAttendance(meetingId: number): Promise<AttendanceSummary[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT
       a.id attendance_id, a.meeting_id, a.user_id, a.group_id, a.full_name, a.synced_to_main_backend,
       s.id session_id, s.joined_at, s.left_at
     FROM lms_meeting_attendance a
     LEFT JOIN lms_meeting_attendance_sessions s ON s.attendance_id = a.id
     WHERE a.meeting_id = ?
     ORDER BY a.id, s.id`,
    [meetingId]
  )

  const map = new Map<number, AttendanceSummary>()
  for (const row of rows) {
    const attendanceId = Number(row.attendance_id)
    if (!map.has(attendanceId)) {
      map.set(attendanceId, {
        attendanceId, meetingId: Number(row.meeting_id), userId: Number(row.user_id),
        groupId: row.group_id == null ? null : Number(row.group_id),
        fullName: String(row.full_name), firstJoinedAt: null, lastLeftAt: null,
        totalSeconds: 0, totalMinutes: 0, totalDurationLabel: "00:00:00",
        sessionCount: 0, currentlyInMeeting: false, isPresent: false,
        syncedToMainBackend: Boolean(row.synced_to_main_backend), sessions: [],
      })
    }
    if (row.session_id == null) continue
    const joinedAt = row.joined_at ? fromMysqlDate(row.joined_at) : null
    const leftAt   = row.left_at  ? fromMysqlDate(row.left_at)   : null
    const totalSeconds = secondsBetween(joinedAt, leftAt)
    map.get(attendanceId)!.sessions.push({
      sessionId: Number(row.session_id), joinedAt, leftAt, totalSeconds,
      totalMinutes: Math.ceil(totalSeconds / 60),
      totalDurationLabel: durationLabel(totalSeconds),
      status: leftAt ? "left" : "live",
    })
  }

  return Array.from(map.values()).map(summary => {
    const totalSeconds = summary.sessions.reduce((sum, s) => sum + s.totalSeconds, 0)
    summary.firstJoinedAt    = summary.sessions.map(s => s.joinedAt).filter(Boolean).sort()[0] ?? null
    summary.lastLeftAt       = summary.sessions.map(s => s.leftAt).filter(Boolean).sort().at(-1) ?? null
    summary.totalSeconds     = totalSeconds
    summary.totalMinutes     = Math.ceil(totalSeconds / 60)
    summary.totalDurationLabel = durationLabel(totalSeconds)
    summary.sessionCount     = summary.sessions.length
    summary.currentlyInMeeting = summary.sessions.some(s => !s.leftAt)
    summary.isPresent        = totalSeconds > 0 || summary.currentlyInMeeting
    return summary
  })
}

export async function deleteMeeting(id: number): Promise<void> {
  await pool.query("DELETE FROM lms_meetings WHERE id = ?", [id])
}

/** Mavzudagi havola qatori o'chirilganda unga bog'langan dars ham o'chadi
    (talabaning Meeting bo'limi va dars jadvalida qolib ketmasin) */
export async function deleteMeetingsForContent(contentId: number): Promise<void> {
  await pool.query("DELETE FROM lms_meetings WHERE content_id = ?", [contentId])
}

export async function markAttendanceSynced(): Promise<number> {
  const [result] = await pool.query<mysql.ResultSetHeader>(
    "UPDATE lms_meeting_attendance SET synced_to_main_backend = TRUE WHERE synced_to_main_backend = FALSE"
  )
  return result.affectedRows
}

/* ── Recordings ────────────────────────────────────────────────────── */
const STORAGE_ROOT = path.resolve(process.env.LOCAL_RESOURCE_STORAGE || path.join(process.cwd(), "storage"))
const RECORDINGS_ROOT = path.join(STORAGE_ROOT, "private", "recordings")

function recordingsUploadsDir() {
  fs.mkdirSync(RECORDINGS_ROOT, { recursive: true })
  return RECORDINGS_ROOT
}

function recordingsStorageRoot() {
  return path.join(STORAGE_ROOT, "private")
}

export interface MeetingRecording {
  id: number
  meetingId: number
  title: string
  subjectName: string | null
  groupIds: number[]
  groupNames: string[]
  startTime: string
  originalName: string
  mimeType: string
  fileSize: number
  createdAt: string
}

interface RecordingFileInput {
  name: string
  originalName: string
  mimeType: string
  size: number
  relativePath: string
}

async function mapRecording(row: mysql.RowDataPacket): Promise<MeetingRecording> {
  return {
    id:           Number(row.id),
    meetingId:    Number(row.meeting_id),
    title:        String(row.title),
    subjectName:  row.subject_name ?? null,
    groupIds:     await meetingGroupIds(Number(row.meeting_id)),
    groupNames:   await meetingGroupNames(Number(row.meeting_id)),
    startTime:    fromMysqlDate(row.start_time),
    originalName: String(row.original_name),
    mimeType:     String(row.mime_type),
    fileSize:     Number(row.file_size),
    createdAt:    fromMysqlDate(row.created_at),
  }
}

export async function addRecording(
  meetingId: number,
  recordedByUserId: number,
  file: RecordingFileInput
): Promise<MeetingRecording> {
  const [result] = await pool.query<mysql.ResultSetHeader>(
    `INSERT INTO lms_meeting_recordings
       (meeting_id, file_name, original_name, mime_type, file_size, relative_path, recorded_by_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [meetingId, file.name, file.originalName, file.mimeType, file.size, file.relativePath, recordedByUserId]
  )
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT r.*, m.title, m.subject_name, m.start_time
     FROM lms_meeting_recordings r
     JOIN lms_meetings m ON m.id = r.meeting_id
     WHERE r.id = ? LIMIT 1`,
    [result.insertId]
  )
  return mapRecording(rows[0])
}

export async function listRecordingsForMeeting(meetingId: number): Promise<MeetingRecording[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT r.*, m.title, m.subject_name, m.start_time
     FROM lms_meeting_recordings r
     JOIN lms_meetings m ON m.id = r.meeting_id
     WHERE r.meeting_id = ?
     ORDER BY r.created_at DESC`,
    [meetingId]
  )
  return Promise.all(rows.map(mapRecording))
}

export async function getRecordingWithMeeting(id: number): Promise<{
  recording: MeetingRecording
  meeting: MeetingRecord
  relativePath: string
  originalName: string
  mimeType: string
} | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT r.*, m.title, m.subject_name, m.start_time
     FROM lms_meeting_recordings r
     JOIN lms_meetings m ON m.id = r.meeting_id
     WHERE r.id = ? LIMIT 1`,
    [id]
  )
  if (!rows.length) return null
  const meeting = await getMeeting(Number(rows[0].meeting_id))
  if (!meeting) return null
  return {
    recording:    await mapRecording(rows[0]),
    meeting,
    relativePath: String(rows[0].relative_path),
    originalName: String(rows[0].original_name),
    mimeType:     String(rows[0].mime_type),
  }
}

export async function listRecordingsForUser(user: MeetingUser): Promise<MeetingRecording[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT r.*, m.title, m.subject_name, m.start_time
     FROM lms_meeting_recordings r
     JOIN lms_meetings m ON m.id = r.meeting_id
     ORDER BY r.created_at DESC`
  )
  const recordings: MeetingRecording[] = []
  for (const row of rows) {
    const meeting = await getMeeting(Number(row.meeting_id))
    if (!meeting) continue
    if (!canViewMeeting(user, meeting)) continue
    recordings.push(await mapRecording(row))
  }
  return recordings
}

export { recordingsUploadsDir, recordingsStorageRoot }
