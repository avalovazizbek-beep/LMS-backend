import { stubDb, token, startApp } from "./helpers"
import { test } from "node:test"
import assert from "node:assert/strict"
import adminRoutes from "../src/routes/admin"

/* Admin muddati tugagan oraliq / mustaqil ishni o'qituvchi so'rovisiz ochadi
   (2026-12-23): ruxsat muddati majburiy, 1-bosqich bo'lib yoziladi,
   o'tgan va so'rovda turgan talabalar o'tkazib yuboriladi. */

const DAY = 86_400_000
const sqlDate = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ")

async function run(opts: { deadline: number; ids: number[]; until?: string; passed?: number[]; pending?: number[] }) {
  const grants: { student: number; round: number; expires: unknown }[] = []
  const notified: string[] = []
  const content = {
    id: 7, uuid: "u", type: "assignment", control_type: "mustaqil", teacher_user_id: 55, group_id: 3,
    subject_name: "Makroiqtisodiyot 2", title: "2-mustaqil ish", available_from: sqlDate(Date.now() - 20 * DAY),
    deadline: sqlDate(opts.deadline), max_score: 5, grade_points: 5, is_active: 1,
    created_at: sqlDate(Date.now() - 20 * DAY), updated_at: sqlDate(Date.now() - 20 * DAY),
  }
  stubDb((sql, params) => {
    if (/INSERT INTO lms_exam_retake_grants/.test(sql)) {
      grants.push({ student: Number(params[1]), round: Number(params[4]), expires: params[5] })
      return []
    }
    if (/FROM lms_exam_retake_grants g/.test(sql)) {
      const g = grants.find((x) => x.student === Number(params[1]))
      return g ? [{ id: 1, content_id: 7, student_user_id: g.student, status: "active", granted_at: sqlDate(Date.now()), retake_round: g.round, expires_at: g.expires }] : []
    }
    if (/FROM lms_submissions/.test(sql)) {
      return (opts.passed ?? []).map((id) => ({ id, content_id: 7, student_user_id: id, student_full_name: "T", grade: 5, attempts_used: 1, submitted_at: sqlDate(Date.now() - 12 * DAY) }))
    }
    if (/FROM lms_reopen_requests/.test(sql)) {
      return /WHERE r.content_id/.test(sql) && opts.pending ? [{
        id: 1, content_id: 7, teacher_user_id: 55, status: "pending", retake_round: 2, group_id: 3, deadline: content.deadline,
        created_at: sqlDate(Date.now()), students: JSON.stringify(opts.pending.map((userId) => ({ userId, fullName: "T" }))),
      }] : []
    }
    if (/lms_permissions/.test(sql)) return [{ lms_role: "admin" }]
    if (/FROM lms_teacher_content WHERE id/.test(sql)) return [content]
    if (/notification/i.test(sql)) { notified.push(JSON.stringify(params)); return [] }
    return []
  })
  const app = await startApp((a) => a.use("/api/admin", adminRoutes))
  try {
    const res = await fetch(`${app.base}/api/admin/content/7/retake-grants`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token({ id: 1, role: "admin", hemisId: "999", username: "admin", fullName: "Admin" })}` },
      body: JSON.stringify({ studentUserIds: opts.ids, retakeUntil: opts.until }),
    })
    const body = await res.json() as { message: string }
    await new Promise((r) => setTimeout(r, 50))
    return { status: res.status, message: body.message, grants, notified }
  } finally { await app.close() }
}

const ended = Date.now() - 11 * DAY
const until = new Date(Date.now() + 3 * DAY).toISOString()

test("muddati tugagan mustaqil ishni admin o'zi ochadi", async () => {
  const r = await run({ deadline: ended, ids: [1, 2, 3, 4], until, passed: [3], pending: [4] })
  assert.equal(r.status, 200, r.message)
  assert.deepEqual(r.grants.map((g) => [g.student, g.round]), [[1, 1], [2, 1]])
  assert.ok(r.grants.every((g) => g.expires), "ruxsat muddati yozilgan")
  assert.ok(r.notified.some((n) => n.includes("retakeGrantedUntil")), "talabaga xabar")
  assert.ok(r.notified.some((n) => n.includes("adminReopened")), "o'qituvchiga xabar")
})

test("ruxsat muddati yo'q, o'tgan yoki juda uzoq — ochilmaydi", async () => {
  for (const u of [undefined, new Date(Date.now() - DAY).toISOString(), new Date(Date.now() + 40 * DAY).toISOString()]) {
    const r = await run({ deadline: ended, ids: [1], until: u })
    assert.equal(r.status, 400)
    assert.equal(r.grants.length, 0)
  }
})

test("muddati tugamagan nazorat yoki faqat so'rovdagi talabalar — 409", async () => {
  assert.equal((await run({ deadline: Date.now() + DAY, ids: [1], until })).status, 409)
  assert.equal((await run({ deadline: ended, ids: [4], until, pending: [4] })).status, 409)
})

/** O'qituvchi so'rovini tasdiqlash: 1 — oddiy (5 kun ichida), 2 — 2-qayta topshirish */
async function approve(round: 1 | 2, retakeUntil?: string) {
  const deadline = sqlDate(Date.now() - (round === 1 ? 2 : 11) * DAY)
  const grants: { round: number; expires: string }[] = []
  const reqRow = {
    id: 9, content_id: 7, teacher_user_id: 55, status: "pending", retake_round: round, group_id: 3, title: "MI", deadline,
    created_at: sqlDate(Date.now()), students: JSON.stringify([{ userId: 1, fullName: "T" }]),
  }
  stubDb((sql, params) => {
    if (/INSERT INTO lms_exam_retake_grants/.test(sql)) { grants.push({ round: Number(params[4]), expires: String(params[5]) }); return [] }
    if (/FROM lms_exam_retake_grants g/.test(sql)) return grants.map((g) => ({ id: 1, content_id: 7, student_user_id: 1, status: "active", granted_at: deadline, retake_round: g.round, expires_at: g.expires }))
    if (/UPDATE lms_reopen_requests/.test(sql)) return { affectedRows: 1 } as unknown as Record<string, unknown>[]
    if (/FROM lms_reopen_requests/.test(sql)) return [reqRow]
    if (/lms_permissions/.test(sql)) return [{ lms_role: "admin" }]
    if (/FROM lms_teacher_content WHERE id/.test(sql)) {
      return [{ id: 7, type: "assignment", control_type: "mustaqil", teacher_user_id: 55, group_id: 3, subject_name: "F", title: "MI", available_from: sqlDate(Date.now() - 20 * DAY), deadline, max_score: 5, created_at: deadline, updated_at: deadline }]
    }
    return []
  })
  const app = await startApp((a) => a.use("/api/admin", adminRoutes))
  try {
    const res = await fetch(`${app.base}/api/admin/reopen-requests/9`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${token({ id: 1, role: "admin", hemisId: "999", username: "admin" })}` },
      body: JSON.stringify({ action: "approve", retakeUntil }),
    })
    return { status: res.status, grants }
  } finally { await app.close() }
}

test("so'rovni tasdiqlash: ikkala bosqichda ham ruxsat muddatli", async () => {
  for (const round of [1, 2] as const) {
    const r = await approve(round, until)
    assert.equal(r.status, 200)
    assert.equal(r.grants[0].round, round)
    assert.match(r.grants[0].expires, /^\d{4}-/)
    assert.equal((await approve(round, new Date(Date.now() - DAY).toISOString())).status, 400)
  }
  // Mobil ilova muddat yubormaydi: oddiy so'rov — 3 kun, 2-qayta — rad
  assert.match((await approve(1)).grants[0].expires, /^\d{4}-/)
  assert.equal((await approve(2)).status, 400)
})
