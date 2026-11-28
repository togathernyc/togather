/**
 * MAX_SMS_BLAST_RECIPIENTS on the scheduling SMS fan-outs:
 *   - publishing (`markPublished`) refuses when more than 50 unconfirmed
 *     assignments would each get a request text, and leaves the plan a draft;
 *   - role-removal notices (`notifyRoleRemovals`) skip the texts entirely
 *     over the cap instead of texting the first 50.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../../schema";
import { modules } from "../../test.setup";
import { generateTokens } from "../../lib/auth";
import { api, internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { MAX_SMS_BLAST_RECIPIENTS } from "@togather/shared/config";
import { buildSchedulingWorld, type SchedulingWorld } from "./fixtures";

let activeHandle: ReturnType<typeof convexTest> | null = null;

afterEach(async () => {
  if (activeHandle) {
    await activeHandle.finishInProgressScheduledFunctions();
    activeHandle = null;
  }
  vi.useRealTimers();
});

const DAY = 86400000;

async function setup() {
  const t = convexTest(schema, modules);
  activeHandle = t;
  const world = await buildSchedulingWorld(t);
  const leaderToken = (await generateTokens(world.groupLeaderId)).accessToken;
  const eventDate = Date.now() + 10 * DAY;
  const { planId } = await t.mutation(
    api.functions.scheduling.events.createEvent,
    {
      token: leaderToken,
      groupId: world.groupId,
      title: "Sunday Service",
      eventDate,
      times: [{ label: "9 AM", startsAt: eventDate }],
    },
  );
  return { t, world, planId, eventDate };
}

/** Insert `count` phone-holding users, each with an unconfirmed assignment. */
async function seedUnconfirmed(
  t: ReturnType<typeof convexTest>,
  world: SchedulingWorld,
  planId: Id<"eventPlans">,
  eventDate: number,
  count: number,
): Promise<Id<"users">[]> {
  return t.run(async (ctx) => {
    const ids: Id<"users">[] = [];
    for (let i = 0; i < count; i++) {
      const userId = await ctx.db.insert("users", {
        firstName: `Vol${i}`,
        lastName: "Test",
        phone: `+1202560${String(i).padStart(4, "0")}`,
        isActive: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await ctx.db.insert("roleAssignments", {
        planId,
        teamId: world.teamId,
        roleId: world.roleId,
        userId,
        eventDate,
        status: "unconfirmed",
        assignedById: world.groupLeaderId,
        assignedAt: Date.now(),
      });
      ids.push(userId);
    }
    return ids;
  });
}

describe("scheduling SMS blast cap", () => {
  it("refuses to publish when more than 50 people would be texted", async () => {
    const { t, world, planId, eventDate } = await setup();
    await seedUnconfirmed(t, world, planId, eventDate, MAX_SMS_BLAST_RECIPIENTS + 1);

    await expect(
      t.mutation(internal.functions.scheduling.assignments.markPublished, {
        planId,
        callerId: world.groupLeaderId,
      }),
    ).rejects.toThrow(/at most 50 people at a time.*Publish one team at a time/);

    const plan = await t.run((ctx) => ctx.db.get(planId));
    expect(plan?.status).not.toBe("published");
  });

  it("publishes with exactly 50 requests", async () => {
    vi.useFakeTimers();
    const { t, world, planId, eventDate } = await setup();
    await seedUnconfirmed(t, world, planId, eventDate, MAX_SMS_BLAST_RECIPIENTS);

    const result = await t.mutation(
      internal.functions.scheduling.assignments.markPublished,
      { planId, callerId: world.groupLeaderId },
    );
    expect(result.requestCount).toBe(MAX_SMS_BLAST_RECIPIENTS);
    const plan = await t.run((ctx) => ctx.db.get(planId));
    expect(plan?.status).toBe("published");
  });

  it("request fan-out over the cap skips SMS and doesn't log it as sent", async () => {
    const { t, world, planId, eventDate } = await setup();
    await seedUnconfirmed(t, world, planId, eventDate, MAX_SMS_BLAST_RECIPIENTS + 1);

    const result = await t.action(
      internal.functions.scheduling.assignments.sendAssignmentRequests,
      { planId, publisherId: world.groupLeaderId },
    );
    expect(result.smsSent).toBe(0);

    const logs = await t.run((ctx) =>
      ctx.db.query("assignmentRequestLog").collect(),
    );
    expect(logs.length).toBe(MAX_SMS_BLAST_RECIPIENTS + 1);
    expect(logs.some((l) => l.channels.includes("sms"))).toBe(false);
  });

  it("skips role-removal texts entirely over the cap", async () => {
    const { t, world, planId, eventDate } = await setup();
    const userIds = await seedUnconfirmed(
      t, world, planId, eventDate, MAX_SMS_BLAST_RECIPIENTS + 1,
    );

    const result = await t.action(
      internal.functions.scheduling.deletion.notifyRoleRemovals,
      {
        removed: userIds.map((userId) => ({
          userId,
          roleName: "Camera",
          eventDate,
        })),
      },
    );
    expect(result).toEqual({ smsSent: 0, skippedOverCap: true });
  });
});
