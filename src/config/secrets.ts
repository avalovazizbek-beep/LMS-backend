/* Maxfiy kalitlar bir joyda.
   Ilgari JWT_SECRET .env da bo'lmasa kod "secret" so'zini kalit sifatida
   ishlatardi — kod ochiq (GitHub), shuning uchun bunday tokenni har kim
   soxtalashtira olardi (admin tokeni ham). Endi JWT_SECRET bo'lmasa, juda
   qisqa yoki oddiy bo'lsa server umuman ishga tushmaydi.
   Qolgan kalitlar alohida berilmasa JWT_SECRET'ning o'zi ishlatiladi
   (productionda har birini alohida berish tavsiya etiladi). */

const MIN_LENGTH = 16
const WEAK_VALUES = new Set([
  "secret",
  "changeme",
  "change-me",
  "jwt_secret",
  "your_jwt_secret",
  "insecure-dev-key",
  "lms_super_secret_key_2024",
])

function requireSecret(name: string): string {
  const value = (process.env[name] || "").trim()
  if (value.length < MIN_LENGTH || WEAK_VALUES.has(value.toLowerCase())) {
    throw new Error(
      `[config] ${name} .env faylida yo'q, ${MIN_LENGTH} belgidan qisqa yoki oddiy qiymat — ` +
        "server xavfsizlik uchun ishga tushirilmadi. Masalan: openssl rand -hex 32"
    )
  }
  return value
}

function secretOr(name: string, fallback: string): string {
  const value = (process.env[name] || "").trim()
  if (!value) return fallback
  if (WEAK_VALUES.has(value.toLowerCase())) {
    throw new Error(`[config] ${name} juda oddiy qiymat — server ishga tushirilmadi`)
  }
  return value
}

export const JWT_SECRET = requireSecret("JWT_SECRET")
export const MEETING_JWT_SECRET = secretOr("MEETING_JWT_SECRET", JWT_SECRET)
/** hemis_users.password_enc va Telegram sozlamalarini shifrlash kaliti */
export const HEMIS_CREDENTIALS_KEY = secretOr("HEMIS_CREDENTIALS_KEY", JWT_SECRET)
export const ZOOM_STATE_SECRET = secretOr("ZOOM_STATE_SECRET", JWT_SECRET)
export const GOOGLE_STATE_SECRET = secretOr("GOOGLE_STATE_SECRET", JWT_SECRET)
