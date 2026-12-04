import crypto from "crypto"
import fs from "fs"
import type { RowDataPacket } from "mysql2"
import { pool } from "./db"

/**
 * Mobil ilovaga push bildirishnoma (Firebase Cloud Messaging, HTTP v1).
 *
 * Yoqish: Firebase konsolidagi "Service account" kaliti (JSON) serverga
 * qo'yiladi va .env'da FCM_SERVICE_ACCOUNT_FILE=/yo'l/kalit.json. Kalit
 * bo'lmasa servis o'chiq — bildirishnomalar faqat saytdagi/ilovadagi
 * "qo'ng'iroqcha"da turadi, hech qanday xato chiqmaydi.
 *
 * Har bir lms_notifications yozuvi (notificationStore) egasining barcha
 * qurilmalariga yuboriladi. Yaroqsiz (o'chirilgan ilova) tokenlar FCM
 * javobiga qarab jadvaldan olib tashlanadi.
 */

interface ServiceAccount {
  project_id: string
  client_email: string
  private_key: string
  token_uri?: string
}

export interface PushOwner {
  role: string
  userId: number
}

export interface PushMessage {
  title: string
  body?: string | null
  link?: string | null
  /** Bir xil tag'li bildirishnoma telefonda oldingisining o'rnini egallaydi */
  tag?: string | null
}

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token"

let account: ServiceAccount | null | undefined
let accessToken: { value: string; expiresAt: number } | null = null

function loadAccount(): ServiceAccount | null {
  if (account !== undefined) return account
  account = null
  const file = String(process.env.FCM_SERVICE_ACCOUNT_FILE ?? "").trim()
  if (!file) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ServiceAccount> // nosemgrep — yo'l faqat .env'dan
    if (parsed.project_id && parsed.client_email && parsed.private_key) {
      account = { project_id: parsed.project_id, client_email: parsed.client_email, private_key: parsed.private_key, token_uri: parsed.token_uri }
    } else {
      console.warn("[push] FCM kalit faylida project_id / client_email / private_key yo'q")
    }
  } catch (err) {
    console.warn("[push] FCM kalit fayli o'qilmadi:", (err as { message?: string })?.message ?? err)
  }
  return account
}

export function isPushEnabled(): boolean {
  return loadAccount() !== null
}

const b64url = (input: Buffer | string) => Buffer.from(input).toString("base64url")

async function getAccessToken(sa: ServiceAccount): Promise<string> {
  if (accessToken && accessToken.expiresAt - 60_000 > Date.now()) return accessToken.value
  const now = Math.floor(Date.now() / 1000)
  const tokenUri = sa.token_uri || DEFAULT_TOKEN_URI
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))
  const claims = b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: tokenUri, iat: now, exp: now + 3600 }))
  const signature = crypto.createSign("RSA-SHA256").update(`${header}.${claims}`).sign(sa.private_key)
  const assertion = `${header}.${claims}.${b64url(signature)}`
  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    signal: AbortSignal.timeout(15_000),
  })
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string }
  if (!res.ok || !data.access_token) throw new Error(`FCM token olinmadi: ${data.error ?? res.status}`)
  accessToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 }
  return accessToken.value
}

/** FCM javobi: token endi yaroqsizmi (ilova o'chirilgan / token yangilangan) */
function isDeadToken(status: number, body: unknown): boolean {
  if (status === 404) return true
  const error = (body as { error?: { status?: string; details?: { errorCode?: string }[] } })?.error
  const code = error?.details?.find((d) => d?.errorCode)?.errorCode
  return code === "UNREGISTERED" || (status === 400 && code === "INVALID_ARGUMENT" && /token/i.test(JSON.stringify(error ?? "")))
}

async function sendToToken(sa: ServiceAccount, token: string, message: PushMessage): Promise<"ok" | "dead" | "error"> {
  const auth = await getAccessToken(sa)
  const title = message.title.slice(0, 200)
  const body = (message.body ?? "").slice(0, 900)
  const data: Record<string, string> = { title, body }
  if (message.link) data.link = message.link
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        token,
        notification: { title, body },
        data,
        android: {
          priority: "HIGH",
          notification: { channel_id: "default", sound: "default", ...(message.tag ? { tag: message.tag.slice(0, 64) } : {}) },
        },
      },
    }),
    signal: AbortSignal.timeout(15_000),
  })
  if (res.ok) return "ok"
  const payload = await res.json().catch(() => null)
  if (res.status === 401) accessToken = null
  return isDeadToken(res.status, payload) ? "dead" : "error"
}

export async function pushToOwner(owner: PushOwner, message: PushMessage): Promise<void> {
  const sa = loadAccount()
  if (!sa || !owner.userId) return
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT token FROM lms_push_tokens WHERE user_role = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 10",
    [owner.role, owner.userId]
  )
  for (const r of rows) {
    const token = String(r.token)
    const result = await sendToToken(sa, token, message).catch((err) => {
      console.warn("[push] yuborilmadi:", (err as { message?: string })?.message ?? err)
      return "error" as const
    })
    if (result === "dead") await pool.query("DELETE FROM lms_push_tokens WHERE token = ?", [token]).catch(() => undefined)
  }
}

// Yig'iladigan xabarlar (masalan 30 ta topshiriq) telefonni har safar
// jiringlatmasin: bir egaga bir guruh bo'yicha 10 daqiqada bittadan ko'p emas
const GROUP_THROTTLE_MS = 10 * 60 * 1000
const lastGroupPush = new Map<string, number>()

/** Xato bo'lsa asosiy amalni to'xtatmaydi (push — qo'shimcha). */
export function pushSafe(owner: PushOwner, message: PushMessage, groupKey?: string | null): void {
  if (!isPushEnabled()) return
  if (groupKey) {
    const key = `${owner.role}:${owner.userId}:${groupKey}`
    const last = lastGroupPush.get(key) ?? 0
    if (Date.now() - last < GROUP_THROTTLE_MS) return
    lastGroupPush.set(key, Date.now())
    if (lastGroupPush.size > 20_000) lastGroupPush.clear()
  }
  pushToOwner(owner, message).catch((err) => {
    console.warn("[push] xato:", (err as { message?: string })?.message ?? err)
  })
}

const TOKEN_RE = /^[A-Za-z0-9_:\-.]{20,255}$/

export function isValidPushToken(token: unknown): token is string {
  return typeof token === "string" && TOKEN_RE.test(token)
}

/** Qurilma tokenini egaga yozadi (boshqa hisobda bo'lsa — shu hisobga ko'chadi) */
export async function registerPushToken(owner: PushOwner, token: string, platform: string, lang: string | null): Promise<void> {
  await pool.query(
    `INSERT INTO lms_push_tokens (user_role, user_id, token, platform, lang) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE user_role = VALUES(user_role), user_id = VALUES(user_id), platform = VALUES(platform), lang = VALUES(lang)`,
    [owner.role, owner.userId, token, platform.slice(0, 16), lang ? lang.slice(0, 8) : null]
  )
}

export async function unregisterPushToken(token: string): Promise<void> {
  await pool.query("DELETE FROM lms_push_tokens WHERE token = ?", [token])
}
