import { Router, Response, Request } from "express"
import { authMiddleware, AuthRequest } from "../middleware/auth"
import { notificationOwnerOf } from "../services/notificationStore"
import { isPushEnabled, isValidPushToken, registerPushToken, unregisterPushToken } from "../services/pushService"

/* Mobil ilova push tokenlari. Ro'yxatdan o'tkazish — kirgan foydalanuvchi
   (egasi rol + ID, bildirishnomalar bilan bir xil). O'chirish — token
   bo'yicha, tokensiz chaqiruv ham ishlaydi: ilovadan chiqishda sessiya
   kaliti allaqachon o'chgan bo'lishi mumkin, token esa qurilmaning sirri. */

const router = Router()

router.post("/unregister", async (req: Request, res: Response): Promise<void> => {
  const token = (req.body as { token?: unknown } | undefined)?.token
  if (!isValidPushToken(token)) { res.status(400).json({ success: false, message: "Token noto'g'ri" }); return }
  try {
    await unregisterPushToken(token)
    res.json({ success: true })
  } catch {
    res.status(500).json({ success: false, message: "Saqlanmadi" })
  }
})

router.use(authMiddleware)

router.post("/register", async (req: AuthRequest, res: Response): Promise<void> => {
  const body = (req.body ?? {}) as { token?: unknown; platform?: unknown; lang?: unknown }
  if (!isValidPushToken(body.token)) { res.status(400).json({ success: false, message: "Token noto'g'ri" }); return }
  const owner = notificationOwnerOf(req)
  if (!owner.userId) { res.status(400).json({ success: false, message: "Foydalanuvchi aniqlanmadi" }); return }
  const platform = body.platform === "ios" ? "ios" : "android"
  const lang = typeof body.lang === "string" && /^[a-z-]{2,8}$/i.test(body.lang) ? body.lang : null
  try {
    await registerPushToken(owner, body.token, platform, lang)
    res.json({ success: true, enabled: isPushEnabled() })
  } catch {
    res.status(500).json({ success: false, message: "Saqlanmadi" })
  }
})

export default router
