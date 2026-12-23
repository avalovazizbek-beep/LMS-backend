import { JWT_SECRET } from "../config/secrets"
import fs from "fs"
import path from "path"
import jwt from "jsonwebtoken"
import express, { Router, Response, NextFunction } from "express"
import type { RowDataPacket } from "mysql2"
import { authMiddleware, AuthRequest } from "../middleware/auth"
import { pool } from "../services/db"
import { listTeacherContent, getTeacherContent, updateTeacherContent, listSubmissions, privateStorageRoot, storedFilePath, teacherUserId, studentUserId, safeMimeType, findTopicMarker, setTopicReopen, getTeacherGroupIds, effectiveTopicDeadline, setTopicDeadline, findTopicMarkers, isControlExam } from "../services/teachingStore"
import { listQuestions, isExamPassed, getExamViolationsSummary } from "../services/examStore"
import { grantRetakesForContent, revokeRetakeGrant, getActiveGrantExpiries, activeGrantSql } from "../services/retakeStore"
import {
  reopenWindow,
  roundStillOpen,
  REOPEN_WINDOW_DAYS,
  SECOND_RETAKE_MAX_OPEN_DAYS,
  REOPEN_STATUSES,
  type ReopenStatus,
  listReopenRequests,
  listReopenRequestsForContent,
  countPendingReopenRequests,
  pendingReopenCounts,
  getReopenRequest,
  setReopenRequestStatus,
} from "../services/reopenRequestStore"
import { computeMiScores, computePeriodCells, pickPeriodExams, MUSTAQIL_CONTROL, type PeriodKey } from "../services/periodGrades"
import {
  listAllForAdmin as listAllAnnouncements,
  createAnnouncement,
  runAnnouncementNotifications,
  updateAnnouncement,
  toggleActive as toggleAnnouncementActive,
  replaceAnnouncementFile,
  clearDismissals as clearAnnouncementDismissals,
  getAnnouncement,
  deleteAnnouncement,
  announcementUploadsDir,
  sanitizeAnnouncementFilename,
  mediaKindFromMime,
  listReplies as listAnnouncementReplies,
  type AnnouncementAudience,
  type AnnouncementFile,
  type AnnouncementOptions,
} from "../services/announcementStore"
import { WINTER_KEYS, ALPHABET_KEY, isWinterKey, isSiteEffectKey, normalizeWinterValue, resetSiteEffectsCache } from "../services/siteEffects"
import { fetchMasofaviyGroupsWithStudentCounts } from "./hemis"
import { notifySafe } from "../services/notificationStore"
import { getHemisSyncStatus, getHemisSyncLog } from "../services/db"
import { runFullHemisSync, syncCancelledStudents } from "../services/hemisSync"
import {
  listCancelledMasofaviy, getCancelledStudent, updateCancelledStudent, lastCancellationSyncAt,
  type CancellationUpdate,
} from "../services/studentCancellationStore"
import {
  getManagedRolePermissions,
  getRolePermissions,
  setRolePermission,
  hasPermission,
  ADMIN_MODULES,
  MANAGED_ROLES,
  isAdminPanelRole,
  type AdminModule,
  type AdminPanelRole,
  type ManagedRole,
  type PermissionAction,
} from "../services/permissionsStore"
import { logAudit, listAuditLog } from "../services/auditLog"
import {
  listAccessibilityStudents, getAccessibilityStudent, saveAccessibilityStudent, removeAccessibilityStudent,
  searchCandidates, findCandidate, clampTimePercent,
} from "../services/accessibilityStore"
import { listAssistantAccess, searchTeachers, findTeacher, grantAssistantAccess, revokeAssistantAccess } from "../services/assistantAccess"
import {
  TELEGRAM_TOKEN_KEY, TELEGRAM_CHAT_KEY, getTelegramConfig, saveTelegramToken, maskTelegramToken,
  isValidTelegramToken, isValidTelegramChatId, sendTelegramTestMessage, findTelegramChats,
} from "../services/telegramConfig"
import {
  getCertificateConfig,
  certificateDisplayName,
  parseParts,
  sweepCertificates,
  listCertificatesForAdmin,
  issueCertificateManually,
  revokeCertificate,
  saveCustomTemplate,
  resetCustomTemplate,
} from "../services/certificateStore"
import {
  listEditRequests as listAttendanceEditRequests,
  countPendingEditRequests as countPendingAttendanceEditRequests,
  reviewEditRequest as reviewAttendanceEditRequest,
  getGroupRoster,
  sortByFullName,
  type AttendanceEditStatus,
} from "../services/attendanceStore"
import { normalizeTrainingType } from "../services/trainingType"
import { photoFromProfile } from "../services/photoStore"
import { getVideoTranscodeStatus } from "../services/videoTranscode"
import { SINOV_GROUP_ID, SINOV_STUDENT_ID, SINOV_SUBJECT } from "../services/sinovIds"
import { ZOOM_REVIEW_GROUP_ID, ZOOM_REVIEW_TEACHER_ID } from "../services/zoomReview"

const router = Router()
router.use(authMiddleware)

/* ── Helpers ─────────────────────────────────────────────────────────── */
function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {}
}
function textVal(...args: unknown[]): string {
  for (const a of args) if (typeof a === "string" && a.trim()) return a.trim()
  return ""
}

// Yagona, o'zgarmas admin — HEMIS rolidan (super_admin/api) qat'i nazar, faqat
// shu bitta hemis_id doim admin bo'ladi. Boshqa hech kim (super_admin bo'lsa
// ham) avtomatik admin bo'lmaydi — kerak bo'lsa shu odam ularga "Rol berish"
// orqali qo'lda admin huquqi beradi. Qiymat serverdagi .env faylida
// FIXED_ADMIN_HEMIS_ID sifatida saqlanadi (kodga hardcode qilinmaydi).
const FIXED_ADMIN_HEMIS_ID = String(process.env.FIXED_ADMIN_HEMIS_ID ?? "").trim()

function extractHemisRoleCodes(employeeProfile: unknown): string[] {
  const profile = asRecord(employeeProfile)
  const codes: string[] = []

  const roles = profile.roles
  if (Array.isArray(roles)) {
    for (const r of roles) {
      const code = typeof r === "string" ? r : textVal(asRecord(r).code, asRecord(r).name)
      if (code) codes.push(code.toLowerCase())
    }
  }
  const typeCode = textVal(asRecord(profile.type).code, String(profile.type ?? ""), String(profile.employee_type ?? ""))
  if (typeCode && !codes.includes(typeCode.toLowerCase())) codes.push(typeCode.toLowerCase())

  return codes
}

function getHemisId(req: AuthRequest): string {
  return String(req.user?.userId ?? req.user?.id ?? req.user?.username ?? "")
}

/** Foydalanuvchining "Foydalanuvchilar" ro'yxatidagi effektiv LMS roli.
    Ko'pchilik foydalanuvchiga hech qachon lms_permissions'da qator
    yozilmaydi (faqat aniq ko'tarilgan/bloklangan holatlarda yoziladi) —
    shuning uchun aniq grant bo'lmasa HEMIS rolidan (talaba/xodim) kelib
    chiqib sukut bo'yicha rol beriladi, aks holda "Talaba"/"O'qituvchi"
    sanoqlari haqiqiy son bo'lishi kerak bo'lgan joyda doim 0 chiqib
    qolardi. isDefault=true — bu qatorda hech kim qo'lda rol bermagan. */
function classifyLmsRole(hemisRole: unknown, explicitLmsRole: unknown): { role: string | null; isDefault: boolean } {
  if (explicitLmsRole) return { role: String(explicitLmsRole), isDefault: false }
  if (hemisRole === "employee") return { role: "teacher", isDefault: true }
  if (hemisRole === "student") return { role: "student", isDefault: true }
  return { role: null, isDefault: false }
}

/** Foydalanuvchining admin panelidagi rolini qaytaradi: 'admin' (to'liq huquqli),
    'dean' (kengaytirilgan boshqaruv — lms_role_permissions jadvali bo'yicha
    cheklangan) yoki null (admin panelga umuman kirolmaydi). */
export async function getUserAdminRole(req: AuthRequest): Promise<AdminPanelRole | null> {
  const user = req.user
  if (!user) return null

  const hemisId = getHemisId(req)
  if (!hemisId) return null

  // Talaba va xodim ID'lari turli HEMIS jadvallaridan — raqam bir xil
  // bo'lishi mumkin. Admin/dekan huquqi xodimga berilgan bo'lsa, xuddi shu
  // raqamli ID'li talaba uni olib qolmasligi kerak.
  const isStudent = user.role === "student"

  // Yagona o'zgarmas admin (xodim)
  if (FIXED_ADMIN_HEMIS_ID && hemisId === FIXED_ADMIN_HEMIS_ID && !isStudent) return "admin"

  // DB-granted admin/dean
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT lms_role, hemis_role FROM lms_permissions WHERE hemis_id = ?",
    [hemisId]
  )
  const role = rows[0]?.lms_role
  const grantedRole = String(rows[0]?.hemis_role ?? "")
  // Huquq aynan shu turdagi hisobga berilgan bo'lishi shart. hemis_role bo'sh
  // yozuvlar (hemis_users'da topilmagan foydalanuvchiga berilgan) — xodimniki
  // hisoblanadi: aks holda xuddi shu raqamli ID'li talaba admin/dekan bo'lib
  // qolardi (admin panel, dekanat/admin murojaatlari).
  if (isStudent ? grantedRole !== "student" : grantedRole === "student") return null
  // admin, dekan va 2026-11-27 dan prorektor / ta'lim sifati / o'quv-uslubiy bo'lim
  return isAdminPanelRole(role) ? role : null
}

/** Admin panelga kirish huquqi bor-yo'qligi (admin YOKI dean). Modul ichidagi
    aniq amal (Yaratish/Tahrirlash/O'chirish) uchun requirePermission ishlatiladi —
    bu funksiya faqat "panelga umuman kira oladimi" degan keng tekshiruv. */
export async function isAdminUser(req: AuthRequest): Promise<boolean> {
  return (await getUserAdminRole(req)) !== null
}

async function adminOnly(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const ok = await isAdminUser(req)
  if (!ok) { res.status(403).json({ success: false, message: "Admin huquqi yo'q" }); return }
  next()
}

/** Faqat 'admin' roli (dean emas) — rol berish va ruxsatlar jadvalini
    o'zgartirish kabi imtiyoz-ko'tarish xavfi bor amallar uchun. Jadvaldagi
    qiymatlardan qat'i nazar har doim shu qat'iy tekshiruv qo'llanadi —
    aks holda dean o'ziga admin huquqini berib olishi mumkin edi. */
export async function requireFullAdmin(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const role = await getUserAdminRole(req)
  if (role !== "admin") { res.status(403).json({ success: false, message: "Faqat admin uchun" }); return }
  next()
}

/** Berilgan modulda ma'lum amalga (Yaratish/Tahrirlash/O'chirish/Ko'rish)
    joriy foydalanuvchining ruxsati bor-yo'qligini lms_role_permissions
    jadvali bo'yicha tekshiradi. 'admin' har doim o'tadi. */
export function requirePermission(module: AdminModule, action: PermissionAction) {
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    const role = await getUserAdminRole(req)
    if (!role) { res.status(403).json({ success: false, message: "Admin huquqi yo'q" }); return }
    if (role === "admin") { next(); return }
    const ok = await hasPermission(role, module, action)
    if (!ok) { res.status(403).json({ success: false, message: "Bu amal uchun ruxsatingiz yo'q" }); return }
    next()
  }
}

/* ── GET /api/admin/check ───────────────────────────────────────────── */
router.get("/check", async (req: AuthRequest, res: Response): Promise<void> => {
  const user = req.user
  if (!user) { res.status(401).json({ success: false }); return }

  const profileRoles = extractHemisRoleCodes(user.employeeProfile)
  const hemisId = getHemisId(req)
  const isAutoAdmin = !!FIXED_ADMIN_HEMIS_ID && hemisId === FIXED_ADMIN_HEMIS_ID

  let dbRole: string | null = null
  if (hemisId) {
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT lms_role FROM lms_permissions WHERE hemis_id = ?",
      [hemisId]
    )
    dbRole = rows[0]?.lms_role ?? null
  }

  // MUHIM: dean ham admin panelga kira olishi kerak (faqat cheklangan
  // huquqlar bilan — requirePermission har bir modulda alohida tekshiradi).
  // Bu yerda dean'ni chetlab o'tish uni admin/layout.tsx va Sidebar.tsx'dagi
  // `isAdmin` tekshiruvidan o'tkazmay, butunlay /dashboard'ga qaytarib
  // yuborardi — "Rol berish"dan keyin dean umuman panelni ko'rmasdi.
  const isAdmin = isAutoAdmin || isAdminPanelRole(dbRole)
  // Menyuda faqat ko'rish huquqi bor bo'limlar chiqishi uchun — joriy rolning
  // modul bo'yicha "Ko'rish" huquqi (admin — hammasi)
  const panelRole: AdminPanelRole | null = isAutoAdmin ? "admin" : isAdminPanelRole(dbRole) ? dbRole : null
  const viewable = panelRole === "admin"
    ? [...ADMIN_MODULES]
    : panelRole ? (await getRolePermissions(panelRole)).filter((p) => p.canView).map((p) => p.module) : []
  res.json({
    success: true,
    isAdmin,
    viewableModules: viewable,
    // Faqat FIXED_ADMIN_HEMIS_ID — "Rol berish" orqali admin huquqi olgan
    // boshqa hech kim emas. Faqat shu odamgagina ko'rinadigan (masalan
    // "Talaba sifatida ko'rish") imkoniyatlarni frontend shu bilan boshqaradi.
    isSuperAdmin: isAutoAdmin,
    name: textVal(String(user.fullName ?? ""), String(user.username ?? "")),
    role: user.role,
    hemisRoles: profileRoles,
    lmsRole: isAutoAdmin ? "admin" : (dbRole ?? "none"),
  })
})

// Aniq grant (lms_permissions) bo'lmasa HEMIS rolidan (talaba/xodim) kelib
// chiqib sukut bo'yicha effektiv rol — classifyLmsRole bilan bir xil
// mantiq, faqat SQL darajasida (rol bo'yicha filtr/agregat sanoq uchun).
const EFFECTIVE_ROLE_SQL = `CASE
  WHEN p.lms_role IS NOT NULL AND p.lms_role <> '' THEN p.lms_role
  WHEN hu.role = 'employee' THEN 'teacher'
  WHEN hu.role = 'student' THEN 'student'
  ELSE NULL
END`

/* ── GET /api/admin/users ───────────────────────────────────────────── */
router.get("/users", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const search = typeof req.query.search === "string" ? req.query.search.trim() : ""
  const roleFilter = typeof req.query.lms_role === "string" ? req.query.lms_role : ""
  const faceFilter = typeof req.query.face_id === "string" ? req.query.face_id : ""
  const limitVal = Math.min(Number(req.query.limit ?? 100), 500)
  const offsetVal = Number(req.query.offset ?? 0)

  // Qidiruv-only shart — rol bo'yicha jami taqsimot kartalari (roleCounts)
  // faol tab/filtrdan mustaqil, faqat qidiruvga bog'liq bo'lishi kerak.
  const searchWhereParts: string[] = []
  const searchWhereParams: unknown[] = []
  if (search) {
    searchWhereParts.push("(hu.full_name LIKE ? OR hu.username LIKE ? OR hu.hemis_id LIKE ?)")
    const q = `%${search}%`
    searchWhereParams.push(q, q, q)
  }
  const searchWhereSql = searchWhereParts.length ? `AND ${searchWhereParts.join(" AND ")}` : ""

  const whereParts = [...searchWhereParts]
  const whereParams = [...searchWhereParams]
  if (roleFilter === "admin" && FIXED_ADMIN_HEMIS_ID) {
    // "Admin" filtri bosilganda o'zgarmas adminni ham qo'shamiz — u
    // lms_permissions'da qator sifatida saqlanmaydi (kod ichida
    // FIXED_ADMIN_HEMIS_ID orqali tekshiriladi), aks holda filtrlanganda
    // "0 ta foydalanuvchi" chiqib qolardi.
    whereParts.push(`(${EFFECTIVE_ROLE_SQL} = ? OR hu.hemis_id = ?)`)
    whereParams.push(roleFilter, FIXED_ADMIN_HEMIS_ID)
  } else if (roleFilter) {
    whereParts.push(`${EFFECTIVE_ROLE_SQL} = ?`)
    whereParams.push(roleFilter)
  }

  // Face ID holati faqat talabalarga tegishli — o'qituvchi/admin qatorlarida
  // fr.id har doim NULL bo'ladi (hsd join'i student_id_number orqali bo'lgani
  // uchun), shuning uchun "O'tmagan" filtri ularni chalkashtirib yubormasligi
  // uchun hu.role = 'student' shart qo'shiladi.
  if (faceFilter === "registered") {
    whereParts.push("hu.role = 'student' AND fr.id IS NOT NULL")
  } else if (faceFilter === "not_registered") {
    whereParts.push("hu.role = 'student' AND fr.id IS NULL")
  }

  const whereSql = whereParts.length ? `AND ${whereParts.join(" AND ")}` : ""

  // Katalog join'larida rol sharti shart: talaba va xodim ID'lari HEMIS'da
  // alohida sanaladi — usiz xodim (masalan 1008) shu raqamli ID'li
  // talabaning guruhi va rasmini olib qolardi. Xodimning katalog ID'si —
  // teacher_user_id (u bo'lmasa hemis_id).
  const sql = `
    SELECT
      hu.hemis_id,
      hu.full_name,
      hu.role AS hemis_role,
      hu.username,
      hu.profile,
      hu.created_at,
      hu.updated_at,
      p.lms_role,
      p.granted_by,
      p.granted_at,
      p.note,
      hsd.group_name,
      hsd.profile AS student_dir_profile,
      hed.profile AS employee_dir_profile,
      fr.id AS face_registration_id,
      (SELECT COUNT(*) FROM lms_teacher_content tc WHERE CAST(hu.hemis_id AS UNSIGNED) = tc.teacher_user_id) AS content_count,
      (SELECT COUNT(*) FROM lms_platform_sessions ps WHERE ps.user_id = CAST(hu.hemis_id AS UNSIGNED) ORDER BY NULL) AS session_count
    FROM hemis_users hu
    LEFT JOIN lms_permissions p ON p.hemis_id = hu.hemis_id
    LEFT JOIN hemis_students_directory hsd ON hu.role = 'student' AND hsd.hemis_id = CAST(hu.hemis_id AS UNSIGNED)
    LEFT JOIN hemis_employees_directory hed ON hu.role = 'employee' AND hed.hemis_id = COALESCE(hu.teacher_user_id, CAST(hu.hemis_id AS SIGNED))
    LEFT JOIN face_registrations fr ON fr.username = hsd.student_id_number
    WHERE 1=1 ${whereSql}
    ORDER BY hu.updated_at DESC LIMIT ? OFFSET ?
  `

  const [[rows], [countRow], [roleCountRow]] = await Promise.all([
    pool.query<RowDataPacket[]>(sql, [...whereParams, limitVal, offsetVal]),
    pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS total
       FROM hemis_users hu
       LEFT JOIN lms_permissions p ON p.hemis_id = hu.hemis_id
       LEFT JOIN hemis_students_directory hsd ON hu.role = 'student' AND hsd.hemis_id = CAST(hu.hemis_id AS UNSIGNED)
       LEFT JOIN face_registrations fr ON fr.username = hsd.student_id_number
       WHERE 1=1 ${whereSql}`,
      whereParams
    ),
    pool.query<RowDataPacket[]>(
      `SELECT
         SUM(CASE WHEN ${EFFECTIVE_ROLE_SQL} = 'admin' OR hu.hemis_id = ? THEN 1 ELSE 0 END) AS admin_count,
         SUM(CASE WHEN ${EFFECTIVE_ROLE_SQL} = 'dean' THEN 1 ELSE 0 END) AS dean_count,
         SUM(CASE WHEN ${EFFECTIVE_ROLE_SQL} = 'prorector' THEN 1 ELSE 0 END) AS prorector_count,
         SUM(CASE WHEN ${EFFECTIVE_ROLE_SQL} = 'quality' THEN 1 ELSE 0 END) AS quality_count,
         SUM(CASE WHEN ${EFFECTIVE_ROLE_SQL} = 'methodist' THEN 1 ELSE 0 END) AS methodist_count,
         SUM(CASE WHEN hu.hemis_id <> ? AND ${EFFECTIVE_ROLE_SQL} = 'teacher' THEN 1 ELSE 0 END) AS teacher_count,
         SUM(CASE WHEN hu.hemis_id <> ? AND ${EFFECTIVE_ROLE_SQL} = 'student' THEN 1 ELSE 0 END) AS student_count,
         SUM(CASE WHEN ${EFFECTIVE_ROLE_SQL} = 'blocked' THEN 1 ELSE 0 END) AS blocked_count,
         SUM(CASE WHEN ${EFFECTIVE_ROLE_SQL} = 'pending' THEN 1 ELSE 0 END) AS pending_count
       FROM hemis_users hu
       LEFT JOIN lms_permissions p ON p.hemis_id = hu.hemis_id
       WHERE 1=1 ${searchWhereSql}`,
      [FIXED_ADMIN_HEMIS_ID, FIXED_ADMIN_HEMIS_ID, FIXED_ADMIN_HEMIS_ID, ...searchWhereParams]
    ),
  ])

  // Xodim katalogga ID bo'yicha topilmasa (OAuth akkaunt ID'si bilan
  // kirgan, teacher_user_id katalog ID'si emas) — login profilidagi
  // employee_id_number / login orqali bitta so'rovda qidiriladi.
  const employeeDirPhotos = new Map<string, string>()
  const missingEmployeeKeys = new Set<string>()
  for (const r of rows) {
    if (r.hemis_role !== "employee" || photoFromProfile(r.employee_dir_profile)) continue
    let profile: Record<string, unknown> = {}
    try { profile = asRecord(JSON.parse(r.profile || "{}")) } catch { /* noop */ }
    for (const key of [textVal(profile.employee_id_number, profile.university_id), textVal(profile.login)]) {
      if (key) missingEmployeeKeys.add(key)
    }
  }
  if (missingEmployeeKeys.size) {
    try {
      const keys = [...missingEmployeeKeys]
      const [dirRows] = await pool.query<RowDataPacket[]>(
        `SELECT employee_id_number, login, profile FROM hemis_employees_directory
         WHERE employee_id_number IN (?) OR login IN (?)
         ORDER BY is_active ASC`,
        [keys, keys]
      )
      // is_active ASC — faol yozuv oxirida yozilib, nofaolini bosib ketadi
      for (const d of dirRows) {
        const photo = photoFromProfile(d.profile)
        if (!photo) continue
        if (d.employee_id_number) employeeDirPhotos.set(String(d.employee_id_number), photo)
        if (d.login) employeeDirPhotos.set(String(d.login), photo)
      }
    } catch { /* rasm ixtiyoriy — ro'yxat baribir qaytadi */ }
  }

  const users = rows.map(r => {
    let profile: Record<string, unknown> = {}
    try { profile = JSON.parse(r.profile || "{}") } catch { /* noop */ }
    // Avval sinxron katalog (har 6 soatda yangilanadi), keyin login paytidagi profil
    const photoUrl =
      photoFromProfile(r.hemis_role === "student" ? r.student_dir_profile : r.employee_dir_profile) ??
      (r.hemis_role === "employee"
        ? employeeDirPhotos.get(textVal(profile.employee_id_number, profile.university_id)) ??
          employeeDirPhotos.get(textVal(profile.login)) ?? null
        : null) ??
      photoFromProfile(profile)
    const roles = Array.isArray(profile.roles) ? profile.roles : []
    const roleCodes = roles.map((rr: unknown) =>
      typeof rr === "string" ? rr : textVal(asRecord(rr).code, asRecord(rr).name)
    )
    const isAutoAdmin = !!FIXED_ADMIN_HEMIS_ID && String(r.hemis_id) === FIXED_ADMIN_HEMIS_ID
    const classified = classifyLmsRole(r.hemis_role, r.lms_role)
    return {
      hemisId: r.hemis_id,
      fullName: r.full_name,
      username: r.username,
      hemisRole: r.hemis_role,
      hemisRoleCodes: roleCodes,
      lmsRole: isAutoAdmin ? "admin" : classified.role,
      isAutoAdmin,
      roleIsDefault: !isAutoAdmin && classified.isDefault,
      groupName: r.group_name ?? null,
      photoUrl,
      faceRegistered: !!r.face_registration_id,
      grantedBy: r.granted_by,
      grantedAt: r.granted_at,
      note: r.note,
      contentCount: Number(r.content_count ?? 0),
      sessionCount: Number(r.session_count ?? 0),
      lastSeen: r.updated_at,
      createdAt: r.created_at,
    }
  })

  const rc = (roleCountRow as RowDataPacket[])[0] ?? {}
  res.json({
    success: true,
    data: users,
    total: Number((countRow as RowDataPacket[])[0]?.total ?? 0),
    roleCounts: {
      admin: Number(rc.admin_count ?? 0),
      dean: Number(rc.dean_count ?? 0),
      prorector: Number(rc.prorector_count ?? 0),
      quality: Number(rc.quality_count ?? 0),
      methodist: Number(rc.methodist_count ?? 0),
      teacher: Number(rc.teacher_count ?? 0),
      student: Number(rc.student_count ?? 0),
      blocked: Number(rc.blocked_count ?? 0),
      pending: Number(rc.pending_count ?? 0),
    },
  })
})

/* ── PATCH /api/admin/users/:hemisId/role ──────────────────────────── */
// requireFullAdmin: rol berish imtiyoz-ko'tarish xavfi bor amal — hech qachon
// dean roliga (yoki lms_role_permissions jadvaliga) ishonib topshirilmaydi.
router.patch("/users/:hemisId/role", requireFullAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const { hemisId } = req.params
  const { lmsRole, note } = req.body as { lmsRole: string; note?: string }
  const validRoles = ["admin", ...MANAGED_ROLES, "teacher", "student", "blocked", "pending"]
  if (!validRoles.includes(lmsRole)) {
    res.status(400).json({ success: false, message: "Noto'g'ri rol" }); return
  }
  if (FIXED_ADMIN_HEMIS_ID && hemisId === FIXED_ADMIN_HEMIS_ID) {
    res.status(400).json({ success: false, message: "Bu foydalanuvchi doimiy admin — roli o'zgartirilmaydi" }); return
  }

  const grantedBy = textVal(String(req.user?.fullName ?? ""), String(req.user?.username ?? ""))

  // Get user info
  const [userRows] = await pool.query<RowDataPacket[]>(
    "SELECT full_name, role FROM hemis_users WHERE hemis_id = ?", [hemisId]
  )
  const userRow = userRows[0]

  await pool.query(
    `INSERT INTO lms_permissions (hemis_id, full_name, hemis_role, lms_role, granted_by, note)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE lms_role=VALUES(lms_role), granted_by=VALUES(granted_by), note=VALUES(note), updated_at=NOW()`,
    [hemisId, userRow?.full_name ?? "", userRow?.role ?? "", lmsRole, grantedBy, note ?? null]
  )
  void logAudit(req, "role.update", "users", hemisId, { lmsRole, note: note ?? null })

  res.json({ success: true, message: "Ruxsat yangilandi" })
})

/* ── Kengaytirilgan boshqaruv: rol × modul ruxsatlari ────────────────── */
router.get("/permissions", requirePermission("permissions", "view"), async (_req: AuthRequest, res: Response): Promise<void> => {
  res.json({ success: true, data: { modules: ADMIN_MODULES, roles: await getManagedRolePermissions() } })
})

router.put("/permissions", requireFullAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const role = textVal(String(body.role ?? ""))
  const module = textVal(String(body.module ?? ""))
  if (!isAdminPanelRole(role)) {
    res.status(400).json({ success: false, message: "Noto'g'ri rol" }); return
  }
  if (!(ADMIN_MODULES as readonly string[]).includes(module)) {
    res.status(400).json({ success: false, message: "Noto'g'ri modul" }); return
  }
  const perm = {
    canView: Boolean(body.canView),
    canCreate: Boolean(body.canCreate),
    canEdit: Boolean(body.canEdit),
    canDelete: Boolean(body.canDelete),
  }
  await setRolePermission(role, module, perm)
  void logAudit(req, "permissions.update", "permissions", `${role}:${module}`, perm)
  res.json({ success: true, message: "Ruxsatlar saqlandi" })
})

/* ── GET /api/admin/role-members?role=… — Ruxsatlar sahifasidagi har rol
   uchun: shu roldagi xodimlar va HEMIS lavozimi/bo'limi bo'yicha tavsiyalar.
   HEMIS'da prorektor, ta'lim sifati va o'quv-uslubiy bo'lim alohida ROL
   emas — lavozim (staffPosition) va bo'lim (department). Rolni admin o'zi
   beradi (PATCH /users/:hemisId/role); tavsiya faqat LMS'ga kamida bir marta
   kirgan xodim uchun beriladi — huquq uning kirish ID'siga yozilishi kerak. ── */
const ROLE_SUGGEST_RULES: Record<ManagedRole, { position?: RegExp; department?: RegExp }> = {
  dean: { position: /^dekan$/i },
  prorector: { position: /prorektor/i },
  quality: { department: /ta.?lim sifati/i },
  methodist: { department: /o.?quv[- ]?(uslubiy|metodik)/i },
}

router.get("/role-members", requirePermission("permissions", "view"), async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    await sendRoleMembers(req, res)
  } catch (err) {
    console.error("[role-members]", (err as { message?: string })?.message ?? err)
    res.status(500).json({ success: false, message: "Server xatosi" })
  }
})

async function sendRoleMembers(req: AuthRequest, res: Response): Promise<void> {
  const role = textVal(String(req.query.role ?? ""))
  if (!(MANAGED_ROLES as readonly string[]).includes(role)) {
    res.status(400).json({ success: false, message: "Noto'g'ri rol" }); return
  }
  const managed = role as ManagedRole

  // Shu roldagilar (lavozim/bo'lim katalogdan, kirish ID'si yoki teacher_user_id orqali)
  const [memberRows] = await pool.query<RowDataPacket[]>(
    `SELECT p.hemis_id, COALESCE(NULLIF(TRIM(hu.full_name), ''), NULLIF(TRIM(p.full_name), ''), p.hemis_id) AS full_name,
            p.granted_by, p.granted_at,
            COALESCE(hu.teacher_user_id, CAST(p.hemis_id AS SIGNED)) AS dir_id,
            (SELECT hed.position FROM hemis_employees_directory hed
              WHERE hed.hemis_id = COALESCE(hu.teacher_user_id, CAST(p.hemis_id AS SIGNED)) LIMIT 1) AS position,
            (SELECT hed.department FROM hemis_employees_directory hed
              WHERE hed.hemis_id = COALESCE(hu.teacher_user_id, CAST(p.hemis_id AS SIGNED)) LIMIT 1) AS department
     FROM lms_permissions p
     LEFT JOIN hemis_users hu ON hu.hemis_id = p.hemis_id AND hu.role = 'employee'
     WHERE p.lms_role = ?
     ORDER BY full_name`,
    [managed]
  )
  const memberIds = new Set(memberRows.map((r) => String(r.hemis_id)))

  // Tavsiyalar: faol xodimlarning BARCHA ish joylari bo'yicha (HEMIS bitta
  // xodimga bir nechta yozuv beradi — katalogda faqat bittasi; qolganlari
  // hemis_employee_positions'da). Mos kelgan ish joyi ko'rsatiladi.
  const rule = ROLE_SUGGEST_RULES[managed]
  const matches = (p: RowDataPacket | { position?: unknown; department?: unknown }) =>
    (!!rule.position && rule.position.test(String(p.position ?? ""))) ||
    (!!rule.department && rule.department.test(String(p.department ?? "")))
  const [dirAll] = await pool.query<RowDataPacket[]>(
    "SELECT hemis_id, full_name, position, department FROM hemis_employees_directory WHERE is_active = 1"
  )
  const [posAll] = await pool.query<RowDataPacket[]>(
    "SELECT hemis_id, position, department FROM hemis_employee_positions WHERE is_active = 1"
  ).catch(() => [[] as RowDataPacket[]] as const)
  const matchedPos = new Map<string, { position: string | null; department: string | null }>()
  for (const p of posAll) if (matches(p) && !matchedPos.has(String(p.hemis_id))) {
    matchedPos.set(String(p.hemis_id), { position: p.position ?? null, department: p.department ?? null })
  }
  const dirRows = dirAll
    .filter((r) => matches(r) || matchedPos.has(String(r.hemis_id)))
    .map((r) => matches(r) ? r : { ...r, ...matchedPos.get(String(r.hemis_id)) })
  const loginByDir = new Map<string, string>()
  if (dirRows.length) {
    const dirIds = dirRows.map((r) => Number(r.hemis_id))
    const [huRows] = await pool.query<RowDataPacket[]>(
      `SELECT hemis_id, teacher_user_id FROM hemis_users
       WHERE role = 'employee' AND (teacher_user_id IN (?) OR hemis_id IN (?))
       ORDER BY updated_at ASC`,
      [dirIds, dirIds.map(String)]
    )
    // updated_at ASC — eng so'nggi kirish oxirida yozilib, oldingisini bosadi
    for (const h of huRows) {
      const dirKey = h.teacher_user_id != null ? String(h.teacher_user_id) : String(h.hemis_id)
      loginByDir.set(dirKey, String(h.hemis_id))
      if (dirIds.includes(Number(h.hemis_id))) loginByDir.set(String(h.hemis_id), String(h.hemis_id))
    }
  }
  const [permRows] = await pool.query<RowDataPacket[]>("SELECT hemis_id, lms_role FROM lms_permissions")
  const roleById = new Map(permRows.map((r) => [String(r.hemis_id), String(r.lms_role)]))
  const suggestions = dirRows
    .map((r) => {
      const loginId = loginByDir.get(String(r.hemis_id)) ?? null
      return {
        hemisId: loginId,
        fullName: String(r.full_name ?? ""),
        position: r.position ? String(r.position) : null,
        department: r.department ? String(r.department) : null,
        // LMS'ga hali kirmagan — rol berib bo'lmaydi (kirish ID'si noma'lum)
        loggedIn: !!loginId,
        currentRole: loginId ? roleById.get(loginId) ?? null : null,
      }
    })
    .filter((s) => !s.hemisId || !memberIds.has(s.hemisId))
    .sort((a, b) => a.fullName.localeCompare(b.fullName))

  res.json({
    success: true,
    data: {
      members: memberRows.map((r) => {
        // Rolga mos ish joyi bo'lsa — o'sha (masalan o'rindoshlikdagi dotsentlik emas)
        const own = matches(r) ? null : matchedPos.get(String(r.dir_id))
        return {
        hemisId: String(r.hemis_id),
        fullName: String(r.full_name ?? ""),
        position: (own?.position ?? r.position) ? String(own?.position ?? r.position) : null,
        department: (own?.department ?? r.department) ? String(own?.department ?? r.department) : null,
        grantedBy: r.granted_by ? String(r.granted_by) : null,
        grantedAt: r.granted_at ?? null,
        }
      }),
      suggestions,
    },
  })
}

/* ── GET /api/admin/role-candidates?q=… — rol berish uchun xodim qidirish
   (LMS'ga kirgan xodimlar; lavozimi va bo'limi bilan) ── */
router.get("/role-candidates", requireFullAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const q = textVal(String(req.query.q ?? ""))
    if (q.length < 2) { res.json({ success: true, data: [] }); return }
    const like = `%${q}%`
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT hu.hemis_id, hu.full_name, p.lms_role,
              hed.position, hed.department
       FROM hemis_users hu
       LEFT JOIN lms_permissions p ON p.hemis_id = hu.hemis_id
       LEFT JOIN hemis_employees_directory hed ON hed.hemis_id = COALESCE(hu.teacher_user_id, CAST(hu.hemis_id AS SIGNED))
       WHERE hu.role = 'employee' AND (hu.full_name LIKE ? OR hu.username LIKE ? OR hu.hemis_id LIKE ?)
       ORDER BY hu.full_name LIMIT 20`,
      [like, like, like]
    )
    res.json({
      success: true,
      data: rows.map((r) => ({
        hemisId: String(r.hemis_id),
        fullName: String(r.full_name ?? ""),
        position: r.position ? String(r.position) : null,
        department: r.department ? String(r.department) : null,
        currentRole: r.lms_role ? String(r.lms_role) : null,
      })),
    })
  } catch (err) {
    console.error("[role-candidates]", (err as { message?: string })?.message ?? err)
    res.status(500).json({ success: false, message: "Server xatosi" })
  }
})

/* ── GET /api/admin/audit-log — kim (IP bilan) qaysi amalni bajargani ── */
router.get("/audit-log", requirePermission("permissions", "view"), async (req: AuthRequest, res: Response): Promise<void> => {
  const limit = Number(req.query.limit ?? 100)
  const actorHemisId = typeof req.query.actorHemisId === "string" ? req.query.actorHemisId : undefined
  const module = typeof req.query.module === "string" ? req.query.module : undefined
  res.json({ success: true, data: await listAuditLog({ limit, actorHemisId, module }) })
})

/* ── Statistika faqat haqiqiy ma'lumotdan ──────────────────────────────
   Sinov guruhi (oraliqni sinab ko'rish), Zoom test hisobi va eski demo
   ("Demo fan", DEMO- guruhlar) yozuvlari hisobotlarga kirmaydi. */
const DEMO_GROUP_IDS = [SINOV_GROUP_ID, ZOOM_REVIEW_GROUP_ID]
const DEMO_USER_IDS = [SINOV_STUDENT_ID, ZOOM_REVIEW_TEACHER_ID]
const REAL_CONTENT_SQL = `tc.group_id NOT IN (${DEMO_GROUP_IDS.join(",")})
  AND tc.teacher_user_id <> ${ZOOM_REVIEW_TEACHER_ID}
  AND tc.subject_name NOT IN ('Demo fan', '${SINOV_SUBJECT}')
  AND NOT EXISTS (SELECT 1 FROM lms_groups dg WHERE dg.id = tc.group_id AND dg.name LIKE BINARY 'DEMO-%')`
// Faqat sinov/test guruhlariga biriktirilgan meeting (haqiqiy guruhga ham ulangani sanaladi)
const REAL_MEETING_SQL = `m.created_by_user_id <> ${ZOOM_REVIEW_TEACHER_ID}
  AND NOT (
    EXISTS (SELECT 1 FROM lms_meeting_groups mg WHERE mg.meeting_id = m.id AND mg.group_id IN (${DEMO_GROUP_IDS.join(",")}))
    AND NOT EXISTS (SELECT 1 FROM lms_meeting_groups mg WHERE mg.meeting_id = m.id AND mg.group_id NOT IN (${DEMO_GROUP_IDS.join(",")}))
  )`

/* Material haqiqatda bo'lsagina sanaladi (Tashakkurnoma hisobi bilan bir xil):
   video/audio/taqdimot/qo'llanma — fayli bor, YouTube — havolasi bor, test —
   savoli bor (savolsiz test talabaga ko'rinmaydi), topshiriq — fayli yoki
   matni bor. Bo'sh qoldirilgan qism hech qayerda son bo'lib chiqmaydi. */
const HAS_FILE_SQL = `(tc.file_name IS NOT NULL OR EXISTS (SELECT 1 FROM lms_teacher_content_files f WHERE f.content_id = tc.id))`
const MATERIAL_SQL = `CASE
    WHEN tc.type = 'mavzu' AND tc.kind = 'topic' THEN NULL
    WHEN tc.kind = 'video_lesson' AND ${HAS_FILE_SQL} THEN 'video'
    WHEN tc.kind = 'audio'        AND ${HAS_FILE_SQL} THEN 'audio'
    WHEN tc.kind = 'theory'       AND ${HAS_FILE_SQL} THEN 'taqdimot'
    WHEN tc.kind = 'qollanma'     AND ${HAS_FILE_SQL} THEN 'qollanma'
    WHEN tc.kind = 'youtube' AND TRIM(IFNULL(tc.meeting_link, '')) <> '' THEN 'youtube'
    WHEN tc.type = 'exam' AND tc.topic_key IS NOT NULL
         AND EXISTS (SELECT 1 FROM lms_exam_questions q WHERE q.content_id = tc.id) THEN 'test'
    WHEN tc.type = 'assignment' AND tc.topic_key IS NOT NULL
         AND (${HAS_FILE_SQL} OR TRIM(IFNULL(tc.description, '')) <> '') THEN 'topshiriq'
  END`

/* Mavzuning "shaxsi" — fan + mashg'ulot turi + nom (marker'dan, marker yo'q
   bo'lsa qismning o'zidan). O'qituvchi sahifasidagi birlashtirish bilan bir
   xil qoida: bir mavzu bir nechta guruhda bo'lsa ham — bitta mavzu. */
const TOPIC_IDENTITY_SQL = `CONCAT(tc.subject_name, '|', IFNULL(COALESCE(mk.training_type, tc.training_type), ''), '|', LOWER(TRIM(COALESCE(mk.title, tc.title))))`
// Mavzular mashg'ulot turi bo'yicha (ma'ruza/amaliyot/mustaqil ish) ham
// sanaladi; turi belgilanmaganlar = jami − shu uchtasi.
const TOPIC_TYPE_SQL = `COALESCE(mk.training_type, tc.training_type)`

/** O'qituvchi bo'yicha kontent soni — noyob MAVZU (fan + tur + nom) bo'yicha:
    bir mavzu 4 guruhda bo'lsa — 1 mavzu, videosi bo'lsa — 1 video. Mavzu
    kamida bitta haqiqiy materiali bo'lsa sanaladi. */
async function teacherContentCounts(): Promise<RowDataPacket[]> {
  const [rows] = await pool.query<RowDataPacket[]>(`
    SELECT
      x.tid,
      COUNT(DISTINCT CASE WHEN x.material IS NOT NULL AND x.in_topic THEN x.topic END) AS mavzular,
      COUNT(DISTINCT CASE WHEN x.material IS NOT NULL AND x.in_topic AND x.ttype = 'Ma''ruza'      THEN x.topic END) AS mavzu_maruza,
      COUNT(DISTINCT CASE WHEN x.material IS NOT NULL AND x.in_topic AND x.ttype = 'Amaliyot'     THEN x.topic END) AS mavzu_amaliyot,
      COUNT(DISTINCT CASE WHEN x.material IS NOT NULL AND x.in_topic AND x.ttype = 'Mustaqil ish' THEN x.topic END) AS mavzu_mustaqil,
      COUNT(DISTINCT CASE WHEN x.material = 'video'     THEN x.topic END) AS videolar,
      COUNT(DISTINCT CASE WHEN x.material = 'audio'     THEN x.topic END) AS audiolar,
      COUNT(DISTINCT CASE WHEN x.material = 'taqdimot'  THEN x.topic END) AS taqdimotlar,
      COUNT(DISTINCT CASE WHEN x.material = 'qollanma'  THEN x.topic END) AS qollanmalar,
      COUNT(DISTINCT CASE WHEN x.material = 'youtube'   THEN x.topic END) AS youtube,
      COUNT(DISTINCT CASE WHEN x.material = 'test'      THEN x.topic END) AS testlar,
      COUNT(DISTINCT CASE WHEN x.material = 'topshiriq' THEN x.topic END) AS topshiriqlar,
      COUNT(DISTINCT x.group_id) AS guruhlar
    FROM (
      SELECT tc.teacher_user_id AS tid, tc.group_id, tc.topic_key IS NOT NULL AS in_topic,
             ${TOPIC_IDENTITY_SQL} AS topic, ${TOPIC_TYPE_SQL} AS ttype, ${MATERIAL_SQL} AS material
        FROM lms_teacher_content tc
        -- Qism qaysi mavzuga tegishli (nom/tur marker'dan) — TOPIC_IDENTITY_SQL uchun
        LEFT JOIN lms_teacher_content mk
          ON mk.topic_key = tc.topic_key AND mk.type = 'mavzu' AND mk.kind = 'topic'
         AND mk.teacher_user_id = tc.teacher_user_id
       WHERE tc.is_active = 1 AND ${REAL_CONTENT_SQL}
    ) x
    GROUP BY x.tid
  `)
  return rows
}

// Talaba ochib-ko'rib tugatadigan materiallar (lms_content_progress shular uchun yoziladi)
const TRACKABLE_SQL = `tc.kind IN ('video_lesson', 'audio', 'theory', 'qollanma') AND ${HAS_FILE_SQL}`

/* ── GET /api/admin/stats — bosh sahifa. Hamma son haqiqiy yozuvlardan,
   sinov/demo'siz; kontent — O'qituvchi hisobotidagi qoida bilan. ──────── */
router.get("/stats", adminOnly, async (_req: AuthRequest, res: Response): Promise<void> => {
  const demoHemisIds = DEMO_USER_IDS.map(String)
  const [[counts], contentRows] = await Promise.all([
    pool.query<RowDataPacket[]>(`
      SELECT
        (SELECT COUNT(*) FROM hemis_users WHERE role='student' AND hemis_id NOT IN (?)) AS total_students,
        (SELECT COUNT(*) FROM hemis_users WHERE role='employee' AND hemis_id NOT IN (?)) AS total_employees,
        (SELECT COUNT(*) FROM lms_permissions WHERE lms_role='admin') AS granted_admins,
        (SELECT COUNT(*) FROM lms_meetings m WHERE ${REAL_MEETING_SQL}) AS total_meetings,
        (SELECT COUNT(*) FROM face_requests WHERE status='pending') AS face_pending,
        -- Face ID: tizimga kirgan talabalardan ro'yxatdan o'tganlari
        (SELECT COUNT(DISTINCT hu.hemis_id) FROM hemis_users hu
           JOIN hemis_students_directory hsd ON hsd.hemis_id = CAST(hu.hemis_id AS UNSIGNED)
           JOIN face_registrations fr ON fr.username = hsd.student_id_number
          WHERE hu.role='student' AND hu.hemis_id NOT IN (?)) AS face_registered,
        -- hemis_users.updated_at har kirishda (yangi token) yangilanadi
        (SELECT COUNT(*) FROM hemis_users
          WHERE role='student' AND hemis_id NOT IN (?) AND updated_at >= NOW() - INTERVAL 30 DAY) AS active_students_30d,
        -- Kirishlar: takrorsiz foydalanuvchi (xodim qatori token yangilanganda ham yoziladi)
        (SELECT COUNT(DISTINCT role, user_id) FROM lms_platform_sessions
          WHERE login_at >= CURDATE() AND user_id NOT IN (?)) AS today_users,
        (SELECT COUNT(DISTINCT role, user_id) FROM lms_platform_sessions
          WHERE login_at >= CURDATE() - INTERVAL 6 DAY AND user_id NOT IN (?)) AS active_users_7d,
        (SELECT COUNT(DISTINCT role, user_id) FROM lms_platform_sessions
          WHERE login_at >= CURDATE() - INTERVAL 13 DAY AND login_at < CURDATE() - INTERVAL 6 DAY
            AND user_id NOT IN (?)) AS active_users_prev_7d,
        -- Talabalar kirishi shu kundan beri qayd etiladi (ip_address ham o'sha tuzatish bilan qo'shilgan)
        (SELECT DATE_FORMAT(MIN(login_at), '%Y-%m-%d') FROM lms_platform_sessions
          WHERE role='student' AND ip_address IS NOT NULL) AS tracked_since,
        -- Topshiriqlar (testlar avtomatik baholanadi — ular ulushga kirmaydi)
        (SELECT COUNT(*) FROM lms_submissions sub
           JOIN lms_teacher_content tc ON tc.id = sub.content_id AND tc.is_active = 1 AND tc.type = 'assignment' AND ${REAL_CONTENT_SQL}
          WHERE sub.student_user_id NOT IN (?)) AS total_submissions,
        (SELECT COUNT(*) FROM lms_submissions sub
           JOIN lms_teacher_content tc ON tc.id = sub.content_id AND tc.is_active = 1 AND tc.type = 'assignment' AND ${REAL_CONTENT_SQL}
          WHERE sub.student_user_id NOT IN (?) AND sub.grade IS NOT NULL) AS graded_submissions,
        -- O'zlashtirish: tugatilganlar / (har material × uning guruhidagi talabalar)
        (SELECT COUNT(*) FROM lms_content_progress cp
           JOIN lms_teacher_content tc ON tc.id = cp.content_id AND tc.is_active = 1 AND ${REAL_CONTENT_SQL} AND ${TRACKABLE_SQL}
          WHERE cp.completed = 1 AND cp.student_user_id NOT IN (?)) AS total_completions,
        (SELECT COALESCE(SUM(gs.n), 0) FROM lms_teacher_content tc
           JOIN (SELECT group_id, COUNT(*) AS n FROM hemis_students_directory WHERE is_active = 1 GROUP BY group_id) gs
             ON gs.group_id = tc.group_id
          WHERE tc.is_active = 1 AND ${REAL_CONTENT_SQL} AND ${TRACKABLE_SQL}) AS possible_completions
    `, [demoHemisIds, demoHemisIds, demoHemisIds, demoHemisIds, DEMO_USER_IDS, DEMO_USER_IDS, DEMO_USER_IDS, DEMO_USER_IDS, DEMO_USER_IDS, DEMO_USER_IDS]),
    teacherContentCounts(),
  ])

  const row = (counts as RowDataPacket[])[0] ?? {}
  // Har o'qituvchining mavzulari alohida — yig'indi takrorsiz jami
  const sum = (key: string) => contentRows.reduce((acc, r) => acc + Number(r[key] ?? 0), 0)
  const content = {
    videos: sum("videolar"),
    audios: sum("audiolar"),
    presentations: sum("taqdimotlar"),
    guides: sum("qollanmalar"),
    tests: sum("testlar"),
    assignments: sum("topshiriqlar"),
  }
  res.json({
    success: true,
    data: {
      totalStudents: Number(row.total_students ?? 0),
      totalEmployees: Number(row.total_employees ?? 0),
      grantedAdmins: Number(row.granted_admins ?? 0),
      totalContent: Object.values(content).reduce((a, b) => a + b, 0),
      totalVideos: content.videos,
      totalMeetings: Number(row.total_meetings ?? 0),
      facePending: Number(row.face_pending ?? 0),
      totalSubmissions: Number(row.total_submissions ?? 0),
      gradedSubmissions: Number(row.graded_submissions ?? 0),
      totalCompletions: Number(row.total_completions ?? 0),
      possibleCompletions: Number(row.possible_completions ?? 0),
      faceRegistered: Number(row.face_registered ?? 0),
      activeStudents30d: Number(row.active_students_30d ?? 0),
      todayUsers: Number(row.today_users ?? 0),
      activeUsers7d: Number(row.active_users_7d ?? 0),
      activeUsersPrev7d: Number(row.active_users_prev_7d ?? 0),
      trackedSince: row.tracked_since ? String(row.tracked_since) : null,
      content,
    },
  })
})

/* ── GET /api/admin/teacher-stats ──────────────────────────────────── */
router.get("/teacher-stats", adminOnly, async (_req: AuthRequest, res: Response): Promise<void> => {
  // ── Avtomatik moslashtirish (hemis_users ↔ lms_teacher_content) ──
  // FAQAT ikkala tomonda ham bitta-bittadan nomzod qolganda bog'laymiz —
  // aks holda (2+ va 2+) ro'yxatlarni indeks bo'yicha "zip" qilish
  // tasodifiy to'g'ri kelib, bir o'qituvchining kontenti/statistikasi
  // butunlay boshqa xodimga yozilib qolishi mumkin edi (avval shunday edi).
  try {
    // Kontentda bor lekin hemis_users'da mos yozuv yo'q teacher_user_id'lar
    const [unmatched] = await pool.query<RowDataPacket[]>(`
      SELECT DISTINCT tc.teacher_user_id FROM lms_teacher_content tc
      WHERE tc.is_active = 1
        AND NOT EXISTS (
          SELECT 1 FROM hemis_users hu WHERE hu.teacher_user_id = tc.teacher_user_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM lms_platform_sessions ps
          WHERE ps.user_id = tc.teacher_user_id AND ps.role = 'employee'
            AND ps.full_name LIKE '% %'
        )
      ORDER BY tc.teacher_user_id
    `)
    // hemis_users'da teacher_user_id=NULL bo'lgan xodimlar
    const [employees] = await pool.query<RowDataPacket[]>(`
      SELECT hemis_id, full_name FROM hemis_users
      WHERE role = 'employee' AND teacher_user_id IS NULL AND full_name IS NOT NULL AND full_name LIKE '% %'
      ORDER BY updated_at DESC
    `)

    if (unmatched.length === 1 && employees.length === 1) {
      const tid = Number(unmatched[0].teacher_user_id)
      const emp = employees[0]
      // hemis_users.teacher_user_id ni to'ldirish
      await pool.query(`UPDATE hemis_users SET teacher_user_id = ? WHERE hemis_id = ?`, [tid, emp.hemis_id])
      // Platform sessiyasiga ham yozish (COALESCE uchun)
      await pool.query(
        `INSERT INTO lms_platform_sessions (user_id, full_name, group_id, role, login_at, last_seen_at)
         VALUES (?, ?, NULL, 'employee', NOW(), NOW())`,
        [tid, emp.full_name]
      )
    }
  } catch { /* moslashtirish xatosi bo'lsa ham davom etamiz */ }

  // Har bir ko'rsatkich alohida, indeksli so'rov bilan hisoblanadi va Node'da
  // birlashtiriladi. Avval hammasi bitta JOIN'da edi: kontent × tugatgan
  // talabalar × topshiriqlar × meetinglar × davomat qatorlari bir-biriga
  // ko'payib (har o'qituvchiga millionlab qator), hemis_users esa OR + CAST
  // bilan (indekssiz) bog'lanardi — ma'lumot ko'paygan sari sahifa
  // daqiqalab yuklanardi. Natija o'sha-o'sha.

  // 1) Kontent ko'rsatkichlari — noyob mavzu bo'yicha, sinov/demo'siz
  const contentRows = await teacherContentCounts()
  const teacherIds = contentRows.map(r => Number(r.tid))
  if (!teacherIds.length) {
    res.json({ success: true, data: [] })
    return
  }

  // 2) Tugatgan talabalar: kontentni tugatganlar YOKI meetingga qatnashganlar (birlashma)
  const [completedRows] = await pool.query<RowDataPacket[]>(`
    SELECT tid, COUNT(DISTINCT sid) AS n FROM (
      SELECT tc.teacher_user_id AS tid, cp.student_user_id AS sid
        FROM lms_content_progress cp
        JOIN lms_teacher_content tc ON tc.id = cp.content_id AND tc.is_active = 1 AND ${REAL_CONTENT_SQL}
       WHERE cp.completed = 1 AND cp.student_user_id NOT IN (?)
      UNION
      SELECT m.created_by_user_id AS tid, ma.user_id AS sid
        FROM lms_meeting_attendance ma
        JOIN lms_meetings m ON m.id = ma.meeting_id
       WHERE ma.group_id IS NOT NULL AND ma.group_id NOT IN (?) AND ma.user_id NOT IN (?)
         AND m.created_by_user_id IN (?)
    ) x
    GROUP BY tid
  `, [DEMO_USER_IDS, DEMO_GROUP_IDS, DEMO_USER_IDS, teacherIds])

  // 3) Topshiriq yuborgan talabalar
  const [submittedRows] = await pool.query<RowDataPacket[]>(`
    SELECT tc.teacher_user_id AS tid, COUNT(DISTINCT sub.student_user_id) AS n
      FROM lms_submissions sub
      JOIN lms_teacher_content tc ON tc.id = sub.content_id AND tc.is_active = 1 AND ${REAL_CONTENT_SQL}
     WHERE sub.student_user_id NOT IN (?)
     GROUP BY tc.teacher_user_id
  `, [DEMO_USER_IDS])

  // 4) Meetinglar soni
  const [meetingRows] = await pool.query<RowDataPacket[]>(`
    SELECT m.created_by_user_id AS tid, COUNT(*) AS n
      FROM lms_meetings m WHERE m.created_by_user_id IN (?) AND ${REAL_MEETING_SQL}
     GROUP BY m.created_by_user_id
  `, [teacherIds])

  // 5) Ism va oxirgi faollik — hemis_users ikki yo'l bilan (teacher_user_id
  //    yoki hemis_id = o'qituvchi ID), ikkalasi ham indeks bo'yicha
  const [huRows] = await pool.query<RowDataPacket[]>(`
    SELECT teacher_user_id, hemis_id, full_name,
           JSON_UNQUOTE(JSON_EXTRACT(profile, '$.full_name')) AS profile_full_name,
           JSON_UNQUOTE(JSON_EXTRACT(profile, '$.name')) AS profile_name,
           updated_at
      FROM hemis_users
     WHERE teacher_user_id IN (?) OR (hemis_id IN (?) AND role = 'employee')
  `, [teacherIds, teacherIds.map(String)])
  const [psRows] = await pool.query<RowDataPacket[]>(`
    SELECT user_id, MAX(full_name) AS full_name, MAX(login_at) AS login_at
      FROM lms_platform_sessions
     WHERE role = 'employee' AND user_id IN (?)
     GROUP BY user_id
  `, [teacherIds])

  const countBy = (rows: RowDataPacket[]) => new Map(rows.map(r => [Number(r.tid), Number(r.n ?? 0)]))
  const completedBy = countBy(completedRows)
  const submittedBy = countBy(submittedRows)
  const meetingsBy = countBy(meetingRows)
  const psBy = new Map(psRows.map(r => [Number(r.user_id), r]))

  // SQL'dagi MAX() bilan bir xil: bir nechta mos hemis_users qatoridan eng kattasi
  const maxStr = (a: string | null, b: unknown) => {
    const v = typeof b === "string" ? b.trim() : ""
    return v && (!a || v > a) ? v : a
  }
  const huBy = new Map<number, { fullName: string | null; profileFull: string | null; profileName: string | null; updatedAt: Date | null }>()
  for (const tid of teacherIds) {
    const agg = { fullName: null as string | null, profileFull: null as string | null, profileName: null as string | null, updatedAt: null as Date | null }
    for (const r of huRows) {
      if (Number(r.teacher_user_id) !== tid && String(r.hemis_id) !== String(tid)) continue
      agg.fullName = maxStr(agg.fullName, r.full_name)
      agg.profileFull = maxStr(agg.profileFull, r.profile_full_name)
      agg.profileName = maxStr(agg.profileName, r.profile_name)
      const u = r.updated_at ? new Date(r.updated_at) : null
      if (u && (!agg.updatedAt || u > agg.updatedAt)) agg.updatedAt = u
    }
    huBy.set(tid, agg)
  }

  const data = contentRows.map(r => {
    const tid = Number(r.tid)
    const hu = huBy.get(tid)
    const ps = psBy.get(tid)
    const psName = typeof ps?.full_name === "string" ? ps.full_name.trim() : ""
    return {
      hemisId: String(tid),
      fullName: hu?.fullName || hu?.profileFull || hu?.profileName || psName || `O'qituvchi #${tid}`,
      lastSeen: hu?.updatedAt ?? ps?.login_at ?? null,
      mavzular: Number(r.mavzular ?? 0),
      mavzuMaruza: Number(r.mavzu_maruza ?? 0),
      mavzuAmaliyot: Number(r.mavzu_amaliyot ?? 0),
      mavzuMustaqil: Number(r.mavzu_mustaqil ?? 0),
      mavzuTurisiz: Math.max(0, Number(r.mavzular ?? 0) - Number(r.mavzu_maruza ?? 0) - Number(r.mavzu_amaliyot ?? 0) - Number(r.mavzu_mustaqil ?? 0)),
      videolar: Number(r.videolar ?? 0),
      audiolar: Number(r.audiolar ?? 0),
      taqdimotlar: Number(r.taqdimotlar ?? 0),
      qollanmalar: Number(r.qollanmalar ?? 0),
      youtube: Number(r.youtube ?? 0),
      testlar: Number(r.testlar ?? 0),
      topshiriqlar: Number(r.topshiriqlar ?? 0),
      guruhlar: Number(r.guruhlar ?? 0),
      studentsCompleted: completedBy.get(tid) ?? 0,
      studentsSubmitted: submittedBy.get(tid) ?? 0,
      meetingCount: meetingsBy.get(tid) ?? 0,
    }
  })
  const seenMs = (v: unknown) => (v ? new Date(v as string).getTime() || 0 : 0)
  data.sort((a, b) => b.mavzular - a.mavzular || seenMs(b.lastSeen) - seenMs(a.lastSeen))

  res.json({ success: true, data: data.slice(0, 200) })
})

/* ── GET /api/admin/teacher-stats/:teacherId/topics — o'qituvchining
   mavzu/kontent ro'yxati (talabalar emas — faqat nom va biriktirilgan
   material turlari) ──────────────────────────────────────────────── */
router.get("/teacher-stats/:teacherId/topics", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const teacherId = Number(req.params.teacherId)
  if (!Number.isFinite(teacherId) || teacherId <= 0) {
    res.status(400).json({ success: false, message: "Noto'g'ri o'qituvchi ID" }); return
  }

  // Belgilar hisobotdagi sonlar bilan bir xil qoidada (MATERIAL_SQL): bo'sh qism "bor" deb chiqmaydi
  const [rows] = await pool.query<RowDataPacket[]>(`
    SELECT
      x.topic_key,
      COALESCE(MAX(CASE WHEN x.kind='topic' THEN x.title END), MIN(x.title)) AS title,
      COALESCE(MAX(CASE WHEN x.kind='topic' THEN x.training_type END), MAX(x.training_type)) AS training_type,
      MAX(x.subject_name) AS subject_name,
      MAX(x.group_id) AS group_id,
      MAX(g.name) AS group_name,
      MAX(x.created_at) AS created_at,
      SUM(x.material='video')     AS has_video,
      SUM(x.material='audio')     AS has_audio,
      SUM(x.material='taqdimot')  AS has_theory,
      SUM(x.material='qollanma')  AS has_qollanma,
      SUM(x.material='youtube')   AS has_youtube,
      SUM(x.material='test')      AS has_test,
      SUM(x.material='topshiriq') AS has_assignment
    FROM (
      SELECT tc.topic_key, tc.kind, tc.title, tc.training_type, tc.subject_name, tc.group_id, tc.created_at,
             ${MATERIAL_SQL} AS material
        FROM lms_teacher_content tc
       WHERE tc.teacher_user_id = ? AND tc.is_active = 1 AND tc.topic_key IS NOT NULL AND ${REAL_CONTENT_SQL}
    ) x
    LEFT JOIN lms_groups g ON g.id = x.group_id
    GROUP BY x.topic_key
    HAVING has_video > 0 OR has_audio > 0 OR has_theory > 0 OR has_qollanma > 0
        OR has_youtube > 0 OR has_test > 0 OR has_assignment > 0
    ORDER BY created_at DESC
    LIMIT 500
  `, [teacherId])

  res.json({
    success: true,
    data: rows.map(r => ({
      topicKey: String(r.topic_key),
      title: String(r.title ?? r.topic_key),
      trainingType: r.training_type ? String(r.training_type) : null,
      subjectName: r.subject_name ? String(r.subject_name) : null,
      groupId: r.group_id != null ? Number(r.group_id) : null,
      groupName: r.group_name ? String(r.group_name) : null,
      hasVideo: Number(r.has_video) > 0,
      hasAudio: Number(r.has_audio) > 0,
      hasTheory: Number(r.has_theory) > 0,
      hasQollanma: Number(r.has_qollanma) > 0,
      hasYoutube: Number(r.has_youtube) > 0,
      hasTest: Number(r.has_test) > 0,
      hasAssignment: Number(r.has_assignment) > 0,
    })),
  })
})

/* ── GET /api/admin/teacher-stats/:teacherId/topics/:topicKey — bitta
   mavzuning haqiqiy materiallari (fayl/havola/test/topshiriq) ────────── */
router.get("/teacher-stats/:teacherId/topics/:topicKey", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const teacherId = Number(req.params.teacherId)
  const topicKey = req.params.topicKey
  if (!Number.isFinite(teacherId) || teacherId <= 0 || !topicKey) {
    res.status(400).json({ success: false, message: "Noto'g'ri parametrlar" }); return
  }

  const items = await listTeacherContent({ teacherUserId: teacherId, topicKey, isActive: true })

  res.json({
    success: true,
    data: items
      .filter(i => !(i.type === "mavzu" && i.kind === "topic"))
      .map(i => ({
        id: i.id,
        kind: i.kind,
        type: i.type,
        title: i.title,
        fileName: i.file?.originalName ?? null,
        fileUrl: i.file ? `/api/admin/content/${i.id}/file` : null,
        meetingLink: i.meetingLink ?? null,
        maxScore: i.maxScore,
        deadline: i.deadline,
        // Savolsiz test talabaga ko'rsatilmaydi — admin buni ko'ra olsin
        questionCount: i.questionCount,
      })),
  })
})

/* ── GET /api/admin/content/:id/file — admin uchun istalgan o'qituvchi
   kontenti faylini ko'rish/yuklab olish (nazorat maqsadida) ─────────── */
router.get("/content/:id/file", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  const content = Number.isFinite(id) ? await getTeacherContent(id) : null
  if (!content || !content.file) {
    res.status(404).json({ success: false, message: "Fayl topilmadi" }); return
  }
  // Semgrep: yo'l foydalanuvchidan emas — yuklashda server yaratib bazaga yozgan nisbiy yo'l, storedFilePath() root ichida ekanini tekshiradi.
  const absolutePath = storedFilePath(privateStorageRoot(), content.file.relativePath)
  if (!absolutePath || !fs.existsSync(absolutePath)) { // nosemgrep
    res.status(404).json({ success: false, message: "Fayl topilmadi" }); return
  }

  /* Video elementlar (ayniqsa iOS Safari/mobil brauzerlar) HTTP Range
     so'rovi orqali faylni probe qiladi va 206 Partial Content kutadi —
     shu bo'lmasa mobilda video umuman ochilmaydi. */
  const stat = fs.statSync(absolutePath) // nosemgrep
  const fileSize = stat.size
  const mimeType = content.file.mimeType || "application/octet-stream"
  const range = req.headers.range

  res.setHeader("Accept-Ranges", "bytes")
  res.setHeader("Content-Type", mimeType)
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(content.file.originalName)}"`)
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
  const start = match[1] ? parseInt(match[1], 10) : 0
  const end = match[2] ? parseInt(match[2], 10) : fileSize - 1
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || end >= fileSize) {
    res.status(416).setHeader("Content-Range", `bytes */${fileSize}`).end()
    return
  }

  res.status(206)
  res.setHeader("Content-Range", `bytes ${start}-${end}/${fileSize}`)
  res.setHeader("Content-Length", end - start + 1)
  fs.createReadStream(absolutePath, { start, end }).pipe(res) // nosemgrep
})

/* ── GET /api/admin/content/:id/questions — test savollarini (to'g'ri
   javob bilan) ko'rish, nazorat maqsadida ────────────────────────── */
router.get("/content/:id/questions", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  const content = Number.isFinite(id) ? await getTeacherContent(id) : null
  if (!content || content.type !== "exam") {
    res.status(404).json({ success: false, message: "Test topilmadi" }); return
  }
  const questions = await listQuestions(content.id)
  res.json({ success: true, data: questions })
})

/* ── POST /api/admin/send-report-telegram — tayyor PDF hisobotni
   Telegram botiga (fayl sifatida) yuborish ─────────────────────────── */
router.post("/send-report-telegram", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const filename = typeof body.filename === "string" && body.filename.trim() ? body.filename.trim() : "hisobot.pdf"
  const caption  = typeof body.caption === "string" ? body.caption.trim() : ""
  const pdfBase64 = typeof body.pdfBase64 === "string" ? body.pdfBase64 : ""

  if (!pdfBase64) {
    res.status(400).json({ success: false, message: "pdfBase64 majburiy" }); return
  }

  const { botToken, chatId } = await getTelegramConfig()
  if (!botToken || !chatId) {
    res.status(503).json({ success: false, message: "Telegram bot sozlanmagan (Admin → Sozlamalar → Telegram bot)" }); return
  }

  try {
    const buffer = Buffer.from(pdfBase64, "base64")
    const form = new FormData()
    form.set("chat_id", chatId)
    if (caption) form.set("caption", caption.slice(0, 1024))
    form.set("document", new Blob([buffer], { type: "application/pdf" }), filename)

    const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
      method: "POST",
      body: form,
    })
    const json = await resp.json() as { ok: boolean; description?: string }
    if (!json.ok) {
      res.status(502).json({ success: false, message: `Telegram xatosi: ${json.description ?? "noma'lum"}` }); return
    }
    res.json({ success: true, message: "Hisobot Telegramga yuborildi" })
  } catch (e) {
    res.status(502).json({ success: false, message: `Telegramga ulanib bo'lmadi: ${e instanceof Error ? e.message : "noma'lum"}` })
  }
})

/* ── GET /api/admin/teacher-stats/:teacherId/students ──────────────── */
router.get("/teacher-stats/:teacherId/students", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const teacherId = Number(req.params.teacherId)
  if (!Number.isFinite(teacherId) || teacherId <= 0) {
    res.status(400).json({ success: false, message: "Noto'g'ri o'qituvchi ID" }); return
  }

  // Content totals for this teacher
  const [tcRows] = await pool.query<RowDataPacket[]>(`
    SELECT
      COUNT(DISTINCT CASE WHEN NOT (type='mavzu' AND kind='topic') THEN topic_key ELSE NULL END) AS total_content,
      COUNT(DISTINCT CASE WHEN kind='video_lesson' THEN topic_key ELSE NULL END)      AS total_videos,
      COUNT(DISTINCT CASE WHEN type='exam'         THEN topic_key ELSE NULL END)      AS total_exams,
      COUNT(DISTINCT CASE WHEN type='assignment'   THEN topic_key ELSE NULL END)      AS total_assignments
    FROM lms_teacher_content
    WHERE teacher_user_id = ? AND is_active = 1
  `, [teacherId])

  const tc = tcRows[0] ?? {}

  // Per-student stats
  const [rows] = await pool.query<RowDataPacket[]>(`
    SELECT
      sl.student_user_id,
      MAX(sl.student_full_name) AS student_name,
      COUNT(DISTINCT cp.content_id) AS done_topics,
      COUNT(DISTINCT sub.content_id) AS done_submissions,
      ROUND(AVG(sub.grade), 1) AS avg_grade,
      ROUND(COALESCE(SUM(cp.max_position_seconds), 0) / 60.0, 1) AS watch_minutes
    FROM (
      SELECT s.student_user_id, s.student_full_name
      FROM lms_submissions s
      JOIN lms_teacher_content t2 ON t2.id = s.content_id AND t2.teacher_user_id = ? AND t2.is_active = 1
      UNION ALL
      SELECT p.student_user_id, NULL
      FROM lms_content_progress p
      JOIN lms_teacher_content t3 ON t3.id = p.content_id AND t3.teacher_user_id = ? AND t3.is_active = 1
      UNION ALL
      -- Faqat meeting orqali qatnashgan (video/test progressi bo'lmagan) talabalar ham
      -- ro'yxatga kirsin — aks holda "meetinglar ko'p, talabalar 0" ko'rinishi chiqadi.
      SELECT ma.user_id, ma.full_name
      FROM lms_meeting_attendance ma
      JOIN lms_meetings m ON m.id = ma.meeting_id AND m.created_by_user_id = ?
      WHERE ma.group_id IS NOT NULL
    ) sl
    LEFT JOIN lms_content_progress cp
      ON cp.student_user_id = sl.student_user_id
      AND cp.completed = 1
      AND cp.content_id IN (SELECT id FROM lms_teacher_content WHERE teacher_user_id = ? AND is_active = 1)
    LEFT JOIN lms_submissions sub
      ON sub.student_user_id = sl.student_user_id
      AND sub.content_id IN (SELECT id FROM lms_teacher_content WHERE teacher_user_id = ? AND is_active = 1)
    GROUP BY sl.student_user_id
    ORDER BY done_topics DESC, done_submissions DESC
    LIMIT 500
  `, [teacherId, teacherId, teacherId, teacherId, teacherId])

  res.json({
    success: true,
    totals: {
      totalContent: Number(tc.total_content ?? 0),
      totalTopics: Number(tc.total_content ?? 0),
      totalExams: Number(tc.total_exams ?? 0),
      totalVideos: Number(tc.total_videos ?? 0),
      totalAssignments: Number(tc.total_assignments ?? 0),
    },
    data: rows.map(r => ({
      studentId: r.student_user_id,
      studentName: r.student_name ?? `Talaba #${r.student_user_id}`,
      doneTopics: Number(r.done_topics ?? 0),
      doneSubmissions: Number(r.done_submissions ?? 0),
      avgGrade: r.avg_grade !== null && r.avg_grade !== undefined ? Number(r.avg_grade) : null,
      watchMinutes: Number(r.watch_minutes ?? 0),
    })),
  })
})

/* ── GET /api/admin/settings ────────────────────────────────────────── */
router.get("/settings", adminOnly, async (_req: AuthRequest, res: Response): Promise<void> => {
  const [rows] = await pool.query<RowDataPacket[]>("SELECT key_name, value FROM lms_settings")
  const settings: Record<string, string> = {}
  for (const r of rows as RowDataPacket[]) settings[String(r.key_name)] = String(r.value)
  // Bot token sir — brauzerga faqat yashirilgan ko'rinishi va qayerdan olingani boradi
  delete settings[TELEGRAM_TOKEN_KEY]
  const tg = await getTelegramConfig()
  settings[TELEGRAM_CHAT_KEY] = tg.chatId
  settings.telegram_chat_source = tg.chatSource
  settings.telegram_bot_token_hint = maskTelegramToken(tg.botToken)
  settings.telegram_bot_token_source = tg.tokenSource
  res.json({ success: true, data: settings })
})

/* ── PUT /api/admin/settings ────────────────────────────────────────── */
router.put("/settings", requirePermission("settings", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const updates = req.body as Record<string, unknown>
  const allowed = new Set([
    "face_block_threshold", "face_practice_required", "face_terminate", "tab_leave_limit", "test_max_attempts", "meeting_attendance_minutes", "attendance_mode",
    "certificate_auto", "certificate_topic_goal", "certificate_parts",
    "platform_attendance_minutes", "platform_meeting_percent",
    ...WINTER_KEYS,
    ALPHABET_KEY,
    TELEGRAM_CHAT_KEY,
  ])
  const applied: Record<string, string> = {}

  // Telegram: bo'sh token — eskisi qoladi; noto'g'ri qiymat bo'lsa hech narsa saqlanmaydi
  const tgToken = String(updates[TELEGRAM_TOKEN_KEY] ?? "").trim()
  const tgChat = String(updates[TELEGRAM_CHAT_KEY] ?? "").trim()
  if (tgToken && !isValidTelegramToken(tgToken)) {
    res.status(400).json({ success: false, message: "Bot token noto'g'ri. @BotFather bergan ko'rinishda kiriting: 123456789:AA..." })
    return
  }
  if (tgChat && !isValidTelegramChatId(tgChat)) {
    res.status(400).json({ success: false, message: "Chat ID noto'g'ri. Raqam (guruh uchun -100...) yoki @kanal_nomi bo'lishi kerak" })
    return
  }
  if (tgToken) {
    await saveTelegramToken(tgToken)
    applied[TELEGRAM_TOKEN_KEY] = maskTelegramToken(tgToken)
  }

  for (const [key, val] of Object.entries(updates)) {
    if (!allowed.has(key)) continue
    let value = String(val ?? "").trim()
    if (key === "certificate_auto" || key === "face_practice_required" || key === "face_terminate" || key === ALPHABET_KEY) value = value === "0" || value === "false" ? "0" : "1"
    if (key === "platform_attendance_minutes" || key === "platform_meeting_percent") {
      const n = Number(value)
      const max = key === "platform_meeting_percent" ? 100 : 600
      if (!Number.isInteger(n) || n < 1 || n > max) {
        res.status(400).json({ success: false, message: key === "platform_meeting_percent"
          ? "Meeting foizi 1 dan 100 gacha bo'lishi kerak"
          : "Platformadagi vaqt 1 dan 600 daqiqagacha bo'lishi kerak" })
        return
      }
    }
    if (isWinterKey(key)) {
      const normalized = normalizeWinterValue(key, value)
      if (normalized === null) {
        res.status(400).json({ success: false, message: "Qor tezligi 1 dan 10 gacha bo'lishi kerak" })
        return
      }
      value = normalized
    }
    if (key === "tab_leave_limit") {
      const n = Number(value)
      if (!Number.isInteger(n) || n < 1 || n > 20) {
        res.status(400).json({ success: false, message: "Oynadan chiqish chegarasi 1 dan 20 gacha bo'lishi kerak" })
        return
      }
    }
    if (key === "certificate_topic_goal") {
      const goal = Number(value)
      if (!Number.isInteger(goal) || goal < 1 || goal > 200) {
        res.status(400).json({ success: false, message: "Mavzular soni 1 dan 200 gacha bo'lishi kerak" })
        return
      }
    }
    if (key === "certificate_parts") {
      value = parseParts(value).join(",")
      if (!value) {
        res.status(400).json({ success: false, message: "Kamida bitta qism tanlang" })
        return
      }
    }
    if (!value) continue
    await pool.query(
      "INSERT INTO lms_settings (key_name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
      [key, value]
    )
    applied[key] = value
  }
  if (Object.keys(applied).some(isSiteEffectKey)) resetSiteEffectsCache()
  void logAudit(req, "settings.update", "settings", null, applied)
  // Talab yumshatilgan bo'lsa — shartga yetgan o'qituvchilar darhol oladi
  if (Object.keys(applied).some((k) => k.startsWith("certificate_"))) {
    sweepCertificates().catch((err) => console.warn("[certificate] tekshiruv xatosi:", (err as Error)?.message ?? err))
  }

  res.json({ success: true, message: "Sozlamalar saqlandi" })
})

/* ── POST /api/admin/settings/telegram-test — sinov xabari yuborish.
   Formadagi (hali saqlanmagan) qiymatlar bo'lsa shular, bo'lmasa saqlangani bilan ── */
router.post("/settings/telegram-test", requirePermission("settings", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const typedToken = String(body.botToken ?? "").trim()
  const typedChat = String(body.chatId ?? "").trim()
  if (typedToken && !isValidTelegramToken(typedToken)) {
    res.status(400).json({ success: false, message: "Bot token noto'g'ri. @BotFather bergan ko'rinishda kiriting: 123456789:AA..." }); return
  }
  if (typedChat && !isValidTelegramChatId(typedChat)) {
    res.status(400).json({ success: false, message: "Chat ID noto'g'ri. Raqam (guruh uchun -100...) yoki @kanal_nomi bo'lishi kerak" }); return
  }
  const saved = await getTelegramConfig()
  const botToken = typedToken || saved.botToken
  const chatId = typedChat || saved.chatId
  if (!botToken || !chatId) {
    res.status(400).json({ success: false, message: "Bot token va Chat ID kiritilmagan" }); return
  }
  const result = await sendTelegramTestMessage(botToken, chatId)
  res.status(result.ok ? 200 : 502).json({ success: result.ok, message: result.message })
})

/* ── POST /api/admin/settings/telegram-chats — bot qo'shilgan guruh/kanallar ro'yxati
   (Chat ID'ni qo'lda qidirmaslik uchun) ── */
router.post("/settings/telegram-chats", requirePermission("settings", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  const typedToken = String(body.botToken ?? "").trim()
  if (typedToken && !isValidTelegramToken(typedToken)) {
    res.status(400).json({ success: false, message: "Bot token noto'g'ri. @BotFather bergan ko'rinishda kiriting: 123456789:AA..." }); return
  }
  const botToken = typedToken || (await getTelegramConfig()).botToken
  if (!botToken) {
    res.status(400).json({ success: false, message: "Avval bot tokenni kiriting" }); return
  }
  const result = await findTelegramChats(botToken)
  if (!result.ok) {
    res.status(502).json({ success: false, message: result.message }); return
  }
  res.json({ success: true, data: { botUsername: result.botUsername ?? null, chats: result.chats } })
})

/* ── Tashakkurnomalar ───────────────────────────────────────────────── */
function adminDisplayName(req: AuthRequest) {
  return certificateDisplayName(String(req.user?.fullName || req.user?.username || "")) || "Admin"
}

/* GET /api/admin/certificates?q= — o'qituvchilar: to'liq mavzular soni va tashakkurnoma holati */
router.get("/certificates", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const q = typeof req.query.q === "string" ? req.query.q.slice(0, 100) : ""
  const [items, config] = await Promise.all([listCertificatesForAdmin(q), getCertificateConfig()])
  res.json({ success: true, data: { items, config } })
})

/* POST /api/admin/certificates/template — yangi shablon rasmi (PNG/JPEG/WEBP, xom tana) */
router.post(
  "/certificates/template",
  express.raw({ type: ["image/*", "application/octet-stream"], limit: "15mb" }),
  requirePermission("settings", "edit"),
  async (req: AuthRequest, res: Response): Promise<void> => {
    const body = req.body
    if (!Buffer.isBuffer(body) || body.length === 0) {
      res.status(400).json({ success: false, message: "Fayl bo'sh yoki noto'g'ri format" })
      return
    }
    if (!(await saveCustomTemplate(body))) {
      res.status(400).json({ success: false, message: "Faqat PNG, JPEG yoki WEBP rasm qabul qilinadi" })
      return
    }
    void logAudit(req, "certificate.template", "certificate", null, { size: body.length })
    res.json({ success: true, message: "Shablon yangilandi" })
  }
)

/* DELETE /api/admin/certificates/template — standart shablonga qaytarish */
router.delete("/certificates/template", requirePermission("settings", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  await resetCustomTemplate()
  void logAudit(req, "certificate.template.reset", "certificate", null, {})
  res.json({ success: true, message: "Standart shablon tiklandi" })
})

/* POST /api/admin/certificates/:teacherUserId — qo'lda berish (bekor qilinganini qayta tiklash ham) */
router.post("/certificates/:teacherUserId", requirePermission("settings", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const teacherUserId = Number(req.params.teacherUserId)
  if (!Number.isInteger(teacherUserId) || teacherUserId <= 0) {
    res.status(400).json({ success: false, message: "Noto'g'ri o'qituvchi ID" })
    return
  }
  const result = await issueCertificateManually(teacherUserId, adminDisplayName(req))
  if (result === "already") {
    res.status(409).json({ success: false, message: "Bu o'qituvchiga tashakkurnoma allaqachon berilgan" })
    return
  }
  if (result === "no-name") {
    res.status(400).json({ success: false, message: "O'qituvchining ismi topilmadi" })
    return
  }
  void logAudit(req, "certificate.issue", "certificate", String(teacherUserId), {})
  res.json({ success: true, message: "Tashakkurnoma berildi" })
})

/* DELETE /api/admin/certificates/:teacherUserId — bekor qilish (avtomatik qayta berilmaydi) */
router.delete("/certificates/:teacherUserId", requirePermission("settings", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const teacherUserId = Number(req.params.teacherUserId)
  if (!Number.isInteger(teacherUserId) || teacherUserId <= 0 || !(await revokeCertificate(teacherUserId))) {
    res.status(404).json({ success: false, message: "Faol tashakkurnoma topilmadi" })
    return
  }
  void logAudit(req, "certificate.revoke", "certificate", String(teacherUserId), {})
  res.json({ success: true, message: "Tashakkurnoma bekor qilindi" })
})

/* ── GET /api/admin/face-requests ──────────────────────────────────── */
router.get("/face-requests", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const status = typeof req.query.status === "string" ? req.query.status : "pending"
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, username, reason, status, admin_note, created_at, reviewed_at
     FROM face_requests
     WHERE status = ?
     ORDER BY created_at DESC
     LIMIT 100`,
    [status]
  )
  res.json({ success: true, data: rows })
})

/* ── PATCH /api/admin/face-requests/:id ────────────────────────────── */
router.patch("/face-requests/:id", requirePermission("faceid", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const { id } = req.params
  const { action, note } = req.body as { action: "approve" | "reject"; note?: string }
  if (!["approve", "reject"].includes(action)) {
    res.status(400).json({ success: false, message: "action approve yoki reject bo'lishi kerak" }); return
  }

  const newStatus = action === "approve" ? "approved" : "rejected"
  await pool.query(
    `UPDATE face_requests SET status=?, admin_note=?, reviewed_at=? WHERE id=?`,
    [newStatus, note ?? "", Math.floor(Date.now() / 1000), id]
  )

  // If approved, delete existing face registration so user can re-register
  if (action === "approve") {
    const [reqRows] = await pool.query<RowDataPacket[]>(
      "SELECT username FROM face_requests WHERE id=?", [id]
    )
    const username = reqRows[0]?.username
    if (username) {
      await pool.query("DELETE FROM face_registrations WHERE username=?", [username])
    }
  }
  void logAudit(req, `faceRequest.${action}`, "faceid", id, { note: note ?? null })

  res.json({ success: true, message: action === "approve" ? "Tasdiqlandi" : "Rad etildi" })
})

/* ── GET /api/admin/attendance-edit-requests — o'qituvchilarning saqlangan
   davomatni o'zgartirish so'rovlari ─────────────────────────────────── */
router.get("/attendance-edit-requests", requirePermission("attendance", "view"), async (req: AuthRequest, res: Response): Promise<void> => {
  const raw = typeof req.query.status === "string" ? req.query.status : "pending"
  const status: AttendanceEditStatus = (["pending", "approved", "rejected", "used"] as const).find((s) => s === raw) ?? "pending"
  const [data, pendingCount] = await Promise.all([
    listAttendanceEditRequests(status),
    countPendingAttendanceEditRequests(),
  ])
  res.json({ success: true, data, pendingCount })
})

/* ── PATCH /api/admin/attendance-edit-requests/:id — tasdiqlash / rad etish ── */
router.patch("/attendance-edit-requests/:id", requirePermission("attendance", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  const body = (req.body ?? {}) as { action?: string; note?: string }
  const action = body.action === "approve" || body.action === "reject" ? body.action : null
  if (!Number.isFinite(id) || !action) {
    res.status(400).json({ success: false, message: "action approve yoki reject bo'lishi kerak" })
    return
  }
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 1000) : null
  const reviewer = textVal(req.user?.fullName, req.user?.username) || "Admin"

  const updated = await reviewAttendanceEditRequest(id, action, note, reviewer)
  if (!updated) {
    res.status(409).json({ success: false, message: "So'rov topilmadi yoki allaqachon ko'rib chiqilgan" })
    return
  }

  const approved = action === "approve"
  const params = {
    group: updated.groupName ?? `#${updated.groupId}`,
    subject: updated.subjectName,
    date: updated.trainingType ? `${updated.lessonDate} (${updated.trainingType})` : updated.lessonDate,
  }
  const link = `/oqituvchi-kabineti/davomat-jurnali?group=${updated.groupId}&subject=${encodeURIComponent(updated.subjectName)}&date=${updated.lessonDate}` +
    (updated.trainingType ? `&training=${encodeURIComponent(updated.trainingType)}` : "")
  notifySafe({
    role: "employee",
    userId: updated.teacherUserId,
    type: "system",
    title: approved ? "Davomatni o'zgartirishga ruxsat berildi" : "Davomatni o'zgartirish so'rovi rad etildi",
    body: `${params.group} · ${params.subject} · ${params.date}${note ? ` — ${note}` : ""}`,
    link,
    i18nKey: approved ? "attendanceEditApproved" : "attendanceEditRejected",
    i18nParams: params,
  })
  void logAudit(req, `attendanceEdit.${action}`, "attendance", String(id), {
    groupId: updated.groupId, subjectName: updated.subjectName, date: updated.lessonDate, trainingType: updated.trainingType, note,
  })

  res.json({ success: true, message: approved ? "Tasdiqlandi" : "Rad etildi", data: updated })
})

/** O'qituvchi ID'lari (teacher_user_id) → F.I.Sh.: avval HEMIS xodimlar
 *  katalogidan, bo'lmasa login keshidan (hemis_users) */
async function teacherNamesByIds(rawIds: number[]): Promise<Map<number, string>> {
  const ids = [...new Set(rawIds.filter(n => Number.isFinite(n) && n > 0))]
  const names = new Map<number, string>()
  if (!ids.length) return names
  const [dirRows] = await pool.query<RowDataPacket[]>(
    "SELECT hemis_id, full_name FROM hemis_employees_directory WHERE hemis_id IN (?)", [ids]
  )
  for (const d of dirRows) names.set(Number(d.hemis_id), String(d.full_name))
  const missing = ids.filter(id => !names.has(id))
  if (missing.length) {
    const [huRows] = await pool.query<RowDataPacket[]>(
      "SELECT teacher_user_id, full_name FROM hemis_users WHERE teacher_user_id IN (?) AND full_name IS NOT NULL", [missing]
    )
    for (const h of huRows) if (!names.has(Number(h.teacher_user_id))) names.set(Number(h.teacher_user_id), String(h.full_name))
  }
  return names
}

/* ── GET /api/admin/attendance ──────────────────────────────────────── */
router.get("/attendance", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const groupId = req.query.groupId ? Number(req.query.groupId) : null
  const subject = typeof req.query.subject === "string" ? req.query.subject.trim() : ""
  const date    = typeof req.query.date === "string" ? req.query.date.trim() : ""

  const where: string[] = ["(g.name IS NULL OR g.name NOT LIKE 'DEMO-%')"]
  const params: unknown[] = []
  if (groupId) { where.push("a.group_id = ?"); params.push(groupId) }
  if (subject)  { where.push("LOWER(a.subject_name) = LOWER(?)"); params.push(subject) }
  if (date)     { where.push("a.lesson_date = ?"); params.push(date) }

  const whereClause = `WHERE ${where.join(" AND ")}`

  // Har bir qator — bitta davomat varag'i (guruh+fan+sana+tur), shuning
  // uchun bu kichik agregat; ilgari 500 ta bilan cheklangani sababli
  // filtrlar (guruh/o'qituvchi/sana) eski varaqlarni ko'rmay qolardi.
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT a.group_id, g.name AS group_name, a.subject_name, a.lesson_date, a.training_type,
            MAX(a.marked_by_user_id) AS teacher_id,
            COUNT(*) AS total,
            SUM(CASE WHEN a.status='present' THEN 1 ELSE 0 END) AS present,
            SUM(CASE WHEN a.status='absent'  THEN 1 ELSE 0 END) AS absent,
            SUM(CASE WHEN a.status='excused' THEN 1 ELSE 0 END) AS excused,
            SUM(CASE WHEN a.status='late'    THEN 1 ELSE 0 END) AS late
     FROM lms_attendance a
     LEFT JOIN lms_groups g ON g.id = a.group_id
     ${whereClause}
     GROUP BY a.group_id, a.subject_name, a.lesson_date, a.training_type
     ORDER BY a.lesson_date DESC, a.training_type
     LIMIT 5000`,
    params
  )

  // Davomatni belgilagan o'qituvchi ismi
  const teacherNames = await teacherNamesByIds(rows.map(r => Number(r.teacher_id)))

  res.json({ success: true, data: rows.map(r => ({
    groupId: Number(r.group_id),
    groupName: r.group_name ? String(r.group_name) : `Guruh ${r.group_id}`,
    subjectName: String(r.subject_name),
    teacherId: r.teacher_id != null ? Number(r.teacher_id) : null,
    teacherName: teacherNames.get(Number(r.teacher_id)) ?? null,
    lessonDate: r.lesson_date instanceof Date ? r.lesson_date.toISOString().slice(0, 10) : String(r.lesson_date),
    trainingType: r.training_type ? String(r.training_type) : null,
    total: Number(r.total),
    present: Number(r.present),
    absent: Number(r.absent),
    excused: Number(r.excused),
    late: Number(r.late),
    presentPct: Number(r.total) > 0 ? Math.round((Number(r.present) / Number(r.total)) * 100) : 0,
  })) })
})

/* ── GET /api/admin/attendance/detail ───────────────────────────────── */
router.get("/attendance/detail", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const groupId = req.query.groupId ? Number(req.query.groupId) : null
  const subject = typeof req.query.subject === "string" ? req.query.subject.trim() : ""
  const date    = typeof req.query.date === "string" ? req.query.date.trim() : ""
  // Bir kunda ma'ruza va amaliy — alohida varaqlar; tur berilmasa — turi yo'q varaq
  const trainingType = normalizeTrainingType(req.query.trainingType)

  if (!groupId || !subject || !date) {
    res.status(400).json({ success: false, message: "groupId, subject, date majburiy" }); return
  }

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT a.student_user_id, a.student_full_name, a.status, a.comment
     FROM lms_attendance a
     WHERE a.group_id = ? AND LOWER(a.subject_name) = LOWER(?) AND a.lesson_date = ? AND a.training_type = ?
     ORDER BY a.student_full_name`,
    [groupId, subject, date, trainingType]
  )

  res.json({ success: true, data: rows.map(r => ({
    studentId: Number(r.student_user_id),
    studentName: String(r.student_full_name),
    status: String(r.status),
    comment: r.comment ?? null,
  })) })
})

/* ── GET /api/admin/attendance/students — guruh+fan bo'yicha talabalar
   ro'yxati, har birining umumiy davomat foizi bilan ──────────────────── */
router.get("/attendance/students", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const groupId = req.query.groupId ? Number(req.query.groupId) : null
  const subject = typeof req.query.subject === "string" ? req.query.subject.trim() : ""

  if (!groupId || !subject) {
    res.status(400).json({ success: false, message: "groupId, subject majburiy" }); return
  }

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT a.student_user_id, MAX(a.student_full_name) AS student_full_name,
            COUNT(*) AS total,
            SUM(CASE WHEN a.status='present' THEN 1 ELSE 0 END) AS present,
            SUM(CASE WHEN a.status='absent'  THEN 1 ELSE 0 END) AS absent,
            SUM(CASE WHEN a.status='excused' THEN 1 ELSE 0 END) AS excused,
            SUM(CASE WHEN a.status='late'    THEN 1 ELSE 0 END) AS late
     FROM lms_attendance a
     WHERE a.group_id = ? AND LOWER(a.subject_name) = LOWER(?)
     GROUP BY a.student_user_id
     ORDER BY student_full_name`,
    [groupId, subject]
  )

  res.json({ success: true, data: rows.map(r => ({
    studentId: Number(r.student_user_id),
    studentName: String(r.student_full_name),
    total: Number(r.total),
    present: Number(r.present),
    absent: Number(r.absent),
    excused: Number(r.excused),
    late: Number(r.late),
    presentPct: Number(r.total) > 0 ? Math.round((Number(r.present) / Number(r.total)) * 100) : 0,
  })) })
})

/* ── GET /api/admin/attendance/student-detail — bitta talabaning
   guruh+fan bo'yicha sana-sana davomat tarixi ─────────────────────────── */
router.get("/attendance/student-detail", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const groupId   = req.query.groupId ? Number(req.query.groupId) : null
  const subject   = typeof req.query.subject === "string" ? req.query.subject.trim() : ""
  const studentId = req.query.studentId ? Number(req.query.studentId) : null

  if (!groupId || !subject || !studentId) {
    res.status(400).json({ success: false, message: "groupId, subject, studentId majburiy" }); return
  }

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT a.lesson_date, a.training_type, a.status, a.comment
     FROM lms_attendance a
     WHERE a.group_id = ? AND LOWER(a.subject_name) = LOWER(?) AND a.student_user_id = ?
     ORDER BY a.lesson_date DESC, a.training_type`,
    [groupId, subject, studentId]
  )

  res.json({ success: true, data: rows.map(r => ({
    lessonDate: r.lesson_date instanceof Date ? r.lesson_date.toISOString().slice(0, 10) : String(r.lesson_date),
    trainingType: r.training_type ? String(r.training_type) : null,
    status: String(r.status),
    comment: r.comment ?? null,
  })) })
})

/* ── GET /api/admin/attendance/matrix — guruh+fan bo'yicha "talaba ×
   varaq" jadvali (admin Davomatlar sahifasidagi talabalar ro'yxati).
   Varaq = sana + mashg'ulot turi; har talabaning har varaqdagi holati
   bitta so'rovda — avval har sana uchun alohida /detail so'ralardi. ─── */
router.get("/attendance/matrix", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const groupId = req.query.groupId ? Number(req.query.groupId) : null
  const subject = typeof req.query.subject === "string" ? req.query.subject.trim() : ""

  if (!groupId || !subject) {
    res.status(400).json({ success: false, message: "groupId, subject majburiy" }); return
  }

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT a.student_user_id, a.student_full_name, a.lesson_date, a.training_type, a.status, a.comment
     FROM lms_attendance a
     WHERE a.group_id = ? AND LOWER(a.subject_name) = LOWER(?)
     ORDER BY a.lesson_date, a.training_type`,
    [groupId, subject]
  )

  // /attendance va /detail bilan bir xil ko'rinish — varaq kalitlari mos tushishi uchun
  const dateText = (v: unknown) => v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)
  const sheetMap = new Map<string, { lessonDate: string; trainingType: string | null }>()
  const students = new Map<number, { studentId: number; studentName: string; marks: Record<string, string>; comments: Record<string, string> }>()
  for (const r of rows) {
    const lessonDate = dateText(r.lesson_date)
    const trainingType = r.training_type ? String(r.training_type) : null
    const key = `${lessonDate}|${trainingType ?? ""}`
    if (!sheetMap.has(key)) sheetMap.set(key, { lessonDate, trainingType })
    const id = Number(r.student_user_id)
    let s = students.get(id)
    if (!s) {
      s = { studentId: id, studentName: String(r.student_full_name), marks: {}, comments: {} }
      students.set(id, s)
    }
    s.marks[key] = String(r.status)
    if (r.comment) s.comments[key] = String(r.comment)
  }

  // Talaba raqami (HEMIS student_id_number) — ism ostida ko'rsatish uchun
  const ids = [...students.keys()]
  const numbers = new Map<number, string>()
  if (ids.length) {
    const [dirRows] = await pool.query<RowDataPacket[]>(
      "SELECT hemis_id, student_id_number FROM hemis_students_directory WHERE hemis_id IN (?)", [ids]
    )
    for (const d of dirRows) if (d.student_id_number) numbers.set(Number(d.hemis_id), String(d.student_id_number))
  }

  res.json({
    success: true,
    data: {
      sheets: [...sheetMap.entries()].map(([key, s]) => ({ key, ...s })),
      students: [...students.values()]
        .sort((a, b) => a.studentName.localeCompare(b.studentName))
        .map(s => ({ ...s, studentIdNumber: numbers.get(s.studentId) ?? null })),
    },
  })
})

/* ── GET /api/admin/teacher-journal ─────────────────────────────────── */
router.get("/teacher-journal", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const teacherId = req.query.teacherId ? Number(req.query.teacherId) : null
  const groupId   = req.query.groupId   ? Number(req.query.groupId)   : null
  const subject   = typeof req.query.subject === "string" ? req.query.subject.trim() : ""

  if (!teacherId || !groupId || !subject) {
    res.status(400).json({ success: false, message: "teacherId, groupId, subject majburiy" }); return
  }

  // Get unique topics for teacher+subject+group
  const [topicRows] = await pool.query<RowDataPacket[]>(
    `SELECT DISTINCT topic_key, MIN(title) AS title, SUM(max_score) AS total_max
     FROM lms_teacher_content
     WHERE teacher_user_id = ? AND group_id = ? AND LOWER(subject_name) = LOWER(?) AND is_active = 1 AND topic_key IS NOT NULL
     GROUP BY topic_key
     ORDER BY topic_key`,
    [teacherId, groupId, subject]
  )

  // Get roster from group
  const [rosterRows] = await pool.query<RowDataPacket[]>(
    `SELECT DISTINCT student_user_id, MAX(student_full_name) AS student_full_name
     FROM lms_attendance
     WHERE group_id = ? AND LOWER(subject_name) = LOWER(?)
     GROUP BY student_user_id
     ORDER BY student_full_name`,
    [groupId, subject]
  )

  // Content for this teacher+group+subject
  const [contentRows] = await pool.query<RowDataPacket[]>(
    `SELECT id, topic_key, type, max_score, completion_points
     FROM lms_teacher_content
     WHERE teacher_user_id = ? AND group_id = ? AND LOWER(subject_name) = LOWER(?) AND is_active = 1 AND topic_key IS NOT NULL`,
    [teacherId, groupId, subject]
  )
  const contentIds = contentRows.map(r => Number(r.id))
  const studentIds = rosterRows.map(r => Number(r.student_user_id))

  let progressMap = new Map<string, boolean>()
  let subMap = new Map<string, number | null>()

  if (contentIds.length && studentIds.length) {
    const [progRows] = await pool.query<RowDataPacket[]>(
      `SELECT content_id, student_user_id, completed FROM lms_content_progress WHERE content_id IN (?) AND student_user_id IN (?)`,
      [contentIds, studentIds]
    )
    for (const p of progRows) progressMap.set(`${p.content_id}:${p.student_user_id}`, Boolean(p.completed))

    const [subRows] = await pool.query<RowDataPacket[]>(
      `SELECT content_id, student_user_id, grade FROM lms_submissions WHERE content_id IN (?) AND student_user_id IN (?)`,
      [contentIds, studentIds]
    )
    for (const s of subRows) subMap.set(`${s.content_id}:${s.student_user_id}`, s.grade !== null ? Number(s.grade) : null)
  }

  const topics = topicRows.map((t, i) => ({
    key: String(t.topic_key),
    idx: i + 1,
    title: String(t.title || t.topic_key),
    maxScore: Number(t.total_max || 0),
  }))

  const students = rosterRows.map(s => {
    const topicScores: Record<string, number | null> = {}
    for (const topic of topics) {
      const relevant = contentRows.filter(c => c.topic_key === topic.key)
      let earned = 0; let hasActivity = false
      for (const c of relevant) {
        if (c.type === "exam" || c.type === "assignment") {
          const g = subMap.get(`${c.id}:${s.student_user_id}`)
          if (g !== undefined) { earned += g ?? 0; hasActivity = true }
        } else {
          const done = progressMap.get(`${c.id}:${s.student_user_id}`)
          if (done && (c.completion_points ?? 0) > 0) { earned += Number(c.completion_points); hasActivity = true }
        }
      }
      topicScores[topic.key] = hasActivity ? earned : null
    }
    const totalMax = topics.reduce((s, t) => s + t.maxScore, 0)
    const scores = topics.map(t => topicScores[t.key] ?? 0)
    const jn = totalMax > 0 ? Math.round((scores.reduce((a, b) => a + b, 0) / totalMax) * 1000) / 10 : null
    return {
      userId: Number(s.student_user_id),
      fullName: String(s.student_full_name),
      studentIdNumber: null,
      topicScores,
      jn,
      on1: null, on2: null, yn: null, attendancePct: null,
    }
  })

  res.json({ success: true, data: { topics, students } })
})

/* ── POST /api/admin/hemis-sync — LMS natijalarini HEMIS ga yuklash ─── */
router.post("/hemis-sync", adminOnly, async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    // Collect grades to sync to HEMIS
    const [gradeRows] = await pool.query<RowDataPacket[]>(`
      SELECT
        pg.group_id, pg.subject_name, pg.grade_type, pg.student_user_id,
        hu.full_name AS student_name, pg.grade
      FROM lms_period_grades pg
      LEFT JOIN hemis_users hu ON CAST(hu.hemis_id AS UNSIGNED) = pg.student_user_id
      WHERE pg.grade IS NOT NULL
      ORDER BY pg.group_id, pg.subject_name, pg.grade_type
      LIMIT 1000
    `)

    const [attRows] = await pool.query<RowDataPacket[]>(`
      SELECT group_id, subject_name, lesson_date, training_type,
        SUM(CASE WHEN status='present' THEN 1 ELSE 0 END) AS present,
        COUNT(*) AS total
      FROM lms_attendance
      GROUP BY group_id, subject_name, lesson_date, training_type
      LIMIT 500
    `)

    // HEMIS hozircha tashqi tizimlardan baho/davomat qabul qiladigan ochiq
    // yozish (POST) endpointini bermagan — shuning uchun bu yerda faqat
    // LMS tarafidagi ma'lumotlar to'planadi, HEMIS'ga jo'natilmaydi.
    res.json({
      success: true,
      message: "Ma'lumotlar to'plandi. HEMIS hali tashqi tizimlardan yozishga ruxsat bermaydi.",
      data: {
        grades: gradeRows.length,
        attendanceDays: attRows.length,
        note: "HEMIS API endpoint va tokenni sozlang",
      },
    })
  } catch (err) {
    console.error("[admin] hemis-sync xato:", err)
    res.status(500).json({
      success: false,
      message: err instanceof Error ? err.message : "HEMIS sync vaqtida xatolik yuz berdi",
    })
  }
})

/* ── GET /api/admin/sessions ─── kirish tarixi ──────────────────────── */
router.get("/sessions", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const limitVal = Math.min(Number(req.query.limit ?? 50), 200)
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT ps.user_id, ps.full_name, ps.role, ps.group_id, ps.login_at, ps.last_seen_at, ps.logout_at,
            g.name AS group_name
     FROM lms_platform_sessions ps
     LEFT JOIN lms_groups g ON g.id = ps.group_id
     ORDER BY ps.login_at DESC
     LIMIT ?`,
    [limitVal]
  )
  res.json({ success: true, data: rows })
})

/* ── GET /api/admin/login-trend — kun YOKI oy bo'yicha tizimga kirgan
   foydalanuvchilar (takrorsiz: xodim sessiyasi token yangilanganda ham
   yoziladi, qatorlar soni kirishlardan ancha ko'p chiqardi). BAZADAGI HAMMA
   sessiya bo'yicha — /sessions kabi so'nggi N qatorga cheklanmaydi ── */
router.get("/login-trend", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.query.unit === "month") {
    const months = Math.min(Math.max(Number(req.query.months ?? 6), 1), 24)
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT DATE_FORMAT(login_at, '%Y-%m') AS d, COUNT(DISTINCT role, user_id) AS c
       FROM lms_platform_sessions
       WHERE login_at >= DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL ? MONTH) AND user_id NOT IN (?)
       GROUP BY d`,
      [months - 1, DEMO_USER_IDS]
    )
    const counts: Record<string, number> = {}
    for (const r of rows as RowDataPacket[]) counts[String(r.d)] = Number(r.c)
    res.json({ success: true, data: counts })
    return
  }

  const days = Math.min(Math.max(Number(req.query.days ?? 7), 1), 90)
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT DATE_FORMAT(login_at, '%Y-%m-%d') AS d, COUNT(DISTINCT role, user_id) AS c
     FROM lms_platform_sessions
     WHERE login_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY) AND user_id NOT IN (?)
     GROUP BY d`,
    [days - 1, DEMO_USER_IDS]
  )
  const counts: Record<string, number> = {}
  for (const r of rows as RowDataPacket[]) counts[String(r.d)] = Number(r.c)
  res.json({ success: true, data: counts })
})

/* ── GET /api/admin/hemis-students — masofaviy ta'lim guruhlari + talaba
   soni (bakalavr va magistr), ixtiyoriy kurs/daraja filtri va 20 talik
   sahifalash bilan. Mahalliy sinxronlangan jadvallardan (LIVE HEMIS
   so'rovisiz) o'qiladi — bu yerda 6-soatlik hemis-cache endi kerak emas,
   avval shu keshlash qatlami LIVE HEMIS so'rovlarini rate-limitdan
   asrash uchun qo'shilgan edi. ── */
router.get("/hemis-students", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const levelCode = typeof req.query.course === "string" ? req.query.course : undefined
  const educationTypeName = typeof req.query.degree === "string" ? req.query.degree : undefined
  const limit = Math.min(Math.max(Number(req.query.limit ?? 20), 1), 100)
  const offset = Math.max(Number(req.query.offset ?? 0), 0)

  try {
    const data = await fetchMasofaviyGroupsWithStudentCounts({ levelCode, educationTypeName, limit, offset })
    res.json({ success: true, ...data })
  } catch (err) {
    res.status(502).json({ success: false, message: err instanceof Error ? err.message : "Talabalar ro'yxatini olishda xato" })
  }
})

/* ── Bekor qilingan talabalar (HEMIS h_student_status = 17) ────────────
   GET  /cancelled-students            — masofaviy, hozir HEMIS'da "Bekor qilingan"lar
   POST /cancelled-students/sync       — HEMIS'dan hozir qayta olish (1–2 so'rov)
   PUT  /cancelled-students/:sid       — bloklash/blokdan chiqarish, buyruq, izoh
   Bloklangan talaba LMS'ga kira olmaydi va ochiq sessiyasi ham to'xtaydi
   (authMiddleware → 403 code: student_cancelled). ── */
async function cancelledStudentsPayload() {
  const students = await listCancelledMasofaviy()
  return {
    success: true,
    students,
    total: students.length,
    blocked: students.filter((s) => s.blocked).length,
    lastSyncedAt: await lastCancellationSyncAt(),
  }
}

router.get("/cancelled-students", adminOnly, async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const payload = await cancelledStudentsPayload()
    // Deploydan keyin to'liq sinxronizatsiya hali yetib kelmagan bo'lsa — fonda olib qo'yamiz
    if (!payload.lastSyncedAt) void syncCancelledStudents().catch(() => undefined)
    res.json(payload)
  } catch (err) {
    res.status(500).json({ success: false, message: err instanceof Error ? err.message : "Ro'yxatni olishda xato" })
  }
})

router.post("/cancelled-students/sync", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await syncCancelledStudents()
    void logAudit(req, "cancelledStudents.sync", "students", null, result)
    res.json({ ...(await cancelledStudentsPayload()), sync: result })
  } catch (err) {
    res.status(502).json({ success: false, message: `HEMIS'dan olib bo'lmadi: ${err instanceof Error ? err.message : "noma'lum xato"}` })
  }
})

router.put("/cancelled-students/:sid", requirePermission("students", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const sid = String(req.params.sid ?? "").trim()
  const existing = sid ? await getCancelledStudent(sid) : null
  if (!existing) { res.status(404).json({ success: false, message: "Talaba bekor qilinganlar ro'yxatida topilmadi" }); return }

  const body = asRecord(req.body)
  const patch: CancellationUpdate = {}
  if (typeof body.blocked === "boolean") patch.blocked = body.blocked
  if ("decreeNumber" in body) patch.decreeNumber = typeof body.decreeNumber === "string" ? body.decreeNumber : null
  if ("decreeDate" in body) {
    const d = typeof body.decreeDate === "string" ? body.decreeDate.trim() : ""
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) { res.status(400).json({ success: false, message: "Buyruq sanasi YYYY-MM-DD shaklida bo'lsin" }); return }
    patch.decreeDate = d || null
  }
  if ("note" in body) patch.note = typeof body.note === "string" ? body.note : null

  const updated = await updateCancelledStudent(sid, patch, {
    id: String(req.user?.userId ?? req.user?.id ?? ""),
    name: req.user?.fullName ?? null,
  })
  if (patch.blocked !== undefined) {
    void logAudit(req, patch.blocked ? "student.block" : "student.unblock", "students", sid, { fullName: existing.fullName, groupName: existing.groupName })
  }
  if (patch.decreeNumber !== undefined || patch.decreeDate !== undefined || patch.note !== undefined) {
    void logAudit(req, "student.cancelDecree", "students", sid, { decreeNumber: patch.decreeNumber ?? null, decreeDate: patch.decreeDate ?? null })
  }
  res.json({ success: true, student: updated })
})

/* ── Maxsus ehtiyojli (ko'zi ojiz / zaif ko'ruvchi) talabalar ───────────
   GET    /accessibility-students            — belgilanganlar ro'yxati
   GET    /accessibility-students/search?q=  — talaba qidirish (ism / ID raqam)
   PUT    /accessibility-students/:id        — belgilash yoki sozlamani o'zgartirish
   DELETE /accessibility-students/:id        — belgini olib tashlash
   (services/accessibilityStore.ts; test sahifasi shu belgiga qarab moslashadi) ── */
router.get("/accessibility-students", adminOnly, async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.json({ success: true, students: await listAccessibilityStudents() })
  } catch (err) {
    res.status(500).json({ success: false, message: err instanceof Error ? err.message : "Ro'yxatni olishda xato" })
  }
})

router.get("/accessibility-students/search", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const q = typeof req.query.q === "string" ? req.query.q.slice(0, 100) : ""
  try {
    res.json({ success: true, students: await searchCandidates(q) })
  } catch (err) {
    res.status(500).json({ success: false, message: err instanceof Error ? err.message : "Qidiruvda xato" })
  }
})

router.put("/accessibility-students/:id", requirePermission("students", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ success: false, message: "Talaba ID noto'g'ri" }); return }
  const candidate = await findCandidate(id)
  if (!candidate) { res.status(404).json({ success: false, message: "Talaba topilmadi" }); return }

  const body = asRecord(req.body)
  const existing = await getAccessibilityStudent(id)
  const student = await saveAccessibilityStudent({
    studentUserId: id,
    fullName: candidate.fullName,
    studentIdNumber: candidate.studentIdNumber,
    groupName: candidate.groupName,
    timePercent: clampTimePercent(body.timePercent, existing?.timePercent ?? 200),
    skipFace: typeof body.skipFace === "boolean" ? body.skipFace : existing?.skipFace ?? true,
    noTabLimit: typeof body.noTabLimit === "boolean" ? body.noTabLimit : existing?.noTabLimit ?? true,
    note: "note" in body ? (typeof body.note === "string" && body.note.trim() ? body.note.trim() : null) : existing?.note ?? null,
  }, { id: String(req.user?.userId ?? req.user?.id ?? ""), name: req.user?.fullName ?? null })
  void logAudit(req, existing ? "accessibility.update" : "accessibility.mark", "students", String(id), {
    fullName: student.fullName, timePercent: student.timePercent, skipFace: student.skipFace, noTabLimit: student.noTabLimit,
  })
  res.json({ success: true, student })
})

router.delete("/accessibility-students/:id", requirePermission("students", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  const existing = Number.isInteger(id) && id > 0 ? await getAccessibilityStudent(id) : null
  if (!existing) { res.status(404).json({ success: false, message: "Talaba ro'yxatda topilmadi" }); return }
  await removeAccessibilityStudent(id)
  void logAudit(req, "accessibility.unmark", "students", String(id), { fullName: existing.fullName })
  res.json({ success: true })
})

/* ── O'qituvchi yordamchisi (AI): kimga ko'rinadi — faqat to'liq admin ───
   GET    /assistant-access            — ruxsat berilganlar
   GET    /assistant-access/search?q=  — xodim qidirish (ism / raqam / login)
   PUT    /assistant-access/:id        — ruxsat berish
   DELETE /assistant-access/:id        — ruxsatni olib tashlash
   (services/assistantAccess.ts; routes/assistant.ts shu ro'yxatga qaraydi) ── */
router.get("/assistant-access", requireFullAdmin, async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.json({ success: true, teachers: await listAssistantAccess() })
  } catch (err) {
    res.status(500).json({ success: false, message: err instanceof Error ? err.message : "Ro'yxatni olishda xato" })
  }
})

router.get("/assistant-access/search", requireFullAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const q = typeof req.query.q === "string" ? req.query.q.slice(0, 100) : ""
  try {
    res.json({ success: true, teachers: await searchTeachers(q) })
  } catch (err) {
    res.status(500).json({ success: false, message: err instanceof Error ? err.message : "Qidiruvda xato" })
  }
})

router.put("/assistant-access/:id", requireFullAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ success: false, message: "Xodim ID noto'g'ri" }); return }
  const teacher = await findTeacher(id)
  if (!teacher) { res.status(404).json({ success: false, message: "Xodim topilmadi" }); return }
  const row = await grantAssistantAccess(id, teacher.fullName, teacher.department, req.user?.fullName ?? null)
  void logAudit(req, "assistant.grant", "settings", String(id), { fullName: teacher.fullName })
  res.json({ success: true, teacher: row })
})

router.delete("/assistant-access/:id", requireFullAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0 || !(await revokeAssistantAccess(id))) {
    res.status(404).json({ success: false, message: "Xodim ro'yxatda topilmadi" })
    return
  }
  void logAudit(req, "assistant.revoke", "settings", String(id), {})
  res.json({ success: true })
})

/* ── GET /api/admin/hemis-students/:groupId/roster — guruhdagi talabalar
   ro'yxati, har birining Face ID holati bilan (mahalliy sinxronlangan
   hemis_students_directory + face_registrations/face_requests'dan,
   HEMIS'ga so'rovsiz) ──────────────────────────────────────────────── */
router.get("/hemis-students/:groupId/roster", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const groupId = Number(req.params.groupId)
  if (!groupId) { res.status(400).json({ success: false, message: "groupId noto'g'ri" }); return }

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT
       d.hemis_id, d.full_name, d.student_id_number,
       fr.registered_at AS face_registered_at,
       (SELECT created_at FROM face_requests WHERE username = d.student_id_number AND initiated_by = 'admin' AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1) AS admin_request_at
     FROM hemis_students_directory d
     LEFT JOIN face_registrations fr ON fr.username = d.student_id_number
     WHERE d.is_active = 1 AND d.group_id = ?
     ORDER BY d.full_name`,
    [groupId]
  )

  res.json({
    success: true,
    students: rows.map(r => {
      const registeredAtMs = r.face_registered_at ? new Date(r.face_registered_at).getTime() : null
      // Ro'yxatdan o'tishdan OLDIN yuborilgan so'rov bajarilgan hisoblanadi —
      // aks holda "So'rov yuborilgan" abadiy qolib, qayta o'tkazish tugmasi yashirinadi
      const requestAt = r.admin_request_at == null ? null : Number(r.admin_request_at)
      return {
        hemisId: r.hemis_id,
        fullName: r.full_name,
        studentIdNumber: r.student_id_number,
        faceRegistered: registeredAtMs !== null,
        faceRegisteredAt: r.face_registered_at,
        adminRequestPending: requestAt !== null && (registeredAtMs === null || requestAt > registeredAtMs),
      }
    }),
  })
})

/* ── POST /api/admin/hemis-students/:hemisId/request-face-reregister —
   Adashib boshqa odamning login-paroli bilan yuz skanerlatib qo'yilgan
   holatlar uchun (bitta login'ga bog'langan Face ID boshqa hisobning ham
   ro'yxatdan o'tishini bloklaydi — descriptor bir nechta hisobda bo'la
   olmaydi tekshiruvi tufayli). Admin darhol shu talabaning mavjud Face ID
   yozuvini o'chiradi (tasdiqlash/kutish bosqichisiz) — shu bilan haqiqiy
   egasi ham, uning "yuzi" noto'g'ri bog'langan boshqa hisob ham darhol
   qayta ro'yxatdan o'ta oladigan bo'ladi. ── */
router.post("/hemis-students/:hemisId/request-face-reregister", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const hemisId = Number(req.params.hemisId)
  if (!hemisId) { res.status(400).json({ success: false, message: "hemisId noto'g'ri" }); return }

  const [studentRows] = await pool.query<RowDataPacket[]>(
    "SELECT student_id_number, full_name FROM hemis_students_directory WHERE hemis_id = ? LIMIT 1",
    [hemisId]
  )
  // Bu HEMIS o'rnatishida talaba yozuvida `login` maydoni umuman bo'sh
  // keladi (production'da tekshirilgan) — face_registrations.username
  // sifatida OAuth orqali kirishda shu sabab student_id_number ishlatilgan
  // (identityKey fallback zanjiri), shu bilan moslashtiriladi.
  const studentIdNumber = studentRows[0]?.student_id_number
  if (!studentIdNumber) { res.status(404).json({ success: false, message: "Talaba yoki uning ID raqami topilmadi" }); return }

  const [existingReg] = await pool.query<RowDataPacket[]>(
    "SELECT id FROM face_registrations WHERE username = ? LIMIT 1",
    [studentIdNumber]
  )
  const hadRegistration = existingReg.length > 0

  if (hadRegistration) {
    // Mavjud (noto'g'ri bog'langan bo'lishi mumkin) Face ID yozuvi darhol
    // o'chiriladi — kutish/tasdiqlash bosqichi shart emas, chunki talaba
    // keyingi safar ro'yxatdan o'tishga uringanda `face_registrations`da
    // yozuv topilmasa, cheklovsiz davom etadi.
    await pool.query("DELETE FROM face_registrations WHERE username = ?", [studentIdNumber])
  } else {
    // Hali ro'yxatdan o'tmagan talaba uchun — dashboardida "Face ID'ni
    // to'ldiring" eslatmasi chiqishi kerak, buning uchun tasdiqlangan
    // so'rov yoziladi (mavjud mexanizm, /face/status shundan o'qiydi).
    const [existingReq] = await pool.query<RowDataPacket[]>(
      "SELECT id FROM face_requests WHERE username = ? AND initiated_by = 'admin' AND status IN ('pending','approved') LIMIT 1",
      [studentIdNumber]
    )
    if (!existingReq.length) {
      const grantedBy = textVal(String(req.user?.fullName ?? ""), String(req.user?.username ?? "")) || "Admin"
      await pool.query(
        `INSERT INTO face_requests (id, username, reason, initiated_by, status, admin_note, created_at, reviewed_at)
         VALUES (UUID(), ?, ?, 'admin', 'approved', ?, ?, ?)`,
        [studentIdNumber, "Admin: Face ID'ni ro'yxatdan o'tkazish so'raldi", grantedBy, Date.now(), Date.now()]
      )
    }
  }

  void logAudit(req, hadRegistration ? "face.reset_registration" : "face.request_reregister", "face-id", String(hemisId), { studentIdNumber })
  notifySafe({
    role: "student",
    userId: hemisId,
    type: "system",
    title: "Face ID'ni qayta ro'yxatdan o'tkazing",
    body: "Administrator yuzingizni qayta ro'yxatdan o'tkazishni so'radi",
    link: "/face-id/register",
    i18nKey: "faceReregisterRequested",
  })

  res.json({
    success: true,
    message: hadRegistration
      ? "Face ID ma'lumoti o'chirildi — talaba keyingi kirishda qayta ro'yxatdan o'ta oladi"
      : "So'rov yuborildi — talaba keyingi kirishda ko'radi",
  })
})

/* ── GET /api/admin/face-id/not-registered — Face ID'dan hali o'tmagan
   masofaviy talabalar (guruhlar bo'yicha emas, BUTUN ro'yxat bo'yicha),
   20 talik sahifalash bilan — dashboard'dagi "95%" statistikasi ortida
   kimlar qolganini ko'rish uchun. ── */
router.get("/face-id/not-registered", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const limit = Math.min(Math.max(Number(req.query.limit ?? 20), 1), 100)
  const offset = Math.max(Number(req.query.offset ?? 0), 0)

  const [[rows], [totalRow]] = await Promise.all([
    pool.query<RowDataPacket[]>(
      `SELECT d.hemis_id, d.full_name, d.group_name, d.student_id_number,
         (SELECT status FROM face_requests WHERE username = d.student_id_number AND initiated_by = 'admin' AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1) AS admin_request_status
       FROM hemis_students_directory d
       LEFT JOIN face_registrations fr ON fr.username = d.student_id_number
       WHERE d.is_active = 1 AND d.education_form_code = '16' AND fr.id IS NULL
       ORDER BY d.full_name
       LIMIT ? OFFSET ?`,
      [limit, offset]
    ),
    pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS total
       FROM hemis_students_directory d
       LEFT JOIN face_registrations fr ON fr.username = d.student_id_number
       WHERE d.is_active = 1 AND d.education_form_code = '16' AND fr.id IS NULL`
    ),
  ])

  res.json({
    success: true,
    total: Number(totalRow[0]?.total ?? 0),
    students: rows.map(r => ({
      hemisId: r.hemis_id,
      fullName: r.full_name,
      groupName: r.group_name,
      studentIdNumber: r.student_id_number,
      adminRequestPending: r.admin_request_status === "approved" || r.admin_request_status === "pending",
    })),
  })
})

/* ── HEMIS to'liq talaba/xodim/guruh ro'yxati (login blokidan mustaqil,
   admin-token orqali — services/hemisSync.ts) ──────────────────────── */
router.post("/hemis-directory-sync", adminOnly, async (_req: AuthRequest, res: Response): Promise<void> => {
  void runFullHemisSync()
  res.json({ success: true, started: true })
})

router.get("/hemis-directory-sync/status", adminOnly, async (_req: AuthRequest, res: Response): Promise<void> => {
  const status = await getHemisSyncStatus()
  res.json({ success: true, data: status })
})

router.get("/hemis-directory-sync/log", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const limit = Math.min(Number(req.query.limit ?? 20), 100)
  const log = await getHemisSyncLog(limit)
  res.json({ success: true, data: log })
})

/* ── GET /api/admin/locked-assignments — yakunlangan amaliylar ─────── */
router.get("/locked-assignments", adminOnly, async (_req: AuthRequest, res: Response): Promise<void> => {
  const items = await listTeacherContent({ type: "assignment", isActive: false })
  // Bir mavzu har guruhda alohida nusxa — ro'yxatda qaysi guruh va kimniki
  // ekani ko'rinmasa, bir xil nomli qatorlarni ajratib bo'lmaydi
  const groupIds = [...new Set(items.map(i => i.groupId).filter(Boolean))]
  const groupNames = new Map<number, string>()
  if (groupIds.length) {
    const [gRows] = await pool.query<RowDataPacket[]>("SELECT id, name FROM lms_groups WHERE id IN (?)", [groupIds])
    for (const g of gRows) groupNames.set(Number(g.id), String(g.name))
  }
  const teacherNames = await teacherNamesByIds(items.map(i => i.teacherUserId))
  res.json({
    success: true,
    data: items.map(i => ({
      ...i,
      groupName: groupNames.get(i.groupId) ?? null,
      teacherName: teacherNames.get(i.teacherUserId) ?? null,
    })),
  })
})

/* ── GET /api/admin/video-transcode/status — videolarni telefonlarga
   moslashtirish holati (services/videoTranscode.ts) ─────────────────── */
router.get("/video-transcode/status", adminOnly, async (_req: AuthRequest, res: Response): Promise<void> => {
  res.json({ success: true, data: await getVideoTranscodeStatus() })
})

/* ── GET /api/admin/teacher-info — o'qituvchi guruhlari va fanlari ─── */
router.get("/teacher-info", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const teacherId = Number(req.query.teacherId)
  if (!teacherId) { res.status(400).json({ success: false, message: "teacherId majburiy" }); return }

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT DISTINCT ts.group_id, COALESCE(g.name, CONCAT('Guruh #', ts.group_id)) AS group_name, ts.subject_name
     FROM lms_teacher_schedule ts
     LEFT JOIN lms_groups g ON g.id = ts.group_id
     WHERE ts.teacher_user_id = ?
     ORDER BY ts.subject_name, ts.group_id`,
    [teacherId]
  )

  const subjectSet = new Set<string>()
  const groupMap = new Map<number, string>()
  for (const r of rows) {
    if (r.subject_name) subjectSet.add(String(r.subject_name))
    if (r.group_id) groupMap.set(Number(r.group_id), String(r.group_name ?? `Guruh ${r.group_id}`))
  }

  res.json({
    success: true,
    data: {
      subjects: Array.from(subjectSet).sort(),
      groups: Array.from(groupMap.entries())
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    },
  })
})

/* ── GET /admin/teacher-topics-list — bitta o'qituvchi+fan+guruh bo'yicha
   mavzular ro'yxati (deadline, qayta ochish holati, test/topshiriq bormi) ── */
router.get("/teacher-topics-list", requirePermission("retake", "view"), async (req: AuthRequest, res: Response): Promise<void> => {
  const teacherIdRaw = Number(req.query.teacherId)
  const teacherId = Number.isFinite(teacherIdRaw) ? teacherIdRaw : null
  const subjectName = textVal(String(req.query.subject ?? ""))
  const groupIdRaw = Number(req.query.groupId)
  const groupId = Number.isFinite(groupIdRaw) ? groupIdRaw : null
  if (teacherId === null || !subjectName || groupId === null) {
    res.status(400).json({ success: false, message: "teacherId, subject va groupId majburiy" })
    return
  }

  const items = await listTeacherContent({ teacherUserId: teacherId, groupId, subjectName })
  const byTopic = new Map<string, typeof items>()
  for (const item of items) {
    if (!item.topicKey) continue
    if (!byTopic.has(item.topicKey)) byTopic.set(item.topicKey, [])
    byTopic.get(item.topicKey)!.push(item)
  }

  const topics = Array.from(byTopic.entries())
    .map(([topicKey, group]) => {
      const marker = group.find(i => i.type === "mavzu" && i.kind === "topic")
      const test = group.find(i => i.type === "exam")
      const assignment = group.find(i => i.type === "assignment")
      if (!marker) return null
      // Talabaga test/topshiriqning o'z muddati qo'llanadi — shuni ko'rsatamiz
      const deadline = effectiveTopicDeadline(marker.deadline, group)
      const deadlinePassed = !!deadline && new Date(deadline).getTime() < Date.now()
      return {
        topicKey,
        title: marker.title,
        deadline,
        deadlinePassed,
        isReopened: marker.isReopened,
        reopenedBy: marker.reopenedBy,
        hasTest: !!test,
        testId: test?.id ?? null,
        testMaxScore: test?.maxScore ?? null,
        testAttemptsCount: test?.attemptsCount ?? null,
        hasAssignment: !!assignment,
        assignmentId: assignment?.id ?? null,
      }
    })
    .filter((t): t is NonNullable<typeof t> => t !== null)
    .sort((a, b) => a.topicKey.localeCompare(b.topicKey, undefined, { numeric: true }))

  res.json({ success: true, data: topics })
})

/* ── POST /admin/topics/:topicKey/reopen — admin istalgan vaqt qayta ochadi ── */
router.post("/topics/:topicKey/reopen", requirePermission("retake", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const topicKey = textVal(String(req.params.topicKey ?? ""))
  const marker = topicKey ? await findTopicMarker(topicKey) : null
  if (!marker) { res.status(404).json({ success: false, message: "Mavzu topilmadi" }); return }
  const by = textVal(String(req.user?.fullName ?? ""), String(req.user?.username ?? "")) || "Admin"
  await setTopicReopen(topicKey, true, by)
  void logAudit(req, "topic.reopen", "retake", topicKey)
  res.json({ success: true, message: "Mavzu qayta ochildi" })
})

/* ── PATCH /admin/topics/:topicKey/deadline — admin mavzu muddatini
   o'zgartiradi/uzaytiradi yoki olib tashlaydi (deadline: null). Mavzuning
   test, topshiriq va boshqa qismlariga birdan qo'llanadi. allGroups — shu
   o'qituvchining boshqa guruhlaridagi shu nom va turdagi mavzu nusxalariga
   ham (har guruhda mavzu alohida nusxa, alohida muddat bilan). ────────── */
router.patch("/topics/:topicKey/deadline", requirePermission("retake", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const topicKey = textVal(String(req.params.topicKey ?? ""))
  const marker = topicKey ? await findTopicMarker(topicKey) : null
  if (!marker) { res.status(404).json({ success: false, message: "Mavzu topilmadi" }); return }
  const raw = (req.body ?? {}) as { deadline?: unknown }
  const deadline = typeof raw.deadline === "string" && raw.deadline.trim() ? raw.deadline.trim() : null
  if (deadline && Number.isNaN(new Date(deadline).getTime())) {
    res.status(400).json({ success: false, message: "Muddat noto'g'ri sana formatida" })
    return
  }
  const topicKeys = new Set([topicKey])
  if ((req.body as { allGroups?: unknown } | undefined)?.allGroups === true) {
    const copies = await findTopicMarkers(marker.teacherUserId, undefined, marker.subjectName, marker.trainingType, marker.title)
    for (const copy of copies) if (copy.topicKey) topicKeys.add(copy.topicKey)
  }
  let updated = 0
  for (const key of topicKeys) updated += await setTopicDeadline(key, deadline)
  void logAudit(req, "topic.deadline", "retake", topicKey, {
    title: marker.title, before: marker.deadline, deadline, topics: [...topicKeys], updated,
  })
  res.json({
    success: true,
    message: deadline ? `Muddat saqlandi (${topicKeys.size} ta guruh)` : `Muddat olib tashlandi (${topicKeys.size} ta guruh)`,
    data: { groups: topicKeys.size },
  })
})

/* ── POST /admin/topics/:topicKey/close — admin yopadi ─────────────────── */
router.post("/topics/:topicKey/close", requirePermission("retake", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const topicKey = textVal(String(req.params.topicKey ?? ""))
  const marker = topicKey ? await findTopicMarker(topicKey) : null
  if (!marker) { res.status(404).json({ success: false, message: "Mavzu topilmadi" }); return }
  await setTopicReopen(topicKey, false, null)
  void logAudit(req, "topic.close", "retake", topicKey)
  res.json({ success: true, message: "Mavzu yopildi" })
})

/* Platforma asosidagi davomat qoidasi (Sozlamalar): oddiy kun — platformada
   kamida N daqiqa; meeting kuni — meeting davomiyligining kamida P foizi. */
const DEFAULT_PLATFORM_ATTENDANCE_MINUTES = 40
const DEFAULT_PLATFORM_MEETING_PERCENT = 100

async function getPlatformAttendanceRules(): Promise<{ dailyMinutes: number; meetingPercent: number }> {
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT key_name, value FROM lms_settings WHERE key_name IN ('platform_attendance_minutes', 'platform_meeting_percent')"
  )
  const raw = Object.fromEntries(rows.map(r => [String(r.key_name), Number(r.value)]))
  const minutes = raw.platform_attendance_minutes
  const percent = raw.platform_meeting_percent
  return {
    dailyMinutes: Number.isInteger(minutes) && minutes >= 1 ? minutes : DEFAULT_PLATFORM_ATTENDANCE_MINUTES,
    meetingPercent: Number.isInteger(percent) && percent >= 1 && percent <= 100 ? percent : DEFAULT_PLATFORM_MEETING_PERCENT,
  }
}

/* ── GET /api/admin/platform-attendance — platforma asosida davomat ─── */
router.get("/platform-attendance", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const groupId = req.query.groupId ? Number(req.query.groupId) : null
  const subject = typeof req.query.subject === "string" ? req.query.subject.trim() : ""
  const from    = typeof req.query.from === "string" ? req.query.from.trim() : ""
  const to      = typeof req.query.to === "string" ? req.query.to.trim() : ""

  if (!groupId) { res.status(400).json({ success: false, message: "groupId majburiy" }); return }

  // 1. Dars jadvali (shu guruh + fan + sana oraliq)
  const schedWhere: string[] = ["ts.group_id = ?"]
  const schedParams: unknown[] = [groupId]
  if (subject) { schedWhere.push("LOWER(ts.subject_name) = LOWER(?)"); schedParams.push(subject) }
  if (from) { schedWhere.push("ts.lesson_date >= ?"); schedParams.push(from) }
  if (to)   { schedWhere.push("ts.lesson_date <= ?"); schedParams.push(to) }

  const [schedRows] = await pool.query<RowDataPacket[]>(
    `SELECT DISTINCT lesson_date, subject_name FROM lms_teacher_schedule ts
     WHERE ${schedWhere.join(" AND ")} ORDER BY lesson_date LIMIT 90`,
    schedParams
  )
  if (!schedRows.length) { res.json({ success: true, data: [] }); return }

  const toDateStr = (v: unknown) =>
    v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "").slice(0, 10)

  const dates = schedRows.map(r => toDateStr(r.lesson_date))
  const dateFrom = dates[0]; const dateTo = dates[dates.length - 1]

  // 2. Talabalar (platformaga kirgan, shu guruhda)
  const [studentRows] = await pool.query<RowDataPacket[]>(
    `SELECT DISTINCT user_id, MAX(full_name) AS full_name
     FROM lms_platform_sessions
     WHERE group_id = ? AND role = 'student'
     GROUP BY user_id`,
    [groupId]
  )
  if (!studentRows.length) { res.json({ success: true, data: [] }); return }
  const studentIds = studentRows.map(s => Number(s.user_id))

  // 3. Meetinglar (batch, lms_meeting_groups orqali)
  const [meetingRows] = await pool.query<RowDataPacket[]>(
    `SELECT m.id, DATE(m.start_time) AS meeting_date,
            TIMESTAMPDIFF(MINUTE, m.start_time, m.end_time) AS duration_min
     FROM lms_meetings m
     JOIN lms_meeting_groups mg ON mg.meeting_id = m.id AND mg.group_id = ?
     WHERE DATE(m.start_time) BETWEEN ? AND ? AND m.status IN ('live','ended')`,
    [groupId, dateFrom, dateTo]
  )

  // 4. Meeting davomiylik (talaba bo'yicha, sessiyalar orqali)
  const meetingIds = meetingRows.map(m => Number(m.id))
  let meetingAttRows: RowDataPacket[] = []
  if (meetingIds.length > 0) {
    const [r] = await pool.query<RowDataPacket[]>(
      `SELECT ma.user_id, ma.meeting_id,
              COALESCE(SUM(TIMESTAMPDIFF(MINUTE, mas.joined_at, COALESCE(mas.left_at, NOW()))), 0) AS minutes
       FROM lms_meeting_attendance ma
       JOIN lms_meeting_attendance_sessions mas ON mas.attendance_id = ma.id
       WHERE ma.meeting_id IN (?) AND ma.user_id IN (?)
       GROUP BY ma.user_id, ma.meeting_id`,
      [meetingIds, studentIds]
    )
    meetingAttRows = r
  }

  // 5. Platforma sessiyalar (talaba + sana bo'yicha daqiqa)
  const [sessionRows] = await pool.query<RowDataPacket[]>(
    `SELECT user_id, DATE(login_at) AS sess_date,
            SUM(GREATEST(TIMESTAMPDIFF(MINUTE, login_at, COALESCE(logout_at, last_seen_at, login_at)), 0)) AS total_min
     FROM lms_platform_sessions
     WHERE group_id = ? AND role = 'student' AND user_id IN (?) AND DATE(login_at) BETWEEN ? AND ?
     GROUP BY user_id, DATE(login_at)`,
    [groupId, studentIds, dateFrom, dateTo]
  )

  // Lookup maps
  const meetingByDate = new Map<string, { id: number; durationMin: number }[]>()
  for (const m of meetingRows) {
    const d = toDateStr(m.meeting_date)
    if (!meetingByDate.has(d)) meetingByDate.set(d, [])
    meetingByDate.get(d)!.push({ id: Number(m.id), durationMin: Math.max(Number(m.duration_min ?? 0), 1) })
  }

  const meetingAttMap = new Map<string, number>()
  for (const a of meetingAttRows) meetingAttMap.set(`${a.user_id}:${a.meeting_id}`, Number(a.minutes ?? 0))

  const sessionMap = new Map<string, number>()
  for (const s of sessionRows) {
    const d = toDateStr(s.sess_date)
    sessionMap.set(`${s.user_id}:${d}`, Number(s.total_min ?? 0))
  }

  // Natija
  const rules = await getPlatformAttendanceRules()
  const data = schedRows.map(schedRow => {
    const lessonDate = toDateStr(schedRow.lesson_date)
    const subjName   = String(schedRow.subject_name)
    const dayMeetings = meetingByDate.get(lessonDate) ?? []
    const hasMeeting  = dayMeetings.length > 0
    const meetingMin  = hasMeeting ? Math.max(...dayMeetings.map(m => m.durationMin)) : 0
    const requiredMeetingMin = Math.ceil((meetingMin * rules.meetingPercent) / 100)

    const students = studentRows.map(student => {
      const uid = Number(student.user_id)
      let status: "present" | "absent" = "absent"

      if (hasMeeting) {
        const minsIn = dayMeetings.reduce((acc, m) => acc + (meetingAttMap.get(`${uid}:${m.id}`) ?? 0), 0)
        if (minsIn >= requiredMeetingMin) status = "present"
      } else {
        const totalMin = sessionMap.get(`${uid}:${lessonDate}`) ?? 0
        if (totalMin >= rules.dailyMinutes) status = "present"
      }

      return { studentId: uid, studentName: String(student.full_name ?? ""), status }
    })

    const presentCount = students.filter(s => s.status === "present").length
    return {
      lessonDate, subjectName: subjName,
      total: students.length, present: presentCount,
      absent: students.length - presentCount,
      presentPct: students.length > 0 ? Math.round((presentCount / students.length) * 100) : 0,
      isMeetingDay: hasMeeting, meetingMinutes: meetingMin,
      students,
    }
  })

  res.json({ success: true, data })
})

/* ── PATCH /api/admin/content/:id/toggle — admin qulfni ochadi ──────── */
router.patch("/content/:id/toggle", requirePermission("retake", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  if (!id) { res.status(400).json({ success: false, message: "Noto'g'ri id" }); return }
  const existing = await getTeacherContent(id)
  if (!existing) { res.status(404).json({ success: false, message: "Topilmadi" }); return }
  const updated = await updateTeacherContent(id, { isActive: !existing.isActive })
  void logAudit(req, "content.toggle", "retake", String(id), { isActive: updated?.isActive })
  res.json({ success: true, data: updated })
})

/** Oraliq yoki mustaqil ish (test yoki topshiriq) — Oraliqlar sahifasida ko'rinadi va qayta ochiladi */
function isScoredControl(c: { type: string | null; controlType: string | null }): boolean {
  return (c.type === "exam" || c.type === "assignment") && (c.controlType === "oraliq" || c.controlType === MUSTAQIL_CONTROL)
}

/** Ruxsat qachongacha amal qilishi (admin tanlaydi): kelajakda va ko'pi bilan
    SECOND_RETAKE_MAX_OPEN_DAYS kun. Noto'g'ri bo'lsa — xato matni. */
function parseRetakeUntil(raw: unknown): Date | string {
  const until = typeof raw === "string" ? new Date(raw) : null
  const nowMs = Date.now()
  if (!until || !Number.isFinite(until.getTime()) || until.getTime() <= nowMs + 5 * 60_000) {
    return "Qayta topshirish uchun ruxsat muddatini (kelajakdagi sana va vaqt) belgilang"
  }
  if (until.getTime() > nowMs + SECOND_RETAKE_MAX_OPEN_DAYS * 24 * 60 * 60_000) {
    return `Ruxsat muddati bugundan boshlab ko'pi bilan ${SECOND_RETAKE_MAX_OPEN_DAYS} kun bo'lishi mumkin`
  }
  return until
}

/* ── GET /api/admin/exams — barcha o'qituvchilarning imtihonlari (oddiy/oraliq/yakuniy) ── */
router.get("/exams", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const groupId = req.query.groupId ? Number(req.query.groupId) : null
  const subject = typeof req.query.subject === "string" ? req.query.subject.trim() : ""
  const controlType = typeof req.query.controlType === "string" ? req.query.controlType.trim() : ""

  // Bir nechta tur vergul bilan: "oraliq,mustaqil" — Oraliqlar sahifasida
  // mustaqil ishlar ham chiqadi. Oraliq va mustaqil ish test yoki topshiriq
  // bo'ladi; qolganlari — faqat test.
  const controlTypes = controlType && controlType !== "none" ? controlType.split(",").map(s => s.trim()).filter(Boolean) : []
  const withTasks = controlTypes.some(c => c === "oraliq" || c === MUSTAQIL_CONTROL)
  // Nofaol (is_active = 0) ham chiqadi: o'qituvchi "Faol" tugmasini o'chirsa
  // yoki "Baholashni yakunlash"ni bossa ham talaba ishni ko'radi, jurnal uni
  // hisoblaydi (pickPeriodExams / pickMiItems) — admin ko'rmay qolardi.
  // Kartada "Nofaol" belgisi bilan ajratiladi.
  const where: string[] = [withTasks ? "tc.type IN ('exam','assignment')" : "tc.type = 'exam'"]
  const params: unknown[] = []
  if (groupId) { where.push("tc.group_id = ?"); params.push(groupId) }
  if (subject) { where.push("LOWER(tc.subject_name) = LOWER(?)"); params.push(subject) }
  if (controlType === "none") where.push("tc.control_type IS NULL")
  else if (controlTypes.length) { where.push(`tc.control_type IN (${controlTypes.map(() => "?").join(", ")})`); params.push(...controlTypes) }

  // LIMIT yo'q: avval 300 bilan kesilardi — oraliqlar ko'paygach eskiroq
  // sanalilari (masalan, boshqa guruhlarga tarqatilgan nusxalar) adminda
  // umuman chiqmay qolardi. O'qituvchi ismi alohida so'rovda: hemis_users'da
  // bitta teacher_user_id ikki qatorda bo'lsa, JOIN nazoratni ikki marta chiqarardi.
  // Faol ruxsat — muddati o'tmagani (2-qayta topshirish ruxsati muddatli)
  const activeGrant = activeGrantSql("rg")
  const [rows] = await pool.query<RowDataPacket[]>(`
    SELECT tc.id, tc.type, tc.title, tc.subject_name, tc.group_id, g.name AS group_name, tc.control_type, tc.kind,
           tc.teacher_user_id, tc.max_score, tc.grade_points, tc.grade_part, tc.available_from, tc.deadline, tc.is_active,
           COALESCE(
             (SELECT NULLIF(TRIM(hu.full_name),'') FROM hemis_users hu
               WHERE hu.teacher_user_id = tc.teacher_user_id AND TRIM(COALESCE(hu.full_name,'')) <> ''
               ORDER BY hu.id DESC LIMIT 1),
             -- Talaba kartasidagi ism shu katalogdan olinadi (withTeacherNames)
             (SELECT NULLIF(TRIM(ed.full_name),'') FROM hemis_employees_directory ed
               WHERE ed.hemis_id = tc.teacher_user_id LIMIT 1),
             CONCAT('O\\'qituvchi #', tc.teacher_user_id)) AS teacher_name,
           (SELECT COUNT(*) FROM lms_submissions s WHERE s.content_id = tc.id) AS submission_count,
           (SELECT COUNT(*) FROM lms_exam_retake_grants rg WHERE rg.content_id = tc.id AND ${activeGrant.sql}) AS grant_count
    FROM lms_teacher_content tc
    LEFT JOIN lms_groups g ON g.id = tc.group_id
    WHERE ${where.join(" AND ")}
    ORDER BY tc.available_from DESC, tc.id DESC
  `, [...activeGrant.params, ...params])
  const pendingByContent = withTasks ? await pendingReopenCounts(rows.map(r => Number(r.id))) : new Map<number, number>()

  res.json({ success: true, data: rows.map(r => ({
    pendingRequests: pendingByContent.get(Number(r.id)) ?? 0,
    id: Number(r.id), type: String(r.type), title: String(r.title), subjectName: String(r.subject_name),
    groupId: Number(r.group_id), groupName: r.group_name ? String(r.group_name) : `Guruh ${r.group_id}`,
    controlType: r.control_type ?? null, teacherName: String(r.teacher_name),
    // Oraliqning jurnaldagi o'rni (ON1/ON2) — `kind` ustunida
    slot: r.control_type === "oraliq" && (r.kind === "ON1" || r.kind === "ON2") ? String(r.kind) : null,
    maxScore: r.max_score == null ? null : Number(r.max_score),
    // Jurnaldagi ball (ma'ruza 35 balidan); eski oraliqlarda null — 17 / 18
    gradePoints: r.grade_points == null ? null : Number(r.grade_points),
    // Mustaqil ish qaysi qism hisobidan (Ma'ruza / Amaliyot)
    gradePart: r.control_type === MUSTAQIL_CONTROL ? (r.grade_part === "Amaliyot" ? "Amaliyot" : "Ma'ruza") : null,
    availableFrom: r.available_from, deadline: r.deadline,
    submissionCount: Number(r.submission_count ?? 0),
    grantCount: Number(r.grant_count ?? 0),
    isActive: Number(r.is_active) === 1,
  })) })
})

/* ── GET /api/admin/oraliq/:id/students — oraliq nazorat bo'yicha guruhning
   to'liq ro'yxati: topshirgan / topshirmagan (muddat o'tgach 0) / qayta
   ochilgan. Qayta ochish o'zi /content/:id/retake-grants orqali. ── */
router.get("/oraliq/:id/students", requirePermission("retake", "view"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  const exam = Number.isFinite(id) ? await getTeacherContent(id) : null
  if (!exam || !((exam.type === "exam" && isControlExam(exam.controlType)) || isScoredControl(exam))) {
    res.status(404).json({ success: false, message: "Nazorat topilmadi" })
    return
  }
  const isMi = exam.controlType === MUSTAQIL_CONTROL
  const [roster, submissions, violations, allContent] = await Promise.all([
    getGroupRoster(exam.groupId, exam.subjectName).catch(() => []),
    listSubmissions(exam.id),
    getExamViolationsSummary(exam.id),
    listTeacherContent({ groupId: exam.groupId, subjectName: exam.subjectName }),
  ])
  // Ro'yxatdan tushib qolgan, lekin topshirgan talaba ham ko'rinsin
  const people = new Map<number, string>()
  for (const s of roster) people.set(s.studentUserId, s.fullName)
  for (const s of submissions) if (!people.has(s.studentUserId)) people.set(s.studentUserId, s.studentFullName)
  const ids = [...people.keys()]
  const [grants, cells, miScores, requests] = await Promise.all([
    getActiveGrantExpiries(exam.id),
    computePeriodCells(exam.groupId, exam.subjectName, allContent, ids),
    isMi ? computeMiScores(allContent, ids) : Promise.resolve(null),
    isScoredControl(exam) ? listReopenRequestsForContent(exam.id) : Promise.resolve([]),
  ])
  // O'qituvchi so'rovida turgan talabalar (admin tasdiqlashini kutmoqda)
  const pendingIds = new Set(requests.filter(r => r.status === "pending").flatMap(r => r.students.map(s => s.userId)))
  const slot = isMi ? "MI" : (["ON1", "ON2", "YN"] as PeriodKey[]).find((k) => pickPeriodExams(allContent)[k]?.id === exam.id) ?? null
  const subBy = new Map(submissions.map((s) => [s.studentUserId, s]))
  const violBy = new Map(violations.map((v) => [v.studentUserId, v.counts]))

  const students = sortByFullName(ids.map((userId) => {
    const sub = subBy.get(userId)
    // Mustaqil ish: jurnaldagi bali (o'z balliga nisbatan) — foizga aylantiriladi
    const miBall = miScores?.get(userId)?.[exam.id] ?? null
    const cell = isMi
      ? (miBall != null && exam.gradePoints ? { pct: (miBall / exam.gradePoints) * 100, source: !sub && miBall === 0 ? "absent" : "exam" } : null)
      : slot ? cells.get(userId)?.[slot as PeriodKey] ?? null : null
    return {
      userId,
      fullName: people.get(userId) ?? "",
      grade: sub?.grade ?? null,
      attemptsUsed: sub?.attemptsUsed ?? 0,
      submittedAt: sub?.submittedAt ?? null,
      passed: sub ? isExamPassed(sub.grade, exam.maxScore) : false,
      retakeGranted: grants.has(userId),
      retakeUntil: grants.get(userId) ?? null,
      reopenPending: pendingIds.has(userId),
      // Jurnaldagi qiymat (foiz) va manbasi — qo'lda yozilgan bo'lishi ham mumkin
      journalPct: cell?.pct ?? null,
      journalSource: cell?.source ?? null,
      violations: violBy.get(userId) ?? null,
    }
  }))

  const [[groupRow]] = await pool.query<RowDataPacket[]>("SELECT name FROM lms_groups WHERE id = ?", [exam.groupId])
  res.json({
    success: true,
    data: {
      exam: {
        id: exam.id, title: exam.title, subjectName: exam.subjectName,
        groupId: exam.groupId, groupName: groupRow?.name ? String(groupRow.name) : `Guruh ${exam.groupId}`,
        type: exam.type, controlType: exam.controlType, slot, maxScore: exam.maxScore, gradePoints: exam.gradePoints, gradePart: exam.gradePart, attemptsCount: exam.attemptsCount,
        availableFrom: exam.availableFrom, deadline: exam.deadline, status: exam.status,
        questionCount: exam.questionCount, isActive: exam.isActive,
      },
      // Oraliq / mustaqil ish: o'qituvchi so'rovi orqali ochiladi (mobil ilova shunga qaraydi)
      reopenByRequest: isScoredControl(exam),
      // Muddati tugagan bo'lsa admin o'zi ham ocha oladi — ruxsat muddati bilan (2026-12-23)
      directReopen: isScoredControl(exam) && exam.status === "closed",
      reopenMaxOpenDays: SECOND_RETAKE_MAX_OPEN_DAYS,
      reopenWindow: reopenWindow(exam.deadline),
      requests,
      students,
    },
  })
})

/* ── GET /api/admin/content/:id/submissions — pass/fail bilan barcha natijalar ── */
router.get("/content/:id/submissions", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  const content = Number.isFinite(id) ? await getTeacherContent(id) : null
  if (!content || !(content.type === "exam" || isScoredControl(content))) { res.status(404).json({ success: false, message: "Imtihon topilmadi" }); return }
  const submissions = await listSubmissions(content.id)
  res.json({ success: true, data: submissions.map(s => ({ ...s, passed: isExamPassed(s.grade, content.maxScore) })) })
})

/* ── POST /api/admin/content/:id/retake-grants — tanlangan (yiqilgan) talabalarga ruxsat ── */
router.post("/content/:id/retake-grants", requirePermission("retake", "create"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  const content = Number.isFinite(id) ? await getTeacherContent(id) : null
  if (!content || !(content.type === "exam" || isScoredControl(content))) { res.status(404).json({ success: false, message: "Imtihon topilmadi" }); return }
  const body = (req.body ?? {}) as { studentUserIds?: unknown; reason?: string; retakeUntil?: unknown }
  let ids = Array.isArray(body.studentUserIds) ? body.studentUserIds.map(Number).filter(Number.isFinite) : []
  if (!ids.length) { res.status(400).json({ success: false, message: "studentUserIds majburiy" }); return }

  // Oraliq / mustaqil ish: muddati tugagach admin so'rovsiz ham ochadi
  // (2026-12-23 — sayt ishlamagan kunlar uchun). Ruxsat muddati majburiy;
  // 1-bosqich bo'lib yoziladi — o'qituvchi so'raydigan 2-qayta topshirish
  // imkoniyati sarflanmaydi.
  const scored = isScoredControl(content)
  let expiresAt: Date | null = null
  // Yakuniy va oddiy testda muddat ixtiyoriy (Oraliqlar sahifasi doim yuboradi)
  if (body.retakeUntil != null || (scored && content.status === "closed")) {
    const until = parseRetakeUntil(body.retakeUntil)
    if (typeof until === "string") { res.status(400).json({ success: false, message: until }); return }
    expiresAt = until
  }
  if (scored) {
    if (content.status !== "closed") {
      res.status(409).json({ success: false, message: "Nazorat muddati hali tugamagan — qayta ochish shart emas" })
      return
    }
    // O'qituvchi so'rovida turganlar so'rovni tasdiqlash orqali ochiladi (ikki marta ochilmasin)
    const pending = new Set((await listReopenRequestsForContent(content.id))
      .filter((r) => r.status === "pending").flatMap((r) => r.students.map((s) => s.userId)))
    ids = ids.filter((sid) => !pending.has(sid))
    if (!ids.length) {
      res.status(409).json({ success: false, message: "Bu talabalar o'qituvchi so'rovida turibdi — «Qayta ochish so'rovlari»da tasdiqlang" })
      return
    }
  }

  const grantedBy = textVal(String(req.user?.fullName ?? ""), String(req.user?.username ?? ""))
  const granted = await grantRetakesForContent(content, ids, grantedBy || null, body.reason, { expiresAt })
  void logAudit(req, "retake.grant", "retake", String(id), {
    studentIds: ids, reason: body.reason ?? null, granted, retakeUntil: expiresAt ? expiresAt.toISOString() : null,
  })
  // O'qituvchi ham bilsin: ishlar kela boshlaydi, baholash kerak
  if (scored && granted > 0) {
    notifySafe({
      role: "employee",
      userId: content.teacherUserId,
      type: "system",
      title: "Admin nazoratni qayta ochdi",
      body: `${content.title} · ${content.subjectName} — ${granted} ta talabaga ochildi`,
      link: "/oqituvchi-kabineti/oraliq-nazorat",
      i18nKey: "adminReopened",
      i18nParams: { title: content.title, subject: content.subjectName, n: granted },
    })
  }
  res.json({ success: true, message: `${granted} ta talabaga qayta urinish ruxsati berildi` })
})

/* ── DELETE /api/admin/content/:id/retake-grants/:studentUserId — bekor qilish ── */
router.delete("/content/:id/retake-grants/:studentUserId", requirePermission("retake", "delete"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  const studentUserId = Number(req.params.studentUserId)
  if (!Number.isFinite(id) || !Number.isFinite(studentUserId)) { res.status(400).json({ success: false, message: "Noto'g'ri parametrlar" }); return }
  await revokeRetakeGrant(id, studentUserId)
  void logAudit(req, "retake.revoke", "retake", String(id), { studentUserId })
  res.json({ success: true, message: "Ruxsat bekor qilindi" })
})

/* ── GET /api/admin/reopen-requests — o'qituvchilarning oraliq / mustaqil
   ishni qayta ochish so'rovlari (status: pending | approved | rejected |
   cancelled | expired | all) ─────────────────────────────────────────── */
router.get("/reopen-requests", requirePermission("retake", "view"), async (req: AuthRequest, res: Response): Promise<void> => {
  const raw = typeof req.query.status === "string" ? req.query.status : "pending"
  const status: ReopenStatus | "all" = raw === "all" ? "all" : REOPEN_STATUSES.find((s) => s === raw) ?? "pending"
  const [data, pendingCount] = await Promise.all([listReopenRequests(status), countPendingReopenRequests()])
  res.json({ success: true, data, pendingCount, windowDays: REOPEN_WINDOW_DAYS, secondMaxOpenDays: SECOND_RETAKE_MAX_OPEN_DAYS })
})

/* ── PATCH /api/admin/reopen-requests/:id — tasdiqlash / rad etish.
   Tasdiqlansa so'rovdagi talabalarga bir martalik ruxsat yoziladi
   (o'tib bo'lganlar o'tkazib yuboriladi). Oddiy so'rov 5 kundan keyin
   tasdiqlanmaydi (2-qayta topshirishda chegara yo'q) — so'rov "muddati o'tdi" bo'ladi. ── */
router.patch("/reopen-requests/:id", requirePermission("retake", "create"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  const body = (req.body ?? {}) as { action?: string; note?: string; retakeUntil?: string }
  const action = body.action === "approve" || body.action === "reject" ? body.action : null
  if (!Number.isFinite(id) || !action) {
    res.status(400).json({ success: false, message: "action approve yoki reject bo'lishi kerak" })
    return
  }
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 1000) : null
  const reviewer = textVal(req.user?.fullName, req.user?.username) || "Admin"

  const request = await getReopenRequest(id)
  if (!request || request.status !== "pending") {
    res.status(409).json({ success: false, message: "So'rov topilmadi yoki allaqachon ko'rib chiqilgan" })
    return
  }
  const content = await getTeacherContent(request.contentId)
  if (!content) {
    res.status(404).json({ success: false, message: "Nazorat topilmadi" })
    return
  }

  let granted = 0
  const second = request.round === 2
  let retakeUntil: Date | null = null
  if (action === "approve") {
    if (!roundStillOpen(reopenWindow(content.deadline), request.round)) {
      await setReopenRequestStatus(id, "expired")
      res.status(409).json({
        success: false,
        message: second
          ? "Nazorat muddati uzaytirilgan — o'qituvchi oddiy qayta ochish so'rovini yuborsin"
          : `Qayta ochish muddati tugagan: nazorat muddatidan keyin ${REOPEN_WINDOW_DAYS} kun o'tdi`,
      })
      return
    }
    // Ruxsat qachongacha amal qilishini admin o'zi qo'yadi (ikkala bosqichda).
    // Mobil ilovaning hozirgi versiyasi muddat yubormaydi — oddiy so'rovda 3 kun.
    if (!second && body.retakeUntil == null) {
      retakeUntil = new Date(Date.now() + 3 * 24 * 60 * 60_000)
    } else {
      const until = parseRetakeUntil(body.retakeUntil)
      if (typeof until === "string") { res.status(400).json({ success: false, message: until }); return }
      retakeUntil = until
    }
    // Avval holat (bir vaqtda ikki admin bossa ham bir marta), keyin ruxsatlar
    if (!(await setReopenRequestStatus(id, "approved", { note, reviewer, retakeUntil }))) {
      res.status(409).json({ success: false, message: "So'rov allaqachon ko'rib chiqilgan" })
      return
    }
    granted = await grantRetakesForContent(content, request.students.map((s) => s.userId), reviewer, request.reason,
      { round: request.round, expiresAt: retakeUntil })
    await pool.query("UPDATE lms_reopen_requests SET granted_count = ? WHERE id = ?", [granted, id])
  } else if (!(await setReopenRequestStatus(id, "rejected", { note, reviewer }))) {
    res.status(409).json({ success: false, message: "So'rov allaqachon ko'rib chiqilgan" })
    return
  }
  void logAudit(req, action === "approve" ? "reopen.approve" : "reopen.reject", "retake", String(content.id), {
    requestId: id, round: request.round, studentIds: request.students.map((s) => s.userId), note, granted,
    retakeUntil: retakeUntil ? retakeUntil.toISOString() : null,
  })

  const approved = action === "approve"
  const params = { title: content.title, group: request.content.groupName, n: approved ? granted : request.students.length }
  const label = second ? "2-qayta topshirish so'rovi" : "Qayta ochish so'rovi"
  notifySafe({
    role: "employee",
    userId: request.teacherUserId,
    type: "system",
    title: approved ? `${label} tasdiqlandi` : `${label} rad etildi`,
    body: `${params.title} · ${params.group}${approved ? ` — ${granted} ta talabaga ochildi` : ""}${note ? ` — ${note}` : ""}`,
    link: "/oqituvchi-kabineti/oraliq-nazorat",
    i18nKey: second ? (approved ? "reopen2Approved" : "reopen2Rejected") : (approved ? "reopenApproved" : "reopenRejected"),
    i18nParams: params,
  })

  res.json({
    success: true,
    message: approved ? `Tasdiqlandi — ${granted} ta talabaga ${second ? "2-qayta topshirish ochildi" : "qayta ochildi"}` : "Rad etildi",
    data: { granted },
  })
})

/* ── E'lonlar (admin panel: yaratish/tahrirlash/o'chirish) ────────────── */
const ANNOUNCEMENT_MAX_BYTES = Number(process.env.ANNOUNCEMENT_MAX_BYTES || 300 * 1024 * 1024)
const ANNOUNCEMENT_BLOCKED_EXTENSIONS = new Set([".exe", ".bat", ".cmd", ".sh", ".msi", ".com", ".scr", ".ps1", ".vbs"])

function announcementCreatorId(req: AuthRequest): number {
  return req.user?.role === "employee" ? teacherUserId(req.user) : studentUserId(req.user)
}

function announcementCreatorName(req: AuthRequest): string {
  return textVal(String(req.user?.fullName ?? ""), String(req.user?.username ?? "")) || "Admin"
}

function validAudience(value: unknown): AnnouncementAudience | null {
  return value === "student" || value === "employee" || value === "all" ? value : null
}

/** Qo'shimcha sozlamalar (JSON tanasi yoki yuklash so'rovining query'si):
    kalit yuborilmagan — tegilmaydi; bo'sh sana/havola — olib tashlanadi.
    Noto'g'ri qiymat bo'lsa xato matni qaytadi. */
function parseAnnouncementOptions(src: Record<string, unknown>): AnnouncementOptions | string {
  const out: AnnouncementOptions = {}
  for (const key of ["startsAt", "endsAt"] as const) {
    if (src[key] === undefined) continue
    const raw = src[key] === null ? "" : String(src[key]).trim()
    if (!raw) { out[key] = null; continue }
    const date = new Date(raw)
    if (Number.isNaN(date.getTime())) return key === "startsAt" ? "Ochilish vaqti noto'g'ri" : "Tugash vaqti noto'g'ri"
    out[key] = date
  }
  for (const key of ["isImportant", "isDraft", "notify"] as const) {
    if (src[key] !== undefined) out[key] = src[key] === true || src[key] === "1" || src[key] === "true"
  }
  if (src.linkUrl !== undefined) {
    const raw = src.linkUrl === null ? "" : String(src.linkUrl).trim()
    if (!raw) out.linkUrl = null
    else {
      // "lms.sies.uz/..." ham qabul qilinadi; javascript: kabi sxemalar — yo'q
      const url = (() => { try { return new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`) } catch { return null } })()
      if (!url || !/^https?:$/.test(url.protocol) || !url.hostname.includes(".") || url.href.length > 1000) return "Havola noto'g'ri (https://... ko'rinishida bo'lsin)"
      out.linkUrl = url.href
    }
  }
  return out
}

const WINDOW_ORDER_ERROR = "Tugash vaqti ochilish vaqtidan keyin bo'lishi kerak"
function windowOrderInvalid(startsAt?: Date | string | null, endsAt?: Date | string | null): boolean {
  return !!startsAt && !!endsAt && new Date(endsAt).getTime() <= new Date(startsAt).getTime()
}

/** So'rov tanasidagi xom faylni diskka yozadi. Xato bo'lsa javobni o'zi
    yuboradi va null qaytaradi (yarim yozilgan fayl o'chiriladi). */
function receiveAnnouncementFile(req: AuthRequest, res: Response): Promise<{ file: AnnouncementFile; discard: () => void } | null> {
  return new Promise((resolve) => {
    const originalName = textVal(String(req.query.filename ?? ""), String(req.headers["x-file-name"] ?? "")) || "file"
    const ext = path.extname(originalName).toLowerCase()
    if (ext && ANNOUNCEMENT_BLOCKED_EXTENSIONS.has(ext)) {
      res.status(400).json({ success: false, message: "Bu turdagi fayl yuklab bo'lmaydi" })
      resolve(null)
      return
    }
    if (Number(req.headers["content-length"] || 0) > ANNOUNCEMENT_MAX_BYTES) {
      res.status(413).json({ success: false, message: "Fayl hajmi juda katta" })
      resolve(null)
      return
    }

    const mimeType = safeMimeType(originalName)
    const storedName = sanitizeAnnouncementFilename(originalName)
    const absolutePath = path.join(announcementUploadsDir(), storedName)
    const stream = fs.createWriteStream(absolutePath)
    const discard = () => fs.rm(absolutePath, { force: true }, () => undefined)
    let written = 0
    let done = false

    function fail(status: number, msg: string) {
      if (done) return
      done = true
      req.unpipe(stream)
      stream.destroy()
      discard()
      res.status(status).json({ success: false, message: msg })
      resolve(null)
    }

    req.on("data", (chunk: Buffer) => {
      written += chunk.length
      if (written > ANNOUNCEMENT_MAX_BYTES) fail(413, "Fayl hajmi juda katta")
    })
    req.on("error", () => fail(400, "Fayl yuklashda xatolik"))
    stream.on("error", () => fail(500, "Fayl saqlanmadi"))
    stream.on("finish", () => {
      if (done) return
      done = true
      resolve({
        file: {
          fileName: storedName,
          originalName,
          mimeType,
          size: written,
          relativePath: `announcements/${storedName}`,
          mediaKind: mediaKindFromMime(mimeType),
        },
        discard,
      })
    })
    req.pipe(stream)
  })
}

router.get("/announcements", adminOnly, async (_req: AuthRequest, res: Response) => {
  res.json({ success: true, data: await listAllAnnouncements() })
})

/** Yangi/yoqilgan e'lon xabari navbatdagi daqiqani kutmasin (xato bo'lsa rejalashtiruvchi qayta uradi) */
function notifyAnnouncementsSoon(): void {
  runAnnouncementNotifications().catch((err) => console.warn("[announcement] bildirishnoma:", (err as Error)?.message ?? err))
}

router.post("/announcements", requirePermission("announcements", "create"), async (req: AuthRequest, res: Response): Promise<void> => {
  const body = req.body || {}
  const audience = validAudience(body.audience)
  if (!audience) { res.status(400).json({ success: false, message: "audience noto'g'ri" }); return }
  const title = textVal(body.title)
  const message = textVal(body.message)
  if (!title && !message) { res.status(400).json({ success: false, message: "Sarlavha yoki matn kiritilishi kerak" }); return }
  const options = parseAnnouncementOptions(body)
  if (typeof options === "string") { res.status(400).json({ success: false, message: options }); return }
  if (windowOrderInvalid(options.startsAt, options.endsAt)) { res.status(400).json({ success: false, message: WINDOW_ORDER_ERROR }); return }

  const record = await createAnnouncement({
    title: title || undefined,
    message: message || undefined,
    audience,
    // Javob faqat xodimlardan so'raladi
    requireReply: audience === "employee" && body.requireReply === true,
    ...options,
    createdByUserId: announcementCreatorId(req),
    createdByName: announcementCreatorName(req),
  })
  void logAudit(req, "announcement.create", "announcements", String(record.id), { audience, requireReply: record.requireReply, startsAt: record.startsAt, endsAt: record.endsAt })
  res.status(201).json({ success: true, data: record })
  notifyAnnouncementsSoon()
})

router.post("/announcements/upload", requirePermission("announcements", "create"), async (req: AuthRequest, res: Response): Promise<void> => {
  const audience = validAudience(req.query.audience || req.headers["x-announcement-audience"])
  if (!audience) { res.status(400).json({ success: false, message: "audience noto'g'ri" }); return }
  const options = parseAnnouncementOptions(req.query as Record<string, unknown>)
  if (typeof options === "string") { res.status(400).json({ success: false, message: options }); return }
  if (windowOrderInvalid(options.startsAt, options.endsAt)) { res.status(400).json({ success: false, message: WINDOW_ORDER_ERROR }); return }

  const title = textVal(String(req.query.title ?? ""), String(req.headers["x-announcement-title"] ?? ""))
  const message = textVal(String(req.query.message ?? ""), String(req.headers["x-announcement-message"] ?? ""))
  const requireReply = audience === "employee" && String(req.query.requireReply ?? "") === "1"

  const received = await receiveAnnouncementFile(req, res)
  if (!received) return
  try {
    const record = await createAnnouncement({
      title: title || undefined,
      message: message || undefined,
      audience,
      requireReply,
      ...options,
      createdByUserId: announcementCreatorId(req),
      createdByName: announcementCreatorName(req),
      file: received.file,
    })
    void logAudit(req, "announcement.create", "announcements", String(record.id), { audience, hasFile: true, startsAt: record.startsAt, endsAt: record.endsAt })
    res.status(201).json({ success: true, data: record })
    notifyAnnouncementsSoon()
  } catch {
    received.discard()
    res.status(500).json({ success: false, message: "E'lon saqlanmadi" })
  }
})

/* ── PUT /api/admin/announcements/:id — tahrirlash. Yuborilgan maydonlargina
   o'zgaradi. removeFile — biriktirilgan faylni olib tashlash; resurface —
   e'lonni avval yopib qo'yganlarga ham yana ko'rsatish ────────────────── */
router.put("/announcements/:id", requirePermission("announcements", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  if (!Number.isFinite(id)) { res.status(400).json({ success: false, message: "Noto'g'ri ID" }); return }
  const body = req.body || {}
  const current = await getAnnouncement(id)
  if (!current) { res.status(404).json({ success: false, message: "E'lon topilmadi" }); return }

  const options = parseAnnouncementOptions(body)
  if (typeof options === "string") { res.status(400).json({ success: false, message: options }); return }
  const patch: Parameters<typeof updateAnnouncement>[1] = { ...options }
  if (typeof body.title === "string") patch.title = body.title.trim() || null
  if (typeof body.message === "string") patch.message = body.message.trim() || null
  const audience = validAudience(body.audience)
  if (body.audience !== undefined) {
    if (!audience) { res.status(400).json({ success: false, message: "audience noto'g'ri" }); return }
    patch.audience = audience
  }
  if (typeof body.requireReply === "boolean") patch.requireReply = body.requireReply
  // Javob talabi faqat xodimlarga e'londa ma'noli
  if ((patch.audience ?? current.audience) !== "employee") patch.requireReply = false

  const startsAt = patch.startsAt === undefined ? current.startsAt : patch.startsAt
  const endsAt = patch.endsAt === undefined ? current.endsAt : patch.endsAt
  if (windowOrderInvalid(startsAt, endsAt)) { res.status(400).json({ success: false, message: WINDOW_ORDER_ERROR }); return }
  const removeFile = body.removeFile === true && !!current.file
  const hasTitle = patch.title === undefined ? current.title : patch.title
  const hasMessage = patch.message === undefined ? current.message : patch.message
  if (!hasTitle && !hasMessage && (removeFile || !current.file)) {
    res.status(400).json({ success: false, message: "Sarlavha, matn yoki fayldan kamida bittasi bo'lishi kerak" })
    return
  }

  const resurface = body.resurface === true
  if (resurface && (patch.notify ?? current.notify)) patch.renotify = true
  await updateAnnouncement(id, patch)
  if (removeFile) await replaceAnnouncementFile(id, null)
  if (resurface) await clearAnnouncementDismissals(id)
  void logAudit(req, "announcement.update", "announcements", String(id), { ...patch, ...(removeFile ? { removeFile } : {}), ...(resurface ? { resurface } : {}) })
  res.json({ success: true, data: await getAnnouncement(id) })
  notifyAnnouncementsSoon()
})

/* ── POST /api/admin/announcements/:id/file — biriktirilgan faylni almashtirish ── */
router.post("/announcements/:id/file", requirePermission("announcements", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  if (!Number.isFinite(id)) { res.status(400).json({ success: false, message: "Noto'g'ri ID" }); return }
  if (!(await getAnnouncement(id))) { res.status(404).json({ success: false, message: "E'lon topilmadi" }); return }
  const received = await receiveAnnouncementFile(req, res)
  if (!received) return
  try {
    const record = await replaceAnnouncementFile(id, received.file)
    if (!record) throw new Error("E'lon topilmadi")
    void logAudit(req, "announcement.file", "announcements", String(id), { fileName: received.file.originalName, size: received.file.size })
    res.json({ success: true, data: record })
  } catch {
    received.discard()
    res.status(500).json({ success: false, message: "Fayl saqlanmadi" })
  }
})

/* ── GET /api/admin/announcements/:id/replies — e'longa yozilgan javoblar ── */
router.get("/announcements/:id/replies", adminOnly, async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  if (!Number.isFinite(id)) { res.status(400).json({ success: false, message: "Noto'g'ri ID" }); return }
  res.json({ success: true, data: await listAnnouncementReplies(id) })
})

router.patch("/announcements/:id/toggle", requirePermission("announcements", "edit"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  if (!Number.isFinite(id)) { res.status(400).json({ success: false, message: "Noto'g'ri ID" }); return }
  const record = await toggleAnnouncementActive(id)
  if (!record) { res.status(404).json({ success: false, message: "E'lon topilmadi" }); return }
  void logAudit(req, "announcement.toggle", "announcements", String(id), { isActive: record.isActive })
  res.json({ success: true, data: record })
  if (record.isActive) notifyAnnouncementsSoon()
})

router.delete("/announcements/:id", requirePermission("announcements", "delete"), async (req: AuthRequest, res: Response): Promise<void> => {
  const id = Number(req.params.id)
  if (!Number.isFinite(id)) { res.status(400).json({ success: false, message: "Noto'g'ri ID" }); return }
  const removed = await deleteAnnouncement(id)
  if (!removed) { res.status(404).json({ success: false, message: "E'lon topilmadi" }); return }
  void logAudit(req, "announcement.delete", "announcements", String(id))
  res.json({ success: true, message: "E'lon o'chirildi" })
})

export default router
