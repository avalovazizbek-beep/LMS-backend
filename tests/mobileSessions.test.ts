import "./setup"
import test from "node:test"
import assert from "node:assert/strict"
import { mobileUserKey } from "../src/services/mobileSessions"

test("mobileUserKey: rol va id dan barqaror kalit", () => {
  assert.equal(mobileUserKey({ role: "student", userId: 12345 }), "student:12345")
  assert.equal(mobileUserKey({ role: "employee", id: "678" }), "employee:678")
  assert.equal(mobileUserKey({ role: "employee", hemisLogin: "ali" }), "employee:ali")
})

test("mobileUserKey: noma'lum rol yoki id bo'lmasa — null", () => {
  assert.equal(mobileUserKey({ role: "admin", id: 1 }), null)
  assert.equal(mobileUserKey({ role: "student" }), null)
  assert.equal(mobileUserKey({ role: "student", id: "  " }), null)
})
