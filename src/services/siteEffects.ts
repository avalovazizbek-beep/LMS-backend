import type { RowDataPacket } from "mysql2"
import { pool } from "./db"

/* Qishki bezak (qor yog'ishi): admin «Sozlamalar»da yoqadi/o'chiradi va
   tezligini belgilaydi. Kirish sahifasida ham kerak bo'lgani uchun tokensiz
   o'qiladi (routes/site.ts) — shuning uchun javob qisqa muddat xotirada turadi. */

export const WINTER_KEYS = ["winter_enabled", "winter_speed"] as const
export type WinterKey = (typeof WINTER_KEYS)[number]
export const WINTER_SPEED_DEFAULT = 5

/* Yangi o'zbek alifbosi (O‘→Ö, G‘→Ğ, Sh→Ş, Ch→Ç): yoqilsa sayt o'zbek
   (lotin) tilida yangi alifboda ko'rinadi, yozilgan so'zlar ham almashadi
   (frontend: lib/newAlphabet.ts, components/NewAlphabetLayer.tsx). */
export const ALPHABET_KEY = "alphabet_new_latin"

/** Ochiq javobga (kirish sahifasida ham) kiradigan sozlama kalitlari */
export const SITE_EFFECT_KEYS: readonly string[] = [...WINTER_KEYS, ALPHABET_KEY]

export function isSiteEffectKey(key: string): boolean {
  return SITE_EFFECT_KEYS.includes(key)
}

export interface SiteEffects {
  winter: { enabled: boolean; /** 1 (juda sekin) — 10 (juda tez) */ speed: number }
  alphabet: { newLatin: boolean }
}

export function isWinterKey(key: string): key is WinterKey {
  return (WINTER_KEYS as readonly string[]).includes(key)
}

/** Saqlanadigan qiymat yoki null (noto'g'ri) */
export function normalizeWinterValue(key: WinterKey, value: string): string | null {
  if (key === "winter_enabled") return value === "0" || value === "false" || value === "" ? "0" : "1"
  const n = Number(value)
  return Number.isInteger(n) && n >= 1 && n <= 10 ? String(n) : null
}

const CACHE_MS = 30_000
let cached: { at: number; data: SiteEffects } | null = null

export function resetSiteEffectsCache(): void {
  cached = null
}

export async function getSiteEffects(): Promise<SiteEffects> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.data
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT key_name, value FROM lms_settings WHERE key_name IN (?)", [SITE_EFFECT_KEYS]
  )
  const map = new Map(rows.map((r) => [String(r.key_name), String(r.value)]))
  const data: SiteEffects = {
    winter: {
      enabled: map.get("winter_enabled") === "1",
      speed: Number(normalizeWinterValue("winter_speed", map.get("winter_speed") ?? "") ?? WINTER_SPEED_DEFAULT),
    },
    alphabet: { newLatin: map.get(ALPHABET_KEY) === "1" },
  }
  cached = { at: Date.now(), data }
  return data
}
