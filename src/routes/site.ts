import { Router, Request, Response } from "express"
import { getSiteEffects } from "../services/siteEffects"

/* ── GET /api/site/effects — sayt bezaklari (qor). Tokensiz: kirish sahifasi
   ham o'qiydi; ichida maxfiy narsa yo'q ─────────────────────────────── */
const router = Router()

router.get("/effects", async (_req: Request, res: Response): Promise<void> => {
  res.setHeader("Cache-Control", "no-store")
  try {
    res.json({ success: true, data: await getSiteEffects() })
  } catch {
    // Bezak — ikkinchi darajali: baza ishlamasa ham sahifa bezaksiz ochilaveradi
    res.json({ success: true, data: { winter: { enabled: false, speed: 5 }, alphabet: { newLatin: false } } })
  }
})

export default router
