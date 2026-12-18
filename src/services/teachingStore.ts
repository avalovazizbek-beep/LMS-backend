import fs from "fs"
import path from "path"
import { randomUUID, randomBytes } from "crypto"
import type mysql from "mysql2/promise"
import { pool, toMysqlDate, fromMysqlDate } from "./db"
import { deleteMeetingsForContent, stableNumericId } from "./meetingStore"
import { normalizeTrainingType } from "./trainingType"
import { SINOV_GROUP_ID } from "./sinovIds"

export type ContentType =
  | "lesson"
  | "assignment"
  | "exam"
  | "mavzu"
  | "kurs-topshiriq"
  | "kalendar"
  | "malumot"
export type ContentStatus = "locked" | "open" | "closed"

/** ContentFilter.trainingType uchun maxsus qiymat — "mashg'ulot turi
    belgilanmagan" (eski, tegsiz) kontentni topish uchun (training_type IS NULL). */
export const NO_TRAINING_TYPE = "__none__"

const WEEK_DAYS = ["Yakshanba", "Dushanba", "Seshanba", "Chorshanba", "Payshanba", "Juma", "Shanba"]

export function weekDayName(date: Date) {
  return WEEK_DAYS[date.getDay()]
}

export function toMysqlDateOnly(date: Date) {
  return date.toISOString().slice(0, 10)
}

/* ── Foydalanuvchi ID'larini barqaror son ko'rinishiga keltirish ──────
   meetingStore.resolveMeetingUser bilan bir xil qoidaga amal qiladi, shu
   sababli bir xil HEMIS foydalanuvchisi turli jadvallarda bir xil
   `*_user_id` qiymatiga ega bo'ladi. */
export function teacherUserId(user?: { id?: string | number; userId?: string | number }) {
  return stableNumericId(user?.id ?? user?.userId, 9001)
}

export function studentUserId(user?: { id?: string | number; userId?: string | number }) {
  return stableNumericId(user?.id ?? user?.userId, 9101)
}

/* ── Fayl saqlash ──────────────────────────────────────────────────────
   MUHIM: bu fayllar `STORAGE_ROOT/uploads` (statik `/uploads` yo'li) ICHIDA
   EMAS — chunki dedline tugamaguncha qulflangan kontent faylini hech kim
   to'g'ridan-to'g'ri statik havola orqali ocha olmasligi kerak. Fayllarga
   faqat `routes/teaching.ts`dagi token-tekshiruvchi `/content/:id/file` va
   `/submissions/:id/file` endpointlari orqali, holat (locked/open/closed)
   tekshirilgandan keyingina kirish mumkin. ───────────────────────────── */
const STORAGE_ROOT = path.resolve(process.env.LOCAL_RESOURCE_STORAGE || path.join(process.cwd(), "storage"))
const PRIVATE_ROOT = path.join(STORAGE_ROOT, "private")
const TEACHING_FILE_ROOT = path.join(PRIVATE_ROOT, "teaching")
const SUBMISSION_FILE_ROOT = path.join(PRIVATE_ROOT, "submissions")
const QUESTION_IMAGES_ROOT = path.join(STORAGE_ROOT, "question-images")
const CHAT_FILE_ROOT = path.join(PRIVATE_ROOT, "chat")

function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true })
}

export function teachingUploadsDir() {
  ensureDir(TEACHING_FILE_ROOT)
  return TEACHING_FILE_ROOT
}

export function submissionUploadsDir() {
  ensureDir(SUBMISSION_FILE_ROOT)
  return SUBMISSION_FILE_ROOT
}

export function chatUploadsDir() {
  ensureDir(CHAT_FILE_ROOT)
  return CHAT_FILE_ROOT
}

export function privateStorageRoot() {
  return PRIVATE_ROOT
}

/** Savol rasmlari (MCQ) — auth talab qilinmaydi, to'g'ridan-to'g'ri <img> da ishlatish uchun */
export function questionImagesDir() {
  ensureDir(QUESTION_IMAGES_ROOT)
  return QUESTION_IMAGES_ROOT
}

export function sanitizeFilename(filename: string) {
  const parsed = path.parse(filename || "file")
  // Boshidagi "." va "-" olib tashlanadi — yashirin fayl yoki buyruq opsiyasiga o'xshash nom bo'lmasin
  const base = parsed.name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "") || "file"
  // Kengaytmada ham faqat harf/raqam qoladi (\, bo'shliq, qo'shtirnoq va h.k. kirmasin)
  const ext = (parsed.ext || "").toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 16)
  return `${base.slice(0, 80)}-${Date.now()}-${randomBytes(4).toString("hex")}${ext}`
}

/** Yuklangan fayl uchun diskdagi nom: faqat vaqt + tasodifiy belgilar + shu
 *  marshrutning ruxsat etilgan ro'yxatidagi kengaytma. Foydalanuvchi bergan
 *  nomdan hech narsa olinmaydi (asl nom bazada alohida saqlanadi), shu sabab
 *  nom orqali papkadan chiqish (path traversal) umuman mumkin emas. Kengaytma
 *  ro'yxatdagi qiymatning o'zi qaytariladi, foydalanuvchi matni emas. */
export function storedUploadName(originalName: string, allowedExtensions: Iterable<string>, fallbackExt = ""): string {
  const requested = path.extname(originalName).toLowerCase()
  let ext = fallbackExt
  for (const known of allowedExtensions) {
    if (known === requested) { ext = known; break }
  }
  return `${Date.now()}-${randomBytes(8).toString("hex")}${ext}`
}

/** Bazada saqlangan nisbiy yo'ldan (masalan "/teaching/x.pdf") diskdagi to'liq
 *  yo'lni tuzadi. Yo'l foydalanuvchidan kelmaydi (yuklashda server o'zi
 *  yaratadi), lekin bazadagi buzilgan yozuv `../` orqali root papkadan
 *  tashqaridagi faylni ochib bermasligi uchun natija root ichida bo'lmasa null. */
export function storedFilePath(root: string, relativePath: string): string | null {
  const base = path.resolve(root) // nosemgrep
  const full = path.resolve(base, relativePath.replace(/^[\/\\]+/, "")) // nosemgrep
  return full.startsWith(base + path.sep) ? full : null
}

export function removeStoredFile(relativePath?: string | null) {
  if (!relativePath) return
  // Semgrep: yo'l foydalanuvchidan emas — yuklashda server yaratib bazaga yozgan nisbiy yo'l, storedFilePath() root ichida ekanini tekshiradi. Buzilgan yozuv root'dan tashqaridagi faylni o'chira olmaydi.
  const absolute = storedFilePath(PRIVATE_ROOT, relativePath)
  if (!absolute) return
  fs.rm(absolute, { force: true }, () => undefined) // nosemgrep
}

/* ── Xavfsiz MIME turi — fayl kengaytmasiga qarab serverda aniqlanadi ──
   MUHIM: mijoz yuborgan Content-Type header'iga ISHONMASLIK kerak — aks
   holda kimdir video/hujjat o'rniga "Content-Type: text/html" bilan fayl
   yuklab, u keyinchalik saytda ochilganda ijro etilishi mumkin (stored XSS,
   login tokenini o'g'irlash uchun ishlatilishi mumkin). Faqat shu ro'yxatdagi
   kengaytmalar ma'lum turga ega bo'ladi, qolgani generic binary fayl deb
   hisoblanadi (brauzer uni ijro etmaydi, faqat yuklab oladi). */
const SAFE_MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
  ".mkv": "video/x-matroska", ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".zip": "application/zip", ".rar": "application/vnd.rar",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".gif": "image/gif", ".webp": "image/webp",
}

export function safeMimeType(filename: string, fallback = "application/octet-stream"): string {
  const ext = path.extname(filename || "").toLowerCase()
  return SAFE_MIME_BY_EXT[ext] || fallback
}

/* ── Oraliq / yakuniy nazorat ──────────────────────────────────────── */
export const CONTROL_TYPES = ["oraliq", "yakuniy"] as const
/** Oraliq nazorat imtihonining jurnaldagi o'rni — `kind` ustunida saqlanadi */
export const ORALIQ_SLOTS = ["ON1", "ON2"] as const

export function isControlExam(controlType: string | null | undefined): boolean {
  return (CONTROL_TYPES as readonly string[]).includes(controlType ?? "")
}

/** O'qituvchining shu guruh+fandagi mashg'ulot turlari (normalizeTrainingType
    ko'rinishida): HEMIS dars jadvali (lms_teacher_schedule.raw_json) va o'zi
    yaratgan mavzular. Hech narsa topilmasa — bo'sh to'plam (aniqlab bo'lmadi). */
export async function teacherTrainingTypes(teacherUserId: number, groupId: number, subjectName: string): Promise<Set<string>> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.trainingType.name')) AS tt
       FROM lms_teacher_schedule
      WHERE teacher_user_id = ? AND group_id = ? AND LOWER(subject_name) = LOWER(?)
     UNION
     SELECT training_type AS tt FROM lms_teacher_content
      WHERE teacher_user_id = ? AND group_id = ? AND LOWER(subject_name) = LOWER(?)
        AND type = 'mavzu' AND kind = 'topic' AND is_active = 1 AND training_type IS NOT NULL`,
    [teacherUserId, groupId, subjectName, teacherUserId, groupId, subjectName]
  )
  const out = new Set<string>()
  for (const r of rows) {
    const tt = normalizeTrainingType(r.tt === "null" ? "" : r.tt)
    if (tt) out.add(tt)
  }
  return out
}

/* ── Dedline holati ────────────────────────────────────────────────── */
export function contentStatus(now: Date, availableFrom: string, deadline: string | null): ContentStatus {
  const start = new Date(availableFrom).getTime()
  const end = deadline ? new Date(deadline).getTime() : null
  const t = now.getTime()
  if (Number.isFinite(start) && t < start) return "locked"
  if (end !== null && Number.isFinite(end) && t > end) return "closed"
  return "open"
}

/* ── Guruhlar va dars jadvali (HEMIS sinxronizatsiyasi) ────────────── */
export interface SyncedGroup {
  id: number
  name: string
  direction?: string | null
  course?: number | null
  curriculumId?: number | null
}

export interface TeacherScheduleInput {
  groupId: number | null
  subjectName: string
  weekDay: string | null
  lessonDate: string | null
  startTime: string | null
  endTime: string | null
  room: string | null
  raw?: unknown
}

export async function upsertGroups(groups: SyncedGroup[]) {
  for (const g of groups) {
    await pool.query(
      `INSERT INTO lms_groups (id, name, direction, course, curriculum_id)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         name          = VALUES(name),
         direction     = COALESCE(VALUES(direction), direction),
         course        = COALESCE(VALUES(course), course),
         curriculum_id = COALESCE(VALUES(curriculum_id), curriculum_id)`,
      [g.id, g.name, g.direction ?? null, g.course ?? null, g.curriculumId ?? null]
    )
  }
}

export async function replaceTeacherGroups(userId: number, groupIds: number[]) {
  // Sinov guruhi HEMIS'da yo'q — har kirishdagi sinxronizatsiya uni
  // o'chirib yubormasin (faqat scripts/sinov-guruh.ts --remove o'chiradi)
  await pool.query("DELETE FROM lms_teacher_groups WHERE user_id = ? AND group_id <> ?", [userId, SINOV_GROUP_ID])
  for (const gid of groupIds) {
    await pool.query("INSERT IGNORE INTO lms_teacher_groups (user_id, group_id) VALUES (?, ?)", [userId, gid])
  }
}

/** Guruhlarni o'chirmasdan qo'shadi — o'tgan yillardagi guruhlarni joriy
 *  sinxronizatsiya ustidan yozib yubormaslik uchun (masalan
 *  fetchTeacherGroupsAllYears orqali topilgan tarixiy guruhlar). */
export async function addTeacherGroups(userId: number, groupIds: number[]) {
  for (const gid of groupIds) {
    await pool.query("INSERT IGNORE INTO lms_teacher_groups (user_id, group_id) VALUES (?, ?)", [userId, gid])
  }
}

export async function replaceTeacherSchedule(userId: number, rows: TeacherScheduleInput[]) {
  await pool.query("DELETE FROM lms_teacher_schedule WHERE teacher_user_id = ?", [userId])
  for (const row of rows) {
    await pool.query(
      `INSERT INTO lms_teacher_schedule
        (teacher_user_id, group_id, subject_name, week_day, lesson_date, start_time, end_time, room, raw_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        row.groupId,
        row.subjectName,
        row.weekDay,
        row.lessonDate,
        row.startTime,
        row.endTime,
        row.room,
        JSON.stringify(row.raw ?? {}),
      ]
    )
  }
}

/** HEMIS'dan kelgan guruh va jadval ma'lumotlarini birgalikda o'z bazamizga yozadi. */
export async function syncTeacherGroupsAndSchedule(userId: number, groups: SyncedGroup[], schedule: TeacherScheduleInput[]) {
  if (groups.length) await upsertGroups(groups)
  await replaceTeacherGroups(userId, groups.map((g) => g.id))
  await replaceTeacherSchedule(userId, schedule)
}

export async function getTeacherGroupIds(userId: number): Promise<number[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT DISTINCT group_id FROM (
       SELECT group_id FROM lms_teacher_groups WHERE user_id = ?
       UNION
       SELECT group_id FROM lms_teacher_content WHERE teacher_user_id = ? AND is_active = 1 AND group_id IS NOT NULL
     ) g ORDER BY group_id`,
    [userId, userId]
  )
  return rows.map((r) => Number(r.group_id))
}

export interface GroupRecord {
  id: number
  name: string
  direction: string | null
  course: number | null
}

function mapGroupRow(row: mysql.RowDataPacket): GroupRecord {
  return {
    id: Number(row.id),
    name: String(row.name),
    direction: row.direction ?? null,
    course: row.course == null ? null : Number(row.course),
  }
}

/** LMS faqat Masofaviy ta'lim uchun — HEMIS'da bu holat yagona maydon bilan
 *  emas, guruh NOMI naqshi bilan belgilanadi ("-M-" yoki "(M)": IK-M-124,
 *  MI(M)-125 — masofaviy; IK-223, MI-225 — oddiy). Shu sabab kimningdir
 *  boshqa (kunduzgi/sirtqi) yuklamasidagi guruhlar tanlovlarda chiqmasin. */
function isMasofaviyGroupName(name: string): boolean {
  return /-M-|\(M\)/i.test(name)
}

export async function getTeacherGroups(userId: number): Promise<GroupRecord[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT DISTINCT g.* FROM (
       SELECT group_id FROM lms_teacher_groups WHERE user_id = ?
       UNION
       SELECT group_id FROM lms_teacher_content WHERE teacher_user_id = ? AND is_active = 1 AND group_id IS NOT NULL
     ) combined
     JOIN lms_groups g ON g.id = combined.group_id
     ORDER BY g.name`,
    [userId, userId]
  )
  return rows.map(mapGroupRow).filter((g) => isMasofaviyGroupName(g.name))
}

export async function getGroupById(groupId: number): Promise<GroupRecord | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>("SELECT * FROM lms_groups WHERE id = ?", [groupId])
  return rows.length ? mapGroupRow(rows[0]) : null
}

export async function replaceTeacherSubjects(userId: number, subjectNames: string[]) {
  await pool.query("DELETE FROM lms_teacher_subjects WHERE user_id = ?", [userId])
  for (const name of subjectNames) {
    await pool.query("INSERT IGNORE INTO lms_teacher_subjects (user_id, subject_name) VALUES (?, ?)", [userId, name])
  }
}

export async function getTeacherSubjects(userId: number): Promise<string[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT subject_name FROM lms_teacher_subjects WHERE user_id = ? ORDER BY subject_name",
    [userId]
  )
  return rows.map((r) => String(r.subject_name))
}

export interface TeacherScheduleRecord {
  id: number
  groupId: number | null
  subjectName: string
  weekDay: string | null
  lessonDate: string | null
  startTime: string | null
  endTime: string | null
  room: string | null
  syncedAt: string
}

export async function getTeacherSchedule(userId: number): Promise<TeacherScheduleRecord[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT * FROM lms_teacher_schedule WHERE teacher_user_id = ? ORDER BY lesson_date, start_time",
    [userId]
  )
  return rows.map((r) => ({
    id: Number(r.id),
    groupId: r.group_id == null ? null : Number(r.group_id),
    subjectName: String(r.subject_name),
    weekDay: r.week_day ?? null,
    lessonDate: r.lesson_date ? String(r.lesson_date).slice(0, 10) : null,
    startTime: r.start_time ?? null,
    endTime: r.end_time ?? null,
    room: r.room ?? null,
    syncedAt: fromMysqlDate(r.synced_at),
  }))
}

/* ── O'qituvchi yuklagan kontent (darslik / topshiriq / imtihon) ──── */
export interface ContentFile {
  name: string
  originalName: string
  mimeType: string
  size: number
  relativePath: string
  url: string
}

export interface TeacherContentRecord {
  id: number
  uuid: string
  type: ContentType
  teacherUserId: number
  groupId: number
  subjectName: string
  topicKey: string | null
  title: string
  description: string | null
  kind: string | null
  trainingType: string | null
  controlType: string | null
  resourceType: string | null
  meetingLink: string | null
  file: ContentFile | null
  files: ContentFile[]
  availableFrom: string
  deadline: string | null
  maxScore: number | null
  attemptsCount: number | null
  questionDisplayCount: number | null
  language: string | null
  isAdaptive: boolean
  durationMinutes: number | null
  trainingLoad: number | null
  completionPoints: number | null
  /** Oraliq / mustaqil ish: jurnaldagi ball (35 lik qismdan ulush) */
  gradePoints: number | null
  /** Mustaqil ish qaysi qismdan: "Ma'ruza" / "Amaliyot" */
  gradePart: string | null
  lessonDate: string | null
  delivered: boolean
  isActive: boolean
  isReopened: boolean
  reopenedBy: string | null
  reopenedAt: string | null
  status: ContentStatus
  questionCount: number
  createdAt: string
  updatedAt: string
}

/* `SELECT *` ga qo'shimcha — har bir kontent uchun bog'langan imtihon
   savollari sonini hisoblaydi (imtihon yaratishda emas, faqat o'qishda). */
const CONTENT_SELECT = `
  lms_teacher_content.*,
  (SELECT COUNT(*) FROM lms_exam_questions WHERE content_id = lms_teacher_content.id) AS question_count
`

function mapContentFileRow(row: mysql.RowDataPacket, contentId: number): ContentFile {
  return {
    name: String(row.file_name),
    originalName: String(row.original_name),
    mimeType: String(row.mime_type),
    size: Number(row.file_size),
    relativePath: String(row.relative_path),
    url: `/api/teaching/content/${contentId}/files/${Number(row.id)}`,
  }
}

export async function getContentFiles(contentId: number): Promise<ContentFile[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT * FROM lms_teacher_content_files WHERE content_id = ? ORDER BY id",
    [contentId]
  )
  return rows.map((row) => mapContentFileRow(row, contentId))
}

async function mapContentRow(row: mysql.RowDataPacket): Promise<TeacherContentRecord> {
  const availableFrom = fromMysqlDate(row.available_from)
  const deadline = row.deadline ? fromMysqlDate(row.deadline) : null
  const id = Number(row.id)
  return {
    id,
    uuid: String(row.uuid),
    type: row.type as ContentType,
    teacherUserId: Number(row.teacher_user_id),
    groupId: Number(row.group_id),
    subjectName: String(row.subject_name),
    topicKey: row.topic_key ?? null,
    title: String(row.title),
    description: row.description ?? null,
    kind: row.kind ?? null,
    trainingType: row.training_type ?? null,
    controlType: row.control_type ?? null,
    resourceType: row.resource_type ?? null,
    meetingLink: row.meeting_link ?? null,
    file: row.file_name
      ? {
          name: String(row.file_name),
          originalName: String(row.original_name),
          mimeType: String(row.mime_type),
          size: Number(row.file_size),
          relativePath: String(row.relative_path),
          // Statik /uploads orqali emas — token-tekshiruvchi, dedlineni
          // hisobga oluvchi endpoint orqaligina ochiladi (locked bo'lsa 403).
          url: `/api/teaching/content/${id}/file`,
        }
      : null,
    files: await getContentFiles(id),
    availableFrom,
    deadline,
    maxScore: row.max_score == null ? null : Number(row.max_score),
    // Oraliq/yakuniy nazorat cheksiz bo'lmaydi: son qo'yilmagan (eski) bo'lsa — 1 ta urinish
    attemptsCount: Number(row.attempts_count) > 0
      ? Number(row.attempts_count)
      : isControlExam(row.control_type) ? 1 : row.attempts_count == null ? null : Number(row.attempts_count),
    questionDisplayCount: row.question_display_count == null ? null : Number(row.question_display_count),
    language: row.language ?? null,
    isAdaptive: Boolean(row.is_adaptive),
    durationMinutes: row.duration_minutes == null ? null : Number(row.duration_minutes),
    trainingLoad: row.training_load == null ? null : Number(row.training_load),
    completionPoints: row.completion_points == null ? null : Number(row.completion_points),
    gradePoints: row.grade_points == null ? null : Number(row.grade_points),
    gradePart: row.grade_part ?? null,
    lessonDate: row.lesson_date ? toMysqlDateOnly(new Date(row.lesson_date)) : null,
    delivered: Boolean(row.delivered),
    isActive: row.is_active == null ? true : Boolean(row.is_active),
    isReopened: Boolean(row.is_reopened),
    reopenedBy: row.reopened_by ?? null,
    reopenedAt: row.reopened_at ? fromMysqlDate(row.reopened_at) : null,
    status: contentStatus(new Date(), availableFrom, deadline),
    questionCount: row.question_count == null ? 0 : Number(row.question_count),
    createdAt: fromMysqlDate(row.created_at),
    updatedAt: fromMysqlDate(row.updated_at),
  }
}

export interface CreateContentInput {
  type: ContentType
  teacherUserId: number
  groupId: number
  subjectName: string
  topicKey?: string | null
  title: string
  description?: string | null
  kind?: string | null
  trainingType?: string | null
  controlType?: string | null
  resourceType?: string | null
  meetingLink?: string | null
  availableFrom: string
  deadline?: string | null
  maxScore?: number | null
  attemptsCount?: number | null
  questionDisplayCount?: number | null
  language?: string | null
  isAdaptive?: boolean
  completionPoints?: number | null
  gradePoints?: number | null
  gradePart?: string | null
  durationMinutes?: number | null
  trainingLoad?: number | null
  lessonDate?: string | null
  delivered?: boolean
  file?: ContentFile | null
}

export async function createTeacherContent(input: CreateContentInput): Promise<TeacherContentRecord> {
  const uuid = randomUUID()
  await pool.query(
    `INSERT INTO lms_teacher_content
      (uuid, type, teacher_user_id, group_id, subject_name, topic_key, title, description, kind, training_type, control_type, resource_type,
       file_name, original_name, mime_type, file_size, relative_path, public_url, meeting_link,
       available_from, deadline, max_score, attempts_count, question_display_count, language, is_adaptive, duration_minutes, training_load, completion_points, grade_points, grade_part, lesson_date, delivered)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      uuid,
      input.type,
      input.teacherUserId,
      input.groupId,
      input.subjectName.trim(),
      input.topicKey?.trim() || null,
      input.title.trim(),
      input.description?.trim() || null,
      input.kind?.trim() || null,
      input.trainingType?.trim() || null,
      input.controlType?.trim() || null,
      input.resourceType?.trim() || null,
      input.file?.name ?? null,
      input.file?.originalName ?? null,
      input.file?.mimeType ?? null,
      input.file?.size ?? null,
      input.file?.relativePath ?? null,
      input.file?.url ?? null,
      input.meetingLink?.trim() || null,
      toMysqlDate(new Date(input.availableFrom)),
      input.deadline ? toMysqlDate(new Date(input.deadline)) : null,
      input.maxScore ?? null,
      input.attemptsCount ?? null,
      input.questionDisplayCount ?? null,
      input.language?.trim() || null,
      input.isAdaptive ? 1 : 0,
      input.durationMinutes ?? null,
      input.trainingLoad ?? null,
      input.completionPoints ?? null,
      input.gradePoints ?? null,
      input.gradePart?.trim() || null,
      input.lessonDate ? input.lessonDate.slice(0, 10) : null,
      input.delivered ? 1 : 0,
    ]
  )
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT ${CONTENT_SELECT} FROM lms_teacher_content WHERE uuid = ?`,
    [uuid]
  )
  return mapContentRow(rows[0])
}

export async function addContentFile(contentId: number, file: ContentFile): Promise<ContentFile[]> {
  await pool.query(
    `INSERT INTO lms_teacher_content_files (content_id, file_name, original_name, mime_type, file_size, relative_path)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [contentId, file.name, file.originalName, file.mimeType, file.size, file.relativePath]
  )
  return getContentFiles(contentId)
}

export interface ContentFileRecord extends ContentFile {
  id: number
}

export async function getContentFile(contentId: number, fileId: number): Promise<ContentFileRecord | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT * FROM lms_teacher_content_files WHERE content_id = ? AND id = ?",
    [contentId, fileId]
  )
  if (!rows.length) return null
  return { id: fileId, ...mapContentFileRow(rows[0], contentId) }
}

export async function removeContentFile(contentId: number, fileId: number): Promise<boolean> {
  const file = await getContentFile(contentId, fileId)
  if (!file) return false
  await pool.query("DELETE FROM lms_teacher_content_files WHERE content_id = ? AND id = ?", [contentId, fileId])
  removeStoredFile(file.relativePath)
  return true
}

export interface ContentFilter {
  type?: ContentType
  teacherUserId?: number
  groupId?: number
  subjectName?: string
  topicKey?: string
  isActive?: boolean
  trainingType?: string
}

export async function listTeacherContent(filter: ContentFilter): Promise<TeacherContentRecord[]> {
  const where: string[] = []
  const params: unknown[] = []
  if (filter.type) {
    where.push("type = ?")
    params.push(filter.type)
  }
  if (filter.teacherUserId != null) {
    where.push("teacher_user_id = ?")
    params.push(filter.teacherUserId)
  }
  if (filter.groupId != null) {
    where.push("group_id = ?")
    params.push(filter.groupId)
  }
  if (filter.subjectName?.trim()) {
    where.push("LOWER(subject_name) = LOWER(?)")
    params.push(filter.subjectName.trim())
  }
  if (filter.topicKey?.trim()) {
    where.push("topic_key = ?")
    params.push(filter.topicKey.trim())
  }
  if (filter.isActive !== undefined) {
    where.push("is_active = ?")
    params.push(filter.isActive ? 1 : 0)
  }
  if (filter.trainingType === NO_TRAINING_TYPE) {
    where.push("training_type IS NULL")
  } else if (filter.trainingType?.trim()) {
    where.push("training_type = ?")
    params.push(filter.trainingType.trim())
  }
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT ${CONTENT_SELECT} FROM lms_teacher_content ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY available_from DESC`,
    params
  )
  return Promise.all(rows.map(mapContentRow))
}

export async function getTeacherContent(id: number): Promise<TeacherContentRecord | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT ${CONTENT_SELECT} FROM lms_teacher_content WHERE id = ?`,
    [id]
  )
  return rows.length ? mapContentRow(rows[0]) : null
}

/** Berilgan topicKey'ning "mavzu" belgi (marker) qatorini topadi — mavzu
    darajasidagi deadline va "qayta ochish" holati shu qatorda saqlanadi. */
export async function findTopicMarker(topicKey: string): Promise<TeacherContentRecord | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT ${CONTENT_SELECT} FROM lms_teacher_content WHERE topic_key = ? AND type = 'mavzu' AND kind = 'topic' LIMIT 1`,
    [topicKey]
  )
  return rows.length ? mapContentRow(rows[0]) : null
}

/** Shu mavzu hozir "qayta ochilgan" holatidami — bo'lsa, o'sha mavzudagi
    test/topshiriq deadline/urinish chegarasidan qat'i nazar qabul qilinadi. */
export async function isTopicReopened(topicKey: string | null): Promise<boolean> {
  if (!topicKey) return false
  const marker = await findTopicMarker(topicKey)
  return marker?.isReopened === true
}

/** "Qayta ochilgan" belgisi faqat mavzu markerida turadi — talabaga
    beriladigan test/topshiriq yozuvlariga ham ko'chiriladi, aks holda
    kartada "muddat o'tgan / urinishlar tugagan" ko'rinib, qayta topshirish
    tugmasi chiqmay qolardi (backend esa qabul qilardi). */
export async function applyTopicReopen<T extends TeacherContentRecord>(items: T[]): Promise<T[]> {
  const keys = [...new Set(items.map((i) => i.topicKey).filter((k): k is string => !!k))]
  if (!keys.length) return items
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT DISTINCT topic_key FROM lms_teacher_content
     WHERE type = 'mavzu' AND kind = 'topic' AND is_reopened = 1 AND topic_key IN (?)`,
    [keys]
  )
  const reopened = new Set(rows.map((r) => String(r.topic_key)))
  return items.map((i) => (i.topicKey && reopened.has(i.topicKey) ? { ...i, isReopened: true } : i))
}

/** Mavzuni "qayta ochish" — shu mavzudagi test/topshiriqni deadline/urinish
    chegarasidan qat'i nazar qayta topshirishga ruxsat beradi (allaqachon
    o'tgan baho esa hech qachon qayta yozilmaydi — bu boshqa joyda tekshiriladi). */
export async function setTopicReopen(topicKey: string, reopened: boolean, by: string | null): Promise<boolean> {
  const [result] = await pool.query<mysql.ResultSetHeader>(
    `UPDATE lms_teacher_content
     SET is_reopened = ?, reopened_by = ?, reopened_at = ${reopened ? "CURRENT_TIMESTAMP" : "NULL"}
     WHERE topic_key = ? AND type = 'mavzu' AND kind = 'topic'`,
    [reopened ? 1 : 0, reopened ? by : null, topicKey]
  )
  return result.affectedRows > 0
}

export interface UpdateContentInput {
  title?: string
  description?: string | null
  subjectName?: string
  kind?: string | null
  trainingType?: string | null
  controlType?: string | null
  availableFrom?: string
  deadline?: string | null
  maxScore?: number | null
  attemptsCount?: number | null
  questionDisplayCount?: number | null
  language?: string | null
  isAdaptive?: boolean
  completionPoints?: number | null
  gradePoints?: number | null
  gradePart?: string | null
  durationMinutes?: number | null
  trainingLoad?: number | null
  lessonDate?: string | null
  delivered?: boolean
  isActive?: boolean
}

export async function updateTeacherContent(id: number, patch: UpdateContentInput): Promise<TeacherContentRecord | null> {
  const sets: string[] = []
  const params: unknown[] = []
  if (patch.title !== undefined) {
    sets.push("title = ?")
    params.push(patch.title.trim())
  }
  if (patch.description !== undefined) {
    sets.push("description = ?")
    params.push(patch.description?.trim() || null)
  }
  if (patch.subjectName !== undefined) {
    sets.push("subject_name = ?")
    params.push(patch.subjectName.trim())
  }
  if (patch.kind !== undefined) {
    sets.push("kind = ?")
    params.push(patch.kind?.trim() || null)
  }
  if (patch.trainingType !== undefined) {
    sets.push("training_type = ?")
    params.push(patch.trainingType?.trim() || null)
  }
  if (patch.controlType !== undefined) {
    sets.push("control_type = ?")
    params.push(patch.controlType?.trim() || null)
  }
  if (patch.attemptsCount !== undefined) {
    sets.push("attempts_count = ?")
    params.push(patch.attemptsCount)
  }
  if (patch.questionDisplayCount !== undefined) {
    sets.push("question_display_count = ?")
    params.push(patch.questionDisplayCount)
  }
  if (patch.language !== undefined) {
    sets.push("language = ?")
    params.push(patch.language?.trim() || null)
  }
  if (patch.isAdaptive !== undefined) {
    sets.push("is_adaptive = ?")
    params.push(patch.isAdaptive ? 1 : 0)
  }
  if (patch.availableFrom !== undefined) {
    sets.push("available_from = ?")
    params.push(toMysqlDate(new Date(patch.availableFrom)))
  }
  if (patch.deadline !== undefined) {
    sets.push("deadline = ?")
    params.push(patch.deadline ? toMysqlDate(new Date(patch.deadline)) : null)
  }
  if (patch.maxScore !== undefined) {
    sets.push("max_score = ?")
    params.push(patch.maxScore)
  }
  if (patch.completionPoints !== undefined) {
    sets.push("completion_points = ?")
    params.push(patch.completionPoints)
  }
  if (patch.gradePoints !== undefined) {
    sets.push("grade_points = ?")
    params.push(patch.gradePoints)
  }
  if (patch.gradePart !== undefined) {
    sets.push("grade_part = ?")
    params.push(patch.gradePart?.trim() || null)
  }
  if (patch.durationMinutes !== undefined) {
    sets.push("duration_minutes = ?")
    params.push(patch.durationMinutes)
  }
  if (patch.trainingLoad !== undefined) {
    sets.push("training_load = ?")
    params.push(patch.trainingLoad)
  }
  if (patch.lessonDate !== undefined) {
    sets.push("lesson_date = ?")
    params.push(patch.lessonDate ? patch.lessonDate.slice(0, 10) : null)
  }
  if (patch.delivered !== undefined) {
    sets.push("delivered = ?")
    params.push(patch.delivered ? 1 : 0)
  }
  if (patch.isActive !== undefined) {
    sets.push("is_active = ?")
    params.push(patch.isActive ? 1 : 0)
  }
  if (!sets.length) return getTeacherContent(id)
  params.push(id)
  await pool.query(`UPDATE lms_teacher_content SET ${sets.join(", ")} WHERE id = ?`, params)
  return getTeacherContent(id)
}

/* Oraliq / mustaqil ish topshirig'i 0..ball oralig'ida baholanadi — maksimal
   bali doim jurnal baliga teng (ball qo'yilmagan eski oraliq: ON1 17, ON2 18).
   Ball o'zgarganda qo'yilgan baholar shu nisbatda qayta hisoblanadi: foiz va
   jurnaldagi ball o'zgarmaydi (12 ballikda 10 → 17 ballikda 14). */
const TASK_POINTS_SQL = "COALESCE(grade_points, CASE kind WHEN 'ON1' THEN 17 WHEN 'ON2' THEN 18 END)"

/** Topshiriqning maksimal balini `points` ga tenglaydi; qayta hisoblangan baholar soni */
export async function syncTaskMaxScore(contentId: number, points: number): Promise<number> {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[row]] = await conn.query<mysql.RowDataPacket[]>(
      "SELECT max_score FROM lms_teacher_content WHERE id = ? FOR UPDATE", [contentId]
    )
    // Maksimal bali yo'q topshiriq jurnalda 100 ballik hisoblangan (examPct)
    const from = row && Number(row.max_score) > 0 ? Number(row.max_score) : 100
    if (!row || from === points) {
      await conn.rollback()
      return 0
    }
    // normalizeGrade: maksimal ball 100 dan kichik bo'lib baho undan katta — eski 0..100 foiz
    const [res] = await conn.query<mysql.ResultSetHeader>(
      `UPDATE lms_submissions
          SET grade = LEAST(?, ROUND(grade * ? / IF(? < 100 AND grade > ?, 100, ?)))
        WHERE content_id = ? AND grade IS NOT NULL`,
      [points, points, from, from, from, contentId]
    )
    await conn.query("UPDATE lms_teacher_content SET max_score = ? WHERE id = ?", [points, contentId])
    await conn.commit()
    return res.affectedRows
  } catch (err) {
    await conn.rollback().catch(() => { /* e'tiborsiz */ })
    throw err
  } finally {
    conn.release()
  }
}

/** Maksimal bali balidan farq qiladigan oraliq / mustaqil ish topshiriqlarini tuzatadi
    (ball baholangandan keyin o'zgartirilganda maksimal ball eskisida qolib ketardi) */
export async function repairTaskMaxScores(): Promise<{ id: number; from: number | null; to: number; rescaled: number }[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT id, max_score, ${TASK_POINTS_SQL} AS points FROM lms_teacher_content
      WHERE type = 'assignment' AND control_type IN ('oraliq', 'mustaqil')
        AND ${TASK_POINTS_SQL} IS NOT NULL AND NOT (max_score <=> ${TASK_POINTS_SQL})`
  )
  const fixed: { id: number; from: number | null; to: number; rescaled: number }[] = []
  for (const r of rows) {
    const to = Number(r.points)
    const rescaled = await syncTaskMaxScore(Number(r.id), to)
    fixed.push({ id: Number(r.id), from: r.max_score == null ? null : Number(r.max_score), to, rescaled })
  }
  return fixed
}

export async function deleteTeacherContent(id: number): Promise<boolean> {
  const content = await getTeacherContent(id)
  if (!content) return false
  await pool.query("DELETE FROM lms_teacher_content WHERE id = ?", [id])
  await pool.query("DELETE FROM lms_teacher_content_files WHERE content_id = ?", [id])
  // Topshiriqlar, savollar, progress va h.k. FK CASCADE bilan o'chadi; test
  // sessiyalari jadvalida FK yo'q — bazada hech narsa qolib ketmasin.
  await pool.query("DELETE FROM lms_exam_sessions WHERE content_id = ?", [id])
  // Sanali uchrashuv havolasi — Meeting bo'limi va dars jadvalidagi darsi ham o'chadi
  if (content.kind === "uchrashuv") await deleteMeetingsForContent(id)
  removeStoredFile(content.file?.relativePath)
  content.files.forEach((file) => removeStoredFile(file.relativePath))
  return true
}

/** Saqlangan faylning mustaqil nusxasi — har bir kontent qatori o'z faylini
    o'chiradi (deleteTeacherContent), shu sabab guruhlar bitta faylni bo'lisha
    olmaydi. Asinxron nusxa: katta videoda ham server bloklanmaydi. */
async function copyStoredFile(file: ContentFile): Promise<ContentFile | null> {
  // Semgrep: yo'l foydalanuvchidan emas — yuklashda server yaratib bazaga yozgan nisbiy yo'l, storedFilePath() root ichida ekanini tekshiradi.
  const source = storedFilePath(PRIVATE_ROOT, file.relativePath)
  if (!source || !fs.existsSync(source)) return null // nosemgrep
  const name = sanitizeFilename(file.originalName)
  await fs.promises.copyFile(source, path.join(teachingUploadsDir(), name)) // nosemgrep
  return { ...file, name, relativePath: `/teaching/${name}`, url: "" }
}

/** Kontent qatorini (fayllari bilan) boshqa guruh/mavzuga nusxalaydi */
/** target.deadline berilsa — nusxa shu muddatni oladi (nishon guruhdagi
    mavzuning muddati), aks holda asl qismning muddati ko'chiriladi. */
export async function duplicateTeacherContent(
  item: TeacherContentRecord,
  target: { groupId: number; topicKey: string; deadline?: string | null }
): Promise<TeacherContentRecord> {
  const file = item.file ? await copyStoredFile(item.file) : null
  const created = await createTeacherContent({
    type: item.type, teacherUserId: item.teacherUserId, groupId: target.groupId,
    subjectName: item.subjectName, topicKey: target.topicKey, title: item.title,
    description: item.description, kind: item.kind, trainingType: item.trainingType,
    controlType: item.controlType, resourceType: item.resourceType, meetingLink: item.meetingLink,
    availableFrom: item.availableFrom, deadline: target.deadline !== undefined ? target.deadline : item.deadline, maxScore: item.maxScore,
    attemptsCount: item.attemptsCount, questionDisplayCount: item.questionDisplayCount,
    language: item.language, isAdaptive: item.isAdaptive, completionPoints: item.completionPoints,
    gradePoints: item.gradePoints, gradePart: item.gradePart,
    durationMinutes: item.durationMinutes, trainingLoad: item.trainingLoad,
    lessonDate: item.lessonDate, delivered: item.delivered, file,
  })
  for (const extra of item.files) {
    const copy = await copyStoredFile(extra)
    if (copy) await addContentFile(created.id, copy)
  }
  return created
}

const normTitle = (s: string) => s.trim().toLowerCase()
const normType = (s: string | null | undefined) => s?.trim() || null

/** O'qituvchining shu fan + tur + nomdagi mavzu markerlari (groupId berilmasa —
    barcha guruhlarida). Bir guruhda bittadan ortiq bo'lsa — bu takror. */
export async function findTopicMarkers(
  teacherUserId: number, groupId: number | undefined, subjectName: string, trainingType: string | null, title: string
): Promise<TeacherContentRecord[]> {
  const items = await listTeacherContent({ teacherUserId, groupId, subjectName, type: "mavzu" })
  return items.filter((i) =>
    i.kind === "topic" && normTitle(i.title) === normTitle(title) && normType(i.trainingType) === normType(trainingType))
}

/** Bir guruhdagi takror mavzularni bittaga birlashtiradi: eng to'liq mavzu
    qoladi, qolganlaridagi yetishmayotgan qismlar unga KO'CHIRILADI (id saqlanadi
    — talaba progressi/natijasi yo'qolmaydi), ortiqcha takror qismlar va
    bo'shagan markerlar o'chiriladi. */
export async function mergeDuplicateTopicsInGroup(
  teacherUserId: number, groupId: number, subjectName: string, trainingType: string | null, title: string
): Promise<{ removedTopics: number; movedItems: number; removedItems: number }> {
  const result = { removedTopics: 0, movedItems: 0, removedItems: 0 }
  const markers = await findTopicMarkers(teacherUserId, groupId, subjectName, trainingType, title)
  if (markers.length < 2) return result
  const topics = await Promise.all(markers.map(async (marker) => ({
    marker,
    items: (await listTeacherContent({ topicKey: marker.topicKey!, teacherUserId })).filter((i) => i.id !== marker.id),
  })))
  topics.sort((a, b) => b.items.length - a.items.length || a.marker.id - b.marker.id)
  const keep = topics[0]
  const bySlot = new Map<string, TeacherContentRecord>()
  for (const item of keep.items) if (!bySlot.has(contentSlot(item))) bySlot.set(contentSlot(item), item)

  for (const dup of topics.slice(1)) {
    for (const item of dup.items) {
      const slot = contentSlot(item)
      const existing = bySlot.get(slot)
      if (!existing) {
        await pool.query("UPDATE lms_teacher_content SET topic_key = ? WHERE id = ?", [keep.marker.topicKey, item.id])
        bySlot.set(slot, item)
        result.movedItems++
        continue
      }
      // Ikkalasida ham shu qism bor — talabalar ko'proq ishlagani qoladi,
      // ikkinchisidagi talaba natija/progresslari unga ko'chiriladi (talaba
      // ikkalasida ham ishlagan bo'lsa — qolgandagisi saqlanadi).
      const [winner, loser] = (await studentActivity(item.id)) > (await studentActivity(existing.id))
        ? [item, existing] : [existing, item]
      if (winner.id === item.id) {
        await pool.query("UPDATE lms_teacher_content SET topic_key = ? WHERE id = ?", [keep.marker.topicKey, item.id])
        bySlot.set(slot, item)
      }
      await pool.query("UPDATE IGNORE lms_submissions SET content_id = ? WHERE content_id = ?", [winner.id, loser.id])
      await pool.query("UPDATE IGNORE lms_content_progress SET content_id = ? WHERE content_id = ?", [winner.id, loser.id])
      await deleteTeacherContent(loser.id)
      result.removedItems++
    }
    await deleteTeacherContent(dup.marker.id)
    result.removedTopics++
  }
  return result
}

async function studentActivity(contentId: number): Promise<number> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT (SELECT COUNT(*) FROM lms_submissions WHERE content_id = ?) +
            (SELECT COUNT(*) FROM lms_content_progress WHERE content_id = ?) AS n`,
    [contentId, contentId]
  )
  return Number(rows[0]?.n ?? 0)
}

/** Mavzu ichidagi "o'rin": video↔video, test↔test; uchrashuv havolalari URL bo'yicha */
export function contentSlot(item: TeacherContentRecord): string {
  if (item.type === "exam" || item.type === "assignment") return item.type
  return `${item.type}:${item.kind ?? ""}:${item.kind === "uchrashuv" ? item.meetingLink ?? "" : ""}`
}

/** Mavzuning BARCHA qismlariga (marker + video/test/topshiriq va h.k.) bir xil
    deadline/mashg'ulot turini qo'llaydi. Talaba tomoni har bir qismning O'Z
    deadline'iga qarab ochiq/yopiqligini hisoblaydi — faqat markerni
    o'zgartirish muddatni haqiqatda uzaytirmas edi. */
export async function updateTopicItems(
  topicKey: string,
  teacherUserId: number,
  patch: { deadline?: string | null; trainingType?: string | null }
): Promise<number> {
  const sets: string[] = []
  const params: unknown[] = []
  if (patch.deadline !== undefined) {
    sets.push("deadline = ?")
    params.push(patch.deadline ? toMysqlDate(new Date(patch.deadline)) : null)
  }
  if (patch.trainingType !== undefined) {
    sets.push("training_type = ?")
    params.push(patch.trainingType?.trim() || null)
  }
  if (!sets.length) return 0
  params.push(topicKey, teacherUserId)
  const [result] = await pool.query<mysql.ResultSetHeader>(
    `UPDATE lms_teacher_content SET ${sets.join(", ")} WHERE topic_key = ? AND teacher_user_id = ?`,
    params
  )
  return result.affectedRows
}

/** Talaba qaysi muddatga qarab test/topshiriqni topshira olmay qoladi:
    test/topshiriqning O'Z muddati (eng ertasi), ular yo'q bo'lsa — mavzuniki.
    Mavzu markeri va test muddati farq qilishi mumkin (masalan test boshqa
    guruhdan nusxalanganda manba muddati bilan kelgan) — shunda mavzuda
    "muddatsiz" ko'rinsa ham test yopilib qolardi. */
export function effectiveTopicDeadline(markerDeadline: string | null, items: TeacherContentRecord[]): string | null {
  const graded = items.filter((i) => i.type === "exam" || i.type === "assignment")
  if (!graded.length) return markerDeadline
  let earliest: string | null = null
  for (const item of graded) {
    if (!item.deadline) continue
    if (earliest === null || new Date(item.deadline).getTime() < new Date(earliest).getTime()) earliest = item.deadline
  }
  return earliest
}

/** Admin: mavzuning barcha qatorlariga (marker, test, topshiriq, resurslar —
    qaysi o'qituvchi ID'sida bo'lmasin) bir xil muddat qo'yadi; null — muddatsiz. */
export async function setTopicDeadline(topicKey: string, deadline: string | null): Promise<number> {
  const [result] = await pool.query<mysql.ResultSetHeader>(
    "UPDATE lms_teacher_content SET deadline = ? WHERE topic_key = ?",
    [deadline ? toMysqlDate(new Date(deadline)) : null, topicKey]
  )
  return result.affectedRows
}

/** Mavzuni butunlay o'chiradi — o'qituvchining shu topicKey'dagi barcha
    qatorlari (marker ham, resurslar ham) serverda bir yo'la. Avval klient
    har bir qismni alohida o'chirardi: bittasi muvaffaqiyatsiz bo'lsa marker'siz
    "yetim" qismlar qolib, o'qituvchida ko'rinmas, talabada esa ko'rinar edi. */
export async function deleteTopicContent(topicKey: string, teacherUserId: number): Promise<number> {
  const items = await listTeacherContent({ topicKey, teacherUserId })
  for (const item of items) await deleteTeacherContent(item.id)
  return items.length
}

/** O'qituvchi kontentini noto'g'ri (vaqtinchalik) ID'dan haqiqiy ID'ga
    ko'chiradi. OAuth login'da HEMIS xodim qidiruvi yiqilsa, ID OAuth akkaunt
    ID'siga tushib qolar edi — o'sha sessiyadagi mavzular keyin domlada
    ko'rinmay (o'chirib ham bo'lmay), talabada esa qolib ketardi.
    `fromId` haqiqiy xodim ID'si bo'lsa (katalogda bor) — tegilmaydi, boshqa
    domlaning kontentini tasodifan olib qo'ymaslik uchun. */
export async function reassignTeacherContent(fromId: number, toId: number): Promise<number> {
  if (!fromId || !toId || fromId === toId) return 0
  const [dir] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT 1 FROM hemis_employees_directory WHERE hemis_id = ? LIMIT 1",
    [fromId]
  )
  if (dir.length) return 0
  const [result] = await pool.query<mysql.ResultSetHeader>(
    "UPDATE lms_teacher_content SET teacher_user_id = ? WHERE teacher_user_id = ?",
    [toId, fromId]
  )
  return result.affectedRows
}

/** Mavzuning mashg'ulot turi — marker (kind='topic') qatoridan, marker yo'q
    bo'lsa turi belgilangan birinchi qismdan olinadi. Talaba ro'yxatlari shu
    bo'yicha (qism darajasida emas) filtrlanadi: turi yozilmay qolgan bitta
    qism (masalan almashtirilgan fayl) mavzuni ikkiga bo'lib, "Boshqa
    materiallar"da alohida "arvoh" mavzu hosil qilmasligi uchun. */
export function topicTrainingType(items: TeacherContentRecord[]): string | null {
  const marker = items.find((i) => i.type === "mavzu" && i.kind === "topic")
  if (marker) return marker.trainingType?.trim() || null
  return items.find((i) => i.trainingType?.trim())?.trainingType?.trim() || null
}

/* ── Talaba topshirgan ishlar ──────────────────────────────────────── */
export interface SubmissionRecord {
  id: number
  contentId: number
  studentUserId: number
  studentFullName: string
  groupId: number | null
  file: ContentFile | null
  comment: string | null
  submittedAt: string
  grade: number | null
  feedback: string | null
  gradedAt: string | null
  gradedByUserId: number | null
  answers: number[] | null
  autoGraded: boolean
  attemptsUsed: number
  questionIds: number[] | null
  optionPerms: Record<number, number[]> | null
  retakeGranted: boolean
  retakeGrantedAt: string | null
  /** Yuborilgan paytdagi guruh ro'yxatidagi raqami (davomat jurnali tartibi) */
  rosterNumber: number | null
}

function parseOptionPerms(value: unknown): Record<number, number[]> | null {
  if (value == null) return null
  try {
    const obj: unknown = typeof value === "string" ? JSON.parse(value) : value
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const result: Record<number, number[]> = {}
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        if (Array.isArray(v)) result[Number(k)] = v.map(Number)
      }
      return result
    }
  } catch { /* ignore */ }
  return null
}

function mapSubmissionRow(row: mysql.RowDataPacket): SubmissionRecord {
  return {
    id: Number(row.id),
    contentId: Number(row.content_id),
    studentUserId: Number(row.student_user_id),
    studentFullName: String(row.student_full_name),
    groupId: row.group_id == null ? null : Number(row.group_id),
    file: row.file_name
      ? {
          name: String(row.file_name),
          originalName: String(row.original_name),
          mimeType: String(row.mime_type),
          size: Number(row.file_size),
          relativePath: String(row.relative_path),
          url: `/api/teaching/submissions/${Number(row.id)}/file`,
        }
      : null,
    comment: row.comment ?? null,
    submittedAt: fromMysqlDate(row.submitted_at),
    grade: row.grade == null ? null : Number(row.grade),
    feedback: row.feedback ?? null,
    gradedAt: row.graded_at ? fromMysqlDate(row.graded_at) : null,
    gradedByUserId: row.graded_by_user_id == null ? null : Number(row.graded_by_user_id),
    answers: parseAnswers(row.answers),
    autoGraded: Boolean(row.auto_graded),
    attemptsUsed: row.attempts_used == null ? 1 : Number(row.attempts_used),
    questionIds: parseAnswers(row.question_ids),
    optionPerms: parseOptionPerms(row.option_perms),
    retakeGranted: row.active_grant_id != null,
    retakeGrantedAt: row.active_grant_at ? fromMysqlDate(row.active_grant_at) : null,
    rosterNumber: row.roster_number == null ? null : Number(row.roster_number),
  }
}

function parseAnswers(value: unknown): number[] | null {
  if (value == null) return null
  if (Array.isArray(value)) return value.map((v) => Number(v))
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed.map((v) => Number(v)) : null
    } catch {
      return null
    }
  }
  return null
}

export interface UpsertSubmissionInput {
  contentId: number
  studentUserId: number
  studentFullName: string
  groupId: number | null
  comment?: string | null
  file?: ContentFile | null
  /** Baholangan ishni keyingi urinishda qayta yuklash — attempts_used bittaga oshadi */
  nextAttempt?: boolean
}

/** Talaba ishni (qayta) topshirganda yozadi — qayta topshirilsa, avvalgi baho tozalanadi. */
export async function upsertSubmission(input: UpsertSubmissionInput): Promise<SubmissionRecord> {
  await pool.query(
    `INSERT INTO lms_submissions
      (content_id, student_user_id, student_full_name, group_id,
       file_name, original_name, mime_type, file_size, relative_path, public_url, comment, submitted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON DUPLICATE KEY UPDATE
       student_full_name = VALUES(student_full_name),
       file_name         = VALUES(file_name),
       original_name     = VALUES(original_name),
       mime_type         = VALUES(mime_type),
       file_size         = VALUES(file_size),
       relative_path     = VALUES(relative_path),
       public_url        = VALUES(public_url),
       comment           = VALUES(comment),
       submitted_at      = CURRENT_TIMESTAMP,
       grade             = NULL,
       feedback          = NULL,
       graded_at         = NULL,
       graded_by_user_id = NULL,
       attempts_used     = attempts_used + ?`,
    [
      input.contentId,
      input.studentUserId,
      input.studentFullName,
      input.groupId,
      input.file?.name ?? null,
      input.file?.originalName ?? null,
      input.file?.mimeType ?? null,
      input.file?.size ?? null,
      input.file?.relativePath ?? null,
      input.file?.url ?? null,
      input.comment?.trim() || null,
      input.nextAttempt ? 1 : 0,
    ]
  )
  const submission = await getSubmissionForStudent(input.contentId, input.studentUserId)
  if (!submission) throw new Error("Topshiriq saqlanmadi")
  return submission
}

/** Talaba baholanmagan ishini o'zi o'chiradi (xato fayl yuklagan) — yozuv,
    saqlangan fayl va antiplagiat natijasi */
export async function deleteSubmission(submission: SubmissionRecord): Promise<void> {
  await pool.query("DELETE FROM lms_plagiarism_checks WHERE submission_id = ?", [submission.id])
  await pool.query("DELETE FROM lms_submissions WHERE id = ?", [submission.id])
  removeStoredFile(submission.file?.relativePath)
}

/** Talabaning ro'yxat raqamini ishga yozadi (yuborilgandan keyin fonda) */
export async function setSubmissionRosterNumber(submissionId: number, rosterNumber: number): Promise<void> {
  await pool.query("UPDATE lms_submissions SET roster_number = ? WHERE id = ?", [rosterNumber, submissionId])
}

/* Faol qayta urinish ruxsati: 'active' va muddati (2-qayta topshirishda
   bo'ladi) o'tmagan. Vaqt Node'dan — retakeStore.activeGrantSql bilan bir xil. */
const ACTIVE_GRANT_JOIN = `LEFT JOIN lms_exam_retake_grants g
       ON g.content_id = s.content_id AND g.student_user_id = s.student_user_id AND g.status = 'active'
      AND (g.expires_at IS NULL OR g.expires_at > ?)`

export async function listSubmissions(contentId: number): Promise<SubmissionRecord[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT s.*, g.id AS active_grant_id, g.granted_at AS active_grant_at
     FROM lms_submissions s
     ${ACTIVE_GRANT_JOIN}
     WHERE s.content_id = ?
     ORDER BY s.submitted_at DESC`,
    [toMysqlDate(new Date()), contentId]
  )
  return rows.map(mapSubmissionRow)
}

export async function getSubmissionForStudent(contentId: number, studentUserId: number): Promise<SubmissionRecord | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT s.*, g.id AS active_grant_id, g.granted_at AS active_grant_at
     FROM lms_submissions s
     ${ACTIVE_GRANT_JOIN}
     WHERE s.content_id = ? AND s.student_user_id = ?`,
    [toMysqlDate(new Date()), contentId, studentUserId]
  )
  return rows.length ? mapSubmissionRow(rows[0]) : null
}

/** Talabaning berilgan ishlardagi o'z natijalari — Imtihonlar sahifasi har bir
    karta uchun alohida so'rov yubormasin */
export async function listStudentSubmissions(studentUserId: number, contentIds: number[]): Promise<SubmissionRecord[]> {
  if (!contentIds.length) return []
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT s.*, g.id AS active_grant_id, g.granted_at AS active_grant_at
     FROM lms_submissions s
     ${ACTIVE_GRANT_JOIN}
     WHERE s.student_user_id = ? AND s.content_id IN (?)`,
    [toMysqlDate(new Date()), studentUserId, contentIds]
  )
  return rows.map(mapSubmissionRow)
}

export async function getSubmissionById(id: number): Promise<SubmissionRecord | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>("SELECT * FROM lms_submissions WHERE id = ?", [id])
  return rows.length ? mapSubmissionRow(rows[0]) : null
}

export async function gradeSubmission(
  id: number,
  gradedByUserId: number,
  grade: number,
  feedback?: string | null
): Promise<SubmissionRecord | null> {
  await pool.query(
    "UPDATE lms_submissions SET grade = ?, feedback = ?, graded_at = CURRENT_TIMESTAMP, graded_by_user_id = ? WHERE id = ?",
    [grade, feedback?.trim() || null, gradedByUserId, id]
  )
  return getSubmissionById(id)
}

/* ── Talaba progress: video/audio pozitsiyasi va hujjat sahifalari ──── */
export interface ContentProgress {
  contentId: number
  studentUserId: number
  maxPositionSeconds: number
  durationSeconds: number | null
  pagesRead: number[]
  totalPages: number | null
  completed: boolean
  completedAt: string | null
}

function mapProgressRow(row: mysql.RowDataPacket): ContentProgress {
  return {
    contentId: Number(row.content_id),
    studentUserId: Number(row.student_user_id),
    maxPositionSeconds: Number(row.max_position_seconds),
    durationSeconds: row.duration_seconds == null ? null : Number(row.duration_seconds),
    pagesRead: parsePagesRead(row.pages_read),
    totalPages: row.total_pages == null ? null : Number(row.total_pages),
    completed: Boolean(row.completed),
    completedAt: row.completed_at ? fromMysqlDate(row.completed_at) : null,
  }
}

function parsePagesRead(value: unknown): number[] {
  if (value == null) return []
  if (Array.isArray(value)) return value.map((v) => Number(v))
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed.map((v) => Number(v)) : []
    } catch {
      return []
    }
  }
  return []
}

export async function getContentProgress(contentId: number, studentUserId: number): Promise<ContentProgress | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT * FROM lms_content_progress WHERE content_id = ? AND student_user_id = ?",
    [contentId, studentUserId]
  )
  return rows.length ? mapProgressRow(rows[0]) : null
}

export interface UpsertContentProgressInput {
  contentId: number
  studentUserId: number
  positionSeconds?: number
  durationSeconds?: number
  pagesRead?: number[]
  totalPages?: number
  forceCompleted?: boolean
}

/** Talaba video/audio/hujjat ko'rish jarayonini yangilaydi — pozitsiya va sahifalar faqat ortib boradi. */
// Server-side anti-cheat: a single progress update can't advance the
// watched position by more than this many seconds beyond what was already
// recorded. Legitimate playback saves progress every ~5s (see
// LockedMediaPlayer's SAVE_INTERVAL_MS), even at 2x speed that's ~10s of
// real progress per save — this cap gives generous slack for network
// jitter/buffering without letting a forged request (e.g. a raw fetch()
// from devtools claiming positionSeconds near the end) fake full playback.
const MAX_POSITION_JUMP_SECONDS = 30

export async function upsertContentProgress(input: UpsertContentProgressInput): Promise<ContentProgress> {
  const existing = await getContentProgress(input.contentId, input.studentUserId)
  const priorMax = existing?.maxPositionSeconds ?? 0
  const durationSeconds = input.durationSeconds ?? existing?.durationSeconds ?? null

  let reportedPosition = input.positionSeconds ?? 0
  if (durationSeconds != null) reportedPosition = Math.min(reportedPosition, durationSeconds)
  // Ignore (don't ratchet up on) implausible forward jumps rather than trusting them outright.
  const maxPositionSeconds = reportedPosition > priorMax + MAX_POSITION_JUMP_SECONDS
    ? priorMax
    : Math.max(priorMax, reportedPosition)

  const totalPages = input.totalPages ?? existing?.totalPages ?? null
  const pagesRead = Array.from(new Set([...(existing?.pagesRead ?? []), ...(input.pagesRead ?? [])])).sort((a, b) => a - b)

  // "completed" is derived from objective, server-tracked progress whenever
  // one exists (watched duration or pages read) — the client's own
  // `completed: true` flag is trusted only for content with neither signal
  // (e.g. a plain downloadable guide), since there's nothing else to verify
  // it against. This closes the gap where a forged request could otherwise
  // mark a video/document "done" without ever actually watching/reading it.
  let completed = existing?.completed ?? false
  if (durationSeconds != null) {
    completed = maxPositionSeconds >= durationSeconds - 2
  } else if (totalPages != null) {
    completed = pagesRead.length >= totalPages
  } else if (input.forceCompleted) {
    completed = true
  }

  await pool.query(
    `INSERT INTO lms_content_progress
      (content_id, student_user_id, max_position_seconds, duration_seconds, pages_read, total_pages, completed, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       max_position_seconds = VALUES(max_position_seconds),
       duration_seconds     = VALUES(duration_seconds),
       pages_read           = VALUES(pages_read),
       total_pages          = VALUES(total_pages),
       completed            = VALUES(completed),
       completed_at         = VALUES(completed_at)`,
    [
      input.contentId,
      input.studentUserId,
      maxPositionSeconds,
      durationSeconds,
      pagesRead.length ? JSON.stringify(pagesRead) : null,
      totalPages,
      completed ? 1 : 0,
      completed && !existing?.completed ? new Date() : existing?.completedAt ? toMysqlDate(new Date(existing.completedAt)) : null,
    ]
  )

  const result = await getContentProgress(input.contentId, input.studentUserId)
  if (!result) throw new Error("Progress saqlanmadi")
  return result
}

/* ── Jurnal uchun bulk so'rovlar ─────────────────────────────────────── */
export async function getProgressBulk(
  contentIds: number[],
  studentIds: number[]
): Promise<{ contentId: number; studentUserId: number; completed: boolean }[]> {
  if (!contentIds.length || !studentIds.length) return []
  const ph = (arr: number[]) => arr.map(() => "?").join(",")
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT content_id, student_user_id, completed FROM lms_content_progress
     WHERE content_id IN (${ph(contentIds)}) AND student_user_id IN (${ph(studentIds)})`,
    [...contentIds, ...studentIds]
  )
  return rows.map(r => ({
    contentId: Number(r.content_id),
    studentUserId: Number(r.student_user_id),
    completed: Boolean(r.completed),
  }))
}

export async function getSubmissionsBulk(
  contentIds: number[],
  studentIds: number[]
): Promise<{ contentId: number; studentUserId: number; grade: number | null; submittedAt: number }[]> {
  if (!contentIds.length || !studentIds.length) return []
  const ph = (arr: number[]) => arr.map(() => "?").join(",")
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT content_id, student_user_id, grade, submitted_at FROM lms_submissions
     WHERE content_id IN (${ph(contentIds)}) AND student_user_id IN (${ph(studentIds)})`,
    [...contentIds, ...studentIds]
  )
  return rows.map(r => ({
    contentId: Number(r.content_id),
    studentUserId: Number(r.student_user_id),
    grade: r.grade !== null && r.grade !== undefined ? Number(r.grade) : null,
    submittedAt: r.submitted_at ? new Date(r.submitted_at).getTime() : 0,
  }))
}

/** Berilganlardan kamida bitta talaba topshirgan kontentlar */
export async function contentIdsWithSubmissions(contentIds: number[]): Promise<Set<number>> {
  if (!contentIds.length) return new Set()
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT DISTINCT content_id FROM lms_submissions WHERE content_id IN (?)",
    [contentIds]
  )
  return new Set(rows.map(r => Number(r.content_id)))
}

/* ── Baholanmagan ishlar — o'qituvchi qaysi guruh/fan/topshiriqda yangi
   ish borligini bir qarashda ko'rishi uchun (yakunlangan topshiriq —
   baholab bo'lmaydi, hisobga kirmaydi). ─────────────────────────────── */
export interface PendingGradingItem {
  contentId: number
  title: string
  groupId: number | null
  groupName: string | null
  subjectName: string
  count: number
  lastStudent: string | null
  lastAt: string | null
}

export async function getPendingGrading(teacherUserId: number): Promise<PendingGradingItem[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT c.id AS content_id, c.title, c.group_id, c.subject_name, g.name AS group_name,
            COUNT(*) AS n, MAX(s.submitted_at) AS last_at,
            SUBSTRING_INDEX(GROUP_CONCAT(s.student_full_name ORDER BY s.submitted_at DESC SEPARATOR '\\n'), '\\n', 1) AS last_student
     FROM lms_submissions s
     JOIN lms_teacher_content c ON c.id = s.content_id
     LEFT JOIN lms_groups g ON g.id = c.group_id
     WHERE c.teacher_user_id = ? AND c.type = 'assignment' AND c.is_active = 1 AND s.grade IS NULL
     GROUP BY c.id, c.title, c.group_id, c.subject_name, g.name
     ORDER BY last_at DESC`,
    [teacherUserId]
  )
  // Baholash sahifasidagi guruh tanlovi bilan bir xil — kunduzgi guruh chiqmasin
  return rows.filter(r => r.group_name == null || isMasofaviyGroupName(String(r.group_name))).map(r => ({
    contentId: Number(r.content_id),
    title: String(r.title ?? ""),
    groupId: r.group_id != null ? Number(r.group_id) : null,
    groupName: r.group_name != null ? String(r.group_name) : null,
    subjectName: String(r.subject_name ?? ""),
    count: Number(r.n) || 0,
    lastStudent: r.last_student ? String(r.last_student) : null,
    lastAt: r.last_at ? new Date(r.last_at).toISOString() : null,
  }))
}

/* ── Davriy baholar (ON, YN) ─────────────────────────────────────────── */
export async function getPeriodGrades(
  groupId: number,
  subjectName: string
): Promise<{ studentUserId: number; gradeType: string; grade: number | null; updatedAt: number }[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT student_user_id, grade_type, grade, updated_at FROM lms_period_grades
     WHERE group_id = ? AND LOWER(subject_name) = LOWER(?)`,
    [groupId, subjectName]
  )
  return rows.map(r => ({
    studentUserId: Number(r.student_user_id),
    gradeType: String(r.grade_type),
    grade: r.grade !== null && r.grade !== undefined ? Number(r.grade) : null,
    updatedAt: r.updated_at ? new Date(r.updated_at).getTime() : 0,
  }))
}

export async function upsertPeriodGrade(
  groupId: number,
  subjectName: string,
  studentUserId: number,
  gradeType: string,
  grade: number | null,
  teacherUserId: number
): Promise<void> {
  await pool.query(
    `INSERT INTO lms_period_grades (group_id, subject_name, student_user_id, grade_type, grade, teacher_user_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE grade = VALUES(grade), teacher_user_id = VALUES(teacher_user_id), updated_at = CURRENT_TIMESTAMP`,
    [groupId, subjectName, studentUserId, gradeType, grade, teacherUserId]
  )
}
