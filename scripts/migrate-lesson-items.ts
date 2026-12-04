/**
 * Eski "Fan resursi yaratish" formasi (/xodim/fan-resurslari/yaratish —
 * 2026-12-04 da mavzular sahifasiga yo'naltirildi) saqlagan type='lesson'
 * yozuvlarini oddiy mavzuga aylantirish. Ular mavzuga bog'lanmagani
 * (topic_key yo'q) uchun talabalarga ko'rinmasdi.
 *
 * Har bir yozuv uchun:
 *  - fan nomi guruhdagi haqiqiy nomga moslanadi (qo'lda yozilgan
 *    "Oz'bekistonning…" → HEMIS jadvalidagi nom; tutuq belgisi va harf
 *    katta-kichikligi farqi hisobga olinmaydi);
 *  - shu guruh/fan/mashg'ulot turida shu nomli mavzu bo'lsa — fayl o'sha
 *    mavzuga qo'shiladi (unda shu turdagi fayl bo'lmasa), bo'lmasa yangi
 *    mavzu yaratiladi;
 *  - faylli yozuvning O'ZI (id, uuid, fayl o'zgarmaydi) mavzu qismiga
 *    aylanadi: hujjat/taqdimot → "theory", video → "video_lesson",
 *    audio → "audio"; faylsiz, faqat havolali → "uchrashuv";
 *  - fayli ham, havolasi ham yo'q yozuv bo'sh mavzuga aylanadi — o'qituvchi
 *    o'z ro'yxatida ko'rib faylni yuklay oladi (bo'sh mavzu talabaning
 *    ketma-ketlik zanjirini to'smaydi).
 * Mavzu kaliti yozuv yaratilgan vaqtdan olinadi — talabada mavzu xronologik
 * joyiga tushadi (talaba yetib kelgan mavzular qayta yopilmaydi).
 *
 * Avval faqat KO'RISH (hech narsa o'zgarmaydi):
 *   npx ts-node -P scripts/tsconfig.json scripts/migrate-lesson-items.ts
 * Keyin bajarish:
 *   npx ts-node -P scripts/tsconfig.json scripts/migrate-lesson-items.ts --apply
 */
import "dotenv/config"
import path from "path"
import type mysql from "mysql2/promise"
import { pool } from "../src/services/db"
import { createTeacherContent } from "../src/services/teachingStore"

const apply = process.argv.includes("--apply")

async function rows(sql: string, params: unknown[] = []) {
  const [r] = await pool.query<mysql.RowDataPacket[]>(sql, params)
  return r
}

/** Solishtirish uchun: katta-kichik harf, bo'shliq va tutuq belgilari (‘ ’ ʻ ʼ ` ') farqisiz */
const norm = (s: string | null | undefined) =>
  (s ?? "").toLowerCase().replace(/[‘’ʻʼ`´'"“”]/g, "").replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim()

function trainingTypeOf(lesson: mysql.RowDataPacket): string | null {
  const raw = String(lesson.training_type || lesson.kind || "")
  if (/ma.?ruza/i.test(raw)) return "Ma'ruza"
  if (/amaliy/i.test(raw)) return "Amaliyot"
  return null
}

const VIDEO = new Set([".mp4", ".webm", ".mov", ".mkv", ".avi"])
const AUDIO = new Set([".mp3", ".wav", ".m4a", ".ogg", ".aac"])

function kindForFile(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase()
  if (VIDEO.has(ext)) return "video_lesson"
  if (AUDIO.has(ext)) return "audio"
  return "theory"
}

/** Guruhdagi haqiqiy fan nomi: HEMIS jadvali > o'qituvchining HEMIS fanlari > guruhdagi boshqa kontent */
async function canonicalSubject(groupId: number, teacherId: number, name: string): Promise<{ name: string; found: boolean }> {
  const key = norm(name)
  const score = new Map<string, number>()
  const add = (candidate: unknown, weight: number) => {
    const s = String(candidate ?? "").trim()
    if (s && norm(s) === key) score.set(s, (score.get(s) ?? 0) + weight)
  }
  for (const r of await rows("SELECT DISTINCT subject_name AS s FROM lms_teacher_schedule WHERE group_id = ?", [groupId])) add(r.s, 100000)
  for (const r of await rows("SELECT subject_name AS s FROM lms_teacher_subjects WHERE user_id = ?", [teacherId])) add(r.s, 10000)
  for (const r of await rows(
    "SELECT subject_name AS s, COUNT(*) AS n FROM lms_teacher_content WHERE group_id = ? AND type <> 'lesson' GROUP BY subject_name",
    [groupId]
  )) add(r.s, Number(r.n))
  const best = Array.from(score.entries()).sort((a, b) => b[1] - a[1])[0]
  return best ? { name: best[0], found: true } : { name: name.trim(), found: false }
}

async function hasFileRow(contentId: number, relativePath: unknown): Promise<{ has: boolean; firstName: string }> {
  if (relativePath) {
    const [r] = await rows("SELECT original_name, file_name FROM lms_teacher_content WHERE id = ?", [contentId])
    return { has: true, firstName: String(r?.original_name || r?.file_name || "") }
  }
  const files = await rows("SELECT original_name, file_name FROM lms_teacher_content_files WHERE content_id = ? ORDER BY id LIMIT 1", [contentId])
  return files.length ? { has: true, firstName: String(files[0].original_name || files[0].file_name || "") } : { has: false, firstName: "" }
}

async function topicHasKind(topicKey: string, kind: string): Promise<boolean> {
  const r = await rows(
    `SELECT c.id FROM lms_teacher_content c
      WHERE c.topic_key = ? AND c.type = 'mavzu' AND c.kind = ?
        AND (c.relative_path IS NOT NULL OR EXISTS (SELECT 1 FROM lms_teacher_content_files f WHERE f.content_id = c.id))
      LIMIT 1`,
    [topicKey, kind]
  )
  return r.length > 0
}

async function uniqueTopicKey(subject: string, groupId: number, ms: number): Promise<string> {
  for (let t = ms; ; t++) {
    const key = `${subject}__${groupId}__${t}`
    if (!(await rows("SELECT 1 FROM lms_teacher_content WHERE topic_key = ? LIMIT 1", [key])).length) return key
  }
}

async function main() {
  const lessons = await rows(
    `SELECT id, teacher_user_id, group_id, subject_name, title, kind, training_type, relative_path, original_name,
            meeting_link, available_from, deadline, is_active, created_at
       FROM lms_teacher_content WHERE type = 'lesson' ORDER BY created_at, id`
  )
  console.log(`type='lesson' yozuvlar: ${lessons.length}${apply ? "" : "  (KO'RISH rejimi — hech narsa o'zgarmaydi)"}\n`)

  const summary = { newTopic: 0, joined: 0, emptyTopic: 0, skipped: 0, failed: 0 }

  for (const l of lessons) {
    const id = Number(l.id)
    const groupId = Number(l.group_id)
    const teacherId = Number(l.teacher_user_id)
    const tt = trainingTypeOf(l)
    const subject = await canonicalSubject(groupId, teacherId, String(l.subject_name))
    const file = await hasFileRow(id, l.relative_path)
    const link = String(l.meeting_link ?? "").trim()
    const partKind = file.has ? kindForFile(file.firstName) : link ? "uchrashuv" : null

    // Shu guruh/fan/turda shu nomli mavzu bormi (har qanday o'qituvchi)
    const markers = (await rows(
      `SELECT id, topic_key, title, subject_name, training_type FROM lms_teacher_content
        WHERE type = 'mavzu' AND kind = 'topic' AND group_id = ? AND topic_key IS NOT NULL`,
      [groupId]
    )).filter((m) =>
      norm(m.subject_name) === norm(subject.name) && norm(m.title) === norm(l.title) && norm(m.training_type) === norm(tt))
    const existing = markers[0]

    const head = `#${id} [guruh ${groupId}] ${subject.name}${subject.name !== String(l.subject_name).trim() ? ` (avval: "${l.subject_name}")` : ""}` +
      `${subject.found ? "" : "  ⚠ fan nomi guruh jadvalida topilmadi — o'zgarmaydi"}\n    "${String(l.title).slice(0, 90)}" · ${tt ?? "tur yo'q"} · ` +
      `${file.has ? `fayl: ${file.firstName}` : link ? `havola: ${link}` : "fayl yo'q"}${Number(l.is_active) ? "" : " · nofaol"}`

    let action: string
    try {
      if (existing && !partKind) {
        action = `o'tkazib yuborildi — guruhda shu nomli mavzu bor (#${existing.id}), bu yozuvda fayl yo'q`
        summary.skipped++
      } else if (existing && partKind && partKind !== "uchrashuv" && (await topicHasKind(String(existing.topic_key), partKind))) {
        action = `o'tkazib yuborildi — mavjud mavzu #${existing.id} da "${partKind}" fayli allaqachon bor (takror)`
        summary.skipped++
      } else if (existing && partKind) {
        action = `mavjud mavzu #${existing.id} ga "${partKind}" qismi sifatida qo'shiladi`
        if (apply) {
          await pool.query(
            `UPDATE lms_teacher_content SET type = 'mavzu', kind = ?, training_type = ?, topic_key = ?, subject_name = ?, resource_type = NULL
              WHERE id = ? AND type = 'lesson'`,
            [partKind, existing.training_type ?? tt, existing.topic_key, existing.subject_name, id]
          )
        }
        summary.joined++
      } else {
        const created = new Date(l.created_at as Date).getTime()
        const topicKey = await uniqueTopicKey(subject.name, groupId, Number.isFinite(created) ? created : Date.now())
        if (partKind) {
          action = `yangi mavzu yaratiladi, yozuv uning "${partKind}" qismiga aylanadi`
          if (apply) {
            await createTeacherContent({
              type: "mavzu",
              kind: "topic",
              teacherUserId: teacherId,
              groupId,
              subjectName: subject.name,
              topicKey,
              title: String(l.title),
              trainingType: tt,
              availableFrom: new Date(l.available_from as Date).toISOString(),
              deadline: l.deadline ? new Date(l.deadline as Date).toISOString() : null,
            })
            await pool.query(
              `UPDATE lms_teacher_content SET type = 'mavzu', kind = ?, training_type = ?, topic_key = ?, subject_name = ?, resource_type = NULL
                WHERE id = ? AND type = 'lesson'`,
              [partKind, tt, topicKey, subject.name, id]
            )
          }
          summary.newTopic++
        } else {
          action = "bo'sh mavzuga aylanadi (o'qituvchi faylni keyin yuklaydi)"
          if (apply) {
            await pool.query(
              `UPDATE lms_teacher_content SET type = 'mavzu', kind = 'topic', training_type = ?, topic_key = ?, subject_name = ?, resource_type = NULL
                WHERE id = ? AND type = 'lesson'`,
              [tt, topicKey, subject.name, id]
            )
          }
          summary.emptyTopic++
        }
      }
    } catch (e) {
      action = `XATO: ${(e as Error).message}`
      summary.failed++
    }
    console.log(`${head}\n    → ${action}\n`)
  }

  console.log(
    `Jami: yangi mavzu ${summary.newTopic}, mavjud mavzuga qo'shildi ${summary.joined}, bo'sh mavzu ${summary.emptyTopic}, ` +
    `o'tkazib yuborildi ${summary.skipped}${summary.failed ? `, XATO ${summary.failed}` : ""}`
  )
  if (!apply && lessons.length) console.log("\nBajarish uchun shu buyruqni oxiriga --apply qo'shib qayta ishga tushiring.")
}

main()
  .catch((e) => { console.error("Xato:", (e as Error).message); process.exitCode = 1 })
  .finally(() => pool.end())
