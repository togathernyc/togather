/**
 * SMS blast cap (MAX_SMS_BLAST_RECIPIENTS) for event invites and event text
 * blasts. One client call must never text more than 50 people: over the cap
 * the mutation throws a readable ConvexError and writes / schedules nothing.
 *
 * Run with: cd apps/convex && pnpm test __tests__/sms-blast-cap.test.ts
 */

import { vi, expect, test, describe, afterEach } from "vitest";

vi.mock("jose", () => ({
  jwtVerify: vi.fn(async (token: string) => {
    const match = token.match(/^test-token-(.+)$/);
    if (!match) throw new Error("Invalid token");
    return { payload: { userId: match[1], type: "access" } };
  }),
  SignJWT: vi.fn(() => ({
    setProtectedHeader: vi.fn().mockReturnThis(),
    setIssuedAt: vi.fn().mockReturnThis(),
    setExpirationTime: vi.fn().mockReturnThis(),
    sign: vi.fn().mockResolvedValue("mock-signed-token"),
  })),
  decodeJwt: vi.fn((token: string) => {
    const match = token.match(/^test-token-(.+)$/);
    if (!match) return null;
    return { userId: match[1], type: "access" };
  }),
}));

import { convexTest } from "convex-test";
import schema from "../schema";
import type { Id } from "../_generated/dataModel";
import { api } from "../_generated/api";
import { modules } from "../test.setup";
import { MAX_SMS_BLAST_RECIPIENTS } from "@togather/shared/config";

process.env.JWT_SECRET = "test-jwt-secret-for-unit-tests-minimum-32-chars";

afterEach(() => {
  vi.useRealTimers();
});

interface World {
  meetingId: Id<"meetings">;
  memberIds: Id<"users">[];
  leaderToken: string;
}

/** A group with a leader, `memberCount` phone-holding members and an event. */
async function setup(
  t: ReturnType<typeof convexTest>,
  memberCount: number,
): Promise<World> {
  return await t.run(async (ctx) => {
    const ts = Date.now();
    const communityId = await ctx.db.insert("communities", {
      name: "Cap Community", slug: "cap", isPublic: true, createdAt: ts, updatedAt: ts,
    });
    const groupTypeId = await ctx.db.insert("groupTypes", {
      communityId, name: "General", slug: "general", isActive: true, displayOrder: 0, createdAt: ts,
    });
    const groupId = await ctx.db.insert("groups", {
      communityId, name: "Cap Group", groupTypeId, isArchived: false, createdAt: ts, updatedAt: ts,
    });
    const leaderId = await ctx.db.insert("users", {
      firstName: "Leader", lastName: "Cap", phone: "+15550000000", createdAt: ts, updatedAt: ts,
    });
    await ctx.db.insert("groupMembers", {
      groupId, userId: leaderId, role: "leader", joinedAt: ts, notificationsEnabled: true,
    });

    const memberIds: Id<"users">[] = [];
    for (let i = 0; i < memberCount; i++) {
      const userId = await ctx.db.insert("users", {
        firstName: `Member${i}`,
        lastName: "Cap",
        phone: `+1555100${String(i).padStart(4, "0")}`,
        createdAt: ts,
        updatedAt: ts,
      });
      await ctx.db.insert("groupMembers", {
        groupId, userId, role: "member", joinedAt: ts, notificationsEnabled: true,
      });
      memberIds.push(userId);
    }

    const meetingId = await ctx.db.insert("meetings", {
      groupId,
      title: "Cap Event",
      scheduledAt: ts + 86400000,
      status: "scheduled",
      meetingType: 1,
      createdAt: ts,
      rsvpEnabled: true,
      rsvpOptions: [
        { id: 1, label: "Going", enabled: true },
        { id: 2, label: "Maybe", enabled: true },
        { id: 3, label: "Can't Go", enabled: true },
      ],
      visibility: "group",
      shortId: "cap123",
    });

    return { meetingId, memberIds, leaderToken: `test-token-${leaderId}` };
  });
}

async function countInvites(t: ReturnType<typeof convexTest>, meetingId: Id<"meetings">) {
  return t.run(async (ctx) =>
    (await ctx.db
      .query("eventInvites")
      .withIndex("by_meeting", (q) => q.eq("meetingId", meetingId))
      .collect()).length,
  );
}

async function scheduledCount(t: ReturnType<typeof convexTest>, name: string) {
  return t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter((j) =>
      String(j.name).includes(name),
    ).length,
  );
}

describe("SMS blast cap", () => {
  test("the cap is 50", () => {
    expect(MAX_SMS_BLAST_RECIPIENTS).toBe(50);
  });

  describe("eventInvites.initiate", () => {
    test("refuses more than 50 recipients and writes nothing", async () => {
      const t = convexTest(schema, modules);
      const w = await setup(t, MAX_SMS_BLAST_RECIPIENTS + 1);

      await expect(
        t.mutation(api.functions.eventInvites.initiate, {
          token: w.leaderToken,
          meetingId: w.meetingId,
          recipientUserIds: w.memberIds,
        }),
      ).rejects.toThrow(/at most 50 people at a time/);

      expect(await countInvites(t, w.meetingId)).toBe(0);
      expect(await scheduledCount(t, "eventInvites")).toBe(0);
    });

    test("allows exactly 50 recipients", async () => {
      vi.useFakeTimers();
      const t = convexTest(schema, modules);
      const w = await setup(t, MAX_SMS_BLAST_RECIPIENTS);

      const result = await t.mutation(api.functions.eventInvites.initiate, {
        token: w.leaderToken,
        meetingId: w.meetingId,
        recipientUserIds: w.memberIds,
      });

      expect(result.invited).toBe(MAX_SMS_BLAST_RECIPIENTS);
      expect(await countInvites(t, w.meetingId)).toBe(MAX_SMS_BLAST_RECIPIENTS);
    });

    test("duplicate ids don't count twice toward the cap", async () => {
      vi.useFakeTimers();
      const t = convexTest(schema, modules);
      const w = await setup(t, MAX_SMS_BLAST_RECIPIENTS);

      const result = await t.mutation(api.functions.eventInvites.initiate, {
        token: w.leaderToken,
        meetingId: w.meetingId,
        recipientUserIds: [...w.memberIds, w.memberIds[0]],
      });
      expect(result.invited).toBe(MAX_SMS_BLAST_RECIPIENTS);
    });
  });

  describe("eventInvites.reinvite", () => {
    async function seedOldInvites(t: ReturnType<typeof convexTest>, w: World) {
      await t.run(async (ctx) => {
        const meeting = await ctx.db.get(w.meetingId);
        const group = await ctx.db.get(meeting!.groupId);
        const old = Date.now() - 3 * 86400000;
        for (const recipientUserId of w.memberIds) {
          await ctx.db.insert("eventInvites", {
            meetingId: w.meetingId,
            groupId: meeting!.groupId,
            communityId: group!.communityId,
            sentById: recipientUserId,
            recipientUserId,
            channels: ["push", "sms"],
            status: "sent",
            inviteRound: 1,
            lastSentAt: old,
            createdAt: old,
          });
        }
      });
    }

    test("refuses more than 50 recipients and changes nothing", async () => {
      const t = convexTest(schema, modules);
      const w = await setup(t, MAX_SMS_BLAST_RECIPIENTS + 1);
      await seedOldInvites(t, w);

      await expect(
        t.mutation(api.functions.eventInvites.reinvite, {
          token: w.leaderToken,
          meetingId: w.meetingId,
          recipientUserIds: w.memberIds,
        }),
      ).rejects.toThrow(/at most 50 people at a time/);

      const rounds = await t.run(async (ctx) =>
        (await ctx.db.query("eventInvites").collect()).map((i) => i.inviteRound),
      );
      expect(rounds.every((r) => r === 1)).toBe(true);
      expect(await scheduledCount(t, "eventInvites")).toBe(0);
    });

    test("allows exactly 50 recipients", async () => {
      vi.useFakeTimers();
      const t = convexTest(schema, modules);
      const w = await setup(t, MAX_SMS_BLAST_RECIPIENTS);
      await seedOldInvites(t, w);

      const result = await t.mutation(api.functions.eventInvites.reinvite, {
        token: w.leaderToken,
        meetingId: w.meetingId,
        recipientUserIds: w.memberIds,
      });
      expect(result.reinvited).toBe(MAX_SMS_BLAST_RECIPIENTS);
    });
  });

  describe("eventBlasts.initiate", () => {
    async function rsvpAll(t: ReturnType<typeof convexTest>, w: World) {
      await t.run(async (ctx) => {
        const ts = Date.now();
        for (const userId of w.memberIds) {
          await ctx.db.insert("meetingRsvps", {
            meetingId: w.meetingId, userId, rsvpOptionId: 1, createdAt: ts, updatedAt: ts,
          });
        }
      });
    }

    test("refuses an SMS blast when more than 50 people RSVP'd", async () => {
      const t = convexTest(schema, modules);
      const w = await setup(t, MAX_SMS_BLAST_RECIPIENTS + 1);
      await rsvpAll(t, w);

      await expect(
        t.mutation(api.functions.eventBlasts.initiate, {
          token: w.leaderToken,
          meetingId: w.meetingId,
          message: "Hello",
          channels: ["sms"],
        }),
      ).rejects.toThrow(/at most 50 people at a time/);
      expect(await scheduledCount(t, "eventBlasts")).toBe(0);
    });

    test("Can't Go RSVPs don't count toward the cap", async () => {
      const t = convexTest(schema, modules);
      const w = await setup(t, MAX_SMS_BLAST_RECIPIENTS + 5);
      await t.run(async (ctx) => {
        const ts = Date.now();
        for (const [i, userId] of w.memberIds.entries()) {
          await ctx.db.insert("meetingRsvps", {
            meetingId: w.meetingId,
            userId,
            rsvpOptionId: i < MAX_SMS_BLAST_RECIPIENTS ? 1 : 3,
            createdAt: ts,
            updatedAt: ts,
          });
        }
      });

      const result = await t.mutation(api.functions.eventBlasts.initiate, {
        token: w.leaderToken,
        meetingId: w.meetingId,
        message: "Hello",
        channels: ["sms"],
      });
      expect(result.success).toBe(true);
      expect(await scheduledCount(t, "eventBlasts")).toBe(1);
    });

    test("push-only blasts are not capped", async () => {
      const t = convexTest(schema, modules);
      const w = await setup(t, MAX_SMS_BLAST_RECIPIENTS + 1);
      await rsvpAll(t, w);

      const result = await t.mutation(api.functions.eventBlasts.initiate, {
        token: w.leaderToken,
        meetingId: w.meetingId,
        message: "Hello",
        channels: ["push"],
      });
      expect(result.success).toBe(true);
    });
  });
});
