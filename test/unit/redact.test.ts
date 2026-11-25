import { describe, expect, test } from "bun:test"
import { redactUrls } from "../../src/redact"

describe("redactUrls", () => {
  test("removes user and password", () => {
    expect(redactUrls("clone https://user:secret@github.com/a/b.git failed")).toBe(
      "clone https://github.com/a/b.git failed",
    )
  })

  test("removes a password that contains @", () => {
    expect(redactUrls("https://user:p@ss@example.com/repo")).toBe("https://example.com/repo")
  })

  test("removes a token-only userinfo and keeps the rest of the message", () => {
    expect(redactUrls("a https://x-access-token:ghp_abc@github.com/a/b.git b ssh://git@host/x")).toBe(
      "a https://github.com/a/b.git b ssh://host/x",
    )
  })

  test("leaves URLs without userinfo and plain text alone", () => {
    const text = "file:///tmp/repo.git and https://example.com/a@b and git@github.com:a/b.git"
    expect(redactUrls(text)).toBe(text)
  })
})
