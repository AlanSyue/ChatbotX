import { beforeEach, describe, expect, test, vi } from "vitest"

const instagramGet = vi.hoisted(() => vi.fn())

vi.mock("../src/lib/http-client", () => ({
  instagramBusinessClient: { get: instagramGet },
}))

const { getUserProfile } = await import("../src/apis/user")

const props = () =>
  ({
    psid: "igsid-1",
    includeAvatar: false,
    ctx: {
      auth: {
        tokens: { accessToken: "page-token" },
        metadata: { version: "v23.0" },
      },
    },
  }) as never

const firstNameFor = async (profile: Record<string, unknown>) => {
  instagramGet.mockResolvedValue({ id: "igsid-1", ...profile })
  return (await getUserProfile(props())).firstName
}

describe("Instagram getUserProfile firstName", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test("uses the display name when Instagram returns one", async () => {
    expect(
      await firstNameFor({ name: "Ada Lovelace", username: "ada_l" }),
    ).toBe("Ada Lovelace")
  })

  // The display name is optional on Instagram; the @handle always exists.
  test("falls back to the username when the name is missing", async () => {
    expect(await firstNameFor({ username: "ada_l" })).toBe("ada_l")
  })

  // Meta returns "" (not `undefined`) for some nameless accounts, so `??`
  // would not catch this case.
  test("falls back to the username when the name is an empty string", async () => {
    expect(await firstNameFor({ name: "", username: "ada_l" })).toBe("ada_l")
  })

  test("falls back to the username when the name is only whitespace", async () => {
    expect(await firstNameFor({ name: "   ", username: "ada_l" })).toBe("ada_l")
  })

  // No placeholder: leaving `firstName` undefined keeps the contact eligible
  // for the next profile refresh.
  test("leaves firstName undefined when neither name nor username is usable", async () => {
    expect(await firstNameFor({ name: "", username: "" })).toBeUndefined()
  })
})
