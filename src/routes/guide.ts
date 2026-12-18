import { Router, type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express"
import express from "express"
import fs from "fs"
import path from "path"

/* ── /api/guide — «Qo'llanma» bo'limi (sayt bo'yicha video va matnli qo'llanma) ──
   Fayllar git'da emas, saqlash diskida turadi (video ~17 MB × 12):
     <LOCAL_RESOURCE_STORAGE>/qollanma/<rol>/manifest.json
     <LOCAL_RESOURCE_STORAGE>/qollanma/<rol>/NN.mp4, NN.vtt, NN.pdf, NN-poster.jpg, NN-k.jpg
   GUIDE_STORAGE bilan boshqa joy ko'rsatish mumkin.
   Qo'llanmada faqat o'ylab topilgan namunaviy ma'lumot bor, shuning uchun
   ochiq: <video>/<img> teglari Authorization sarlavhasini yubora olmaydi.

     GET /api/guide/:role             — manifest (bo'limlar ro'yxati va matni)
     GET /api/guide/media/:role/:file — video, subtitr, PDF, rasmlar (Range bilan) */

const GUIDE_ROOT = path.resolve(
  process.env.GUIDE_STORAGE ||
  path.join(process.env.LOCAL_RESOURCE_STORAGE || path.join(process.cwd(), "storage"), "qollanma"),
)
const ROLES = new Set(["oqituvchi", "talaba"])

const router = Router()

const cache = new Map<string, { mtimeMs: number; data: unknown }>()

router.get("/:role", (req, res) => {
  const role = String(req.params.role)
  if (!ROLES.has(role)) { res.status(404).json({ success: false, message: "Bunday qo'llanma yo'q" }); return }
  const file = path.join(GUIDE_ROOT, role, "manifest.json")
  let stat: fs.Stats
  try { stat = fs.statSync(file) } catch {
    res.json({ success: true, data: { items: [] } })
    return
  }
  try {
    const hit = cache.get(file)
    if (!hit || hit.mtimeMs !== stat.mtimeMs) {
      cache.set(file, { mtimeMs: stat.mtimeMs, data: JSON.parse(fs.readFileSync(file, "utf8")) })
    }
    res.setHeader("Cache-Control", "no-cache")
    res.json({ success: true, data: cache.get(file)!.data })
  } catch (err) {
    console.error("[guide] manifest o'qilmadi:", file, (err as Error).message)
    res.status(500).json({ success: false, message: "Qo'llanmani o'qib bo'lmadi" })
  }
})

router.use("/media", express.static(GUIDE_ROOT, {
  index: false,
  dotfiles: "deny",
  fallthrough: false,
  maxAge: "1d",
  setHeaders: (res) => res.setHeader("X-Content-Type-Options", "nosniff"),
}))
// Topilmagan/taqiqlangan fayl — jim 404/403 (pm2 xatolar logini to'ldirmasin)
router.use("/media", ((err: { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err?.status === 403 ? 403 : 404).end()
}) as ErrorRequestHandler)

export default router
