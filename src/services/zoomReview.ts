import crypto from "crypto"
import jwt from "jsonwebtoken"
import type { NextFunction, Request, Response } from "express"
import { addTeacherGroups, upsertGroups } from "./teachingStore"

/* ── Zoom Marketplace tekshiruvchilari uchun test hisobi ───────────────
   Zoom reviewerlari HEMIS hisobiga ega emas, lekin ilovani (avtorizatsiya,
   har bir scope, meeting yaratish, uzish) o'zlari sinab ko'rishi shart.
   Shu sabab login+parol bilan kiriladigan BITTA o'qituvchi hisobi bor:
     ZOOM_REVIEW_LOGIN            — masalan zoom.reviewer
     ZOOM_REVIEW_PASSWORD_SHA256  — parolning sha256 hex qiymati (64 belgi)
   Ikkalasi ham bo'lmasa — funksiya butunlay o'chiq (login 404, eski
   tokenlar 401). Ko'rib chiqish tugagach .env'dan olib tashlash kifoya.

   Hisob real ma'lumotdan ajratilgan:
   - id'lar HEMIS'da hech qachon uchramaydigan diapazonda (9501/9601 kabi
     demo id'lar real talabalar bilan to'qnashgan edi);
   - yagona guruhi — talabasiz "qum quti" guruh;
   - HEMIS'ga hech qanday so'rov ketmaydi va faqat Profil/Meeting hamda
     o'z sandbox guruhidagi o'qituvchi sahifalari ochiq (zoomReviewGuard).
   Shu hisob Google Play tekshiruvchisiga ham beriladi: mobil ilovadagi
   "Demo sign-in" xuddi shu /review-login'ga murojaat qiladi. ───────── */

const JWT_SECRET = process.env.JWT_SECRET || "secret"
const REVIEW_LOGIN = (process.env.ZOOM_REVIEW_LOGIN || "").trim().toLowerCase()
const REVIEW_PASSWORD_SHA256 = (process.env.ZOOM_REVIEW_PASSWORD_SHA256 || "").trim().toLowerCase()

export const ZOOM_REVIEW_TEACHER_ID = 990000001
export const ZOOM_REVIEW_GROUP_ID = 990000101
export const ZOOM_REVIEW_GROUP_NAME = "ZOOM-M-TEST (Zoom review sandbox)"
const ZOOM_REVIEW_HEMIS_TOKEN = "zoom-review"
const ZOOM_REVIEW_FULL_NAME = "Zoom Reviewer (test teacher)"

export function isZoomReviewEnabled(): boolean {
  return !!REVIEW_LOGIN && /^[0-9a-f]{64}$/.test(REVIEW_PASSWORD_SHA256)
}

function sha256(text: string): Buffer {
  return crypto.createHash("sha256").update(text, "utf8").digest()
}

/** Login va parolni alohida tekshiradi — xato bo'lsa logga qaysi biri mos
 *  kelmagani yoziladi (parolning o'zi hech qachon yozilmaydi). Parol chetidagi
 *  bo'sh joy/yangi qator kesiladi: tekshiruvchi uni Zoom eslatmasidan nusxa
 *  oladi, test parolida esa bo'sh joy yo'q. */
export function checkZoomReviewCredentials(login: string, password: string): { ok: boolean; loginOk: boolean; passwordOk: boolean } {
  if (!isZoomReviewEnabled()) return { ok: false, loginOk: false, passwordOk: false }
  const loginOk = crypto.timingSafeEqual(sha256(login.trim().toLowerCase()), sha256(REVIEW_LOGIN))
  const passwordOk = crypto.timingSafeEqual(sha256(password.trim()), Buffer.from(REVIEW_PASSWORD_SHA256, "hex"))
  return { ok: loginOk && passwordOk, loginOk, passwordOk }
}

/* Parol tanlash hujumiga qarshi: bitta IP'dan 15 daqiqada 10 ta xato urinish */
const FAIL_WINDOW_MS = 15 * 60 * 1000
const MAX_FAILS = 10
const failures = new Map<string, { count: number; resetAt: number }>()

export function zoomReviewLoginBlocked(ip: string): boolean {
  const entry = failures.get(ip)
  if (!entry) return false
  if (Date.now() > entry.resetAt) {
    failures.delete(ip)
    return false
  }
  return entry.count >= MAX_FAILS
}

export function recordZoomReviewFailure(ip: string): void {
  const entry = failures.get(ip)
  if (!entry || Date.now() > entry.resetAt) failures.set(ip, { count: 1, resetAt: Date.now() + FAIL_WINDOW_MS })
  else entry.count += 1
}

function reviewEmployeeProfile() {
  return {
    id: ZOOM_REVIEW_TEACHER_ID,
    first_name: "Zoom",
    second_name: "Reviewer",
    third_name: "",
    full_name: ZOOM_REVIEW_FULL_NAME,
    short_name: ZOOM_REVIEW_FULL_NAME,
    employee_id_number: "ZOOM-REVIEW",
    department: { id: 0, name: "Zoom Marketplace review (test account)" },
    staffPosition: { id: 0, name: "Teacher (test account)" },
    // faqat ko'rsatish uchun — reviewer interfeysni inglizcha ko'radi
    employeeType: { id: 0, name: "Teacher" },
    employeeStatus: { id: 0, name: "Active" },
    active: true,
  }
}

/** Sandbox guruhni va uni test o'qituvchiga biriktirishni kafolatlaydi
 *  (har login'da — kimdir bazadan o'chirib yuborgan bo'lsa ham tiklanadi). */
export async function ensureZoomReviewSandbox(): Promise<void> {
  await upsertGroups([{ id: ZOOM_REVIEW_GROUP_ID, name: ZOOM_REVIEW_GROUP_NAME }])
  await addTeacherGroups(ZOOM_REVIEW_TEACHER_ID, [ZOOM_REVIEW_GROUP_ID])
}

export function signZoomReviewToken(): string {
  return jwt.sign(
    {
      id: ZOOM_REVIEW_TEACHER_ID,
      userId: ZOOM_REVIEW_TEACHER_ID,
      hemisToken: ZOOM_REVIEW_HEMIS_TOKEN,
      zoomReview: true,
      role: "employee",
      isEmployee: true,
      username: ZOOM_REVIEW_FULL_NAME,
      fullName: ZOOM_REVIEW_FULL_NAME,
      hemisLogin: REVIEW_LOGIN,
      teacherGroupIds: [ZOOM_REVIEW_GROUP_ID],
      employeeType: "O'qituvchi",
      employeeProfile: reviewEmployeeProfile(),
    },
    JWT_SECRET,
    { expiresIn: "7d" }
  )
}

/* ── Test hisobi uchun ochiq API'lar ────────────────────────────────────
   Zoom oqimi (Profil → ulash/uzish, Meeting → yaratish/boshlash), sahifa
   qobig'i (header, bildirishnomalar) va Google Play tekshiruvchisi mobil
   ilovada ko'radigan o'qituvchi sahifalari (Fanlar, Baholash, Jadval,
   Davomat jurnali, Kirish tarixi) — bular hammasi o'qituvchi id'si yoki
   uning guruhlari bo'yicha cheklangan, test hisobida esa yagona guruh —
   talabasiz sandbox. Qolgan hamma narsa — talabalar, rasmlar, admin,
   baho/davomat yozish — 403. ────────────────────────────────────────── */
const ALLOWED: Array<[method: string, path: RegExp]> = [
  ["*", /^\/integrations\/zoom(\/|$)/],
  ["GET", /^\/integrations\/google\/status$/],
  ["*", /^\/meetings(\/|$)/],
  ["GET", /^\/teaching\/(groups|exam-settings|certificate|certificate\/template|schedule|grading-pending|content|attendance\/month|grade-journal)$/],
  ["POST", /^\/teaching\/certificate\/seen$/],
  ["GET", /^\/auth\/(me|login-history)$/],
  ["POST", /^\/auth\/(heartbeat|logout)$/],
  ["GET", /^\/admin\/check$/],
  ["*", /^\/notifications(\/|$)/],
  ["GET", /^\/photos\/me$/],
]

/* HEMIS'ga yoki real foydalanuvchilarga tegadigan, lekin ilova ochilishi
   uchun kerak bo'lgan GET'lar — test hisobiga bo'sh javob (HEMIS'ga
   "zoom-review" soxta tokeni bilan so'rov ketmaydi; real e'lon, so'rovnoma
   va murojaatlar tashqi tekshiruvchiga ko'rinmaydi). */
const EMPTY_LIST_GET: RegExp[] = [
  /^\/hemis\//,
  /^\/teaching\/groups-by-year$/,
  /^\/announcements\/(mine|guide)$/,
  /^\/surveys\/my$/,
  /^\/support\/(conversations|teachers)$/,
]
export const ZOOM_REVIEW_SUBJECT = "Demo subject (review sandbox)"

/** So'rovdagi guruh id'lari (query: groupId/group, body: groupId/groupIds) —
 *  test hisobi faqat o'z sandbox guruhiga murojaat qila oladi. */
function touchesForeignGroup(req: Request): boolean {
  const ids: unknown[] = []
  for (const key of ["groupId", "group"]) {
    const v = req.query?.[key]
    if (v !== undefined && v !== "") ids.push(v)
  }
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {}
  if (body.groupId !== undefined && body.groupId !== null) ids.push(body.groupId)
  if (Array.isArray(body.groupIds)) ids.push(...body.groupIds)
  return ids.some((id) => Number(id) !== ZOOM_REVIEW_GROUP_ID)
}

function isAllowed(method: string, path: string): boolean {
  return ALLOWED.some(([m, re]) => (m === "*" || m === method) && re.test(path))
}

function rawToken(req: Request): string | null {
  const header = req.headers.authorization
  if (header?.startsWith("Bearer ")) return header.slice(7)
  return typeof req.query?.token === "string" ? req.query.token : null
}

function isReviewToken(raw: string | null): boolean {
  if (!raw) return false
  try {
    const payload = jwt.verify(raw, JWT_SECRET) as { zoomReview?: boolean }
    return payload.zoomReview === true
  } catch {
    return false // yaroqsiz token — authMiddleware o'zi rad etadi
  }
}

/** server.ts'da `/api` ostidagi barcha route'lardan OLDIN ulanadi. */
export function zoomReviewGuard(req: Request, res: Response, next: NextFunction): void {
  if (!isReviewToken(rawToken(req))) {
    next()
    return
  }
  if (!isZoomReviewEnabled()) {
    res.status(401).json({ success: false, message: "Test account is disabled" })
    return
  }
  // Header'dagi ism va Profil kartasi — HEMIS'ga so'ramasdan
  if (req.method === "GET" && req.path === "/hemis/employee-me") {
    res.json({ success: true, data: reviewEmployeeProfile(), source: "zoom-review" })
    return
  }
  if (req.method === "GET") {
    if (req.path === "/surveys/my/pending-count") {
      res.json({ success: true, count: 0 })
      return
    }
    if (EMPTY_LIST_GET.some((re) => re.test(req.path))) {
      res.json({ success: true, data: [], source: "zoom-review" })
      return
    }
    // Fan tanlovi bo'sh qolmasin; HEMIS'ga zaxira so'rov ham ketmasin
    if (req.path === "/teaching/my-subjects") {
      const ok = touchesForeignGroup(req) ? [] : [{ groupId: ZOOM_REVIEW_GROUP_ID, subjectName: ZOOM_REVIEW_SUBJECT }]
      res.json({ success: true, data: ok })
      return
    }
  }
  if (!isAllowed(req.method, req.path)) {
    res.status(403).json({ success: false, message: "Not available for the test account" })
    return
  }
  // Faqat sandbox guruh — real guruh ma'lumoti ko'rinmasin, real guruh
  // talabalariga "yangi dars" bildirishnomasi ketib qolmasin
  if (touchesForeignGroup(req)) {
    res.status(403).json({ success: false, message: "The test account can use only its sandbox group" })
    return
  }
  next()
}
