import { JWT_SECRET } from "../config/secrets"
import fs from "fs"
import os from "os"
import path from "path"
import { execFile } from "child_process"
import { convertWithLibreOffice } from "../services/officeConvert"
import jwt from "jsonwebtoken"
import express, { Router, Response } from "express"
import { authMiddleware, requireRole, AuthRequest, AuthUser, withFixedGroupId } from "../middleware/auth"
import { pool } from "../services/db"
import { createNotification, notifySafe, bumpGroupedSafe, studentOwnersInGroups, adminOwnersFor, type NotificationType } from "../services/notificationStore"
import { parseNumber } from "../services/meetingStore"
import { syncTeacherFromHemis, employeeTeachesGroup, fetchTeacherGroupsForYear, fetchTeacherSubjectsFromSchedule, fetchTeacherGroupsFromSchedule } from "./hemis"
import {
  type ContentType,
  type ContentFile,
  type TeacherContentRecord,
  type UpdateContentInput,
  contentStatus,
  teacherUserId,
  studentUserId,
  teachingUploadsDir,
  submissionUploadsDir,
  privateStorageRoot,
  questionImagesDir,
  sanitizeFilename,
  storedFilePath,
  storedUploadName,
  safeMimeType,
  getTeacherGroupIds,
  getTeacherGroups,
  getGroupById,
  upsertGroups,
  addTeacherGroups,
  getTeacherSubjects,
  getTeacherSchedule,
  listTeacherContent,
  getTeacherContent,
  createTeacherContent,
  updateTeacherContent,
  deleteTeacherContent,
  addContentFile,
  getContentFile,
  removeContentFile,
  upsertSubmission,
  setSubmissionRosterNumber,
  deleteSubmission,
  removeStoredFile,
  listSubmissions,
  getSubmissionForStudent,
  listStudentSubmissions,
  getSubmissionById,
  getProgressBulk,
  getSubmissionsBulk,
  upsertPeriodGrade,
  gradeSubmission,
  getContentProgress,
  upsertContentProgress,
  isTopicReopened,
  applyTopicReopen,
  findTopicMarker,
  setTopicReopen,
  updateTopicItems,
  deleteTopicContent,
  duplicateTeacherContent,
  contentSlot,
  findTopicMarkers,
  mergeDuplicateTopicsInGroup,
  topicTrainingType,
  NO_TRAINING_TYPE,
  getPendingGrading,
  isControlExam,
  ORALIQ_SLOTS,
  teacherTrainingTypes,
  syncTaskMaxScore,
  type ContentProgress,
  type SubmissionRecord,
} from "../services/teachingStore"
import {
  computePeriodCells, computeMiCells, normalizeGrade, gradeBudget, budgetError, journalScale,
  slotPoints, PART_TOTAL, GRADE_PARTS, LECTURE_PART, MUSTAQIL_CONTROL,
} from "../services/periodGrades"
import { buildGradeJournal } from "../services/gradeJournal"
import { SINOV_GROUP_ID, SINOV_SUBJECT } from "../services/sinovIds"
import { getAccessibilityProfile, NO_ACCESSIBILITY } from "../services/accessibilityStore"
import {
  listQuestions,
  replaceQuestions,
  countQuestions,
  submitExamAnswers,
  saveExamSession,
  getExamSession,
  deleteExamSession,
  buildOptionPerms,
  type QuestionDifficulty,
  type ExamQuestion,
  type AdaptiveState,
  getAdaptiveState,
  saveAdaptiveState,
  nextAdaptiveDifficulty,
  pickAdaptiveQuestion,
  finalizeAdaptiveExam,
  recordExamViolation,
  getTabLeaveState,
  getExamViolationsSummary,
  listStudentViolations,
  getStudentViolationCounts,
  isExamPassed,
  type ViolationType,
} from "../services/examStore"
import {
  type AttendanceStatus,
  type AttendanceRecordInput,
  getGroupRoster,
  getJournalRoster,
  rosterNumberIn,
  sortByFullName,
  saveAttendance,
  getAttendanceForGroupDate,
  getSavedTrainingTypes,
  normalizeTrainingType,
  getGroupAttendanceHistory,
  getStudentAttendance,
  getGroupSessions,
  getStudentSessions,
  todayDateOnly,
  isAttendanceSheetSaved,
  getLatestEditRequest,
  createEditRequest,
  getAttendanceMonth,
} from "../services/attendanceStore"
import {
  type GradeRecordInput,
  saveGrade,
  getGradeForGroupDate,
  getGroupGradeHistory,
} from "../services/gradeStore"
import { getActiveRetakeGrant, getActiveGrantKeys, getMyActiveGrants, secondRetakeUsedIds, consumeRetakeGrant, grantRetakesForContent, revokeRetakeGrant } from "../services/retakeStore"
import {
  reopenWindow,
  REOPEN_WINDOW_DAYS,
  SECOND_RETAKE_DAYS,
  listReopenRequestsForContent,
  listReopenRequestsForTeacher,
  createReopenRequest,
  getReopenRequest,
  setReopenRequestStatus,
} from "../services/reopenRequestStore"
import { isAdminUser } from "./admin"
import { logAudit } from "../services/auditLog"
import { syncTopicToGroups } from "../services/topicSync"
import { teacherCertificate, markCertificateSeen, certificateDisplayName, getCustomTemplate } from "../services/certificateStore"
import { isSafeFileName, resolveInside, existingFileInside, escapeLike } from "../services/safePath"
import { getTelegramConfig } from "../services/telegramConfig"

const router = Router()
const MAX_UPLOAD_BYTES = Number(process.env.LOCAL_RESOURCE_MAX_BYTES || 2 * 1024 * 1024 * 1024)
const ALLOWED_EXTENSIONS = new Set([
  ".mp4", ".webm", ".mov", ".mkv", ".avi",
  ".mp3", ".wav", ".m4a", ".ogg", ".aac",
  ".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx", ".txt", ".rtf",
  ".zip", ".rar", ".7z",
  ".jpg", ".jpeg", ".png", ".gif", ".webp",
])

/* Mavzu bo'limlari: Video va Audio'ga faqat o'z turidagi fayl (brauzerning
   accept filtri sudrab tashlangan faylga ishlamaydi — Word video sifatida
   saqlanib qolgan holat bo'lgan). Qolgan bo'limlar ALLOWED_EXTENSIONS bilan. */
const MEDIA_KIND_EXTENSIONS: Record<string, { exts: Set<string>; label: string }> = {
  video_lesson: { exts: new Set([".mp4", ".webm", ".mov", ".mkv", ".avi"]), label: "video (MP4, MOV, WEBM, MKV, AVI)" },
  audio: { exts: new Set([".mp3", ".wav", ".m4a", ".ogg", ".aac"]), label: "audio (MP3, WAV, M4A, OGG, AAC)" },
}

export function mediaKindFileError(kind: string | null | undefined, filename: string): string | null {
  const rule = kind ? MEDIA_KIND_EXTENSIONS[kind] : undefined
  if (!rule) return null
  const ext = path.extname(filename || "").toLowerCase()
  return rule.exts.has(ext) ? null : `Bu bo'limga faqat ${rule.label} fayl yuklanadi`
}

/** Test/topshiriq maksimal bali: 0 (= 100) dan 100 gacha */
export function maxScoreError(value: number | null | undefined): string | null {
  if (value == null) return null
  return Number.isFinite(value) && value >= 0 && value <= 100 ? null : "Maksimal ball 0 dan 100 gacha bo'lishi kerak (0 — 100 ball)"
}

/* ── kichik yordamchilar ──────────────────────────────────────────── */
function textValue(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

const CONTENT_TYPES: ContentType[] = ["lesson", "assignment", "exam", "mavzu", "kurs-topshiriq", "kalendar", "malumot"]
const EXAM_PASS_RATIO = 0.6   // 60% — test o'tish chegarasi (keyingi mavzuni ochish uchun)

// Institut baholash tuzilishi: amaliyot 35 (JN + amaliyotdan mustaqil ishlar)
// + ma'ruza 35 (ON1 + ON2 + ma'ruzadan mustaqil ishlar) = 70 (joriy), YN 30
// → jami 100 (jurnal: services/gradeJournal.ts). Telegram xabaridagi
// maksimallar jurnal sahifasidan keladi; bu — eski standart zaxira.
const GRADE_SCALE = { jn: 35, on1: 17, on2: 18, mi: 0, yn: 30 } as const

/* Oraliq nazoratni faqat shu fandan ma'ruza o'qiydigan o'qituvchi o'tkazadi.
   Turi HEMIS jadvali va o'qituvchining mavzularidan aniqlanadi; hech narsa
   topilmasa (jadval hali sinxronlanmagan) — to'xtatilmaydi. */
async function teachesLecture(tId: number, groupId: number, subjectName: string): Promise<boolean> {
  const types = await teacherTrainingTypes(tId, groupId, subjectName)
  return types.size === 0 || types.has("Ma'ruza")
}
const LECTURE_ONLY_MESSAGE = "Oraliq nazoratni faqat shu guruhga bu fandan ma'ruza o'qiydigan o'qituvchi o'tkazadi"

/** Shu guruh+fanda shu o'rindagi (ON1/ON2) boshqa faol oraliq (test yoki topshiriq) bormi */
async function oraliqSlotTaken(groupId: number, subjectName: string, slot: string, exceptId?: number): Promise<TeacherContentRecord | null> {
  const items = await listTeacherContent({ groupId, subjectName, isActive: true })
  return items.find((c) => isOraliqItem(c) && c.kind === slot && c.id !== exceptId) ?? null
}

/** Mustaqil ish nazorati — oraliq bilan bir joyda (Nazoratlar) yaratiladi, mavzusiz */
function isMustaqilControlItem(c: { type: ContentType | null; controlType: string | null }): boolean {
  return (c.type === "exam" || c.type === "assignment") && c.controlType === MUSTAQIL_CONTROL
}

/** Oraliq nazorat test yoki topshiriq ko'rinishida bo'ladi */
function isOraliqItem(c: { type: ContentType | null; controlType: string | null }): boolean {
  return (c.type === "exam" || c.type === "assignment") && c.controlType === "oraliq"
}

/** Ball qo'yiladigan ish: oraliq yoki ball berilgan mustaqil ish. Bunday
    topshiriq bir marta baholangach qayta yuklanmaydi (baho o'chib ketmasin). */
function isScoredWork(c: TeacherContentRecord): boolean {
  return c.controlType === "oraliq" || (c.gradePoints != null && c.gradePoints > 0)
}

/** Yangi/tahrirlangan oraliq yoki mustaqil ish ma'ruza/amaliyot 35 baliga
    sig'adimi — sig'masa xato matni */
async function checkGradeBudget(candidate: TeacherContentRecord): Promise<string | null> {
  const content = await listTeacherContent({ groupId: candidate.groupId, subjectName: candidate.subjectName })
  return budgetError(content, candidate)
}

function safeContentType(value: string): ContentType | null {
  return (CONTENT_TYPES as string[]).includes(value) ? (value as ContentType) : null
}

function isValidDate(value: string): boolean {
  return !Number.isNaN(new Date(value).getTime())
}

function fullNameOf(user?: AuthUser) {
  return (
    textValue(user?.fullName) ||
    textValue(user?.username) ||
    textValue(user?.employeeProfile?.full_name) ||
    textValue(user?.employeeProfile?.name) ||
    "Foydalanuvchi"
  )
}

function studentGroupId(user?: AuthUser): number | null {
  return parseNumber(user?.groupId)
}

interface ContentMeta {
  type: ContentType | null
  groupId: number | null
  subjectName: string
  topicKey: string
  title: string
  description: string
  kind: string
  trainingType: string
  controlType: string
  resourceType: string
  meetingLink: string
  availableFrom: string
  deadline: string
  maxScore: number | null
  attemptsCount: number | null
  questionDisplayCount: number | null
  language: string
  isAdaptive: boolean
  completionPoints: number | null
  gradePoints: number | null
  gradePart: string
  durationMinutes: number | null
  trainingLoad: number | null
  lessonDate: string
  delivered: boolean
}

function boolValue(value: unknown): boolean {
  return value === true || value === "true" || value === "1" || value === 1
}

function readContentMeta(source: Record<string, unknown>): ContentMeta {
  return {
    type: safeContentType(textValue(source.type)),
    groupId: numberValue(source.groupId ?? source.group_id),
    subjectName: textValue(source.subjectName ?? source.subject_name),
    topicKey: textValue(source.topicKey ?? source.topic_key),
    title: textValue(source.title),
    description: textValue(source.description),
    kind: textValue(source.kind),
    trainingType: textValue(source.trainingType ?? source.training_type),
    controlType: textValue(source.controlType ?? source.control_type),
    resourceType: textValue(source.resourceType ?? source.resource_type),
    meetingLink: textValue(source.meetingLink ?? source.meeting_link),
    availableFrom: textValue(source.availableFrom ?? source.available_from),
    deadline: textValue(source.deadline),
    maxScore: numberValue(source.maxScore ?? source.max_score),
    attemptsCount: numberValue(source.attemptsCount ?? source.attempts_count),
    questionDisplayCount: numberValue(source.questionDisplayCount ?? source.question_display_count),
    language: textValue(source.language),
    isAdaptive: boolValue(source.isAdaptive ?? source.is_adaptive),
    completionPoints: numberValue(source.completionPoints ?? source.completion_points),
    gradePoints: numberValue(source.gradePoints ?? source.grade_points),
    gradePart: textValue(source.gradePart ?? source.grade_part),
    durationMinutes: numberValue(source.durationMinutes ?? source.duration_minutes),
    trainingLoad: numberValue(source.trainingLoad ?? source.training_load),
    lessonDate: textValue(source.lessonDate ?? source.lesson_date),
    delivered: boolValue(source.delivered),
  }
}

/** Talaba kartasida qaysi fan va kimniki ekani ko'rinsin — o'qituvchi ismi
    xodimlar katalogidan, bitta so'rov bilan */
async function withTeacherNames<T extends TeacherContentRecord>(items: T[]): Promise<(T & { teacherName: string | null })[]> {
  const ids = [...new Set(items.map((i) => i.teacherUserId))]
  if (!ids.length) return []
  const [rows] = await pool.query<import("mysql2").RowDataPacket[]>(
    "SELECT hemis_id, full_name FROM hemis_employees_directory WHERE hemis_id IN (?)", [ids]
  )
  const names = new Map(rows.map((r) => [Number(r.hemis_id), String(r.full_name)]))
  return items.map((i) => ({ ...i, teacherName: names.get(i.teacherUserId) ?? null }))
}

function presentForStudent(item: TeacherContentRecord): TeacherContentRecord {
  if (item.status !== "locked") return item
  // Dedline ochilmaguncha talaba kontent tafsilotini va faylini ko'ra olmaydi
  return { ...item, description: null, file: null }
}

/** Admin bergan faol qayta urinish ruxsati imtihon yozuvining o'ziga
    belgilanadi — topshirmagan talaba ham (masalan oraliqqa kelmagan)
    muddati o'tgan imtihonni "Boshlash" tugmasi bilan ocha olsin. */
async function applyMyRetakeGrants(items: TeacherContentRecord[], sId: number): Promise<(TeacherContentRecord & { retakeGranted?: boolean; retakeRound?: number; retakeUntil?: string | null })[]> {
  const examIds = items.filter((i) => i.type === "exam" || (i.type === "assignment" && (i.controlType === "oraliq" || i.controlType === MUSTAQIL_CONTROL))).map((i) => i.id)
  if (!examIds.length) return items
  const grants = await getMyActiveGrants(examIds, sId)
  if (!grants.size) return items
  // 2-qayta topshirish ruxsatining o'z muddati bor — talaba kartasida ko'rinadi
  return items.map((i) => {
    const g = grants.get(i.id)
    return g ? { ...i, retakeGranted: true, retakeRound: g.round, retakeUntil: g.expiresAt } : i
  })
}

/** Test muddat (yoki 2-qayta topshirish ruxsati) tugashidan oldin boshlangan
    bo'lsa, topshirishda ruxsat shu vaqtgacha hisobga olinadi */
function examGraceMs(content: TeacherContentRecord): number {
  return ((content.durationMinutes && content.durationMinutes > 0 ? content.durationMinutes : 60) + 10) * 60_000
}

/* ── token-tekshiruvchi fayl endpointlari (authMiddleware'dan OLDIN) ──
   Brauzer <a href>/<video src> orqali to'g'ridan-to'g'ri token (query)
   bilan ochilishi mumkin bo'lishi kerak — shu sababli umumiy
   authMiddleware ulanishidan oldin joylashtirilgan, hemis.ts:/download
   namunasiga o'xshab. */
async function userFromRequest(req: AuthRequest): Promise<AuthUser | null> {
  if (req.user) return req.user
  const headerToken = req.headers.authorization?.startsWith("Bearer ")
    ? req.headers.authorization.split(" ")[1]
    : null
  const queryToken = textValue(req.query.token)
  const token = headerToken || queryToken
  if (!token) return null
  try {
    return await withFixedGroupId(jwt.verify(token, JWT_SECRET) as AuthUser)
  } catch {
    return null
  }
}

/** Xom oqim sifatida (multipart emas) yuborilgan faylni `storage/private/teaching` ga yozadi. */
/** O'qituvchi mavzu faylini ko'ra oladimi: o'zi yaratgan yoki shu guruhda dars beradi */
async function employeeCanViewContent(user: AuthUser, content: TeacherContentRecord): Promise<boolean> {
  const tId = teacherUserId(user)
  if (content.teacherUserId === tId) return true
  return (await getTeacherGroupIds(tId)).includes(content.groupId)
}

/** Talabaning HEMIS talaba ID raqamlari (ro'yxatda ID mos kelmasa ham topish uchun) */
function studentIdNumbersOf(user: AuthRequest["user"]): string[] {
  return [user?.studentProfile?.student_id_number, user?.hemisLogin]
    .map((v) => (v == null ? "" : String(v).trim()))
    .filter(Boolean)
}

/** Topshiriq yuborilganda shu paytdagi ro'yxat raqami (davomat jurnali tartibi)
 *  ishga yoziladi — javobdan keyin fonda, yuklashni sekinlashtirmaydi.
 *  Guruhga keyin talaba qo'shilsa ham ishdagi raqam o'zgarmaydi. */
function recordRosterNumber(content: { type: string; groupId: number | null; subjectName: string }, submissionId: number, user: AuthRequest["user"]): void {
  if (content.type !== "assignment" || content.groupId == null) return
  void getJournalRoster(content.groupId, content.subjectName)
    .then((roster) => {
      const n = rosterNumberIn(roster, studentUserId(user), studentIdNumbersOf(user))
      return n ? setSubmissionRosterNumber(submissionId, n) : undefined
    })
    .catch((err) => console.warn("[roster-number]", (err as { message?: string })?.message ?? err))
}

function receiveUploadedFile(req: AuthRequest, res: Response): Promise<ContentFile | null> {
  return new Promise((resolve) => {
    const originalName = textValue(req.query.filename || req.headers["x-file-name"]) || "fayl"
    const ext = path.extname(originalName).toLowerCase()
    if (ext && !ALLOWED_EXTENSIONS.has(ext)) {
      res.status(400).json({ success: false, message: "Bu turdagi fayl qabul qilinmaydi" })
      resolve(null)
      return
    }
    const contentLength = Number(req.headers["content-length"] || 0)
    if (contentLength > MAX_UPLOAD_BYTES) {
      res.status(413).json({ success: false, message: "Fayl hajmi ruxsat etilgan chegaradan katta" })
      resolve(null)
      return
    }

    // Semgrep: fayl nomi to'liq serverda yaratiladi (storedUploadName — vaqt + tasodifiy baytlar + ro'yxatdagi kengaytma).
    const storedName = storedUploadName(originalName, ALLOWED_EXTENSIONS)
    const relativePath = `/teaching/${storedName}`
    const absolutePath = path.join(teachingUploadsDir(), storedName) // nosemgrep
    const stream = fs.createWriteStream(absolutePath) // nosemgrep
    let written = 0
    let done = false

    function fail(status: number, message: string) {
      if (done) return
      done = true
      req.unpipe(stream)
      stream.destroy()
      fs.rm(absolutePath, { force: true }, () => undefined) // nosemgrep
      res.status(status).json({ success: false, message })
      resolve(null)
    }

    req.on("data", (chunk: Buffer) => {
      written += chunk.length
      if (written > MAX_UPLOAD_BYTES) fail(413, "Fayl hajmi ruxsat etilgan chegaradan katta")
    })
    req.on("error", () => fail(400, "Fayl yuklashda xatolik"))
    stream.on("error", () => fail(500, "Fayl saqlanmadi"))

    stream.on("finish", () => {
      if (done) return
      done = true
      resolve({
        name: storedName,
        originalName,
        mimeType: safeMimeType(originalName),
        size: written,
        relativePath,
        url: "",
      })
    })

    req.pipe(stream)
  })
}

/* Video/audio elementlar (ayniqsa iOS Safari va mobil brauzerlar) HTTP
   Range so'rovlari (masalan "Range: bytes=0-1") orqali faylni probe qiladi
   va 206 Partial Content javobini kutadi — shu qo'llab-quvvatlanmasa,
   mobil qurilmalarda video/audio umuman ochilmaydi (desktop brauzerlar
   ko'pincha shunga qaramay to'liq faylni yuklab ishlatib yuboradi). */
export function streamPrivateFile(req: AuthRequest, res: Response, relativePath: string, originalName: string, mimeType: string) {
  // Semgrep: yo'l foydalanuvchidan emas — yuklashda server yaratib bazaga yozgan nisbiy yo'l, storedFilePath() root ichida ekanini tekshiradi.
  const absolutePath = storedFilePath(privateStorageRoot(), relativePath)
  if (!absolutePath || !fs.existsSync(absolutePath)) { // nosemgrep
    res.status(404).json({ success: false, message: "Fayl topilmadi" })
    return
  }

  const stat = fs.statSync(absolutePath) // nosemgrep
  const fileSize = stat.size
  const contentType = mimeType || "application/octet-stream"
  const disposition = `inline; filename="${encodeURIComponent(originalName)}"`
  const range = req.headers.range

  res.setHeader("Accept-Ranges", "bytes")
  res.setHeader("Content-Type", contentType)
  res.setHeader("Content-Disposition", disposition)
  // Brauzer Content-Type'ni "aniqlab" HTML sifatida ijro etib yubormasin
  res.setHeader("X-Content-Type-Options", "nosniff")

  if (!range) {
    res.setHeader("Content-Length", fileSize)
    fs.createReadStream(absolutePath).pipe(res) // nosemgrep
    return
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  if (!match) {
    res.status(416).setHeader("Content-Range", `bytes */${fileSize}`).end()
    return
  }
  // "bytes=-500" — oxirgi 500 bayt (suffix); oxiri fayldan katta so'ralsa
  // (ba'zi Android/WebView pleerlari shunday so'raydi) — RFC 7233 bo'yicha
  // fayl oxirigacha qisqartiriladi, 416 qaytarilmaydi.
  let start = match[1] ? parseInt(match[1], 10) : 0
  let end = match[2] ? parseInt(match[2], 10) : fileSize - 1
  if (!match[1] && match[2]) {
    start = Math.max(0, fileSize - parseInt(match[2], 10))
    end = fileSize - 1
  }
  if (end >= fileSize) end = fileSize - 1
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
    res.status(416).setHeader("Content-Range", `bytes */${fileSize}`).end()
    return
  }

  res.status(206)
  res.setHeader("Content-Range", `bytes ${start}-${end}/${fileSize}`)
  res.setHeader("Content-Length", end - start + 1)
  fs.createReadStream(absolutePath, { start, end }).pipe(res) // nosemgrep
}

router.get("/content/:id/file", async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await userFromRequest(req)
  if (!user) {
    res.status(401).json({ success: false, message: "Token topilmadi yoki yaroqsiz" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || !content.file) {
    res.status(404).json({ success: false, message: "Fayl topilmadi" })
    return
  }

  if (user.role === "employee") {
    if (content.teacherUserId !== teacherUserId(user)) {
      res.status(403).json({ success: false, message: "Sizga ruxsat yo'q" })
      return
    }
  } else {
    const groupId = studentGroupId(user)
    if (groupId === null || groupId !== content.groupId) {
      res.status(403).json({ success: false, message: "Sizga ruxsat yo'q" })
      return
    }
    if (content.status === "locked") {
      res.status(403).json({ success: false, message: "Bu material hali ochilish vaqti kelmagan" })
      return
    }
  }

  streamPrivateFile(req, res, content.file.relativePath, content.file.originalName, content.file.mimeType)
})

const PPTX_EXTRACT_PY = `
import sys, zipfile, xml.etree.ElementTree as ET, json, re
NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
PNS = 'http://schemas.openxmlformats.org/presentationml/2006/main'
def slide_texts(z, name):
    root = ET.fromstring(z.read(name))
    blocks = []
    for sp in root.iter('{' + PNS + '}sp'):
        paras = []
        for para in sp.iter('{' + NS + '}p'):
            runs = [el.text for el in para.iter('{' + NS + '}t') if el.text and el.text.strip()]
            if runs:
                paras.append(''.join(runs))
        if paras:
            blocks.append('\\n'.join(paras))
    return '\\n\\n'.join(blocks) if blocks else ''
try:
    with zipfile.ZipFile(sys.argv[1]) as z:
        names = sorted(
            n for n in z.namelist()
            if re.match(r'ppt/slides/slide[0-9]+\\.xml$', n)
        )
        print(json.dumps({'count': len(names), 'slides': [slide_texts(z, n) for n in names]}))
except Exception as e:
    print(json.dumps({'count': 0, 'slides': [], 'error': str(e)}))
`.trim()

/* Rich PPTX extractor — extracts slide bg color, text shapes with position/size/color/font */
const PPTX_RICH_PY = `
import sys, zipfile, json, re, colorsys
from xml.etree import ElementTree as ET

NS  = 'http://schemas.openxmlformats.org/drawingml/2006/main'
PNS = 'http://schemas.openxmlformats.org/presentationml/2006/main'

DEFAULT_THEME = {
    'dk1':'#000000','lt1':'#ffffff','dk2':'#44546a','lt2':'#e7e6e6',
    'accent1':'#4472c4','accent2':'#ed7d31','accent3':'#a9d18e',
    'accent4':'#ffc000','accent5':'#5b9bd5','accent6':'#70ad47',
    'hlink':'#0563c1','folHlink':'#954f72',
}

def si(v, d=0):
    try: return int(v)
    except: return d

def load_theme(z):
    colors = dict(DEFAULT_THEME)
    try:
        xml = ET.fromstring(z.read('ppt/theme/theme1.xml'))
        cs = xml.find('.//{'+NS+'}clrScheme')
        if cs is not None:
            for child in cs:
                tag = child.tag.split('}')[-1]
                for cc in child:
                    t2 = cc.tag.split('}')[-1]
                    if t2 == 'srgbClr': colors[tag] = '#'+cc.get('val','000000').zfill(6)
                    elif t2 == 'sysClr': colors[tag] = '#'+cc.get('lastClr','000000').zfill(6)
    except: pass
    return colors

def apply_lum(hex_clr, mod=None, off=None):
    r,g,b = int(hex_clr[1:3],16)/255, int(hex_clr[3:5],16)/255, int(hex_clr[5:7],16)/255
    h,l,s = colorsys.rgb_to_hls(r,g,b)
    if mod: l *= si(mod.get('val',100000))/100000
    if off: l += si(off.get('val',0))/100000
    r,g,b = colorsys.hls_to_rgb(h,max(0,min(1,l)),s)
    return '#{:02x}{:02x}{:02x}'.format(int(r*255),int(g*255),int(b*255))

def parse_clr(el, theme):
    if el is None: return None
    sc = el.find('{'+NS+'}srgbClr')
    if sc is not None: return '#'+sc.get('val','000000').zfill(6)
    sy = el.find('{'+NS+'}sysClr')
    if sy is not None: return '#'+sy.get('lastClr','000000').zfill(6)
    sch = el.find('{'+NS+'}schemeClr')
    if sch is not None:
        base = (theme or DEFAULT_THEME).get(sch.get('val',''), DEFAULT_THEME.get(sch.get('val','')))
        if base:
            mod = sch.find('{'+NS+'}lumMod')
            off = sch.find('{'+NS+'}lumOff')
            if mod or off: return apply_lum(base, mod, off)
            return base
    return None

def first_fill_clr(root_el, theme):
    sf = root_el.find('.//{'+NS+'}solidFill')
    c = parse_clr(sf, theme)
    if c: return c
    # gradient — average first and last stop for a representative colour
    gf = root_el.find('.//{'+NS+'}gradFill')
    if gf is not None:
        stops = gf.findall('.//{'+NS+'}gs')
        if stops:
            c = parse_clr(stops[0], theme)
            if c: return c
    return None

def slide_size(z):
    try:
        prs = ET.fromstring(z.read('ppt/presentation.xml'))
        sz = prs.find('{'+PNS+'}sldSz')
        if sz is not None: return si(sz.get('cx'),9144000), si(sz.get('cy'),5143500)
    except: pass
    return 9144000, 5143500

def resolve_rel_path(base, target):
    parts = (base.rsplit('/',1)[0]+'/'+target).split('/')
    out = []
    for p in parts:
        if p == '..': out and out.pop()
        elif p and p != '.': out.append(p)
    return '/'.join(out)

def bg_from_tree(tree, ns_p, theme):
    cSld = tree.find('{'+ns_p+'}cSld')
    if cSld is None: return None
    bg_el = cSld.find('{'+ns_p+'}bg')
    if bg_el is None: return None
    # bgRef means "use master bg" — skip
    if bg_el.find('.//{'+NS+'}bgRef') is not None: return None
    return first_fill_clr(bg_el, theme)

def get_slide_bg(z, slide_name, slide_tree, theme):
    # 1. Slide's own bg
    c = bg_from_tree(slide_tree, PNS, theme)
    if c: return c
    # 2. Layout bg
    try:
        rel_path = slide_name.replace('ppt/slides/slide','ppt/slides/_rels/slide').replace('.xml','.xml.rels')
        for rel in ET.fromstring(z.read(rel_path)):
            if 'slideLayout' in rel.get('Type',''):
                layout_path = resolve_rel_path(slide_name, rel.get('Target',''))
                try:
                    lt = ET.fromstring(z.read(layout_path))
                    c = bg_from_tree(lt, PNS, theme)
                    if c: return c
                    # 3. Master bg via layout's rels
                    lrel_path = layout_path.replace('ppt/slideLayouts/slideLayout','ppt/slideLayouts/_rels/slideLayout').replace('.xml','.xml.rels')
                    for lrel in ET.fromstring(z.read(lrel_path)):
                        if 'slideMaster' in lrel.get('Type',''):
                            master_path = resolve_rel_path(layout_path, lrel.get('Target',''))
                            try:
                                mt = ET.fromstring(z.read(master_path))
                                c = bg_from_tree(mt, PNS, theme)
                                if c: return c
                            except: pass
                except: pass
    except: pass
    return '#ffffff'

def ph_key(sp):
    # (type, idx) identifying a placeholder shape, or None if not a placeholder
    nvPr = sp.find('.//{'+PNS+'}nvSpPr/{'+PNS+'}nvPr')
    if nvPr is None: return None
    ph = nvPr.find('{'+PNS+'}ph')
    if ph is None: return None
    return (ph.get('type','body'), ph.get('idx',''))

def shape_xfrm(sp):
    xfrm = sp.find('.//{'+NS+'}xfrm')
    if xfrm is None: return None
    off = xfrm.find('{'+NS+'}off')
    ext = xfrm.find('{'+NS+'}ext')
    if off is None or ext is None: return None
    return (si(off.get('x')), si(off.get('y')), si(ext.get('cx')), si(ext.get('cy')))

def layout_path_for_slide(z, slide_name):
    try:
        rel_path = slide_name.replace('ppt/slides/slide','ppt/slides/_rels/slide')+'.rels'
        for rel in ET.fromstring(z.read(rel_path)):
            if 'slideLayout' in rel.get('Type',''):
                return resolve_rel_path(slide_name, rel.get('Target',''))
    except: pass
    return None

def layout_xfrm_map(z, layout_path):
    # (type, idx) -> xfrm, for every placeholder defined on the slide's layout —
    # slides usually only set an explicit xfrm on shapes whose position differs
    # from the layout; title/body placeholders inherit it silently otherwise.
    m = {}
    if not layout_path: return m
    try:
        lt = ET.fromstring(z.read(layout_path))
        for sp in lt.iter('{'+PNS+'}sp'):
            key = ph_key(sp)
            xfrm = shape_xfrm(sp)
            if key is not None and xfrm is not None:
                m[key] = xfrm
    except: pass
    return m

def parse_slide(z, name, sw, sh, theme):
    tree = ET.fromstring(z.read(name))
    bg = get_slide_bg(z, name, tree, theme)
    lmap = layout_xfrm_map(z, layout_path_for_slide(z, name))
    shapes = []
    for sp in tree.iter('{'+PNS+'}sp'):
        pos = shape_xfrm(sp)
        if pos is None:
            key = ph_key(sp)
            if key is not None:
                pos = lmap.get(key)
                if pos is None:
                    # idx often differs slide-to-layout; fall back to type match
                    for k2, v2 in lmap.items():
                        if k2[0] == key[0]:
                            pos = v2
                            break
        if pos is None: continue
        x,y,w,h = pos
        fill = first_fill_clr(sp, theme)
        paras = []
        for para in sp.iter('{'+NS+'}p'):
            pPr = para.find('{'+NS+'}pPr')
            amap = {'c':'center','r':'right','just':'justify','dist':'justify'}
            algn = amap.get(pPr.get('algn','l') if pPr is not None else 'l','left')
            spc = None
            if pPr is not None:
                lsEl = pPr.find('.//{'+NS+'}spcPct')
                if lsEl is not None: spc = si(lsEl.get('val',100000))//1000
            runs = []
            for ch in para:
                tag = ch.tag.split('}')[-1]
                if tag == 'r':
                    rPr = ch.find('{'+NS+'}rPr')
                    txt = ''.join(t.text or '' for t in ch.iter('{'+NS+'}t'))
                    if not txt: continue
                    sz = si(rPr.get('sz',1800) if rPr is not None else 1800)//100
                    b = rPr is not None and rPr.get('b') in ('1','true')
                    i = rPr is not None and rPr.get('i') in ('1','true')
                    clr = None
                    if rPr is not None:
                        sf = rPr.find('{'+NS+'}solidFill')
                        if sf is not None: clr = parse_clr(sf, theme)
                    runs.append({'t':txt,'b':b,'i':i,'sz':max(sz,8),'c':clr})
                elif tag == 'br':
                    runs.append({'t':'\\n','b':False,'i':False,'sz':14,'c':None})
            if any(r['t'].strip() for r in runs):
                paras.append({'r':runs,'a':algn,'ls':spc})
        if paras:
            shapes.append({
                'x':round(x/sw*100,3),'y':round(y/sh*100,3),
                'w':round(w/sw*100,3),'h':round(h/sh*100,3),
                'fill':fill,'p':paras
            })
    return {'bg':bg,'shapes':shapes}

try:
    with zipfile.ZipFile(sys.argv[1]) as z:
        sw, sh = slide_size(z)
        theme = load_theme(z)
        names = sorted(n for n in z.namelist() if re.match(r'ppt/slides/slide[0-9]+\\.xml$',n))
        slides = [parse_slide(z,n,sw,sh,theme) for n in names]
        print(json.dumps({'count':len(slides),'slides':slides,'sw':sw,'sh':sh}))
except Exception as e:
    print(json.dumps({'count':0,'slides':[],'error':str(e)}))
`.trim()

router.get("/content/:id/pptx-slides", async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await userFromRequest(req)
  if (!user) { res.status(401).json({ success: false }); return }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || !content.file) { res.json({ count: 0, slides: [] }); return }

  if (user.role === "employee") {
    if (!(await employeeCanViewContent(user, content))) { res.status(403).json({ success: false }); return }
  } else {
    const groupId = studentGroupId(user)
    if (groupId === null || groupId !== content.groupId || content.status === "locked") {
      res.status(403).json({ success: false }); return
    }
  }

  // Semgrep: yo'l foydalanuvchidan emas — yuklashda server yaratib bazaga yozgan nisbiy yo'l, storedFilePath() root ichida ekanini tekshiradi.
  const absPath = storedFilePath(privateStorageRoot(), content.file.relativePath)
  if (!absPath || !fs.existsSync(absPath)) { res.json({ count: 0, slides: [] }); return } // nosemgrep

  execFile("python", ["-c", PPTX_EXTRACT_PY, absPath], { timeout: 12000 }, (err, stdout) => { // nosemgrep
    try {
      res.json(JSON.parse(stdout || "{}"))
    } catch {
      res.json({ count: 0, slides: [] })
    }
  })
})

/* ── GET /content/:id/pptx-rich-slides — rich slide data with colors/positioning ── */
router.get("/content/:id/pptx-rich-slides", async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await userFromRequest(req)
  if (!user) { res.status(401).json({ success: false }); return }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || !content.file) { res.json({ count: 0, slides: [] }); return }

  if (user.role === "employee") {
    if (!(await employeeCanViewContent(user, content))) { res.status(403).json({ success: false }); return }
  } else {
    const groupId = studentGroupId(user)
    if (groupId === null || groupId !== content.groupId || content.status === "locked") {
      res.status(403).json({ success: false }); return
    }
  }

  // Semgrep: yo'l foydalanuvchidan emas — yuklashda server yaratib bazaga yozgan nisbiy yo'l, storedFilePath() root ichida ekanini tekshiradi.
  const storedPath = storedFilePath(privateStorageRoot(), content.file.relativePath)
  if (!storedPath || !fs.existsSync(storedPath)) { res.json({ count: 0, slides: [] }); return } // nosemgrep
  const absPath: string = storedPath

  // "python3" is the standard binary name on Linux (prod); Windows dev
  // machines often only have "python". Try both instead of hardcoding one.
  const pythonCandidates = ["python3", "python"]
  const tryPython = (i: number) => {
    if (i >= pythonCandidates.length) { res.json({ count: 0, slides: [] }); return }
    execFile(pythonCandidates[i], ["-c", PPTX_RICH_PY, absPath], { timeout: 20000 }, (err, stdout) => { // nosemgrep
      if (err && (err as NodeJS.ErrnoException).code === "ENOENT") { tryPython(i + 1); return }
      try {
        res.json(JSON.parse(stdout || "{}"))
      } catch {
        res.json({ count: 0, slides: [] })
      }
    })
  }
  tryPython(0)
})

/* ── GET /content/:id/pptx-as-pdf — PPTX → PDF conversion (LibreOffice) ── */
// TheoryViewer avval HEAD, keyin GET yuboradi — ikkalasi bitta konvertatsiyani kutadi
const pptxPdfJobs = new Map<number, Promise<boolean>>()
const PPTX_PDF_RETRY_MS = 6 * 60 * 60_000

router.get("/content/:id/pptx-as-pdf", async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await userFromRequest(req)
  if (!user) { res.status(401).end(); return }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || !content.file) { res.status(404).end(); return }

  if (user.role === "employee") {
    if (!(await employeeCanViewContent(user, content))) { res.status(403).end(); return }
  } else {
    const groupId = studentGroupId(user)
    if (!groupId || groupId !== content.groupId || content.status === "locked") {
      res.status(403).end(); return
    }
  }

  const storedPath = storedFilePath(privateStorageRoot(), content.file.relativePath)
  if (!storedPath || !fs.existsSync(storedPath)) { res.status(404).end(); return }
  const absPath: string = storedPath

  // Semgrep: absPath storedFilePath() dan, cacheDir va natija nomi server o'zi tuzadi; execFile shell'siz, argumentlar massivi.
  const cacheDir = path.join(os.tmpdir(), "lms-pptx-pdf")
  fs.mkdirSync(cacheDir, { recursive: true })
  const pdfPath = path.join(cacheDir, `pptx_${content.id}.pdf`) // nosemgrep

  const serve = () => {
    res.setHeader("Content-Type", "application/pdf")
    res.setHeader("Content-Disposition", `inline; filename="presentation_${content.id}.pdf"`)
    fs.createReadStream(pdfPath).pipe(res) // nosemgrep
  }

  if (fs.existsSync(pdfPath)) { serve(); return } // nosemgrep

  // Konvertatsiya bo'lmagan fayl har ochilishda qayta urinilmaydi (har urinish
  // soffice'ni qulatib core dump qoldirardi) — muddatdan keyin yoki fayl
  // almashtirilganda yana sinaladi
  const relativePath = content.file.relativePath
  const failMarker = `${pdfPath}.failed`
  try {
    const recent = Date.now() - fs.statSync(failMarker).mtimeMs < PPTX_PDF_RETRY_MS // nosemgrep
    if (recent && fs.readFileSync(failMarker, "utf-8") === relativePath) { res.status(422).end(); return } // nosemgrep
  } catch { /* belgi yo'q */ }

  let job = pptxPdfJobs.get(content.id)
  if (!job) {
    job = convertWithLibreOffice(absPath, "pdf", pdfPath).finally(() => pptxPdfJobs.delete(content.id))
    pptxPdfJobs.set(content.id, job)
  }
  if (!(await job)) {
    try { fs.writeFileSync(failMarker, relativePath) } catch { /* ignore */ } // nosemgrep
    res.status(422).end()
    return
  }
  serve()
})

/* ── Mobil ilova: PDF / taqdimot sahifalari rasm ko'rinishida ──────────────
   Sayt PDF'ni brauzerda (pdf.js) sahifama-sahifa ko'rsatadi va hammasi
   ko'rilgach "o'qildi" deb belgilaydi. Ilovada pdf.js yo'q — server sahifani
   PNG qilib beradi (poppler: pdfinfo / pdftoppm), qoida sayt bilan bir xil.
   PPTX/PPT avval pptx-as-pdf bilan bir xil LibreOffice konvertatsiyasidan o'tadi. */
const PAGE_IMAGE_DPI = 110
const pageCountCache = new Map<string, number>()

function isPdfFile(file: { mimeType?: string | null; originalName?: string | null }): boolean {
  return file.mimeType === "application/pdf" || /\.pdf$/i.test(file.originalName ?? "")
}
function isPptxFile(file: { mimeType?: string | null; originalName?: string | null }): boolean {
  return (
    file.mimeType === "application/vnd.ms-powerpoint" ||
    file.mimeType === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    /\.pptx?$/i.test(file.originalName ?? "")
  )
}

/** Kontent uchun PDF yo'li: PDF bo'lsa o'zi, taqdimot bo'lsa konvertatsiya keshi. Boshqa tur — null */
async function contentPdfPath(content: NonNullable<Awaited<ReturnType<typeof getTeacherContent>>>): Promise<string | null> {
  if (!content.file) return null
  const stored = storedFilePath(privateStorageRoot(), content.file.relativePath)
  if (!stored || !fs.existsSync(stored)) return null // nosemgrep
  if (isPdfFile(content.file)) return stored
  if (!isPptxFile(content.file)) return null
  const cacheDir = path.join(os.tmpdir(), "lms-pptx-pdf")
  fs.mkdirSync(cacheDir, { recursive: true })
  const pdfPath = path.join(cacheDir, `pptx_${content.id}.pdf`) // nosemgrep
  if (fs.existsSync(pdfPath)) return pdfPath // nosemgrep
  let job = pptxPdfJobs.get(content.id)
  if (!job) {
    job = convertWithLibreOffice(stored, "pdf", pdfPath).finally(() => pptxPdfJobs.delete(content.id))
    pptxPdfJobs.set(content.id, job)
  }
  return (await job) ? pdfPath : null
}

/** Talaba / xodim shu kontent faylini ko'ra oladimi (pptx-as-pdf bilan bir xil shart) */
async function canViewContentFile(user: AuthUser, content: NonNullable<Awaited<ReturnType<typeof getTeacherContent>>>): Promise<boolean> {
  if (user.role === "employee") return employeeCanViewContent(user, content)
  const groupId = studentGroupId(user)
  return !!groupId && groupId === content.groupId && content.status !== "locked"
}

function runTool(cmd: string, args: string[], timeout: number): Promise<{ ok: boolean; missing: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (err, stdout) => { // nosemgrep
      if (err && (err as NodeJS.ErrnoException).code === "ENOENT") return resolve({ ok: false, missing: true, stdout: "" })
      resolve({ ok: !err, missing: false, stdout: String(stdout ?? "") })
    })
  })
}

/* GET /content/:id/pages → { success, count } */
router.get("/content/:id/pages", async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await userFromRequest(req)
  if (!user) { res.status(401).json({ success: false }); return }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || !content.file) { res.status(404).json({ success: false, message: "Fayl topilmadi" }); return }
  if (!(await canViewContentFile(user, content))) { res.status(403).json({ success: false }); return }

  const pdfPath = await contentPdfPath(content)
  if (!pdfPath) { res.status(415).json({ success: false, message: "Bu fayl sahifalarga ajratilmaydi" }); return }
  const key = `${pdfPath}:${fs.statSync(pdfPath).mtimeMs}` // nosemgrep
  let count = pageCountCache.get(key)
  if (count === undefined) {
    const info = await runTool("pdfinfo", [pdfPath], 15000)
    if (info.missing) { res.status(501).json({ success: false, message: "Serverda poppler-utils o'rnatilmagan" }); return }
    count = Number(/Pages:\s+(\d+)/.exec(info.stdout)?.[1] ?? 0)
    if (!count) { res.status(422).json({ success: false, message: "PDF o'qilmadi" }); return }
    pageCountCache.set(key, count)
  }
  res.json({ success: true, count })
})

/* GET /content/:id/pages/:n → image/png (1 dan boshlab) */
router.get("/content/:id/pages/:n", async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await userFromRequest(req)
  if (!user) { res.status(401).end(); return }
  const id = numberValue(req.params.id)
  const page = numberValue(req.params.n)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || !content.file || page === null || page < 1 || page > 2000) { res.status(404).end(); return }
  if (!(await canViewContentFile(user, content))) { res.status(403).end(); return }

  const pdfPath = await contentPdfPath(content)
  if (!pdfPath) { res.status(415).end(); return }
  const version = Math.round(fs.statSync(pdfPath).mtimeMs) // nosemgrep
  const dir = path.join(os.tmpdir(), "lms-pdf-pages", `${content.id}_${version}`)
  fs.mkdirSync(dir, { recursive: true })
  const prefix = path.join(dir, `p${page}`) // nosemgrep
  const png = `${prefix}.png`
  if (!fs.existsSync(png)) { // nosemgrep
    const out = await runTool("pdftoppm", ["-f", String(page), "-l", String(page), "-r", String(PAGE_IMAGE_DPI), "-png", "-singlefile", pdfPath, prefix], 30000)
    if (out.missing) { res.status(501).end(); return }
    if (!out.ok || !fs.existsSync(png)) { res.status(422).end(); return } // nosemgrep
  }
  res.setHeader("Content-Type", "image/png")
  res.setHeader("Cache-Control", "private, max-age=86400")
  fs.createReadStream(png).pipe(res) // nosemgrep
})

router.get("/content/:id/files/:fileId", async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await userFromRequest(req)
  if (!user) {
    res.status(401).json({ success: false, message: "Token topilmadi yoki yaroqsiz" })
    return
  }
  const id = numberValue(req.params.id)
  const fileId = numberValue(req.params.fileId)
  const content = id !== null ? await getTeacherContent(id) : null
  const file = content && fileId !== null ? await getContentFile(id!, fileId) : null
  if (!content || !file) {
    res.status(404).json({ success: false, message: "Fayl topilmadi" })
    return
  }

  if (user.role === "employee") {
    if (content.teacherUserId !== teacherUserId(user)) {
      res.status(403).json({ success: false, message: "Sizga ruxsat yo'q" })
      return
    }
  } else {
    const groupId = studentGroupId(user)
    if (groupId === null || groupId !== content.groupId) {
      res.status(403).json({ success: false, message: "Sizga ruxsat yo'q" })
      return
    }
    if (content.status === "locked") {
      res.status(403).json({ success: false, message: "Bu material hali ochilish vaqti kelmagan" })
      return
    }
  }

  streamPrivateFile(req, res, file.relativePath, file.originalName, file.mimeType)
})

router.get("/submissions/:id/file", async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await userFromRequest(req)
  if (!user) {
    res.status(401).json({ success: false, message: "Token topilmadi yoki yaroqsiz" })
    return
  }
  const id = numberValue(req.params.id)
  const submission = id !== null ? await getSubmissionById(id) : null
  if (!submission || !submission.file) {
    res.status(404).json({ success: false, message: "Fayl topilmadi" })
    return
  }
  const content = await getTeacherContent(submission.contentId)
  const isOwnerTeacher = user.role === "employee" && content && content.teacherUserId === teacherUserId(user)
  const isOwnerStudent = user.role !== "employee" && submission.studentUserId === studentUserId(user)
  if (!isOwnerTeacher && !isOwnerStudent) {
    res.status(403).json({ success: false, message: "Sizga ruxsat yo'q" })
    return
  }

  streamPrivateFile(req, res, submission.file.relativePath, submission.file.originalName, submission.file.mimeType)
})

/* ── keyingi barcha yo'nalishlar JWT talab qiladi ─────────────────── */
router.use(authMiddleware)

/* ── GET /exam-settings — admin sozlagan global qiymatlar (Face ID
   bloklash chegarasi, standart urinishlar soni) — istalgan login qilgan
   foydalanuvchi o'qiy oladi, faqat admin panelida o'zgartirish mumkin. ── */
router.get("/exam-settings", async (req: AuthRequest, res: Response) => {
  // Maxsus ehtiyojli talaba (admin belgilagan): qo'shimcha vaqt, Face ID'siz, chiqish chegarasisiz
  const accessibility = req.user?.role === "employee"
    ? NO_ACCESSIBILITY
    : await getAccessibilityProfile(studentUserId(req.user))
  const [rows] = await pool.query<import("mysql2").RowDataPacket[]>(
    "SELECT key_name, value FROM lms_settings WHERE key_name IN ('face_block_threshold', 'test_max_attempts', 'attendance_mode', 'face_practice_required')"
  )
  const raw: Record<string, string> = {}
  for (const r of rows) raw[String(r.key_name)] = String(r.value)
  const faceBlockThreshold = Number(raw.face_block_threshold)
  const testMaxAttempts = Number(raw.test_max_attempts)
  res.json({
    success: true,
    data: {
      faceBlockThreshold: Number.isFinite(faceBlockThreshold) && faceBlockThreshold > 0 ? faceBlockThreshold : 5,
      testMaxAttempts: Number.isFinite(testMaxAttempts) && testMaxAttempts > 0 ? testMaxAttempts : null,
      attendanceMode: raw.attendance_mode === "manual" ? "manual" : "auto",
      // Oraliq / mustaqil ish testidan oldin "Yuzni sinab ko'rish" majburiymi
      facePracticeRequired: raw.face_practice_required !== "0",
      // Face ID testni hech qachon yakunlamaydi (2026-11-05, egasining qarori):
      // xatolar faqat rasm bilan qayd etiladi. Eski klientlar uchun maydon qoldi.
      faceTerminate: false,
      // Test faqat shu marta oynadan chiqilganda (shu chiqishda) yakunlanadi
      tabLeaveLimit: await getTabLeaveLimit(),
      accessibility,
    },
  })
})

/** Oynadan chiqish chegarasi (Admin → Sozlamalar, standart 3) */
async function getTabLeaveLimit(): Promise<number> {
  const [rows] = await pool.query<import("mysql2").RowDataPacket[]>(
    "SELECT value FROM lms_settings WHERE key_name = 'tab_leave_limit'"
  )
  const n = Number(rows[0]?.value)
  return Number.isInteger(n) && n > 0 ? n : 3
}

/* Tashakkurnomaga yoziladigan "Familiya Ism" — token profilidan, bo'lmasa
   HEMIS xodimlar katalogidan. */
async function certificateName(user: AuthUser | undefined, tId: number): Promise<string> {
  const profile = user?.employeeProfile ?? {}
  const surname = textValue(profile.second_name)
  const firstName = textValue(profile.first_name)
  if (surname && firstName) return certificateDisplayName(`${surname} ${firstName}`)
  const [rows] = await pool.query<import("mysql2").RowDataPacket[]>(
    "SELECT full_name FROM hemis_employees_directory WHERE hemis_id = ? LIMIT 1",
    [tId]
  )
  return certificateDisplayName(textValue(rows[0]?.full_name) || fullNameOf(user))
}

/* ── GET /certificate — o'qituvchi: berilgan tashakkurnoma (yoki null).
   Progress ataylab qaytarilmaydi — tashakkurnoma kutilmaganda chiqishi kerak. ── */
router.get("/certificate", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  try {
    const tId = teacherUserId(req.user)
    const certificate = await teacherCertificate(tId, await certificateName(req.user, tId))
    res.json({ success: true, data: { certificate } })
  } catch (err) {
    console.error("[certificate]", err)
    res.status(500).json({ success: false, message: "Tashakkurnomani olib bo'lmadi" })
  }
})

/* ── POST /certificate/seen — o'qituvchi tashakkurnomani ko'rdi (avtomatik
   ochilish faqat birinchi marta bo'lishi uchun) ── */
router.post("/certificate/seen", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  try {
    await markCertificateSeen(teacherUserId(req.user))
    res.json({ success: true })
  } catch (err) {
    console.error("[certificate seen]", err)
    res.status(500).json({ success: false, message: "Saqlab bo'lmadi" })
  }
})

/* ── GET /certificate/template — admin yuklagan shablon (yo'q bo'lsa 404 —
   frontend o'zidagi standart shablonni ishlatadi) ── */
router.get("/certificate/template", async (_req: AuthRequest, res: Response): Promise<void> => {
  const template = await getCustomTemplate()
  if (!template) {
    res.status(404).json({ success: false, message: "Maxsus shablon yo'q" })
    return
  }
  res.setHeader("Content-Type", template.mimeType)
  res.setHeader("Cache-Control", "no-store")
  fs.createReadStream(template.filePath).pipe(res) // nosemgrep
})

/* ── GET /groups — biriktirilgan guruhlar ─────────────────────────── */
router.get("/groups", async (req: AuthRequest, res: Response) => {
  if (req.user?.role === "employee") {
    const groups = await getTeacherGroups(teacherUserId(req.user))
    res.json({ success: true, data: groups })
    return
  }

  const groupId = studentGroupId(req.user)
  const group = groupId !== null ? await getGroupById(groupId) : null
  res.json({ success: true, data: group ? [group] : [] })
})

/* ── GET /groups-by-year?year=2024 — o'qituvchining berilgan o'quv yildagi guruhlari ── */
// Joriy /groups faqat HEMIS'dagi ENG SO'NGGI sinxronizatsiya + kontenti bor
// guruhlarni beradi — o'tgan yillarda dars bergan, hali kontent yaratilmagan
// guruhlar yo'qolib qoladi. Bu endpoint HEMIS'dan aynan shu yil bo'yicha
// so'raydi (boshqa xodim sahifalaridagi kabi) va topilgan guruhlarni
// bazamizga (o'chirmasdan) qo'shadi.
router.get("/groups-by-year", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" }); return
  }
  const year = String(req.query.year ?? "").trim()
  if (!year) {
    res.status(400).json({ success: false, message: "O'quv yili ko'rsatilishi shart" }); return
  }
  try {
    let { groups, debug } = await fetchTeacherGroupsForYear(req.user, year)
    // Ish yuklamasi (curriculum-subject-teacher-list) shu yilga hali
    // kiritilmagan bo'lsa ham, haqiqiy dars jadvali allaqachon to'liq
    // bo'lishi mumkin — /my-subjects'dagi bilan bir xil zaxira.
    if (!groups.length) {
      const scheduleGroups = await fetchTeacherGroupsFromSchedule(req.user, year)
      if (scheduleGroups.length) groups = scheduleGroups
    }
    if (groups.length) {
      await upsertGroups(groups)
      await addTeacherGroups(teacherUserId(req.user), groups.map(g => g.id))
    }
    res.json({ success: true, data: groups, debug })
  } catch (err) {
    res.status(502).json({ success: false, message: err instanceof Error ? err.message : "HEMIS'dan guruhlarni olishda xato" })
  }
})

/* ── POST /sync — HEMIS'dan guruh va jadvalni qayta sinxronlash ────── */
router.post("/sync", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi sinxronlay oladi" })
    return
  }
  const token = req.headers.authorization?.split(" ")[1]
  if (!token) {
    res.status(401).json({ success: false, message: "Token topilmadi" })
    return
  }
  await syncTeacherFromHemis(token)
  const [groups, schedule] = await Promise.all([
    getTeacherGroups(teacherUserId(req.user)),
    getTeacherSchedule(teacherUserId(req.user)),
  ])
  res.json({ success: true, message: "HEMIS bilan sinxronlandi", data: { groups, schedule } })
})

/* ── GET /schedule — o'qituvchining saqlangan dars jadvali ─────────── */
router.get("/schedule", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const schedule = await getTeacherSchedule(teacherUserId(req.user))
  res.json({ success: true, data: schedule })
})

function academicYearStart() {
  const now = new Date()
  const year = now.getFullYear()
  return now.getMonth() >= 8 ? year : year - 1
}

/* ── GET /my-subjects — o'qituvchining fanlari (content dan, aks holda HEMIS'dan) ── */
router.get("/my-subjects", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" }); return
  }
  const tId = teacherUserId(req.user)
  const groupId = numberValue(req.query.groupId)
  const params: unknown[] = [tId]
  let where = "teacher_user_id = ? AND is_active = 1 AND group_id IS NOT NULL"
  if (groupId !== null) { where += " AND group_id = ?"; params.push(groupId) }

  const [rows] = await pool.query<import("mysql2").RowDataPacket[]>(
    `SELECT DISTINCT group_id, subject_name FROM lms_teacher_content WHERE ${where} ORDER BY subject_name`,
    params
  )
  let data = rows.map(r => ({ groupId: Number(r.group_id), subjectName: String(r.subject_name) }))

  // Sinov guruhi HEMIS'da yo'q — fani kontenti bo'lmasa ham doim ro'yxatda
  // (HEMIS'ga so'ramaymiz; scripts/sinov-guruh.ts --reset'dan keyin ham)
  const hasSinov = groupId === SINOV_GROUP_ID ||
    (groupId === null && (await getTeacherGroupIds(tId)).includes(SINOV_GROUP_ID))
  if (hasSinov && !data.some(d => d.groupId === SINOV_GROUP_ID && d.subjectName === SINOV_SUBJECT)) {
    data.push({ groupId: SINOV_GROUP_ID, subjectName: SINOV_SUBJECT })
  }
  if (groupId === SINOV_GROUP_ID) {
    res.json({ success: true, data })
    return
  }

  // Bu guruhda bazamizda hali kontent yo'q (yangi guruh yoki hali hech narsa
  // yuklanmagan) — "Fan" tanlovini bo'sh/o'chirilgan qoldirmaslik uchun
  // HEMIS'dan shu guruhga biriktirilgan fanlarni olib beramiz (Fan
  // resurslari, Baholash, Davomat, Natijalar — barchasi shu endpointdan
  // foydalanadi). "Joriy" o'quv yilini aniq bilib bo'lmaydi (HEMIS'ning
  // yangi o'quv yili tayyorlanishi kalendar sanadan kechikishi mumkin —
  // bir marta bunday holat kuzatildi), shuning uchun bir nechta so'nggi
  // yilni ketma-ket sinab, birinchi mos kelganida to'xtaymiz.
  if (data.length === 0 && groupId !== null) {
    const currentYear = academicYearStart()
    for (const year of [currentYear, currentYear - 1, currentYear - 2]) {
      try {
        const { groups } = await fetchTeacherGroupsForYear(req.user, String(year))
        const match = groups.find(g => g.id === groupId)
        if (match?.subjects.length) {
          data = match.subjects.map(s => ({ groupId, subjectName: s }))
          break
        }
      } catch { /* shu yil ishlamasa, keyingisini sinaymiz */ }
    }
  }

  // Ish yuklamasi (curriculum-subject-teacher-list) ham natija bermasa —
  // ba'zi kafedralarda bu resurs yangi o'quv yiliga hali kiritilmagan bo'lsa
  // ham, haqiqiy dars jadvali (schedule-list) allaqachon to'liq bo'lishi
  // mumkin (real hodisa: bitta o'qituvchining ish yuklamasi bo'sh, jadvali
  // esa to'g'ri chiqqan) — shu jadvaldan fan nomini qidiramiz.
  if (data.length === 0 && groupId !== null) {
    const currentYear = academicYearStart()
    for (const year of [currentYear, currentYear - 1]) {
      try {
        const subjectNames = await fetchTeacherSubjectsFromSchedule(req.user, String(year), groupId)
        if (subjectNames.length) {
          data = subjectNames.map(s => ({ groupId, subjectName: s }))
          break
        }
      } catch { /* shu yil ishlamasa, keyingisini sinaymiz */ }
    }
  }

  // HEMIS ham natija bermasa — o'qituvchiga qo'lda biriktirilgan fanlar
  // ro'yxatiga (lms_teacher_subjects) qaraymiz.
  if (data.length === 0 && groupId !== null) {
    const subjectNames = await getTeacherSubjects(tId)
    if (subjectNames.length) {
      data = subjectNames.map(s => ({ groupId, subjectName: s }))
    }
  }

  res.json({ success: true, data })
})

/* ── GET /content — ro'yxat (lesson/assignment/exam) ───────────────── */
router.get("/content", async (req: AuthRequest, res: Response): Promise<void> => {
  const type = safeContentType(textValue(req.query.type)) ?? undefined
  const subjectName = textValue(req.query.subject) || undefined

  if (req.user?.role === "employee") {
    const tId = teacherUserId(req.user)
    const groupId = numberValue(req.query.group) ?? undefined
    const items = await listTeacherContent({ type, teacherUserId: tId, groupId, subjectName })
    res.json({ success: true, data: items })
    return
  }

  const groupId = studentGroupId(req.user)
  if (groupId === null) {
    res.json({ success: true, data: [] })
    return
  }
  const items = await applyMyRetakeGrants(
    await applyTopicReopen(await listTeacherContent({ type, groupId, subjectName })),
    studentUserId(req.user)
  )
  res.json({ success: true, data: (await withTeacherNames(items)).map(presentForStudent) })
})

/* ── GET /grading-pending — o'qituvchining baholanmagan ishlari (guruh/fan/
   topshiriq bo'yicha) — Baholash sahifasida qaysi guruhda yangi ish
   borligini darhol ko'rsatish uchun ─────────────────────────────────── */
router.get("/grading-pending", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  res.json({ success: true, data: await getPendingGrading(teacherUserId(req.user)) })
})

/* ── GET /content/by-topic — bitta mavzuga tegishli barcha qismlar ─── */
router.get("/content/by-topic", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const topicKey = textValue(req.query.topicKey)
  if (!topicKey) {
    res.status(400).json({ success: false, message: "topicKey majburiy" })
    return
  }
  const groupId = numberValue(req.query.groupId) ?? undefined
  const tId = teacherUserId(req.user)
  const items = await listTeacherContent({ teacherUserId: tId, groupId, topicKey })
  res.json({ success: true, data: items })
})

/* ── GET /group-content?groups=1,2&subject=X — o'qituvchi uchun tanlangan
   guruhlardagi SHU fanning barcha kontenti (boshqa o'qituvchilarniki ham) —
   talabalar ko'radigan hamma narsa o'qituvchiga ham ko'rinsin. Faqat
   o'qituvchining o'z guruhlari; `me` — o'zinikini ajratish uchun. ── */
router.get("/group-content", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const tId = teacherUserId(req.user)
  const subjectName = textValue(req.query.subject)
  const requested = textValue(req.query.groups).split(",").map(numberValue).filter((n): n is number => n !== null)
  if (!subjectName || !requested.length) {
    res.json({ success: true, data: [], owners: {}, me: tId })
    return
  }
  const own = await getTeacherGroupIds(tId)
  const groups = requested.filter((g) => own.includes(g))
  const items = (await Promise.all(groups.map((groupId) => listTeacherContent({ groupId, subjectName })))).flat()

  const otherIds = Array.from(new Set(items.map((i) => i.teacherUserId).filter((id) => id !== tId)))
  const owners: Record<number, string> = {}
  if (otherIds.length) {
    const [users] = await pool.query<import("mysql2").RowDataPacket[]>(
      "SELECT teacher_user_id AS id, full_name FROM hemis_users WHERE teacher_user_id IN (?)", [otherIds]
    )
    const [dir] = await pool.query<import("mysql2").RowDataPacket[]>(
      "SELECT hemis_id AS id, full_name FROM hemis_employees_directory WHERE hemis_id IN (?)", [otherIds]
    )
    for (const row of [...users, ...dir]) if (row.full_name) owners[Number(row.id)] = String(row.full_name)
  }
  res.json({ success: true, data: items, owners, me: tId })
})

/* ── POST /topics/:topicKey/reopen — o'qituvchi o'zi qayta ochadi (muddat
   o'tgan bo'lsa ham — avval faqat admin ocha olardi) ───────────────────── */
router.post("/topics/:topicKey/reopen", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const topicKey = textValue(req.params.topicKey)
  const marker = topicKey ? await findTopicMarker(topicKey) : null
  if (!marker || marker.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Mavzu topilmadi" })
    return
  }
  await setTopicReopen(topicKey, true, fullNameOf(req.user))
  res.json({ success: true, message: "Mavzu qayta ochildi" })
})

/* ── POST /topics/:topicKey/close — o'qituvchi qayta yopadi ───────────── */
router.post("/topics/:topicKey/close", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const topicKey = textValue(req.params.topicKey)
  const marker = topicKey ? await findTopicMarker(topicKey) : null
  if (!marker || marker.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Mavzu topilmadi" })
    return
  }
  await setTopicReopen(topicKey, false, null)
  res.json({ success: true, message: "Mavzu yopildi" })
})

/* ── PATCH /topics/:topicKey — mavzu darajasidagi o'zgarish (nom, deadline,
   mashg'ulot turi) barcha qismlarga birdan qo'llanadi. Muddat o'tgan
   bo'lsa ham o'qituvchi o'zi uzaytira oladi. Marker'i yo'q (eski) mavzuga
   tur berilsa, marker yaratiladi — o'qituvchi ro'yxatida ko'rinishi uchun. ── */
router.patch("/topics/:topicKey", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const tId = teacherUserId(req.user)
  const topicKey = textValue(req.params.topicKey)
  const items = topicKey ? await listTeacherContent({ topicKey, teacherUserId: tId }) : []
  if (!items.length) {
    res.status(404).json({ success: false, message: "Mavzu topilmadi" })
    return
  }

  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const title = textValue(body.title)
  const patch: { deadline?: string | null; trainingType?: string | null } = {}
  if ("deadline" in body) {
    const deadline = textValue(body.deadline)
    if (deadline && !isValidDate(deadline)) {
      res.status(400).json({ success: false, message: "deadline noto'g'ri sana formatida" })
      return
    }
    patch.deadline = deadline || null
  }
  if ("trainingType" in body) patch.trainingType = textValue(body.trainingType) || null

  await updateTopicItems(topicKey, tId, patch)

  const marker = items.find((i) => i.type === "mavzu" && i.kind === "topic")
  if (marker && title) {
    await updateTeacherContent(marker.id, { title })
  } else if (!marker && (title || patch.trainingType)) {
    const first = items[0]
    await createTeacherContent({
      type: "mavzu",
      kind: "topic",
      teacherUserId: tId,
      groupId: first.groupId,
      subjectName: first.subjectName,
      topicKey,
      title: title || first.title,
      trainingType: patch.trainingType !== undefined ? patch.trainingType : topicTrainingType(items),
      availableFrom: new Date().toISOString(),
      deadline: patch.deadline !== undefined ? patch.deadline : first.deadline,
    })
  }

  const updated = await listTeacherContent({ topicKey, teacherUserId: tId })
  res.json({ success: true, data: updated })
})

/* ── DELETE /topics/:topicKey — mavzuni barcha qismlari bilan o'chirish ── */
router.delete("/topics/:topicKey", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi o'chira oladi" })
    return
  }
  const topicKey = textValue(req.params.topicKey)
  const tId = teacherUserId(req.user)

  // ?scope=group — BOSHQA o'qituvchining mavzusi: talabalarda ko'rinib turgan,
  // lekin muallifi o'chirmagan mavzuni shu guruhda dars beradigan o'qituvchi
  // o'chira oladi (tahrirlay olmaydi). Kim kimnikini o'chirgani audit logda.
  if (topicKey && textValue(req.query.scope) === "group") {
    const items = await listTeacherContent({ topicKey })
    const own = await getTeacherGroupIds(tId)
    if (!items.length || !items.every((i) => own.includes(i.groupId))) {
      res.status(403).json({ success: false, message: "Bu mavzu siz dars beradigan guruhda emas" })
      return
    }
    const locked = await endedWithResults(items)
    if (locked) {
      res.status(409).json({ success: false, message: locked })
      return
    }
    for (const item of items) await deleteTeacherContent(item.id)
    const marker = items.find((i) => i.type === "mavzu" && i.kind === "topic")
    void logAudit(req, "topic.deleteOthers", "teaching", topicKey, {
      title: marker?.title ?? items[0].title,
      groupId: items[0].groupId,
      subjectName: items[0].subjectName,
      owners: Array.from(new Set(items.map((i) => i.teacherUserId))),
      deleted: items.length,
    })
    res.json({ success: true, message: "O'chirildi", data: { deleted: items.length } })
    return
  }

  // ?everywhere=1 — o'qituvchining shu fan/tur/nomdagi mavzusi BARCHA
  // guruhlaridan (tanlanmaganlaridan ham) o'chadi: "o'chirdim" = hech qayerda
  // (talabada, adminda, o'zida) qolmaydi.
  if (topicKey && boolValue(req.query.everywhere)) {
    const own = await listTeacherContent({ topicKey, teacherUserId: tId })
    const marker = own.find((i) => i.type === "mavzu" && i.kind === "topic")
    const markers = marker
      ? await findTopicMarkers(tId, undefined, marker.subjectName, marker.trainingType, marker.title)
      : []
    const keys = Array.from(new Set([topicKey, ...markers.map((m) => m.topicKey!)]))
    const all = (await Promise.all(keys.map((key) => listTeacherContent({ topicKey: key, teacherUserId: tId })))).flat()
    const locked = await endedWithResults(all)
    if (locked) {
      res.status(409).json({ success: false, message: locked })
      return
    }
    let deletedAll = 0
    for (const key of keys) deletedAll += await deleteTopicContent(key, tId)
    if (!deletedAll) {
      res.status(404).json({ success: false, message: "Mavzu topilmadi" })
      return
    }
    res.json({ success: true, message: "O'chirildi", data: { deleted: deletedAll, groups: new Set(markers.map((m) => m.groupId)).size || 1 } })
    return
  }

  const locked = topicKey ? await endedWithResults(await listTeacherContent({ topicKey, teacherUserId: tId })) : null
  if (locked) {
    res.status(409).json({ success: false, message: locked })
    return
  }
  const deleted = topicKey ? await deleteTopicContent(topicKey, tId) : 0
  if (!deleted) {
    res.status(404).json({ success: false, message: "Mavzu topilmadi" })
    return
  }
  res.json({ success: true, message: "O'chirildi", data: { deleted } })
})

/* ── POST /topics/:topicKey/merge-duplicates — shu fan/tur/nomdagi mavzu bir
   guruhda bir necha marta bo'lsa (o'qituvchining barcha guruhlarida), har
   guruhda bittaga birlashtiradi (mergeDuplicateTopicsInGroup). ── */
router.post("/topics/:topicKey/merge-duplicates", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const tId = teacherUserId(req.user)
  const topicKey = textValue(req.params.topicKey)
  const own = topicKey ? await listTeacherContent({ topicKey, teacherUserId: tId }) : []
  const marker = own.find((i) => i.type === "mavzu" && i.kind === "topic")
  if (!marker) {
    res.status(404).json({ success: false, message: "Mavzu topilmadi" })
    return
  }
  const markers = await findTopicMarkers(tId, undefined, marker.subjectName, marker.trainingType, marker.title)
  const total = { removedTopics: 0, movedItems: 0, removedItems: 0 }
  for (const groupId of new Set(markers.map((m) => m.groupId))) {
    const r = await mergeDuplicateTopicsInGroup(tId, groupId, marker.subjectName, marker.trainingType, marker.title)
    total.removedTopics += r.removedTopics
    total.movedItems += r.movedItems
    total.removedItems += r.removedItems
  }
  res.json({ success: true, data: total })
})

/* ── POST /topics/:topicKey/sync { groupIds } — mavzuni (fayllari, test
   savollari bilan) tanlangan boshqa guruhlarga moslaydi: guruhda shu nomli va
   turdagi mavzu bo'lmasa yaratadi, bor bo'lsa faqat yetishmayotgan qismlarini
   qo'shadi. Mavjud test/topshiriqqa tegilmaydi (talaba natijalari saqlanadi). ── */
router.post("/topics/:topicKey/sync", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const tId = teacherUserId(req.user)
  const topicKey = textValue(req.params.topicKey)
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const requested = Array.isArray(body.groupIds) ? body.groupIds.map(numberValue).filter((n): n is number => n !== null) : []
  const own = await getTeacherGroupIds(tId)
  const result = topicKey ? await syncTopicToGroups(tId, topicKey, requested.filter((g) => own.includes(g))) : null
  if (!result) {
    res.status(404).json({ success: false, message: "Mavzu topilmadi" })
    return
  }
  res.json({ success: true, data: result })
})

/* ── GET /content/topic-summary — talaba uchun: fan bo'yicha mashg'ulot
   turlari (ma'ruza/amaliyot/mustaqil ish) va har birida nechta mavzu bor —
   "3 bo'lim" tanlash ekrani shu ro'yxatga qarab quriladi. TrainingType
   belgilanmagan (eski) mavzular ham alohida "umumiy" guruh sifatida
   ko'rsatiladi — hech narsa yo'qolib qolmasligi uchun. ── */
router.get("/content/topic-summary", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const subjectName = textValue(req.query.subject)
  if (!subjectName) {
    res.status(400).json({ success: false, message: "subject majburiy" })
    return
  }
  const groupId = studentGroupId(req.user)
  if (groupId === null) {
    res.json({ success: true, data: [] })
    return
  }
  const items = await listTeacherContent({ groupId, subjectName })
  const topicItems = new Map<string, TeacherContentRecord[]>()
  for (const item of items) {
    if (!item.topicKey) continue
    if (!topicItems.has(item.topicKey)) topicItems.set(item.topicKey, [])
    topicItems.get(item.topicKey)!.push(item)
  }
  const byType = new Map<string, number>()
  for (const group of topicItems.values()) {
    const key = topicTrainingType(group) ?? ""
    byType.set(key, (byType.get(key) ?? 0) + 1)
  }
  const data = Array.from(byType.entries()).map(([trainingType, topicCount]) => ({
    trainingType: trainingType || null,
    topicCount,
  }))
  res.json({ success: true, data })
})

/* ── GET /content/topics — talaba uchun mavzular (ketma-ket qulflash) ── */
router.get("/content/topics", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const subjectName = textValue(req.query.subject)
  if (!subjectName) {
    res.status(400).json({ success: false, message: "subject majburiy" })
    return
  }
  const groupId = studentGroupId(req.user)
  if (groupId === null) {
    res.json({ success: true, data: [] })
    return
  }
  const sId = studentUserId(req.user)
  const trainingTypeFilter = textValue(req.query.trainingType)
  const items = await listTeacherContent({ groupId, subjectName })

  const topicMap = new Map<string, TeacherContentRecord[]>()
  for (const item of items) {
    if (!item.topicKey) continue
    if (!topicMap.has(item.topicKey)) topicMap.set(item.topicKey, [])
    topicMap.get(item.topicKey)!.push(item)
  }
  // Tur filtri mavzu darajasida (topicTrainingType) — qism darajasida emas
  const order = Array.from(topicMap.keys()).filter((key) => {
    if (!trainingTypeFilter) return true
    const type = topicTrainingType(topicMap.get(key)!)
    return trainingTypeFilter === NO_TRAINING_TYPE ? type === null : type === trainingTypeFilter
  })
  order.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

  type StudentTopicRow = {
    topicKey: string
    title: string
    locked: boolean
    completed: boolean
    /** Talaba bajaradigan material (o'qiladigan fayl, savolli test, topshiriq) hali yo'q */
    empty: boolean
    trainingType: string | null
    sections: {
      video: (TeacherContentRecord & { progress: ContentProgress | null; sectionLocked: boolean }) | null
      audio: (TeacherContentRecord & { progress: ContentProgress | null; sectionLocked: boolean }) | null
      theory: (TeacherContentRecord & { progress: ContentProgress | null; sectionLocked: boolean }) | null
      qollanma: (TeacherContentRecord & { progress: ContentProgress | null; sectionLocked: boolean }) | null
      test: (TeacherContentRecord & { submission: SubmissionRecord | null; maxScore: number; sectionLocked: boolean }) | null
      assignment: (TeacherContentRecord & { submission: SubmissionRecord | null; sectionLocked: boolean }) | null
      /** Qo'shimcha YouTube video — ixtiyoriy, ketma-ket qulflash zanjiriga kirmaydi */
      youtube: (TeacherContentRecord & { sectionLocked: boolean }) | null
    }
  }
  const built: Array<Omit<StudentTopicRow, "locked"> & { activity: boolean }> = []

  for (const topicKey of order) {
    const group = topicMap.get(topicKey)!
    const marker = group.find((i) => i.type === "mavzu" && i.kind === "topic")
    // Faqat talaba haqiqatan bajara oladigan qismlar hisobga olinadi: fayli
    // yo'q video/audio/taqdimot/qo'llanma va savoli yo'q test talabaga
    // ko'rinmaydi — ular keyingi mavzuni "ko'rinmas to'siq" bo'lib yopib
    // qo'ymasligi kerak (yuklanmagan narsa talab qilinmaydi).
    const hasFile = (i: TeacherContentRecord) => !!i.file || i.files.length > 0
    const media = (kind: string) => group.find((i) => i.type === "mavzu" && i.kind === kind && hasFile(i)) ?? null
    const video = media("video_lesson")
    const audio = media("audio")
    const theory = media("theory")
    const qollanma = media("qollanma")
    const test = group.find((i) => i.type === "exam" && i.questionCount > 0) ?? null
    const assignment = group.find((i) => i.type === "assignment") ?? null
    const youtube = group.find((i) => i.type === "mavzu" && i.kind === "youtube") ?? null

    const title = marker?.title ?? group[0].title

    const videoProgress    = video    ? await getContentProgress(video.id, sId)    : null
    const audioProgress    = audio    ? await getContentProgress(audio.id, sId)    : null
    const theoryProgress   = theory   ? await getContentProgress(theory.id, sId)   : null
    const qollanmaProgress = qollanma ? await getContentProgress(qollanma.id, sId) : null

    let testSubmission: SubmissionRecord | null = null
    let testCompleted = true
    let maxScore = 0
    if (test) {
      testSubmission = await getSubmissionForStudent(test.id, sId)
      // Ball domla qo'ygan maksimalga moslab saqlanadi (maks 20 → 0..20), o'tish
      // chegarasi ham shu maksimalning 60% i. Avval doim 100 ning 60% i kutilardi —
      // maks balli 60 dan kichik testdan 100% to'g'ri javob bilan ham o'tib bo'lmasdi.
      maxScore = test.maxScore && test.maxScore > 0 ? test.maxScore : 100
      testCompleted = !!testSubmission && testSubmission.grade != null &&
        isExamPassed(normalizeGrade(testSubmission.grade, test.maxScore), maxScore)
    }

    let assignmentSubmission: SubmissionRecord | null = null
    let assignmentCompleted = true
    if (assignment) {
      assignmentSubmission = await getSubmissionForStudent(assignment.id, sId)
      // Topshiriqni yuklashning o'zi yetarli — o'qituvchi baholashini kutmasdan
      // keyingi mavzu ochiladi (test esa 60% bilan o'tiladi)
      assignmentCompleted = assignmentSubmission != null
    }

    // Barcha mavjud sectionlar ketma-ket zanjir hosil qiladi:
    // video tugamasdan audio ochilmaydi, audio tugamasdan taqdimot ochilmaydi va h.k.
    const orderedSections = [
      { key: "video",      item: video,      done: !!videoProgress?.completed },
      { key: "audio",      item: audio,      done: !!audioProgress?.completed },
      { key: "theory",     item: theory,     done: !!theoryProgress?.completed },
      { key: "qollanma",   item: qollanma,   done: !!qollanmaProgress?.completed },
      { key: "test",       item: test,       done: testCompleted },
      { key: "assignment", item: assignment, done: assignmentCompleted },
    ]
    const sequence = orderedSections.filter(s => s.item !== null)

    function computeSectionLocked(key: string): boolean {
      // Topshiriq mavzu ochiq bo'lsa darhol yuklanadi — taqdimot/qo'llanmani
      // oxirigacha o'qishni kutmaydi (2026-11-27: talabalar "topshiriq yuklay
      // olmayapman" deyishardi). Keyingi mavzuga o'tish sharti o'zgarmagan.
      if (key === "assignment") return false
      const idx = sequence.findIndex(s => s.key === key)
      if (idx <= 0) return false
      return !sequence.slice(0, idx).every(s => s.done)
    }

    const videoSection    = video    ? { ...presentForStudent(video),    progress: videoProgress,    sectionLocked: computeSectionLocked("video") }    : null
    const audioSection    = audio    ? { ...presentForStudent(audio),    progress: audioProgress,    sectionLocked: computeSectionLocked("audio") }    : null
    const theorySection   = theory   ? { ...presentForStudent(theory),   progress: theoryProgress,   sectionLocked: computeSectionLocked("theory") }   : null
    const qollanmaSection = qollanma ? { ...presentForStudent(qollanma), progress: qollanmaProgress, sectionLocked: computeSectionLocked("qollanma") } : null
    // Qayta ochish belgisi faqat markerda — kartada qayta topshirish tugmasi chiqishi uchun ko'chiriladi
    const topicReopened = marker?.isReopened === true
    const testSection     = test     ? { ...presentForStudent(test),     isReopened: topicReopened, submission: testSubmission, maxScore, passed: testCompleted, sectionLocked: computeSectionLocked("test") } : null
    const assignmentSection = assignment ? { ...presentForStudent(assignment), isReopened: topicReopened, submission: assignmentSubmission, sectionLocked: computeSectionLocked("assignment") }    : null
    // Youtube — ixtiyoriy bonus material, hech qachon qulflanmaydi (ketma-ket zanjirga kirmaydi)
    const youtubeSection = youtube ? { ...presentForStudent(youtube), sectionLocked: false } : null

    // Bo'sh mavzu (talaba bajaradigan hech narsa yo'q) — "bajarilgan" emas:
    // avval u bajarilgan hisoblanib keyingi mavzuni ochib yuborardi va
    // ro'yxatda "ochiq–yopiq–ochiq" bo'lib qolardi, hisobni ham oshirardi
    const empty = sequence.length === 0
    const completed = !empty &&
      (!videoSection    || !!videoSection.progress?.completed) &&
      (!audioSection    || !!audioSection.progress?.completed) &&
      (!theorySection   || !!theorySection.progress?.completed) &&
      (!qollanmaSection || !!qollanmaSection.progress?.completed) &&
      testCompleted &&
      assignmentCompleted

    built.push({
      topicKey,
      title,
      completed,
      empty,
      // Talaba shu mavzuda biror narsa qilganmi (ko'rgan/o'qigan/topshirgan)
      activity: !!(videoProgress || audioProgress || theoryProgress || qollanmaProgress || testSubmission || assignmentSubmission),
      trainingType: marker?.trainingType ?? null,
      sections: { video: videoSection, audio: audioSection, theory: theorySection, qollanma: qollanmaSection, test: testSection, assignment: assignmentSection, youtube: youtubeSection },
    })
  }

  // Qulflash (2026-11-27):
  //  • mavzu oldingi (materiali bor) mavzu bajarilgach ochiladi;
  //  • talaba yetib kelgan joy saqlanadi — u biror narsa qilgan eng keyingi
  //    mavzugacha hammasi ochiq: domla keyin eski mavzuga material qo'shsa
  //    ham, o'tilgan mavzular qayta yopilmaydi;
  //  • bo'sh mavzu hech qachon qulflanmaydi va zanjirni buzmaydi.
  let reachedIdx = -1
  built.forEach((topic, i) => { if (!topic.empty && topic.activity) reachedIdx = i })
  const topics: StudentTopicRow[] = []
  let previousCompleted = true
  built.forEach(({ activity: _activity, ...topic }, i) => {
    const locked = topic.empty ? false : !(previousCompleted || i <= reachedIdx)
    if (!topic.empty) previousCompleted = topic.completed
    topics.push({ ...topic, locked })
  })

  res.json({ success: true, data: topics })
})

/* ── GET /my-topic-scores — talabaning mavzu bo'yicha ballari ──────── */
/* ── GET /my-roster-number?subject= — talabaning guruh ro'yxatidagi tartib
   raqami (o'qituvchi jurnalidagi bilan bir xil: shu fanga biriktirilganlar,
   F.I.Sh alifbo tartibida). Topshiriq variantini raqam bo'yicha berganda
   talaba o'z raqamini shu yerdan ko'radi. ── */
router.get("/my-roster-number", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "student") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const subjectName = textValue(req.query.subject)
  const groupId = studentGroupId(req.user)
  if (!subjectName || groupId === null) {
    res.json({ success: true, data: null })
    return
  }
  try {
    const roster = await getJournalRoster(groupId, subjectName)
    const number = rosterNumberIn(roster, studentUserId(req.user), studentIdNumbersOf(req.user))
    res.json({ success: true, data: number ? { number, total: roster.length } : null })
  } catch (err) {
    console.warn("[my-roster-number]", (err as { message?: string })?.message ?? err)
    res.json({ success: true, data: null })
  }
})

router.get("/my-topic-scores", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const subjectName = textValue(req.query.subject)
  if (!subjectName) {
    res.status(400).json({ success: false, message: "subject majburiy" })
    return
  }
  const groupId = studentGroupId(req.user)
  if (groupId === null) {
    res.json({ success: true, data: { topics: [] } })
    return
  }
  const sId = studentUserId(req.user)
  const items = await listTeacherContent({ groupId, subjectName })

  const topicMap = new Map<string, TeacherContentRecord[]>()
  for (const item of items) {
    if (!item.topicKey) continue
    if (!topicMap.has(item.topicKey)) topicMap.set(item.topicKey, [])
    topicMap.get(item.topicKey)!.push(item)
  }
  const topicKeys = Array.from(topicMap.keys()).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

  const contentIds = items.filter(c => c.topicKey).map(c => c.id)
  const [progressList, submissionList, periodCells, miCells] = await Promise.all([
    getProgressBulk(contentIds, [sId]),
    getSubmissionsBulk(contentIds, [sId]),
    computePeriodCells(groupId, subjectName, items, [sId]),
    computeMiCells(items, [sId]),
  ])

  const progressMap = new Map<number, boolean>()
  for (const p of progressList) progressMap.set(p.contentId, p.completed)
  const subMap = new Map<number, number | null>()
  for (const s of submissionList) subMap.set(s.contentId, s.grade)

  const topicsOut = topicKeys.map((key, i) => {
    const group = topicMap.get(key)!
    const mavzuItem = group.find(c => c.type === "mavzu" && c.kind === "topic") ?? group[0]
    const maxScore = group.reduce((s, c) => {
      if (c.type === "exam" || c.type === "assignment") return s + (c.maxScore ?? 0)
      return s
    }, 0)
    let earned = 0; let hasActivity = false
    for (const c of group) {
      if (c.type === "exam" || c.type === "assignment") {
        const g = subMap.get(c.id)
        if (g !== undefined) { earned += normalizeGrade(g, c.maxScore); hasActivity = true }
      }
    }
    return { key, idx: i + 1, title: mavzuItem?.title ?? key, maxScore, score: hasActivity ? earned : null }
  })

  // Jurnal bilan bir xil manba (test / qo'lda / topshirmagan) — 0-100 foiz
  const cells = periodCells.get(sId)
  const on1 = cells?.ON1.pct ?? null
  const on2 = cells?.ON2.pct ?? null
  const yn  = cells?.YN.pct  ?? null
  // Mustaqil ishlar balli (foiz emas) va jurnal maksimallari
  const mi = miCells.get(sId) ?? null

  res.json({ success: true, data: { topics: topicsOut, on1, on2, yn, mi, scale: journalScale(items) } })
})

/* ── GET /content/:id/progress — talabaning ko'rish progresi ──────── */
router.get("/content/:id/progress", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const id = numberValue(req.params.id)
  if (id === null) {
    res.status(400).json({ success: false, message: "Noto'g'ri id" })
    return
  }
  const sId = studentUserId(req.user)
  const progress = await getContentProgress(id, sId)
  res.json({
    success: true,
    data: progress ?? {
      contentId: id,
      studentUserId: sId,
      maxPositionSeconds: 0,
      durationSeconds: null,
      pagesRead: [],
      totalPages: null,
      completed: false,
      completedAt: null,
    },
  })
})

/* ── PUT /content/:id/progress — talabaning ko'rish progresini yangilash ── */
router.put("/content/:id/progress", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const id = numberValue(req.params.id)
  if (id === null) {
    res.status(400).json({ success: false, message: "Noto'g'ri id" })
    return
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const positionSeconds = numberValue(body.positionSeconds) ?? undefined
  const durationSeconds = numberValue(body.durationSeconds) ?? undefined
  const totalPages = numberValue(body.totalPages) ?? undefined
  const pagesRead = Array.isArray(body.pagesRead)
    ? body.pagesRead.map((v) => Number(v)).filter((n) => Number.isFinite(n))
    : undefined
  const forceCompleted = body.completed === true ? true : undefined

  const progress = await upsertContentProgress({
    contentId: id,
    studentUserId: studentUserId(req.user),
    positionSeconds,
    durationSeconds,
    pagesRead,
    totalPages,
    forceCompleted,
  })
  res.json({ success: true, data: progress })
})

/* ── GET /content/:id — bitta element ──────────────────────────────── */
router.get("/content/:id", async (req: AuthRequest, res: Response): Promise<void> => {
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }

  if (req.user?.role === "employee") {
    if (content.teacherUserId !== teacherUserId(req.user)) {
      res.status(403).json({ success: false, message: "Sizga ruxsat yo'q" })
      return
    }
    res.json({ success: true, data: content })
    return
  }

  const groupId = studentGroupId(req.user)
  if (groupId === null || groupId !== content.groupId) {
    res.status(403).json({ success: false, message: "Sizga ruxsat yo'q" })
    return
  }
  const [withReopen] = await applyMyRetakeGrants(await applyTopicReopen([content]), studentUserId(req.user))
  res.json({ success: true, data: presentForStudent(withReopen) })
})

/* ── Avtomatik bildirishnoma — faqat platforma ichida ("Xabarnomalar"),
   aniq egasiga (rol + ID). Avval shu matnlar umumiy Telegram bot-guruhiga
   ham yuborilardi — bitta talabaning bahosi guruhdagi hammaga ko'rinib
   qolardi, shuning uchun bu nusxa olib tashlandi (shaxsiy chat_id yo'q). ── */
async function notifyUser(
  role: "student" | "employee",
  userId: number,
  type: NotificationType,
  title: string,
  body: string,
  i18n?: { key: string; params?: Record<string, string | number>; link?: string }
) {
  try {
    await createNotification({
      role, userId, type, title, body,
      link: i18n?.link ?? null,
      i18nKey: i18n?.key ?? null,
      i18nParams: i18n?.params ?? null,
    })
  } catch { /* best-effort — asosiy oqimga ta'sir qilmaydi */ }
}

/** Talaba ish yuborganda o'qituvchiga — har bir ish uchun alohida emas, shu
 *  topshiriq bo'yicha bitta yig'ma xabar. Guruh, fan va oxirgi yuborgan
 *  talaba ko'rinadi; havola Baholash sahifasida aynan shu topshiriqni ochadi. */
function notifyGradePending(content: TeacherContentRecord, studentName: string) {
  void (async () => {
    const group = content.groupId != null ? await getGroupById(content.groupId) : null
    const groupName = group?.name ?? "—"
    const { title, subjectName } = content
    const query = new URLSearchParams({ subject: subjectName, content: String(content.id) })
    if (content.groupId != null) query.set("group", String(content.groupId))
    bumpGroupedSafe({
      role: "employee",
      userId: content.teacherUserId,
      type: "reminder",
      groupKey: `grade-pending:${content.id}`,
      link: `/oqituvchi-kabineti/baholash-page?${query.toString()}`,
      i18nKey: "gradePendingFrom",
      params: { title, group: groupName, subject: subjectName, student: studentName },
      text: (n) => ({
        title: `Baholash kutilmoqda — ${groupName}`,
        body: `${groupName} · ${subjectName} — ${title}: ${n} ta ish baholashni kutmoqda (oxirgisi: ${studentName})`,
      }),
    })
  })().catch(() => { /* best-effort */ })
}

/** Guruhdagi (platformadan foydalangan) talabalarga yangi material haqida xabar beradi. */
async function notifyGroupStudents(groupId: number, title: string, body: string, i18n?: { key: string; params?: Record<string, string | number> }) {
  try {
    for (const owner of await studentOwnersInGroups([groupId])) {
      await notifyUser("student", owner.userId, "teacher", title, body, i18n)
    }
  } catch { /* best-effort */ }
}

/* ── POST /content — yangi darslik/topshiriq/imtihon yaratish ──────── */
router.post("/content", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi kontent yarata oladi" })
    return
  }

  const isJson = (req.headers["content-type"] || "").toString().toLowerCase().includes("application/json")
  const source: Record<string, unknown> = isJson
    ? (req.body && typeof req.body === "object" ? req.body : {})
    : (req.query as Record<string, unknown>)
  const meta = readContentMeta(source)

  if (!meta.type) {
    res.status(400).json({ success: false, message: `type maydoni quyidagilardan biri bo'lishi kerak: ${CONTENT_TYPES.join(", ")}` })
    return
  }
  const scoreError = maxScoreError(meta.maxScore)
  if (scoreError) {
    res.status(400).json({ success: false, message: scoreError })
    return
  }
  // Brauzer accept filtri sudrab tashlangan faylni tekshirmaydi — Video/Audio
  // bo'limiga boshqa turdagi fayl (masalan Word) yozilib qolmasin
  if (!isJson && meta.type === "mavzu") {
    const kindError = mediaKindFileError(meta.kind, textValue(req.query.filename || req.headers["x-file-name"]))
    if (kindError) {
      res.status(400).json({ success: false, message: kindError })
      return
    }
  }
  if (meta.groupId === null) {
    res.status(400).json({ success: false, message: "groupId majburiy" })
    return
  }
  if (!meta.subjectName) {
    res.status(400).json({ success: false, message: "subjectName majburiy" })
    return
  }
  if (!meta.title) {
    res.status(400).json({ success: false, message: "title majburiy" })
    return
  }
  if (!meta.availableFrom || !isValidDate(meta.availableFrom)) {
    res.status(400).json({ success: false, message: "availableFrom (ochilish vaqti) majburiy va to'g'ri sana bo'lishi kerak" })
    return
  }
  if (meta.deadline && !isValidDate(meta.deadline)) {
    res.status(400).json({ success: false, message: "deadline noto'g'ri sana formatida" })
    return
  }

  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(meta.groupId)) {
    const allowed = meta.type === "kurs-topshiriq" && (await employeeTeachesGroup(meta.groupId, req.user))
    if (!allowed) {
      res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
      return
    }
  }

  // Oraliq/yakuniy nazorat: tugash vaqti majburiy, urinishlar cheksiz bo'lmaydi
  // (o'qituvchi son qo'ymasa — 1 ta); oraliqda ON1/ON2 o'rni tanlanadi va uni
  // faqat ma'ruza o'qituvchisi yaratadi
  const isOraliq = isOraliqItem(meta)
  const isMustaqilControl = isMustaqilControlItem(meta)
  if ((meta.type === "exam" && isControlExam(meta.controlType)) || isOraliq || isMustaqilControl) {
    if (!meta.deadline || new Date(meta.deadline).getTime() <= new Date(meta.availableFrom).getTime()) {
      res.status(400).json({ success: false, message: "Nazorat uchun tugash vaqti majburiy va ochilish vaqtidan keyin bo'lishi kerak" })
      return
    }
    if (meta.type === "exam" && (!meta.attemptsCount || meta.attemptsCount < 1)) meta.attemptsCount = 1
  }

  // Oraliq / mustaqil ish balli — ma'ruza yoki amaliyotning 35 balidan ulush.
  // Topshiriq 0..ball oralig'ida baholanadi (maksimal bali shu ballga teng);
  // test esa 100 ballikda yechiladi va jurnalda foizi ballga aylanadi
  // (10 ballik testda 80% → 8).
  const isMustaqil = isMustaqilControl
  if (isMustaqilControl && meta.gradePoints === null) {
    res.status(400).json({ success: false, message: `Mustaqil ish uchun ball kiriting (1 dan ${PART_TOTAL} gacha)` })
    return
  }
  if (meta.gradePoints !== null && !(isOraliq || isMustaqil)) meta.gradePoints = null
  if (meta.gradePoints !== null) {
    if (!Number.isInteger(meta.gradePoints) || meta.gradePoints < 1 || meta.gradePoints > PART_TOTAL) {
      res.status(400).json({ success: false, message: `Ball 1 dan ${PART_TOTAL} gacha butun son bo'lishi kerak` })
      return
    }
    if (meta.type === "assignment") meta.maxScore = meta.gradePoints
  }
  if (isMustaqil && meta.gradePoints !== null) {
    if (!(GRADE_PARTS as readonly string[]).includes(meta.gradePart)) meta.gradePart = LECTURE_PART
  } else {
    meta.gradePart = ""
  }

  if (isOraliq) {
    if (!(await teachesLecture(tId, meta.groupId, meta.subjectName))) {
      res.status(403).json({ success: false, message: LECTURE_ONLY_MESSAGE })
      return
    }
    if ((ORALIQ_SLOTS as readonly string[]).includes(meta.kind)) {
      const taken = await oraliqSlotTaken(meta.groupId, meta.subjectName, meta.kind)
      if (taken) {
        res.status(409).json({ success: false, message: `Bu guruhda ${meta.kind} allaqachon bor ("${taken.title}") — o'shani tahrirlang yoki o'chiring` })
        return
      }
    } else {
      // ON tanlovisiz so'rov (masalan yangilanmagan eski forma) — birinchi bo'sh o'rin
      let free: string | null = null
      for (const slot of ORALIQ_SLOTS) {
        if (!(await oraliqSlotTaken(meta.groupId, meta.subjectName, slot))) { free = slot; break }
      }
      if (!free) {
        res.status(409).json({ success: false, message: "Bu guruhda ON1 va ON2 allaqachon bor — mavjudini tahrirlang yoki o'chiring" })
        return
      }
      meta.kind = free
    }
  }

  if (isOraliq || meta.gradePoints !== null) {
    const error = await checkGradeBudget({
      id: -1, type: meta.type, groupId: meta.groupId, subjectName: meta.subjectName, topicKey: meta.topicKey || null,
      title: meta.title, kind: meta.kind || null, trainingType: meta.trainingType || null, controlType: meta.controlType || null,
      gradePoints: meta.gradePoints, gradePart: meta.gradePart || null, isActive: true,
      availableFrom: meta.availableFrom, questionCount: 0,
    } as TeacherContentRecord)
    if (error) {
      res.status(400).json({ success: false, message: error })
      return
    }
  }

  const baseInput = {
    type: meta.type,
    teacherUserId: tId,
    groupId: meta.groupId,
    subjectName: meta.subjectName,
    topicKey: meta.topicKey || null,
    title: meta.title,
    description: meta.description || null,
    kind: meta.kind || null,
    trainingType: meta.trainingType || null,
    controlType: meta.controlType || null,
    resourceType: meta.resourceType || null,
    meetingLink: meta.meetingLink || null,
    availableFrom: meta.availableFrom,
    deadline: meta.deadline || null,
    maxScore: meta.maxScore,
    attemptsCount: meta.attemptsCount,
    questionDisplayCount: meta.questionDisplayCount,
    language: meta.language || null,
    isAdaptive: meta.isAdaptive,
    completionPoints: meta.completionPoints,
    gradePoints: meta.gradePoints,
    gradePart: meta.gradePart || null,
    durationMinutes: meta.durationMinutes,
    trainingLoad: meta.trainingLoad,
    lessonDate: meta.lessonDate || null,
    delivered: meta.delivered,
  }

  const isRealMaterial = meta.type === "mavzu" && !!meta.kind && meta.kind !== "topic"

  // Shu guruhda shu fan/tur/nomdagi mavzu allaqachon bo'lsa — yangisini
  // yaratmay, mavjudini qaytaramiz. Avval ikki marta bosish, bir nechta
  // guruhga yuklash va h.k. bir guruhda takror mavzular hosil qilardi —
  // talaba ikkalasini ko'rar, o'qituvchi esa bittasini ko'rardi.
  if (meta.type === "mavzu" && meta.kind === "topic") {
    const [existing] = await findTopicMarkers(tId, meta.groupId, meta.subjectName, meta.trainingType || null, meta.title)
    if (existing) {
      res.json({ success: true, data: existing, existed: true })
      return
    }
  }

  if (isJson) {
    const record = await createTeacherContent({ ...baseInput, file: null })
    res.status(201).json({ success: true, data: record })
    if (isRealMaterial) {
      void notifyGroupStudents(meta.groupId, "Yangi material qo'shildi", `${meta.subjectName} fanidan yangi material: ${meta.title}`, { key: "newMaterial", params: { subject: meta.subjectName, title: meta.title } })
    }
    return
  }

  // Xom oqim sifatida fayl yuborilmoqda (Content-Type: application/json emas)
  const file = await receiveUploadedFile(req, res)
  if (!file) return
  const record = await createTeacherContent({ ...baseInput, file })
  res.status(201).json({ success: true, data: record })
  if (isRealMaterial) {
    void notifyGroupStudents(meta.groupId, "Yangi material qo'shildi", `${meta.subjectName} fanidan yangi material: ${meta.title}`, { key: "newMaterial", params: { subject: meta.subjectName, title: meta.title } })
  }
})

/* ── POST /content/:id/files — qo'shimcha fayl biriktirish (bir nechta) ── */
router.post("/content/:id/files", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi fayl biriktira oladi" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const file = await receiveUploadedFile(req, res)
  if (!file) return
  const files = await addContentFile(id!, file)
  res.status(201).json({ success: true, data: files })
})

/* ── DELETE /content/:id/files/:fileId — biriktirilgan faylni o'chirish ── */
router.delete("/content/:id/files/:fileId", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi o'chira oladi" })
    return
  }
  const id = numberValue(req.params.id)
  const fileId = numberValue(req.params.fileId)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.teacherUserId !== teacherUserId(req.user) || fileId === null) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const removed = await removeContentFile(id!, fileId)
  if (!removed) {
    res.status(404).json({ success: false, message: "Fayl topilmadi" })
    return
  }
  res.json({ success: true, message: "O'chirildi" })
})

/* ── PUT /content/:id — tahrirlash ─────────────────────────────────── */
router.put("/content/:id", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi tahrirlay oladi" })
    return
  }
  const id = numberValue(req.params.id)
  const existing = id !== null ? await getTeacherContent(id) : null
  if (!existing || existing.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }

  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const patch: UpdateContentInput = {}

  // Mavzu deadline'i o'tgach test parametrlari o'zgartirilmaydi — talabalar
  // allaqachon shu shartlar asosida test topshirgan bo'lishi mumkin, adolat
  // uchun muzlatib qo'yiladi. Mavzuning O'Z deadline'ini esa o'qituvchi muddat
  // o'tgandan keyin ham uzaytira oladi (yangi muddat testga ham tarqaladi va
  // parametrlar yana ochiladi).
  // Faqat haqiqatan o'zgargan parametr hisobga olinadi (forma har safar hammasini
  // yuboradi), muddat esa so'rovdagi YANGI muddat bo'yicha tekshiriladi — shunda
  // o'qituvchi muddati o'tgan nazoratni shu formaning o'zida uzaytira oladi.
  const numberChanged = (key: "attemptsCount" | "questionDisplayCount" | "maxScore" | "durationMinutes") =>
    key in body && numberValue(body[key]) !== existing[key]
  const isExamSettingsChange = existing.type === "exam" && (
    numberChanged("attemptsCount") || numberChanged("questionDisplayCount") || numberChanged("maxScore") ||
    numberChanged("durationMinutes") || ("isAdaptive" in body && boolValue(body.isAdaptive) !== existing.isAdaptive)
  )
  const requestedDeadline = "deadline" in body ? textValue(body.deadline) : null
  const effectiveDeadline = requestedDeadline && isValidDate(requestedDeadline) ? requestedDeadline : existing.deadline
  if (isExamSettingsChange && effectiveDeadline && new Date(effectiveDeadline).getTime() < Date.now()) {
    res.status(403).json({ success: false, message: "Mavzu muddati tugagan — test parametrlarini o'zgartirish uchun avval mavzu muddatini uzaytiring" })
    return
  }
  // Oraliq / mustaqil ish: muddatdan keyin 5 kun o'tgach qayta ochib bo'lmaydi —
  // muddatni o'zgartirish ham (u nazoratni butun guruhga qayta ochib yuborardi).
  // 30 kungacha faqat belgilangan talabalarga — «2-qayta topshirish» so'rovi orqali.
  if ((isOraliqItem(existing) || isMustaqilControlItem(existing)) && requestedDeadline && isValidDate(requestedDeadline) &&
      existing.deadline && Math.abs(new Date(requestedDeadline).getTime() - new Date(existing.deadline).getTime()) > 60_000 &&
      !reopenWindow(existing.deadline).open) {
    const second = reopenWindow(existing.deadline).secondOpen
    res.status(403).json({
      success: false,
      message: second
        ? `Nazorat muddatidan keyin ${REOPEN_WINDOW_DAYS} kun o'tdi — muddatni o'zgartirib bo'lmaydi. Kelmagan talabalarni Imtihonlar ro'yxatidagi «2-qayta topshirish» tugmasi orqali oching (admin tasdiqlaydi)`
        : `Qayta ochish muddati tugagan: nazorat muddatidan keyin ${REOPEN_WINDOW_DAYS} kun o'tdi, muddatni o'zgartirib bo'lmaydi`,
    })
    return
  }
  const isTopicMarker = existing.type === "mavzu" && existing.kind === "topic"

  if (typeof body.title === "string" && body.title.trim()) patch.title = body.title
  if ("description" in body) patch.description = textValue(body.description) || null
  if (typeof body.subjectName === "string" && body.subjectName.trim()) patch.subjectName = body.subjectName
  if ("kind" in body) patch.kind = textValue(body.kind) || null
  if ("trainingType" in body) patch.trainingType = textValue(body.trainingType) || null
  if ("controlType" in body) patch.controlType = textValue(body.controlType) || null
  if ("attemptsCount" in body) patch.attemptsCount = numberValue(body.attemptsCount)
  if ("questionDisplayCount" in body) patch.questionDisplayCount = numberValue(body.questionDisplayCount)
  if ("language" in body) patch.language = textValue(body.language) || null
  if ("isAdaptive" in body) patch.isAdaptive = boolValue(body.isAdaptive)

  if (typeof body.availableFrom === "string" && body.availableFrom.trim()) {
    if (!isValidDate(body.availableFrom)) {
      res.status(400).json({ success: false, message: "availableFrom noto'g'ri sana formatida" })
      return
    }
    patch.availableFrom = body.availableFrom
  }
  if ("deadline" in body) {
    const deadline = textValue(body.deadline)
    if (deadline && !isValidDate(deadline)) {
      res.status(400).json({ success: false, message: "deadline noto'g'ri sana formatida" })
      return
    }
    patch.deadline = deadline || null
  }
  if ("maxScore" in body) {
    patch.maxScore = numberValue(body.maxScore)
    const scoreError = maxScoreError(patch.maxScore)
    if (scoreError) {
      res.status(400).json({ success: false, message: scoreError })
      return
    }
  }
  if ("completionPoints" in body) patch.completionPoints = numberValue(body.completionPoints)
  if ("durationMinutes" in body) patch.durationMinutes = numberValue(body.durationMinutes)
  if ("trainingLoad" in body) patch.trainingLoad = numberValue(body.trainingLoad)
  if ("lessonDate" in body) patch.lessonDate = textValue(body.lessonDate) || null
  if ("delivered" in body) patch.delivered = boolValue(body.delivered)
  if ("isActive" in body) patch.isActive = boolValue(body.isActive)

  if ((existing.type === "exam" && isControlExam(existing.controlType)) || isOraliqItem(existing) || isMustaqilControlItem(existing)) {
    if (existing.type === "exam" && "attemptsCount" in body && !(patch.attemptsCount && patch.attemptsCount > 0)) patch.attemptsCount = 1
    if ("deadline" in body && !patch.deadline) {
      res.status(400).json({ success: false, message: "Nazorat uchun tugash vaqti majburiy" })
      return
    }
  }

  // Oraliq / mustaqil ish balli (va mustaqil ishning ma'ruza/amaliyot qismi)
  const isMustaqilItem = isMustaqilControlItem(existing)
  if ((isOraliqItem(existing) || isMustaqilItem) && "gradePoints" in body) {
    const points = numberValue(body.gradePoints)
    if (points !== null && (!Number.isInteger(points) || points < 1 || points > PART_TOTAL)) {
      res.status(400).json({ success: false, message: `Ball 1 dan ${PART_TOTAL} gacha butun son bo'lishi kerak` })
      return
    }
    patch.gradePoints = points
  }
  if (isMustaqilItem && "gradePart" in body) {
    const part = textValue(body.gradePart)
    patch.gradePart = (GRADE_PARTS as readonly string[]).includes(part) ? part : LECTURE_PART
  }
  const budgetChanged = (patch.gradePoints !== undefined && patch.gradePoints !== existing.gradePoints) ||
    (patch.gradePart !== undefined && patch.gradePart !== existing.gradePart) ||
    (isOraliqItem(existing) && patch.kind !== undefined && patch.kind !== existing.kind)
  if (budgetChanged) {
    const error = await checkGradeBudget({ ...existing, ...patch } as TeacherContentRecord)
    if (error) {
      res.status(400).json({ success: false, message: error })
      return
    }
  }
  // Oraliq / mustaqil ish topshirig'ining maksimal bali doim baliga teng —
  // yangilangandan keyin syncTaskMaxScore moslaydi (baholar ham shu nisbatda)
  const scoredTask = existing.type === "assignment" && (isOraliqItem(existing) || isMustaqilItem)
  if (scoredTask) delete patch.maxScore
  if (isOraliqItem(existing) && patch.kind !== undefined && patch.kind !== existing.kind) {
    if (!(ORALIQ_SLOTS as readonly string[]).includes(patch.kind ?? "")) {
      res.status(400).json({ success: false, message: "Oraliq nazorat qaysi ekanini tanlang: ON1 yoki ON2" })
      return
    }
    const taken = await oraliqSlotTaken(existing.groupId, existing.subjectName, patch.kind!, existing.id)
    if (taken) {
      res.status(409).json({ success: false, message: `Bu guruhda ${patch.kind} allaqachon bor ("${taken.title}")` })
      return
    }
  }

  let updated = await updateTeacherContent(id!, patch)
  if (scoredTask && updated) {
    const points = updated.gradePoints ?? (updated.kind === "ON1" || updated.kind === "ON2" ? slotPoints(updated, updated.kind) : null)
    if (points != null && updated.maxScore !== points) {
      await syncTaskMaxScore(updated.id, points)
      updated = await getTeacherContent(updated.id)
    }
  }
  // Marker'ning deadline/turi mavzuning barcha qismlari uchun amal qiladi
  if (isTopicMarker && existing.topicKey && (patch.deadline !== undefined || patch.trainingType !== undefined)) {
    await updateTopicItems(existing.topicKey, existing.teacherUserId, {
      deadline: patch.deadline,
      trainingType: patch.trainingType,
    })
  }
  res.json({ success: true, data: updated })
})

/* ── PATCH /content/:id/toggle — "Faol" holatini almashtirish ──────── */
router.patch("/content/:id/toggle", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi o'zgartira oladi" })
    return
  }
  const id = numberValue(req.params.id)
  const existing = id !== null ? await getTeacherContent(id) : null
  if (!existing || existing.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  // Nofaol oraliqni qayta yoqishda — shu ON o'rnida boshqa faol oraliq bo'lmasin
  if (!existing.isActive && isOraliqItem(existing) && existing.kind) {
    const taken = await oraliqSlotTaken(existing.groupId, existing.subjectName, existing.kind, existing.id)
    if (taken) {
      res.status(409).json({ success: false, message: `Bu guruhda faol ${existing.kind} allaqachon bor ("${taken.title}")` })
      return
    }
  }
  if (!existing.isActive && (isOraliqItem(existing) || existing.gradePoints != null)) {
    const error = await checkGradeBudget({ ...existing, isActive: true })
    if (error) {
      res.status(409).json({ success: false, message: error })
      return
    }
  }
  const updated = await updateTeacherContent(id!, { isActive: !existing.isActive })
  res.json({ success: true, data: updated })
})

/* ── DELETE /content/:id ───────────────────────────────────────────── */
router.delete("/content/:id", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi o'chira oladi" })
    return
  }
  const id = numberValue(req.params.id)
  const existing = id !== null ? await getTeacherContent(id) : null
  if (!existing || existing.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const locked = await endedWithResults([existing])
  if (locked) {
    res.status(409).json({ success: false, message: locked })
    return
  }
  await deleteTeacherContent(id!)
  res.json({ success: true, message: "O'chirildi" })
})

/* Muddati tugagan ishning talaba natijalari (baho, urinishlar) saqlanib
   qoladi: bunday kontentni — yoki uni ichiga olgan mavzuni — o'qituvchi
   o'chira olmaydi. Muddati tugamagan yoki muddatsiz bo'lsa natijalari bilan
   birga o'chadi (masalan xato yuklangan oraliq: talabalar yangisini topshiradi). */
async function endedWithResults(items: TeacherContentRecord[]): Promise<string | null> {
  const now = new Date()
  const ended = items.filter((i) => i.deadline && contentStatus(now, i.availableFrom, i.deadline) === "closed")
  if (!ended.length) return null
  const [rows] = await pool.query<import("mysql2").RowDataPacket[]>(
    "SELECT content_id, COUNT(*) AS n FROM lms_submissions WHERE content_id IN (?) GROUP BY content_id",
    [ended.map((i) => i.id)]
  )
  const hit = rows.find((r) => Number(r.n) > 0)
  if (!hit) return null
  const title = ended.find((i) => i.id === Number(hit.content_id))?.title ?? ""
  return `«${title}» muddati tugagan va ${Number(hit.n)} ta talabaning natijasi bor — baholar saqlanib qolishi uchun uni o'chirib bo'lmaydi`
}

/* ── DELETE /content/:id/my-submission — talaba oraliq / mustaqil ish
   topshirig'iga yuklagan, hali baholanmagan ishini o'chiradi (xato fayl).
   Baholangan ish o'chirilmaydi: qayta urinish bo'lsa yangisi yuklanadi va
   eskisi o'rniga yoziladi. Keyingi urinishdagi ish ham faqat almashtiriladi —
   o'chirilsa urinishlar hisobi yo'qolardi. Mavzu topshiriqlari (keyingi
   mavzuni ochadi) bu yerga kirmaydi. ── */
router.delete("/content/:id/my-submission", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.type !== "assignment" || content.topicKey || content.groupId !== studentGroupId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const sId = studentUserId(req.user)
  const existing = await getSubmissionForStudent(content.id, sId)
  if (!existing) {
    res.status(404).json({ success: false, message: "Yuklangan ish yo'q" })
    return
  }
  if (existing.grade != null) {
    res.status(409).json({ success: false, message: "Baholangan ishni o'chirib bo'lmaydi — qayta urinish bo'lsa, yangisini yuklang: eskisi o'rniga yoziladi" })
    return
  }
  if (existing.attemptsUsed > 1) {
    res.status(409).json({ success: false, message: "Bu urinishdagi ishni o'chirib bo'lmaydi — yangisini yuklasangiz, eskisi o'rniga yoziladi" })
    return
  }
  const status = contentStatus(new Date(), content.availableFrom, content.deadline)
  const canStillSubmit = status === "open" ||
    (status === "closed" && (!!(await getActiveRetakeGrant(content.id, sId)) || (await isTopicReopened(content.topicKey))))
  if (!canStillSubmit) {
    res.status(403).json({ success: false, message: "Topshirish vaqti tugagan — ishni o'chirib bo'lmaydi" })
    return
  }
  await deleteSubmission(existing)
  res.json({ success: true, message: "O'chirildi" })
})

/* ── POST /content/:id/submit — talaba topshiradi ──────────────────── */
router.post("/content/:id/submit", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba topshira oladi" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  if (content.type === "lesson") {
    res.status(400).json({ success: false, message: "Darslikka topshiriq yuborib bo'lmaydi" })
    return
  }

  const groupId = studentGroupId(req.user)
  if (groupId === null || groupId !== content.groupId) {
    res.status(403).json({ success: false, message: "Bu sizning guruhingiz uchun emas" })
    return
  }

  const status = contentStatus(new Date(), content.availableFrom, content.deadline)
  if (status === "locked") {
    res.status(403).json({ success: false, message: "Bu topshiriq hali ochilmagan" })
    return
  }
  const sId = studentUserId(req.user)
  // Muddat o'tgan bo'lsa ham qabul qilinadi: mavzu qayta ochilgan yoki admin
  // shu talabaga ruxsat bergan (masalan oraliq topshiriqqa kelmagan talaba)
  const lateGrant = await getActiveRetakeGrant(content.id, sId)
  const lateAllowed = status !== "closed" || !!lateGrant || (await isTopicReopened(content.topicKey))
  if (!lateAllowed) {
    res.status(403).json({ success: false, message: "Topshirish vaqti tugagan — endi hech narsa yuborib bo'lmaydi" })
    return
  }

  // Qayta yuklash bahoni o'chiradi — 60% dan o'tgan topshiriqning bahosi
  // yo'qolmasligi uchun qayta yuborish yopiladi (pastroq bo'lsa — mumkin).
  // Oraliq / mustaqil ish topshirig'i esa baholangach qayta yuklanmaydi —
  // admin shu talabaga qayta ochib bergan bo'lsagina.
  // Mustaqil ishga o'qituvchi bir necha urinish bergan bo'lsa (attemptsCount),
  // baholangan ishni urinishlar tugaguncha qayta yuklash mumkin — joriy baho
  // o'chadi, o'qituvchi yangisini baholaydi (oxirgi baho hisoblanadi).
  let nextAttempt = false
  // Qayta yuklanganda eski fayl o'rniga yangisi yoziladi — eskisi serverdan ham o'chadi
  let previousFile: string | null = null
  if (content.type === "assignment") {
    const existing = await getSubmissionForStudent(content.id, sId)
    previousFile = existing?.file?.relativePath ?? null
    const maxAttempts = content.attemptsCount && content.attemptsCount > 0 ? content.attemptsCount : 1
    nextAttempt = !!existing && existing.grade != null && isScoredWork(content) && !lateGrant &&
      existing.attemptsUsed < maxAttempts
    if (existing && existing.grade != null && isScoredWork(content) && !lateGrant && !nextAttempt) {
      res.status(409).json({ success: false, message: "Bu topshiriq allaqachon baholangan" })
      return
    }
    if (!nextAttempt && existing && existing.grade != null && isExamPassed(normalizeGrade(existing.grade, content.maxScore), content.maxScore)) {
      res.status(409).json({ success: false, message: "Bu topshiriq allaqachon baholangan va siz o'tgansiz" })
      return
    }
  }
  const isJson = (req.headers["content-type"] || "").toString().toLowerCase().includes("application/json")

  if (isJson) {
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
    const submission = await upsertSubmission({
      contentId: content.id,
      studentUserId: sId,
      studentFullName: fullNameOf(req.user),
      groupId,
      comment: textValue(body.comment) || null,
      file: null,
      nextAttempt,
    })
    removeStoredFile(previousFile)
    if (lateGrant) await consumeRetakeGrant(content.id, sId)
    res.status(201).json({ success: true, data: submission })
    notifyGradePending(content, fullNameOf(req.user))
    recordRosterNumber(content, submission.id, req.user)
    return
  }

  // Xom fayl oqimi
  const originalName = textValue(req.query.filename || req.headers["x-file-name"]) || "fayl"
  const ext = path.extname(originalName).toLowerCase()
  if (ext && !ALLOWED_EXTENSIONS.has(ext)) {
    res.status(400).json({ success: false, message: "Bu turdagi fayl qabul qilinmaydi" })
    return
  }
  const contentLength = Number(req.headers["content-length"] || 0)
  if (contentLength > MAX_UPLOAD_BYTES) {
    res.status(413).json({ success: false, message: "Fayl hajmi ruxsat etilgan chegaradan katta" })
    return
  }

  const storedName = sanitizeFilename(originalName)
  const relativePath = `/submissions/${storedName}`
  const uploadPath = resolveInside(submissionUploadsDir(), storedName)
  if (!uploadPath) {
    res.status(400).json({ success: false, message: "Fayl nomi yaroqsiz" })
    return
  }
  const absolutePath: string = uploadPath
  const stream = fs.createWriteStream(absolutePath)
  let written = 0
  let done = false

  function fail(status: number, message: string) {
    if (done) return
    done = true
    req.unpipe(stream)
    stream.destroy()
    fs.rm(absolutePath, { force: true }, () => undefined)
    res.status(status).json({ success: false, message })
  }

  req.on("data", (chunk: Buffer) => {
    written += chunk.length
    if (written > MAX_UPLOAD_BYTES) fail(413, "Fayl hajmi ruxsat etilgan chegaradan katta")
  })
  req.on("error", () => fail(400, "Fayl yuklashda xatolik"))
  stream.on("error", () => fail(500, "Fayl saqlanmadi"))

  stream.on("finish", async () => {
    if (done) return
    done = true

    // Yozish tugagach holatni yana tekshiramiz — yozish davomida dedline o'tib
    // ketgan bo'lishi mumkin (qayta ochilgan / ruxsat berilgan bo'lsa — qabul)
    const recheck = contentStatus(new Date(), content.availableFrom, content.deadline)
    if (recheck === "closed" && status !== "closed") {
      fs.rm(absolutePath, { force: true }, () => undefined)
      res.status(403).json({ success: false, message: "Topshirish vaqti tugagan — endi hech narsa yuborib bo'lmaydi" })
      return
    }

    const file: ContentFile = {
      name: storedName,
      originalName,
      mimeType: safeMimeType(originalName),
      size: written,
      relativePath,
      url: "",
    }
    const submission = await upsertSubmission({
      contentId: content.id,
      studentUserId: sId,
      studentFullName: fullNameOf(req.user),
      groupId,
      comment: textValue(req.query.comment) || null,
      file,
      nextAttempt,
    })
    if (previousFile !== file.relativePath) removeStoredFile(previousFile)
    if (lateGrant) await consumeRetakeGrant(content.id, sId)
    res.status(201).json({ success: true, data: submission })
    notifyGradePending(content, fullNameOf(req.user))
    recordRosterNumber(content, submission.id, req.user)
  })

  req.pipe(stream)
})

/* ── GET /content/:id/submissions/me — talabaning o'z natijasi ─────── */
router.get("/content/:id/submissions/me", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const id = numberValue(req.params.id)
  if (id === null) {
    res.status(400).json({ success: false, message: "Noto'g'ri so'rov" })
    return
  }
  const sId = studentUserId(req.user)
  const submission = await getSubmissionForStudent(id, sId)
  // Talaba o'z natijasi yonida imtihon paytidagi qoidabuzarliklarini ko'radi
  // (masalan "yuz ko'rinmadi" — test nega to'xtaganini tushunishi uchun)
  const violationCounts = submission ? await getStudentViolationCounts(id, sId) : null
  res.json({ success: true, data: submission ? { ...submission, violationCounts } : null })
})

/* ── GET /submissions/mine?ids=1,2,3 — talabaning bir nechta ishdagi o'z
   natijasi bir so'rovda (Imtihonlar sahifasi: topshirildi / tekshirilmoqda /
   baho). Faqat holat uchun kerakli maydonlar — fayl va javoblar emas. ── */
router.get("/submissions/mine", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const ids = [...new Set(textValue(req.query.ids).split(",").map(Number)
    .filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500)
  const submissions = await listStudentSubmissions(studentUserId(req.user), ids)
  const seen = new Set<number>()
  const data = submissions
    .filter((s) => !seen.has(s.contentId) && !!seen.add(s.contentId))
    .map((s) => ({
      contentId: s.contentId,
      grade: s.grade,
      submittedAt: s.submittedAt,
      gradedAt: s.gradedAt,
      attemptsUsed: s.attemptsUsed,
      retakeGranted: s.retakeGranted,
    }))
  res.json({ success: true, data })
})

/* ── GET /content/:id/submissions — o'qituvchi uchun ro'yxat ───────── */
router.get("/content/:id/submissions", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi ko'ra oladi" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const submissions = await listSubmissions(content.id)
  // Raqam yuborilgan paytda yoziladi; undan oldingi ishlar uchun — hozirgi jurnal ro'yxatidan
  if (content.type === "assignment" && content.groupId != null && submissions.some((s) => s.rosterNumber == null)) {
    const roster = await getJournalRoster(content.groupId, content.subjectName).catch(() => [])
    for (const s of submissions) if (s.rosterNumber == null) s.rosterNumber = rosterNumberIn(roster, s.studentUserId)
  }
  res.json({ success: true, data: submissions })
})

/* ── POST /content/:id/retake-grants — o'qituvchi o'z testida tanlangan
   (yiqilgan) talabalarga bittadan qo'shimcha urinish beradi. Muddat o'tgan
   bo'lsa ham ishlaydi; testdan o'tgan talabalar o'tkazib yuboriladi. ───── */
router.post("/content/:id/retake-grants", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.type !== "exam" || content.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Test topilmadi" })
    return
  }
  // Oraliq va mustaqil ish faqat so'rov orqali ochiladi (admin tasdiqlaydi)
  if (content.controlType === "oraliq" || content.controlType === MUSTAQIL_CONTROL) {
    res.status(403).json({ success: false, message: "Oraliq nazorat va mustaqil ishni qayta ochish — Imtihonlar ro'yxatida «Qayta ochish so'rovi» orqali, admin tasdiqlaydi" })
    return
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const ids = Array.isArray(body.studentUserIds)
    ? body.studentUserIds.map((v) => numberValue(v)).filter((n): n is number => n !== null)
    : []
  if (!ids.length) {
    res.status(400).json({ success: false, message: "Talaba tanlanmagan" })
    return
  }
  const granted = await grantRetakesForContent(content, ids, fullNameOf(req.user) || null, textValue(body.reason) || null)
  res.json({ success: true, data: { granted }, message: `${granted} ta talabaga qayta urinish ruxsati berildi` })
})

/* ── Oraliq nazorat / mustaqil ishni qayta ochish so'rovi (2026-11-27) ──
   Muddat tugagach 5 kun ichida o'qituvchi talabalarni belgilab so'rov
   yuboradi, admin tasdiqlasa o'shalarga bir martalik ruxsat beriladi.
   5 kundan keyin qayta ochib bo'lmaydi. ─────────────────────────────── */
async function ownReopenableContent(req: AuthRequest, res: Response): Promise<TeacherContentRecord | null> {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return null
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.teacherUserId !== teacherUserId(req.user) || !(isOraliqItem(content) || isMustaqilControlItem(content))) {
    res.status(404).json({ success: false, message: "Nazorat topilmadi" })
    return null
  }
  return content
}

/** Guruh ro'yxati + natijalar: kimni qayta ochish mumkin (o'tmagan, ruxsati
    yo'q, kutilayotgan so'rovda yo'q; 2-qayta topshirishda — bu imkoniyatni
    hali olmagan) */
async function reopenStudentRows(content: TeacherContentRecord, pendingIds: Set<number>) {
  const round = reopenWindow(content.deadline).round
  const [roster, submissions, grants, secondUsed] = await Promise.all([
    getJournalRoster(content.groupId, content.subjectName).catch(() => []),
    listSubmissions(content.id),
    getActiveGrantKeys([content.id]),
    secondRetakeUsedIds(content.id),
  ])
  const people = new Map<number, string>()
  for (const s of roster) people.set(s.studentUserId, s.fullName)
  for (const s of submissions) if (!people.has(s.studentUserId)) people.set(s.studentUserId, s.studentFullName)
  const subBy = new Map(submissions.map((s) => [s.studentUserId, s]))
  return sortByFullName([...people.entries()].map(([userId, fullName]) => {
    const sub = subBy.get(userId)
    const passed = sub ? isExamPassed(sub.grade, content.maxScore) : false
    const retakeGranted = grants.has(`${content.id}:${userId}`)
    const pending = pendingIds.has(userId)
    const secondRetakeUsed = secondUsed.has(userId)
    return {
      userId,
      fullName,
      grade: sub?.grade ?? null,
      attemptsUsed: sub?.attemptsUsed ?? 0,
      submittedAt: sub?.submittedAt ?? null,
      passed,
      retakeGranted,
      pending,
      secondRetakeUsed,
      eligible: round !== null && !passed && !retakeGranted && !pending && !(round === 2 && secondRetakeUsed),
    }
  }))
}

/* ── GET /reopen-requests — o'qituvchining so'rovlari (kartalardagi holat) ── */
router.get("/reopen-requests", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  res.json({ success: true, data: await listReopenRequestsForTeacher(teacherUserId(req.user)) })
})

/* ── GET /content/:id/reopen — oyna holati, talabalar va so'rovlar tarixi ── */
router.get("/content/:id/reopen", async (req: AuthRequest, res: Response): Promise<void> => {
  const content = await ownReopenableContent(req, res)
  if (!content) return
  const requests = await listReopenRequestsForContent(content.id)
  const pendingIds = new Set(requests.filter((r) => r.status === "pending").flatMap((r) => r.students.map((s) => s.userId)))
  const students = await reopenStudentRows(content, pendingIds)
  res.json({
    success: true,
    data: { window: reopenWindow(content.deadline), windowDays: REOPEN_WINDOW_DAYS, secondDays: SECOND_RETAKE_DAYS, students, requests },
  })
})

/* ── POST /content/:id/reopen-requests — adminga so'rov. Muddatdan keyin
   5 kun ichida — oddiy qayta ochish, 30 kungacha — 2-qayta topshirish
   (bosqich server tomonda vaqtga qarab aniqlanadi) ─────────────────── */
router.post("/content/:id/reopen-requests", async (req: AuthRequest, res: Response): Promise<void> => {
  const content = await ownReopenableContent(req, res)
  if (!content) return
  const window = reopenWindow(content.deadline)
  const round = window.round
  if (round === null) {
    res.status(403).json({ success: false, message: `Qayta topshirish muddati tugagan: nazorat muddatidan keyin ${SECOND_RETAKE_DAYS} kun o'tdi` })
    return
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const reason = textValue(body.reason).slice(0, 1000)
  const ids = Array.isArray(body.studentUserIds)
    ? [...new Set(body.studentUserIds.map((v) => numberValue(v)).filter((n): n is number => n !== null))]
    : []
  if (!ids.length) {
    res.status(400).json({ success: false, message: "Talaba tanlanmagan" })
    return
  }
  if (!reason) {
    res.status(400).json({ success: false, message: "Qayta ochish sababini yozing" })
    return
  }
  const requests = await listReopenRequestsForContent(content.id)
  if (requests.some((r) => r.status === "pending")) {
    res.status(409).json({ success: false, message: "Bu nazorat bo'yicha so'rov allaqachon yuborilgan — admin javobini kuting yoki so'rovni bekor qiling" })
    return
  }
  const rows = await reopenStudentRows(content, new Set())
  const byId = new Map(rows.map((r) => [r.userId, r]))
  const students = ids
    .map((id) => byId.get(id))
    .filter((r): r is NonNullable<typeof r> => !!r && r.eligible)
    .map((r) => ({ userId: r.userId, fullName: r.fullName }))
  if (!students.length) {
    res.status(400).json({
      success: false,
      message: round === 2
        ? "Tanlanganlar orasida ochiladigan talaba yo'q (o'tgan, ruxsati bor yoki 2-qayta topshirish imkoniyatini olgan)"
        : "Tanlanganlar orasida qayta ochiladigan talaba yo'q (o'tgan yoki ruxsati bor)",
    })
    return
  }

  const created = await createReopenRequest({
    contentId: content.id,
    teacherUserId: content.teacherUserId,
    teacherName: fullNameOf(req.user),
    students,
    reason,
    round,
  })

  // Qayta urinish bo'limiga ruxsati bor adminlarga — bitta yig'ma xabar
  adminOwnersFor("retake").then((owners) => {
    for (const owner of owners) {
      bumpGroupedSafe({
        ...owner,
        type: "system",
        groupKey: "reopen-requests",
        link: "/admin/oraliqlar?tab=requests",
        i18nKey: "reopenRequests",
        text: (n) => ({ title: "Qayta ochish so'rovlari", body: `${n} ta so'rov ko'rib chiqilishini kutmoqda` }),
      })
    }
  }).catch(() => { /* best-effort */ })

  res.json({
    success: true,
    message: `${round === 2 ? "2-qayta topshirish so'rovi" : "So'rov"} adminga yuborildi (${students.length} ta talaba)`,
    data: created,
  })
})

/* ── DELETE /reopen-requests/:id — javobsiz so'rovni bekor qilish ───── */
router.delete("/reopen-requests/:id", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const id = numberValue(req.params.id)
  const request = id !== null ? await getReopenRequest(id) : null
  if (!request || request.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "So'rov topilmadi" })
    return
  }
  if (!(await setReopenRequestStatus(request.id, "cancelled"))) {
    res.status(409).json({ success: false, message: "So'rov allaqachon ko'rib chiqilgan" })
    return
  }
  res.json({ success: true, message: "So'rov bekor qilindi" })
})

/* ── POST /content/:id/copy-to-groups — oraliq/yakuniy nazoratni savollari
   bilan o'qituvchining boshqa guruhlariga tarqatish. Nishon guruhda shu
   o'qituvchining shu nazorati (oraliqda — shu ON o'rni, yakuniyda — shu nom)
   bo'lsa, hali hech kim boshlamagan bo'lsagina sozlamasi va savollari
   yangilanadi; aks holda tegilmaydi. ─────────────────────────────────── */
router.post("/content/:id/copy-to-groups", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const id = numberValue(req.params.id)
  const source = id !== null ? await getTeacherContent(id) : null
  const tId = teacherUserId(req.user)
  if (!source || source.teacherUserId !== tId || !((source.type === "exam" && isControlExam(source.controlType)) || isOraliqItem(source) || isMustaqilControlItem(source))) {
    res.status(404).json({ success: false, message: "Nazorat topilmadi" })
    return
  }
  if (source.controlType === "oraliq" && !(ORALIQ_SLOTS as readonly string[]).includes(source.kind ?? "")) {
    res.status(400).json({ success: false, message: "Avval tahrirlab, bu oraliq ON1 yoki ON2 ekanini tanlang" })
    return
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const groupIds = Array.isArray(body.groupIds)
    ? [...new Set(body.groupIds.map((v) => numberValue(v)).filter((n): n is number => n !== null && n !== source.groupId))]
    : []
  if (!groupIds.length) {
    res.status(400).json({ success: false, message: "Guruh tanlanmagan" })
    return
  }

  const ownGroupIds = await getTeacherGroupIds(tId)
  const questions = await listQuestions(source.id)
  const settings = {
    title: source.title, description: source.description,
    availableFrom: source.availableFrom, deadline: source.deadline,
    maxScore: source.maxScore, attemptsCount: source.attemptsCount,
    questionDisplayCount: source.questionDisplayCount, isAdaptive: source.isAdaptive,
    durationMinutes: source.durationMinutes, gradePoints: source.gradePoints, gradePart: source.gradePart,
  }
  let created = 0
  let updated = 0
  let countSynced = 0
  const skipped: { groupId: number; reason: string }[] = []

  for (const gid of groupIds) {
    if (!ownGroupIds.includes(gid)) { skipped.push({ groupId: gid, reason: "Guruh sizga biriktirilmagan" }); continue }
    if (source.controlType === "oraliq" && !(await teachesLecture(tId, gid, source.subjectName))) {
      skipped.push({ groupId: gid, reason: LECTURE_ONLY_MESSAGE }); continue
    }
    const target = source.controlType === "oraliq"
      ? await oraliqSlotTaken(gid, source.subjectName, source.kind ?? "")
      : (await listTeacherContent({ type: source.type, teacherUserId: tId, groupId: gid, subjectName: source.subjectName, isActive: true }))
          .find((c) => c.controlType === source.controlType && c.title.trim().toLowerCase() === source.title.trim().toLowerCase()) ?? null
    if (target && target.type !== source.type) {
      skipped.push({ groupId: gid, reason: `Bu guruhda ${source.kind ?? ""} boshqa ko'rinishda (test/topshiriq) bor` }); continue
    }
    // Oraliq / mustaqil ish balli nishon guruhdagi 35 ballik taqsimotga ham sig'ishi kerak
    if (source.controlType === "oraliq" || source.controlType === MUSTAQIL_CONTROL) {
      const error = await checkGradeBudget({ ...(target ?? source), id: target?.id ?? -1, groupId: gid, gradePoints: source.gradePoints })
      if (error) { skipped.push({ groupId: gid, reason: error }); continue }
    }

    if (!target) {
      const copy = await duplicateTeacherContent(source, { groupId: gid, topicKey: "" })
      if (questions.length) await replaceQuestions(copy.id, questions)
      created++
      continue
    }
    if (target.teacherUserId !== tId) {
      skipped.push({ groupId: gid, reason: `Bu guruhda ${source.kind ?? ""} boshqa o'qituvchida bor` }); continue
    }
    const [[started]] = await pool.query<import("mysql2").RowDataPacket[]>(
      `SELECT (SELECT COUNT(*) FROM lms_submissions WHERE content_id = ?) +
              (SELECT COUNT(*) FROM lms_exam_sessions WHERE content_id = ?) AS n`,
      [target.id, target.id]
    )
    if (Number(started?.n ?? 0) > 0) {
      // Talabalar boshlagan: savollar va ball sozlamalari tegilmaydi, lekin
      // talabaga beriladigan savollar soni manbadagidek qilinadi — aks holda
      // manbada keyin 20 qo'yib qayta tarqatilganda bu guruhda butun baza
      // (106 ta) chiqaverardi. Ochilgan sessiya va topshirish shu songa kesiladi.
      const frozen = !!target.deadline && new Date(target.deadline).getTime() < Date.now()
      if (!frozen && target.type === "exam" && (target.questionDisplayCount ?? null) !== (source.questionDisplayCount ?? null)) {
        await updateTeacherContent(target.id, { questionDisplayCount: source.questionDisplayCount })
        countSynced++
        continue
      }
      skipped.push({ groupId: gid, reason: "Talabalar topshirishni boshlagan — o'zgartirilmadi" }); continue
    }
    await updateTeacherContent(target.id, settings)
    if (questions.length) await replaceQuestions(target.id, questions)
    updated++
  }

  const parts = [`${created} ta guruhga qo'shildi`, `${updated} ta guruhda yangilandi`]
  if (countSynced) parts.push(`${countSynced} ta guruhda talabalar boshlagan — faqat savollar soni yangilandi`)
  if (skipped.length) parts.push(`${skipped.length} ta o'tkazib yuborildi`)
  res.json({ success: true, data: { created, updated, countSynced, skipped }, message: parts.join(", ") })
})

/* ── DELETE /content/:id/retake-grants/:studentUserId — ruxsatni bekor qilish ── */
router.delete("/content/:id/retake-grants/:studentUserId", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const id = numberValue(req.params.id)
  const studentId = numberValue(req.params.studentUserId)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || studentId === null || content.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  await revokeRetakeGrant(content.id, studentId)
  res.json({ success: true, message: "Ruxsat bekor qilindi" })
})

/* ── PUT /submissions/:id/grade — baholash ─────────────────────────── */
router.put("/submissions/:id/grade", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi baholay oladi" })
    return
  }
  const id = numberValue(req.params.id)
  const submission = id !== null ? await getSubmissionById(id) : null
  if (!submission) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const content = await getTeacherContent(submission.contentId)
  if (!content || content.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }

  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const grade = numberValue(body.grade)
  if (grade === null || grade < 0) {
    res.status(400).json({ success: false, message: "grade (baho) majburiy va musbat son bo'lishi kerak" })
    return
  }
  // Maksimal ball qo'yilmagan topshiriq (Fan resurslaridagi amaliyot topshirig'i)
  // jurnalda 100 ballik hisoblanadi — baho ham 100 dan oshmaydi
  const maxScore = content.maxScore && content.maxScore > 0 ? content.maxScore : 100
  if (grade > maxScore) {
    res.status(400).json({ success: false, message: `Baho ${maxScore} balldan oshmasligi kerak` })
    return
  }

  const updated = await gradeSubmission(submission.id, teacherUserId(req.user), grade, textValue(body.feedback) || null)
  res.json({ success: true, data: updated })
  const gradeText = `${grade} / ${maxScore}`
  void notifyUser("student", submission.studentUserId, "teacher", "Baho qo'yildi", `${content.title}: ${gradeText} ball`, { key: "graded", params: { title: content.title, grade: gradeText } })
})

/* ── Savol rasmlari ─────────────────────────────────────────────────── */

/* Faqat rasm: turi fayl boshidagi baytlardan (magic bytes) aniqlanadi —
   kengaytma yoki Content-Type'ga ishonilmaydi (SVG/HTML yuklab bo'lmaydi). */
const QUESTION_IMAGE_TYPES = new Map<string, { mime: string; magic: (b: Buffer) => boolean }>([
  [".png", { mime: "image/png", magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) }],
  [".jpg", { mime: "image/jpeg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff }],
  [".jpeg", { mime: "image/jpeg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff }],
  [".gif", { mime: "image/gif", magic: (b) => /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1")) }],
  [".webp", { mime: "image/webp", magic: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" }],
])

/** Eski savol rasmlari private/teaching papkasida qolgan. U papkada yopiq
    mavzu fayllari ham bor, shu sabab fayl faqat haqiqatan savolda ishlatilgan
    bo'lsagina beriladi. */
async function isLegacyQuestionImage(filename: string): Promise<boolean> {
  const tail = `%/question-image/${escapeLike(filename)}`
  const [rows] = await pool.query<import("mysql2").RowDataPacket[]>(
    "SELECT 1 FROM lms_exam_questions WHERE image_url LIKE ? OR CAST(option_images AS CHAR) LIKE ? LIMIT 1",
    [tail, `${tail}"%`]
  )
  return rows.length > 0
}

/* POST /question-image — o'qituvchi rasm yuklaydi, URL qaytariladi */
router.post(
  "/question-image",
  express.raw({ type: ["image/*", "application/octet-stream"], limit: "20mb" }),
  authMiddleware,
  requireRole("employee"),
  async (req: AuthRequest, res: Response): Promise<void> => {
    const originalName = textValue(req.query.filename || req.headers["x-file-name"]) || "image.jpg"
    const ext = path.extname(originalName).toLowerCase()
    if (ext && !QUESTION_IMAGE_TYPES.has(ext)) {
      res.status(400).json({ success: false, message: "Faqat rasm yuklanadi (PNG, JPG, GIF, WEBP)" })
      return
    }
    const body = req.body
    if (!Buffer.isBuffer(body) || body.length === 0) {
      res.status(400).json({ success: false, message: "Fayl bo'sh yoki noto'g'ri format" })
      return
    }
    const detected = [...QUESTION_IMAGE_TYPES].find(([, t]) => t.magic(body))
    if (!detected) {
      res.status(400).json({ success: false, message: "Faqat rasm yuklanadi (PNG, JPG, GIF, WEBP)" })
      return
    }
    // Nom to'liq serverda tuziladi, kengaytma — aniqlangan tur
    const storedName = storedUploadName(originalName, [detected[0]], detected[0])
    const absolutePath = resolveInside(questionImagesDir(), storedName)
    if (!absolutePath) {
      res.status(500).json({ success: false, message: "Fayl saqlanmadi" })
      return
    }
    try {
      await fs.promises.writeFile(absolutePath, body)
      res.json({ success: true, data: { url: `/api/teaching/question-image/${storedName}` } })
    } catch {
      res.status(500).json({ success: false, message: "Fayl saqlanmadi" })
    }
  }
)

/* GET /question-image/:filename — savol rasmi (JWT kerak: <img> ?token= bilan ochadi) */
router.get("/question-image/:filename", async (req: AuthRequest, res: Response): Promise<void> => {
  const filename = req.params.filename
  const type = QUESTION_IMAGE_TYPES.get(path.extname(String(filename || "")).toLowerCase())
  if (!isSafeFileName(filename) || !type) {
    res.status(400).end()
    return
  }
  // Yangi papka (question-images), topilmasa — eski papka, faqat savolda ishlatilgan rasm bo'lsa
  let absolutePath = await existingFileInside(questionImagesDir(), filename)
  if (!absolutePath && await isLegacyQuestionImage(filename)) {
    absolutePath = await existingFileInside(teachingUploadsDir(), filename)
  }
  if (!absolutePath) {
    res.status(404).end()
    return
  }
  res.setHeader("Content-Type", type.mime)
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("Cache-Control", "private, max-age=86400")
  fs.createReadStream(absolutePath).pipe(res)
})

/* ── Imtihon savollari (MCQ) ─────────────────────────────────────────── */

/* GET /content/:id/questions — o'qituvchi: to'liq (correctIndex bilan),
   talaba: faqat status="open" bo'lsa, correctIndex'siz */
router.get("/content/:id/questions", async (req: AuthRequest, res: Response): Promise<void> => {
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }

  if (req.user?.role === "employee") {
    if (content.teacherUserId !== teacherUserId(req.user)) {
      res.status(404).json({ success: false, message: "Topilmadi" })
      return
    }
    const questions = await listQuestions(content.id)
    res.json({ success: true, data: questions })
    return
  }

  if (content.type !== "exam" || content.groupId !== studentGroupId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const status = contentStatus(new Date(), content.availableFrom, content.deadline)
  const topicReopened = await isTopicReopened(content.topicKey)
  const sIdForSession = studentUserId(req.user)
  // Admin/o'qituvchi shu talabaga qayta urinish ruxsati bergan bo'lsa (retake
  // grant) — muddat o'tgan bo'lsa ham, urinishlar tugagan bo'lsa ham ochiladi
  const activeGrant = await getActiveRetakeGrant(content.id, sIdForSession)
  if (status === "locked" || (status === "closed" && !topicReopened && !activeGrant)) {
    res.status(403).json({ success: false, message: "Imtihon hozircha ochiq emas" })
    return
  }

  // Oldingi urinishni va limitni tekshirish
  const prevSubmission = await getSubmissionForStudent(content.id, sIdForSession)
  const maxAttempts = content.attemptsCount && content.attemptsCount > 0 ? content.attemptsCount : null
  const attemptsLeft = maxAttempts === null
    ? true
    : (prevSubmission ? prevSubmission.attemptsUsed < maxAttempts : true) || !!activeGrant || topicReopened

  if (prevSubmission && !attemptsLeft) {
    res.status(403).json({ success: false, message: `Urinishlar soni tugadi (${maxAttempts} ta)` })
    return
  }
  // Testdan o'tgan talabaga keyingi urinish ochilmaydi (moslashuvchan testdagidek) —
  // bilmasdan boshlangan urinish keraksiz. Admin/o'qituvchi alohida ruxsat bergan
  // yoki mavzuni qayta ochgan bo'lsa ochiladi; baho baribir eng yuqori urinishdan.
  if (prevSubmission && isExamPassed(normalizeGrade(prevSubmission.grade, content.maxScore), content.maxScore) && !activeGrant && !topicReopened) {
    res.status(403).json({ success: false, message: "Siz bu testdan o'tgansiz — keyingi urinish ochilmaydi" })
    return
  }

  // Agar avvalgi sessiya mavjud bo'lsa va topshirilmagan (talaba savollarni ko'rgan lekin topshirmagan) —
  // o'sha sessiyani qaytaramiz. Aks holda yangi random sessiya yaratamiz.
  const existingSession = await getExamSession(content.id, sIdForSession)

  // Oynadan chiqish chegarasiga yetgan urinish: klient javoblarni yubora
  // olmagan (sahifa yopilgan) bo'lsa, urinish shu yerda bo'sh javoblar bilan
  // yakunlanadi — sahifani yangilab testni davom ettirib bo'lmaydi.
  if (existingSession && !content.isAdaptive) {
    const tabState = await getTabLeaveState(content.id, sIdForSession, existingSession.createdAt)
    if (tabState.limitRecorded) {
      const shown = content.questionDisplayCount && content.questionDisplayCount > 0
        ? existingSession.questionIds.slice(0, content.questionDisplayCount)
        : existingSession.questionIds
      await submitExamAnswers(content.id, sIdForSession, fullNameOf(req.user), studentGroupId(req.user),
        shown.map(() => -1), shown, existingSession.optionPerms, content.maxScore)
      // Qayta urinish ruxsati sarflanmaydi: admin uni aynan shu bloklangan
      // urinishdan keyin bergan bo'lishi mumkin — keyingi "Boshlash" yangi urinish
      await deleteExamSession(content.id, sIdForSession)
      res.status(403).json({ success: false, message: `Oynadan ${tabState.count} marta chiqqaningiz uchun test yakunlandi` })
      return
    }
  }

  let questions = await listQuestions(content.id)
  let shownIds: number[]
  let optionPerms: Record<number, number[]>

  // O'qituvchi savollarni qayta yuklagan bo'lsa, eski sessiyadagi savollar
  // bazada yo'q — talaba bo'sh test ko'rib qotib qolardi. Yangi to'plam beriladi.
  const currentIds = new Set(questions.map((q) => q.id))
  const sessionUsable = !!existingSession &&
    (content.isAdaptive || existingSession.questionIds.every((qid) => currentIds.has(qid)))

  if (existingSession && sessionUsable) {
    // Mavjud sessiya (topshirmagan, savollar allaqachon ko'rsatilgan)
    const byId = new Map(questions.map(q => [q.id, q]))
    questions = existingSession.questionIds.map(id => byId.get(id)).filter(Boolean) as typeof questions
    shownIds = existingSession.questionIds
    optionPerms = existingSession.optionPerms
    // questionDisplayCount o'zgartirilgan bo'lsa ham cheklov qo'llamiz
    const displayCount = content.questionDisplayCount
    if (displayCount && displayCount > 0 && displayCount < questions.length) {
      questions = questions.slice(0, displayCount)
      shownIds = questions.map(q => q.id)
    }
  } else {
    // Yangi sessiya: aralashtir va kerak bo'lsa kesib ol
    for (let i = questions.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [questions[i], questions[j]] = [questions[j], questions[i]]
    }
    const displayCount = content.questionDisplayCount
    if (displayCount && displayCount > 0 && displayCount < questions.length) {
      questions = questions.slice(0, displayCount)
    }
    shownIds = questions.map(q => q.id)
    optionPerms = buildOptionPerms(questions)
    await saveExamSession(content.id, sIdForSession, shownIds, optionPerms)
  }

  const publicQuestions = questions.map((q) => ({
    id: q.id,
    questionText: q.questionText,
    imageUrl: q.imageUrl ?? null,
    optionImages: q.optionImages ?? null,
    options: q.options,
    optionPerm: optionPerms[q.id] ?? q.options.map((_, i) => i),
    points: q.points,
  }))
  res.json({ success: true, data: publicQuestions })
})

/* PUT /content/:id/questions — o'qituvchi savollarni almashtiradi (bulk) */
router.put("/content/:id/questions", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi savollarni boshqara oladi" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.teacherUserId !== teacherUserId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  if (content.type !== "exam") {
    res.status(400).json({ success: false, message: "Savollar faqat imtihon uchun belgilanadi" })
    return
  }

  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const rawQuestions = Array.isArray(body.questions) ? body.questions : null
  if (!rawQuestions) {
    res.status(400).json({ success: false, message: "questions massivi majburiy" })
    return
  }

  const questions: { questionText: string; imageUrl?: string | null; optionImages?: (string | null)[] | null; options: string[]; correctIndex: number; correctIndexes: number[]; points: number; difficulty?: QuestionDifficulty }[] = []
  for (const raw of rawQuestions) {
    if (!raw || typeof raw !== "object") {
      res.status(400).json({ success: false, message: "Noto'g'ri savol formati" })
      return
    }
    const r = raw as Record<string, unknown>
    const questionText = textValue(r.questionText)
    const imageUrl = textValue(r.imageUrl) ?? null
    const optionImages: (string | null)[] | null = Array.isArray(r.optionImages)
      ? r.optionImages.map((v: unknown) => (typeof v === "string" && v ? v : null))
      : null
    const options = Array.isArray(r.options) ? r.options.map((o) => textValue(o)) : []
    const correctIndex = numberValue(r.correctIndex)
    const correctIndexesRaw = Array.isArray(r.correctIndexes)
      ? (r.correctIndexes as unknown[]).map((x) => numberValue(x)).filter((n): n is number => n !== null)
      : null
    const points = numberValue(r.points) ?? 1
    const difficultyRaw = textValue(r.difficulty)
    const difficulty: QuestionDifficulty = difficultyRaw === "oson" || difficultyRaw === "qiyin" ? difficultyRaw : "orta"

    if (!questionText) {
      res.status(400).json({ success: false, message: "Savol matni bo'sh bo'lishi mumkin emas" })
      return
    }
    if (options.length < 2 || options.some((o) => !o)) {
      res.status(400).json({ success: false, message: "Har bir savolda kamida 2 ta variant bo'lishi kerak" })
      return
    }

    const finalIndexes = correctIndexesRaw?.length
      ? correctIndexesRaw
      : correctIndex !== null ? [correctIndex] : null

    if (!finalIndexes?.length || finalIndexes.some((i) => i < 0 || i >= options.length)) {
      res.status(400).json({ success: false, message: "To'g'ri javob indeksi noto'g'ri" })
      return
    }
    if (points < 1) {
      res.status(400).json({ success: false, message: "Ball kamida 1 bo'lishi kerak" })
      return
    }
    questions.push({ questionText, imageUrl, optionImages, options, correctIndex: finalIndexes[0], correctIndexes: finalIndexes, points, difficulty })
  }

  const saved = await replaceQuestions(content.id, questions)
  res.json({ success: true, data: saved })
})

/* POST /content/:id/exam-submit — talaba javoblarni yuboradi, server avtomatik baholaydi */
router.post("/content/:id/exam-submit", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba topshira oladi" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.type !== "exam" || content.groupId !== studentGroupId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const status = contentStatus(new Date(), content.availableFrom, content.deadline)
  const topicReopened = await isTopicReopened(content.topicKey)
  const sId = studentUserId(req.user)
  // Admin/o'qituvchi bergan qayta urinish ruxsati (retake grant) — muddat va
  // urinishlar chegarasidan qat'i nazar bitta qo'shimcha topshirish.
  // 2-qayta topshirish ruxsati muddatli: test ichida tugasa ham javoblar qabul qilinadi
  const activeGrant = await getActiveRetakeGrant(content.id, sId, examGraceMs(content))
  if (status === "locked" || (status === "closed" && !topicReopened && !activeGrant)) {
    res.status(403).json({ success: false, message: "Imtihon hozircha ochiq emas yoki muddati tugagan" })
    return
  }

  const existing = await getSubmissionForStudent(content.id, sId)

  // Agar talaba allaqachon o'tish balini olgan bo'lsa — qayta urinishga yo'l qo'ymaslik
  // (mavzu qayta ochilgan bo'lsa ham — allaqachon o'tgan talabaning bahosi pasaymasligi kerak)
  if (existing && existing.grade !== null) {
    const passThreshold = (content.maxScore !== null && content.maxScore > 0)
      ? content.maxScore * EXAM_PASS_RATIO
      : 60
    if (existing.grade >= passThreshold) {
      res.status(409).json({ success: false, message: "Siz bu testni allaqachon muvaffaqiyatli topshirdingiz" })
      return
    }
  }

  // Urinishlar limitini tekshirish (0 yoki null = cheksiz). Qayta urinish
  // ruxsati bo'lsa yoki mavzu qayta ochilgan bo'lsa, limitga qaramasdan o'tkaziladi
  const maxAttempts = content.attemptsCount && content.attemptsCount > 0 ? content.attemptsCount : null
  if (existing && maxAttempts !== null && existing.attemptsUsed >= maxAttempts && !activeGrant && !topicReopened) {
    res.status(409).json({
      success: false,
      message: `Siz bu imtihonga ${maxAttempts} marta urinib bo'ldingiz`,
    })
    return
  }

  const questionCount = await countQuestions(content.id)
  if (questionCount === 0) {
    res.status(400).json({ success: false, message: "Bu imtihon uchun savollar mavjud emas" })
    return
  }

  // Talabaga ko'rsatilgan savollar sessiyasi
  const session = await getExamSession(content.id, sId)
  // Savollar talaba ishlayotganda qayta yuklangan: javoblar eski savollarga —
  // baholanmaydi, urinish sarflanmaydi, talaba testni qaytadan ochadi.
  if (session && !content.isAdaptive) {
    const currentIds = new Set((await listQuestions(content.id)).map((q) => q.id))
    if (!session.questionIds.every((qid) => currentIds.has(qid))) {
      await deleteExamSession(content.id, sId)
      res.status(409).json({ success: false, message: "O'qituvchi savollarni yangiladi — testni qaytadan boshlang. Urinishingiz sarflanmadi." })
      return
    }
  }
  const rawCount = session ? session.questionIds.length : questionCount
  const displayCount = content.questionDisplayCount
  const expectedCount = (displayCount && displayCount > 0 && displayCount < rawCount) ? displayCount : rawCount
  // Talaba sessiyaning faqat birinchi expectedCount savolini ko'rgan (GET
  // shu tartibda kesadi) — baho ham shu savollardan hisoblanadi, butun
  // sessiyadan emas (aks holda 20 ta javob 106 taga bo'linib ketardi).
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const answers = Array.isArray(body.answers) ? body.answers.map((a) => numberValue(a) ?? -1) : null
  // Savollar soni talaba ishlayotganda kamaytirilgan (masalan qayta tarqatishda
  // 106 → 20): u ko'rgan butun to'plamga javob yuboradi — ishi yo'qolmasin,
  // shu savollar bo'yicha baholanadi
  const answeredFullSession = !!session && !!answers && answers.length === rawCount && rawCount !== expectedCount
  if (!answers || (answers.length !== expectedCount && !answeredFullSession)) {
    res.status(400).json({ success: false, message: `answers massivi ${expectedCount} ta elementdan iborat bo'lishi kerak` })
    return
  }
  const sessionIds = session ? session.questionIds.slice(0, answeredFullSession ? rawCount : expectedCount) : null

  const { submission, score } = await submitExamAnswers(content.id, sId, fullNameOf(req.user), studentGroupId(req.user), answers, sessionIds ?? undefined, session?.optionPerms, content.maxScore)

  // Bir martalik qayta urinish ruxsati ishlatilgan bo'lsa — iste'mol qilindi deb belgilanadi
  if (activeGrant) {
    await consumeRetakeGrant(content.id, sId)
  }

  // Sessiyani o'chirish — keyingi urinishda yangi random savollar keladi
  await deleteExamSession(content.id, sId)

  // submission.grade — hisobga olinadigan (eng yuqori) baho, attemptScore — shu urinishniki
  res.status(201).json({ success: true, data: { submission, maxScore: content.maxScore, attemptScore: score } })
})

/* ── Moslashuvchan (adaptive) test: bitta-bittalab savol, talabaning
   javobiga qarab keyingi savol qiyinligi moslashadi ─────────────────── */
function publicAdaptiveQuestion(q: ExamQuestion, perm: number[]) {
  return {
    id: q.id,
    questionText: q.questionText,
    imageUrl: q.imageUrl ?? null,
    optionImages: q.optionImages ?? null,
    options: q.options,
    optionPerm: perm,
    points: q.points,
    difficulty: q.difficulty,
  }
}

function adaptiveTotal(content: TeacherContentRecord, poolSize: number): number {
  return content.questionDisplayCount && content.questionDisplayCount > 0
    ? Math.min(content.questionDisplayCount, poolSize)
    : poolSize
}

router.get("/content/:id/adaptive/next", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.type !== "exam" || !content.isAdaptive || content.groupId !== studentGroupId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const sId = studentUserId(req.user)
  const status = contentStatus(new Date(), content.availableFrom, content.deadline)
  const topicReopened = await isTopicReopened(content.topicKey)
  const activeGrant = await getActiveRetakeGrant(content.id, sId)
  if (status === "locked" || (status === "closed" && !topicReopened && !activeGrant)) {
    res.status(403).json({ success: false, message: "Imtihon hozircha ochiq emas" })
    return
  }

  const pool = await listQuestions(content.id)
  if (!pool.length) {
    res.status(400).json({ success: false, message: "Bu imtihon uchun savollar mavjud emas" })
    return
  }

  const state = await getAdaptiveState(content.id, sId)
  const total = adaptiveTotal(content, pool.length)

  // Yangi urinish boshlanayotgan bo'lsa — oddiy testdagi kabi o'tgan baho va
  // urinishlar chegarasi tekshiriladi (avval moslashuvchan testda cheklanmasdi)
  if (!state.answers.length && !state.currentQuestionId) {
    const existing = await getSubmissionForStudent(content.id, sId)
    if (existing && isExamPassed(existing.grade, content.maxScore)) {
      res.status(409).json({ success: false, message: "Siz bu testni allaqachon muvaffaqiyatli topshirdingiz" })
      return
    }
    const maxAttempts = content.attemptsCount && content.attemptsCount > 0 ? content.attemptsCount : null
    if (existing && maxAttempts !== null && existing.attemptsUsed >= maxAttempts && !activeGrant && !topicReopened) {
      res.status(409).json({ success: false, message: `Siz bu imtihonga ${maxAttempts} marta urinib bo'ldingiz` })
      return
    }
  }

  if (state.answers.length >= total) {
    res.json({ success: true, data: { done: true, progress: { answered: state.answers.length, total } } })
    return
  }

  // Sahifa yangilansa — hali javob berilmagan joriy savol qayta qaytariladi
  if (state.currentQuestionId) {
    const q = pool.find(p => p.id === state.currentQuestionId)
    if (q) {
      res.json({
        success: true,
        data: {
          done: false,
          question: publicAdaptiveQuestion(q, state.currentOptionPerm ?? q.options.map((_, i) => i)),
          progress: { answered: state.answers.length, total },
        },
      })
      return
    }
  }

  const answeredIds = new Set(state.answers.map(a => a.questionId))
  const next = pickAdaptiveQuestion(pool, answeredIds, state.currentDifficulty)
  if (!next) {
    res.json({ success: true, data: { done: true, progress: { answered: state.answers.length, total } } })
    return
  }
  const perm = buildOptionPerms([next])[next.id]
  await saveAdaptiveState(content.id, sId, { ...state, currentQuestionId: next.id, currentOptionPerm: perm })
  res.json({
    success: true,
    data: { done: false, question: publicAdaptiveQuestion(next, perm), progress: { answered: state.answers.length, total } },
  })
})

router.post("/content/:id/adaptive/answer", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.type !== "exam" || !content.isAdaptive || content.groupId !== studentGroupId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const sId = studentUserId(req.user)
  const status = contentStatus(new Date(), content.availableFrom, content.deadline)
  const activeGrant = await getActiveRetakeGrant(content.id, sId, examGraceMs(content))
  if (status === "locked" || (status === "closed" && !activeGrant && !(await isTopicReopened(content.topicKey)))) {
    res.status(403).json({ success: false, message: "Imtihon hozircha ochiq emas" })
    return
  }

  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const questionId = numberValue(body.questionId)
  const selectedIndex = numberValue(body.selectedIndex)
  if (questionId === null || selectedIndex === null) {
    res.status(400).json({ success: false, message: "questionId va selectedIndex majburiy" })
    return
  }

  const state = await getAdaptiveState(content.id, sId)
  if (state.currentQuestionId !== questionId) {
    res.status(409).json({ success: false, message: "Bu savol joriy emas — sahifani yangilang" })
    return
  }

  const pool = await listQuestions(content.id)
  const question = pool.find(q => q.id === questionId)
  if (!question) {
    res.status(404).json({ success: false, message: "Savol topilmadi" })
    return
  }

  const correct = question.correctIndexes.includes(selectedIndex)
  const nextState: AdaptiveState = {
    answers: [...state.answers, { questionId, selectedIndex, correct, difficulty: question.difficulty }],
    currentDifficulty: nextAdaptiveDifficulty(question.difficulty, correct),
    currentQuestionId: null,
    currentOptionPerm: null,
  }

  const total = adaptiveTotal(content, pool.length)
  const answeredIds = new Set(nextState.answers.map(a => a.questionId))
  const next = nextState.answers.length < total ? pickAdaptiveQuestion(pool, answeredIds, nextState.currentDifficulty) : null

  if (!next) {
    const { submission, score } = await finalizeAdaptiveExam(content.id, sId, fullNameOf(req.user), studentGroupId(req.user), nextState, content.maxScore)
    if (activeGrant) await consumeRetakeGrant(content.id, sId)
    await deleteExamSession(content.id, sId)
    res.json({ success: true, data: { done: true, correct, submission, maxScore: content.maxScore, score } })
    return
  }

  const perm = buildOptionPerms([next])[next.id]
  nextState.currentQuestionId = next.id
  nextState.currentOptionPerm = perm
  await saveAdaptiveState(content.id, sId, nextState)

  res.json({
    success: true,
    data: {
      done: false,
      correct,
      question: publicAdaptiveQuestion(next, perm),
      progress: { answered: nextState.answers.length, total },
    },
  })
})

/* ── Imtihon paytidagi buzilishlar (proctoring) ─────────────────────── */
const VALID_VIOLATION_TYPES: ViolationType[] = [
  "fullscreen_exit", "tab_blur", "screenshot_attempt", "face_mismatch", "no_face", "multi_face", "liveness",
  "proctor_terminated",
]

/* POST /content/:id/violation — talaba: fullscreen/tab/Face ID buzilishini xabar qiladi */
router.post("/content/:id/violation", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || content.groupId !== studentGroupId(req.user)) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const violationType = textValue(body.violationType) as ViolationType
  if (!VALID_VIOLATION_TYPES.includes(violationType)) {
    res.status(400).json({ success: false, message: "violationType noto'g'ri" })
    return
  }
  // Face ID kadri: faqat kichik JPEG data URL qabul qilinadi (~240p, 10-30 KB)
  const rawSnap = typeof body.snapshot === "string" ? body.snapshot : ""
  const snapshot = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(rawSnap) && rawSnap.length <= 200_000 ? rawSnap : null
  const sId = studentUserId(req.user)
  const base = { contentId: content.id, studentUserId: sId, studentFullName: fullNameOf(req.user), groupId: studentGroupId(req.user) }

  // Oynadan chiqish: savollar ochiq paytdagisi (counted) shu urinishda
  // chegaraga sanaladi — sahifani yangilash hisobni nolga tushirmaydi.
  // Chegaraga yetgan chiqishda test yakunlanadi (javoblarni klient yuboradi).
  if (violationType === "tab_blur" && body.counted === true && content.type === "exam") {
    const session = await getExamSession(content.id, sId)
    const limit = await getTabLeaveLimit()
    // Maxsus ehtiyojli talaba: ekran o'quvchi dastur oynalari fokusni olib
    // qo'yadi — chiqish faqat qayd etiladi, sanalmaydi va testni yakunlamaydi
    if ((await getAccessibilityProfile(sId)).noTabLimit) {
      await recordExamViolation({ ...base, violationType, detail: "Maxsus ehtiyojli talaba — chegaraga sanalmaydi" })
      res.status(201).json({ success: true, data: { tabLeaves: 0, tabLeaveLimit: limit, blocked: false } })
      return
    }
    if (!session) {
      await recordExamViolation({ ...base, violationType, detail: null })
      res.status(201).json({ success: true, data: { tabLeaves: 0, tabLeaveLimit: limit, blocked: false } })
      return
    }
    const state = await getTabLeaveState(content.id, sId, session.createdAt)
    if (state.limitRecorded) {
      res.status(201).json({ success: true, data: { tabLeaves: state.count, tabLeaveLimit: limit, blocked: true } })
      return
    }
    // Bitta chiqishda blur + visibilitychange ikkalasi kelishi mumkin — 2 s
    // ichidagi takror chiqish alohida sanalmaydi
    const duplicate = !!state.lastBlurAt && Date.now() - state.lastBlurAt.getTime() < 2000
    const count = duplicate ? state.count : state.count + 1
    if (!duplicate) {
      await recordExamViolation({ ...base, violationType, detail: `${count}/${limit}`, counted: true })
    }
    const blocked = count >= limit
    if (blocked) {
      await recordExamViolation({ ...base, violationType: "tab_limit", detail: `Oynadan ${count} marta chiqdi — test yakunlandi` })
    }
    res.status(201).json({ success: true, data: { tabLeaves: count, tabLeaveLimit: limit, blocked } })
    return
  }

  await recordExamViolation({
    ...base,
    violationType,
    detail: textValue(body.detail).slice(0, 255) || null,
    snapshot,
  })
  res.status(201).json({ success: true })
})

/* GET /content/:id/violations — o'qituvchi (o'zining kontenti) yoki admin */
router.get("/content/:id/violations", async (req: AuthRequest, res: Response): Promise<void> => {
  const id = numberValue(req.params.id)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  // Admin ham HEMIS xodimi sifatida kiradi — kontent egasi bo'lmasa ham
  // "Qayta urinish" sahifasida qoidabuzarliklarni ko'ra olishi kerak
  const isOwner = req.user?.role === "employee" && content.teacherUserId === teacherUserId(req.user)
  if (!isOwner && !(await isAdminUser(req))) {
    res.status(403).json({ success: false, message: "Sizga ruxsat yo'q" })
    return
  }
  res.json({ success: true, data: await getExamViolationsSummary(content.id) })
})

/* GET /content/:id/violations/:studentUserId — bitta talabaning buzilishlari
   (Face ID rasmlari bilan) — o'qituvchi (o'zining kontenti) yoki admin */
router.get("/content/:id/violations/:studentUserId", async (req: AuthRequest, res: Response): Promise<void> => {
  const id = numberValue(req.params.id)
  const sid = numberValue(req.params.studentUserId)
  const content = id !== null ? await getTeacherContent(id) : null
  if (!content || sid === null) {
    res.status(404).json({ success: false, message: "Topilmadi" })
    return
  }
  const isOwner = req.user?.role === "employee" && content.teacherUserId === teacherUserId(req.user)
  if (!isOwner && !(await isAdminUser(req))) {
    res.status(403).json({ success: false, message: "Sizga ruxsat yo'q" })
    return
  }
  res.json({ success: true, data: await listStudentViolations(content.id, sid) })
})

/* ── Davomat (qo'lda) ───────────────────────────────────────────────── */
function isValidAttendanceStatus(value: unknown): value is AttendanceStatus {
  return value === "present" || value === "absent" || value === "excused" || value === "late"
}

function isValidDateOnly(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(value).getTime())
}

/* ── GET /attendance/roster — guruh ro'yxati + shu kun uchun davomat ── */
router.get("/attendance/roster", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const groupId = numberValue(req.query.groupId)
  const subjectName = textValue(req.query.subject)
  const date = textValue(req.query.date)
  // Bir kunda ma'ruza va amaliy — alohida varaqlar; tur berilmasa — turi yo'q eski varaq
  const trainingType = normalizeTrainingType(req.query.trainingType)
  if (groupId === null || !subjectName || !isValidDateOnly(date)) {
    res.status(400).json({ success: false, message: "groupId, subject va date (YYYY-MM-DD) majburiy" })
    return
  }

  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }

  const [hemisRoster, sheetRecords, saved, editRequest, savedTypes] = await Promise.all([
    // HEMIS ro'yxati, bo'lmasa davomat tarixi — talabaga ko'rsatiladigan raqam ham shundan
    getJournalRoster(groupId, subjectName),
    getAttendanceForGroupDate(groupId, subjectName, date, trainingType),
    isAttendanceSheetSaved(groupId, subjectName, date, trainingType),
    getLatestEditRequest(groupId, subjectName, date, trainingType, tId),
    getSavedTrainingTypes(groupId, subjectName, date),
  ])
  // Varaq hali bo'sh — turi noma'lum meeting'dan avtomatik (Face ID) yozilgan
  // belgilar bo'lsa, o'qituvchi ko'rib chiqishi uchun shular bilan to'ldiriladi
  const existing = !sheetRecords.size && trainingType
    ? await getAttendanceForGroupDate(groupId, subjectName, date, "", true)
    : sheetRecords

  const roster = hemisRoster

  const data = roster.map((s) => {
    const record = existing.get(s.studentUserId)
    return {
      studentUserId: s.studentUserId,
      fullName: s.fullName,
      studentIdNumber: s.studentIdNumber,
      status: record?.status ?? null,
      comment: record?.comment ?? null,
    }
  })

  // Saqlangan kun qulflangan: o'zgartirish faqat admin tasdiqlagan so'rov bilan
  const locked = saved && editRequest?.status !== "approved"
  res.json({ success: true, data, trainingType: trainingType || null, saved, locked, editRequest, savedTypes })
})

/* ── GET /attendance/month — oylik davomat jurnali: oyning barcha kunlari,
   belgilash faqat HEMIS dars jadvalidagi kunlarda; har kun varag'ining
   holati (saqlangan / qulflangan / so'rov) va talabalarning belgilari.
   Saqlash — har kun uchun oddiy POST /attendance. ──────────────────── */
router.get("/attendance/month", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const groupId = numberValue(req.query.groupId)
  const subjectName = textValue(req.query.subject)
  const month = textValue(req.query.month) || todayDateOnly().slice(0, 7)
  const trainingType = normalizeTrainingType(req.query.trainingType)
  if (groupId === null || !subjectName || !/^\d{4}-\d{2}$/.test(month)) {
    res.status(400).json({ success: false, message: "groupId, subject va month (YYYY-MM) majburiy" })
    return
  }
  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }
  const data = await getAttendanceMonth({ groupId, subjectName, trainingType, month, teacherUserId: tId })
  res.json({ success: true, data })
})

/* ── POST /attendance — davomatni saqlash ──────────────────────────── */
router.post("/attendance", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi davomat belgilay oladi" })
    return
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const groupId = numberValue(body.groupId)
  const subjectName = textValue(body.subjectName)
  const date = textValue(body.date)
  const trainingType = normalizeTrainingType(body.trainingType)
  const records = Array.isArray(body.records) ? body.records : null

  if (groupId === null || !subjectName || !isValidDateOnly(date) || !records) {
    res.status(400).json({ success: false, message: "groupId, subjectName, date va records majburiy" })
    return
  }
  if (date > todayDateOnly()) {
    res.status(400).json({ success: false, message: "Kelajakdagi kun uchun davomat qo'yib bo'lmaydi" })
    return
  }

  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }
  // Yangi varaq faqat mashg'ulot turi bilan — aks holda ma'ruza va amaliy
  // yana bir varaqqa tushib qoladi. Turi yo'q eski varaqni (admin ruxsati
  // bilan) qayta saqlash mumkin.
  if (!trainingType && !(await isAttendanceSheetSaved(groupId, subjectName, date, ""))) {
    res.status(400).json({ success: false, message: "Mashg'ulot turini tanlang (ma'ruza, amaliy, ...)" })
    return
  }

  const parsed: AttendanceRecordInput[] = []
  for (const item of records) {
    const r = item && typeof item === "object" ? (item as Record<string, unknown>) : {}
    const status = r.status
    const studentId = numberValue(r.studentUserId)
    if (studentId === null || !isValidAttendanceStatus(status)) {
      res.status(400).json({ success: false, message: "records ichidagi har bir element studentUserId va to'g'ri status'ga ega bo'lishi kerak" })
      return
    }
    parsed.push({
      studentUserId: studentId,
      fullName: textValue(r.fullName) || "Talaba",
      status,
      comment: textValue(r.comment) || null,
    })
  }

  const result = await saveAttendance(groupId, subjectName, date, trainingType, parsed, tId)
  if (!result.ok) {
    res.status(409).json({
      success: false,
      locked: true,
      message: `Bu kun uchun${trainingType ? ` (${trainingType})` : ""} davomat allaqachon saqlangan. O'zgartirish uchun adminga so'rov yuboring`,
    })
    return
  }
  if (result.usedRequestId !== null) {
    void logAudit(req, "attendance.edit", "attendance", String(result.usedRequestId), { groupId, subjectName, date, trainingType })
  }
  res.json({ success: true, message: "Davomat saqlandi" })
})

/* ── POST /attendance/edit-requests — saqlangan (qulflangan) davomatni
   o'zgartirish uchun adminga so'rov ─────────────────────────────────── */
router.post("/attendance/edit-requests", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const groupId = numberValue(body.groupId)
  const subjectName = textValue(body.subjectName)
  const date = textValue(body.date)
  const trainingType = normalizeTrainingType(body.trainingType)
  const reason = textValue(body.reason).slice(0, 1000)
  if (groupId === null || !subjectName || !isValidDateOnly(date)) {
    res.status(400).json({ success: false, message: "groupId, subjectName va date majburiy" })
    return
  }
  if (!reason) {
    res.status(400).json({ success: false, message: "O'zgartirish sababini yozing" })
    return
  }

  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }
  if (!(await isAttendanceSheetSaved(groupId, subjectName, date, trainingType))) {
    res.status(400).json({ success: false, message: "Bu kun uchun davomat hali saqlanmagan — so'rovsiz belgilashingiz mumkin" })
    return
  }
  const latest = await getLatestEditRequest(groupId, subjectName, date, trainingType, tId)
  if (latest?.status === "pending") {
    res.status(409).json({ success: false, message: "So'rov allaqachon yuborilgan, admin javobini kuting" })
    return
  }
  if (latest?.status === "approved") {
    res.status(409).json({ success: false, message: "Admin ruxsat bergan — davomatni o'zgartirib saqlashingiz mumkin" })
    return
  }

  const created = await createEditRequest({
    groupId,
    subjectName,
    lessonDate: date,
    trainingType,
    teacherUserId: tId,
    teacherName: fullNameOf(req.user),
    reason,
  })

  // Davomat bo'limiga ruxsati bor adminlarga — bitta yig'ma xabar
  adminOwnersFor("attendance").then((owners) => {
    for (const owner of owners) {
      bumpGroupedSafe({
        ...owner,
        type: "system",
        groupKey: "attendance-edit-requests",
        link: "/admin/davomatlar?tab=requests",
        i18nKey: "attendanceEditRequests",
        text: (n) => ({ title: "Davomatni o'zgartirish so'rovlari", body: `${n} ta so'rov ko'rib chiqilishini kutmoqda` }),
      })
    }
  }).catch(() => { /* best-effort */ })

  res.json({ success: true, message: "So'rov adminga yuborildi", data: created })
})

/* ── GET /attendance — o'qituvchi uchun tarix/hisobot ──────────────── */
router.get("/attendance", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const groupId = numberValue(req.query.groupId)
  if (groupId === null) {
    res.status(400).json({ success: false, message: "groupId majburiy" })
    return
  }
  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }
  const subjectName = textValue(req.query.subject) || undefined
  const from = textValue(req.query.from) || undefined
  const to = textValue(req.query.to) || undefined
  const data = await getGroupAttendanceHistory(groupId, subjectName, from, to)
  res.json({ success: true, data })
})

/* ── GET /attendance/me — talabaning o'z davomati ──────────────────── */
router.get("/attendance/me", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const subjectName = textValue(req.query.subject) || undefined
  const from = textValue(req.query.from) || undefined
  const to = textValue(req.query.to) || undefined
  const data = await getStudentAttendance(studentUserId(req.user), subjectName, from, to)
  res.json({ success: true, data })
})

/* ── GET /attendance/sessions — o'qituvchi uchun guruh sessiyalari ─── */
router.get("/attendance/sessions", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const groupId = Number(req.query.groupId)
  const date = String(req.query.date || new Date().toISOString().slice(0, 10))
  if (!groupId) {
    res.status(400).json({ success: false, message: "groupId kerak" })
    return
  }
  const data = await getGroupSessions(groupId, date)
  res.json({ success: true, data })
})

/* ── GET /attendance/sessions/me — talabaning o'z sessiyalari ────── */
router.get("/attendance/sessions/me", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const from = String(req.query.from || "")
  const to   = String(req.query.to   || "")
  const data = await getStudentSessions(
    studentUserId(req.user),
    from || undefined,
    to   || undefined
  )
  res.json({ success: true, data })
})

/* ── Baholash (qo'lda) ─────────────────────────────────────────────── */
function isValidGrade(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100)
}

/* ── GET /grades/roster — guruh ro'yxati + shu kun uchun baho ───────── */
router.get("/grades/roster", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const groupId = numberValue(req.query.groupId)
  const subjectName = textValue(req.query.subject)
  const date = textValue(req.query.date)
  if (groupId === null || !subjectName || !isValidDateOnly(date)) {
    res.status(400).json({ success: false, message: "groupId, subject va date (YYYY-MM-DD) majburiy" })
    return
  }

  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }

  const [roster, existing] = await Promise.all([
    getGroupRoster(groupId, subjectName),
    getGradeForGroupDate(groupId, subjectName, date),
  ])

  const data = roster.map((s) => {
    const record = existing.get(s.studentUserId)
    return {
      studentUserId: s.studentUserId,
      fullName: s.fullName,
      studentIdNumber: s.studentIdNumber,
      grade: record?.grade ?? null,
      comment: record?.comment ?? null,
    }
  })

  res.json({ success: true, data })
})

/* ── POST /grades — bahoni saqlash ───────────────────────────────────── */
router.post("/grades", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi baho qo'ya oladi" })
    return
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const groupId = numberValue(body.groupId)
  const subjectName = textValue(body.subjectName)
  const date = textValue(body.date)
  const records = Array.isArray(body.records) ? body.records : null

  if (groupId === null || !subjectName || !isValidDateOnly(date) || !records) {
    res.status(400).json({ success: false, message: "groupId, subjectName, date va records majburiy" })
    return
  }

  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }

  const parsed: GradeRecordInput[] = []
  for (const item of records) {
    const r = item && typeof item === "object" ? (item as Record<string, unknown>) : {}
    const studentId = numberValue(r.studentUserId)
    const grade = r.grade === null ? null : numberValue(r.grade)
    if (studentId === null || !isValidGrade(grade)) {
      res.status(400).json({ success: false, message: "records ichidagi har bir element studentUserId va 0-100 oralig'idagi baho (yoki null) ga ega bo'lishi kerak" })
      return
    }
    parsed.push({
      studentUserId: studentId,
      fullName: textValue(r.fullName) || "Talaba",
      grade,
      comment: textValue(r.comment) || null,
    })
  }

  await saveGrade(groupId, subjectName, date, parsed, tId)
  res.json({ success: true, message: "Baholar saqlandi" })
})

/* ── GET /grade-budget — guruh+fanda ma'ruza va amaliyot 35 balining
   taqsimoti (oraliqlar, mustaqil ishlar): oraliq / mustaqil ish yaratish
   formasida "qancha ball qoldi" ko'rsatish uchun ──────────────────────── */
router.get("/grade-budget", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const groupId = numberValue(req.query.groupId)
  const subjectName = textValue(req.query.subject)
  if (groupId === null || !subjectName) {
    res.status(400).json({ success: false, message: "groupId va subject majburiy" })
    return
  }
  if (!(await getTeacherGroupIds(teacherUserId(req.user))).includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }
  const content = await listTeacherContent({ groupId, subjectName })
  res.json({ success: true, data: gradeBudget(content) })
})

/* ── GET /grade-journal — to'liq jurnal: mavzular, JN, ON, YN, davomat ─ */
router.get("/grade-journal", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const groupId = numberValue(req.query.groupId)
  const subjectName = textValue(req.query.subject)
  if (groupId === null || !subjectName) {
    res.status(400).json({ success: false, message: "groupId va subject majburiy" })
    return
  }
  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }

  // Fanning barcha o'qituvchilari kontenti bitta jurnalda (services/gradeJournal.ts)
  res.json({ success: true, data: await buildGradeJournal(groupId, subjectName) })
})

/* ── GET /my-journal?subject= — talabaning o'z baholari jurnaldagi
   ko'rinishda: ma'ruza (oraliqlar, mustaqil ishlar), amaliyot (har
   topshiriqdan olgan bali), joriy, yakuniy, ball ───────────────────── */
router.get("/my-journal", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role === "employee") {
    res.status(403).json({ success: false, message: "Faqat talaba uchun" })
    return
  }
  const subjectName = textValue(req.query.subject)
  const groupId = studentGroupId(req.user)
  if (!subjectName || groupId === null) {
    res.status(400).json({ success: false, message: "subject majburiy" })
    return
  }
  const me = { studentUserId: studentUserId(req.user), fullName: fullNameOf(req.user), studentIdNumber: null }
  res.json({ success: true, data: await buildGradeJournal(groupId, subjectName, [me]) })
})

/* ── POST /period-grade — ON1/ON2/YN bahosini saqlash ───────────────── */
router.post("/period-grade", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const groupId   = numberValue(body.groupId)
  const subjectName = textValue(body.subjectName)
  const studentId = numberValue(body.studentUserId)
  const gradeType = textValue(body.gradeType)
  const grade     = body.grade === null ? null : numberValue(body.grade)

  if (groupId === null || !subjectName || studentId === null || !gradeType) {
    res.status(400).json({ success: false, message: "groupId, subjectName, studentUserId, gradeType majburiy" })
    return
  }
  const allowed = ["ON1", "ON2", "YN"]
  if (!allowed.includes(gradeType)) {
    res.status(400).json({ success: false, message: `gradeType faqat: ${allowed.join(", ")}` })
    return
  }

  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }
  if ((gradeType === "ON1" || gradeType === "ON2") && !(await teachesLecture(tId, groupId, subjectName))) {
    res.status(403).json({ success: false, message: LECTURE_ONLY_MESSAGE })
    return
  }
  if (grade != null && (grade < 0 || grade > 100)) {
    res.status(400).json({ success: false, message: "Baho 0-100 foiz oralig'ida bo'lishi kerak" })
    return
  }

  await upsertPeriodGrade(groupId, subjectName, studentId, gradeType, grade !== undefined ? grade : null, tId)
  res.json({ success: true })
})

/* ── GET /exam-results — o'qituvchi: guruh bo'yicha test natijalari ──── */
router.get("/exam-results", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const groupId = numberValue(req.query.groupId)
  const subjectName = textValue(req.query.subject)
  if (groupId === null || !subjectName) {
    res.status(400).json({ success: false, message: "groupId va subject majburiy" })
    return
  }
  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }

  const exams = (await listTeacherContent({ teacherUserId: tId, groupId, subjectName, type: "exam" }))
    .sort((a, b) => new Date(a.availableFrom).getTime() - new Date(b.availableFrom).getTime())

  const [subsPerExam, roster] = await Promise.all([
    Promise.all(exams.map(e => listSubmissions(e.id))),
    getGroupRoster(groupId, subjectName),
  ])

  const topics = exams.map((e, i) => ({
    id: e.id,
    title: e.title,
    topicKey: e.topicKey ?? null,
    maxScore: e.maxScore ?? null,
    availableFrom: e.availableFrom,
    totalSubmitted: subsPerExam[i].length,
  }))

  const students = roster.map(s => {
    const scores: Record<number, number | null> = {}
    exams.forEach((e, i) => {
      const sub = subsPerExam[i].find(sub => sub.studentUserId === s.studentUserId)
      scores[e.id] = sub?.grade ?? null
    })
    const total = Object.values(scores).reduce<number>((sum, g) => sum + (g ?? 0), 0)
    return { userId: s.studentUserId, fullName: s.fullName, studentIdNumber: s.studentIdNumber ?? null, scores, total }
  })

  res.json({ success: true, data: { topics, students } })
})

/* ── GET /grades — o'qituvchi uchun tarix/hisobot ────────────────────── */
router.get("/grades", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee") {
    res.status(403).json({ success: false, message: "Faqat o'qituvchi uchun" })
    return
  }
  const groupId = numberValue(req.query.groupId)
  if (groupId === null) {
    res.status(400).json({ success: false, message: "groupId majburiy" })
    return
  }
  const tId = teacherUserId(req.user)
  const ownGroupIds = await getTeacherGroupIds(tId)
  if (!ownGroupIds.includes(groupId)) {
    res.status(403).json({ success: false, message: "Bu guruh sizga HEMIS orqali biriktirilmagan" })
    return
  }
  const subjectName = textValue(req.query.subject) || undefined
  const from = textValue(req.query.from) || undefined
  const to = textValue(req.query.to) || undefined
  const data = await getGroupGradeHistory(groupId, subjectName, from, to)
  res.json({ success: true, data })
})

/* ── POST /notify-student — Telegram orqali talabaga xabar yuborish ─── */
router.post("/notify-student", async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== "employee" && req.user?.role !== "admin") {
    res.status(403).json({ success: false, message: "Ruxsat yo'q" }); return
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const studentName = textValue(body.studentName)
  const message     = textValue(body.message)
  const stats       = body.stats as Record<string, unknown> | undefined
  const studentUserIdRaw = body.studentUserId
  const studentUserId = typeof studentUserIdRaw === "number"
    ? studentUserIdRaw
    : typeof studentUserIdRaw === "string" && studentUserIdRaw.trim() && Number.isFinite(Number(studentUserIdRaw))
      ? Number(studentUserIdRaw)
      : null

  if (!studentName || !message) {
    res.status(400).json({ success: false, message: "studentName va message majburiy" }); return
  }

  // O'qituvchi faqat o'zi dars beradigan guruh talabasiga yoza oladi —
  // aks holda istalgan xodim istalgan talabaga "O'qituvchidan xabar" yubora
  // olardi. Admin (hisobot sahifasi) — cheklovsiz.
  if (studentUserId !== null && !(await isAdminUser(req))) {
    const [dir] = await pool.query<import("mysql2").RowDataPacket[]>(
      "SELECT group_id FROM hemis_students_directory WHERE hemis_id = ? AND group_id IS NOT NULL LIMIT 1",
      [studentUserId]
    )
    let studentGroupId = dir[0] ? Number(dir[0].group_id) : null
    if (studentGroupId === null) {
      const [ses] = await pool.query<import("mysql2").RowDataPacket[]>(
        "SELECT group_id FROM lms_platform_sessions WHERE user_id = ? AND role = 'student' AND group_id IS NOT NULL ORDER BY id DESC LIMIT 1",
        [studentUserId]
      )
      studentGroupId = ses[0] ? Number(ses[0].group_id) : null
    }
    const own = await getTeacherGroupIds(teacherUserId(req.user))
    if (studentGroupId === null || !own.includes(studentGroupId)) {
      res.status(403).json({ success: false, message: "Bu talaba siz dars beradigan guruhda emas" }); return
    }
  }

  // Platforma ichidagi xabarnoma — talaba LMS'ga kirganda "Xabarnomalar" bo'limida
  // ko'radi. Telegram sozlanmagan/xato bo'lsa ham bu mustaqil ishlaydi.
  let platformNotified = false
  if (studentUserId !== null) {
    const subjectLine = stats?.subject ? ` (${textValue(stats.subject)})` : ""
    notifySafe({
      role: "student",
      userId: studentUserId,
      type: "teacher",
      title: `O'qituvchidan xabar${subjectLine}`,
      body: message,
      i18nKey: stats?.subject ? "teacherMessageSubject" : "teacherMessage",
      i18nParams: stats?.subject ? { subject: textValue(stats.subject) } : null,
    })
    platformNotified = true
  }

  const { botToken, chatId } = await getTelegramConfig()
  if (!botToken || !chatId) {
    if (platformNotified) {
      res.json({ success: true, message: "Platformaga xabar yuborildi (Telegram sozlanmagan)" })
      return
    }
    res.status(503).json({ success: false, message: "Telegram bot sozlanmagan (Admin → Sozlamalar → Telegram bot)" }); return
  }

  const lines: string[] = [
    `🔔 <b>Talaba hisoboti</b>`,
    ``,
    `👤 <b>${studentName}</b>`,
  ]
  if (stats) {
    // Jurnal maksimallari guruh+fanga qarab o'zgaradi — jurnal sahifasi yuboradi
    const sent = stats.scale && typeof stats.scale === "object" ? (stats.scale as Record<string, unknown>) : {}
    const max = (key: keyof typeof GRADE_SCALE) => numberValue(sent[key]) ?? GRADE_SCALE[key]
    if (stats.subject)       lines.push(`📚 <b>Fan:</b> ${stats.subject}`)
    if (stats.jn != null)    lines.push(`📊 <b>JN (joriy nazorat):</b> ${stats.jn}/${max("jn")}`)
    if (stats.topics)        lines.push(`📖 <b>Mavzular:</b> ${stats.topics}`)
    if (stats.on1 != null)   lines.push(`📝 <b>ON1:</b> ${stats.on1}/${max("on1")}`)
    if (stats.on2 != null)   lines.push(`📝 <b>ON2:</b> ${stats.on2}/${max("on2")}`)
    if (stats.mi  != null)   lines.push(`📝 <b>MI (mustaqil ish):</b> ${stats.mi}/${max("mi")}`)
    if (stats.yn  != null)   lines.push(`📝 <b>YN:</b>  ${stats.yn}/${max("yn")}`)
    if (stats.attendance != null) lines.push(`🏫 <b>Davomat:</b> ${stats.attendance}%`)
  }
  lines.push(``, `💬 <b>O'qituvchi xabari:</b>`)
  lines.push(message)
  lines.push(``, `— <i>SamISI LMS tizimi orqali yuborildi</i>`)

  const text = lines.join("\n")

  try {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML" }),
    })
    const json = await resp.json() as { ok: boolean; description?: string }
    if (!json.ok) {
      if (platformNotified) {
        res.json({ success: true, message: `Platformaga yuborildi (Telegram xatosi: ${json.description ?? "noma'lum"})` })
        return
      }
      res.status(502).json({ success: false, message: `Telegram xatosi: ${json.description ?? "noma'lum"}` }); return
    }
    res.json({ success: true, message: platformNotified ? "Telegram va platformaga yuborildi" : "Xabar yuborildi" })
  } catch (e) {
    if (platformNotified) {
      res.json({ success: true, message: "Platformaga yuborildi (Telegramga ulanib bo'lmadi)" })
      return
    }
    res.status(502).json({ success: false, message: `Telegram ga ulanib bo'lmadi: ${e instanceof Error ? e.message : "noma'lum"}` })
  }
})

export default router
