/**
 * Event Blast functions
 *
 * Allows leaders to send message blasts (SMS/push) to attendees who
 * RSVPed "Going" or "Maybe" to an event. Blasts are recorded for history.
 */

import { ConvexError, v } from "convex/values";
import { query, mutation, internalQuery, internalMutation, internalAction } from "../_generated/server";
import type { QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { requireAuth } from "../lib/auth";
import { resolveChannelCommunityId } from "../lib/messaging/communityScope";
import { canEditMeeting } from "../lib/meetingPermissions";
import { NOTIFIED_RSVP_OPTION_IDS, isAttendingRsvpOption } from "../lib/meetingConfig";
import { now, getMediaUrl } from "../lib/utils";
import {
  DOMAIN_CONFIG,
  MAX_SMS_BLAST_RECIPIENTS,
  smsBlastLimitMessage,
} from "@togather/shared/config";

// ============================================================================
// Queries
// ============================================================================

/**
 * List blasts for a meeting, ordered by most recent first
 */
export const list = query({
  args: {
    token: v.string(),
    meetingId: v.id("meetings"),
  },
  handler: async (ctx, args) => {
    const userId = await requireAuth(ctx, args.token);

    const meeting = await ctx.db.get(args.meetingId);
    if (!meeting) return [];

    // Creator, group leaders, and community admins can see the blast log —
    // hosts who sent the messages need to see what they sent (ADR-022).
    if (!(await canEditMeeting(ctx, userId, meeting))) return [];

    const blasts = await ctx.db
      .query("eventBlasts")
      .withIndex("by_meeting", (q) => q.eq("meetingId", args.meetingId))
      .collect();

    // Sort by createdAt desc
    blasts.sort((a, b) => b.createdAt - a.createdAt);

    // Batch fetch sender info
    const senderIds = [...new Set(blasts.map((b) => b.sentById))];
    const senders = await Promise.all(senderIds.map((id) => ctx.db.get(id)));
    const senderMap = new Map<string, { name: string; profilePhoto: string | undefined }>();
    senders.forEach((sender, i) => {
      if (sender) {
        const name = `${sender.firstName || ""} ${sender.lastName || ""}`.trim() || "Someone";
        senderMap.set(senderIds[i], { name, profilePhoto: getMediaUrl(sender.profilePhoto) });
      }
    });

    return blasts.map((blast) => {
      const sender = senderMap.get(blast.sentById);
      return {
        _id: blast._id,
        message: blast.message,
        channels: blast.channels,
        recipientCount: blast.recipientCount,
        status: blast.status,
        results: blast.results,
        createdAt: blast.createdAt,
        sentByName: sender?.name || "Unknown",
        sentByPhoto: sender?.profilePhoto ?? null,
      };
    });
  },
});

// ============================================================================
// Mutations (client-facing)
// ============================================================================

/**
 * Initiate a message blast — validates leader auth and schedules the send action
 */
export const initiate = mutation({
  args: {
    token: v.string(),
    meetingId: v.id("meetings"),
    message: v.string(),
    channels: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireAuth(ctx, args.token);

    const meeting = await ctx.db.get(args.meetingId);
    if (!meeting) throw new Error("Meeting not found");

    // Creator, group leaders, and community admins can message attendees.
    // Mirrors the ADR-022 edit/cancel permission set — the event host
    // reasonably wants to reach out to people who RSVPed.
    if (!(await canEditMeeting(ctx, userId, meeting))) {
      throw new Error(
        "Only the event creator, group leaders, or community admins can message attendees"
      );
    }

    // Refuse SMS blasts to more than MAX_SMS_BLAST_RECIPIENTS people. The
    // audience is every Going/Maybe RSVP, so check it here where we can
    // still throw back to the sender instead of texting everyone.
    if (args.channels.includes("sms")) {
      const audience = await loadNotifiedRsvpUserIds(ctx, args.meetingId);
      if (audience.length > MAX_SMS_BLAST_RECIPIENTS) {
        throw new ConvexError(smsBlastLimitMessage(audience.length));
      }
    }

    // Schedule the send action
    await ctx.scheduler.runAfter(0, internal.functions.eventBlasts.send, {
      meetingId: args.meetingId,
      groupId: meeting.groupId,
      userId,
      message: args.message,
      channels: args.channels,
    });

    return { success: true };
  },
});

// ============================================================================
// Internal action (does the actual sending)
// ============================================================================

/**
 * Send a message blast to all attendees who RSVPed "Going" or "Maybe"
 * (NOTIFIED_RSVP_OPTION_IDS).
 */
export const send = internalAction({
  args: {
    meetingId: v.id("meetings"),
    groupId: v.id("groups"),
    userId: v.id("users"),
    message: v.string(),
    channels: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    // Get meeting info
    const meeting = await ctx.runQuery(
      internal.functions.notifications.internal.getMeetingInfo,
      { meetingId: args.meetingId }
    );
    if (!meeting) throw new Error("Meeting not found");

    // Get group info for notification image
    const groupInfo = await ctx.runQuery(
      internal.functions.notifications.internal.getGroupInfo,
      { groupId: args.groupId }
    );

    // Get sender info for notification image
    const senderInfo = await ctx.runQuery(
      internal.functions.eventBlasts.getSenderInfo,
      { userId: args.userId }
    );

    // Get all RSVPs for this meeting whose option counts as attending
    // (Going + Maybe — see NOTIFIED_RSVP_OPTION_IDS).
    const rsvpUserIds: Id<"users">[] = await ctx.runQuery(
      internal.functions.eventBlasts.getRsvpUserIds,
      { meetingId: args.meetingId, optionIds: NOTIFIED_RSVP_OPTION_IDS }
    );

    const communityId = groupInfo?.communityId as Id<"communities">;

    if (rsvpUserIds.length === 0) {
      await ctx.runMutation(internal.functions.eventBlasts.recordBlast, {
        meetingId: args.meetingId,
        groupId: args.groupId,
        communityId,
        sentById: args.userId,
        message: args.message,
        channels: args.channels,
        recipientCount: 0,
        status: "failed",
        results: { pushSucceeded: 0, pushFailed: 0, smsSucceeded: 0, smsFailed: 0 },
      });
      return { success: true, recipientCount: 0 };
    }

    const results = {
      pushSucceeded: 0,
      pushFailed: 0,
      smsSucceeded: 0,
      smsFailed: 0,
    };

    // Send push notifications
    if (args.channels.includes("push")) {
      const tokenResults: Array<{ userId: string; tokens: string[] }> =
        await ctx.runQuery(
          internal.functions.notifications.tokens.getActiveTokensForUsers,
          { userIds: rsvpUserIds }
        );

      const meetingTitle = meeting.title || "Event";
      const notifications = tokenResults.flatMap(
        (result: { userId: string; tokens: string[] }) =>
          result.tokens.map((token: string) => ({
            token,
            title: `Message from ${meetingTitle} host`,
            body: args.message,
            data: {
              type: "event_blast",
              groupId: args.groupId,
              communityId: groupInfo?.communityId,
              shortId: meeting.shortId,
              url: meeting.shortId
                ? `/e/${meeting.shortId}?source=app`
                : undefined,
            },
            imageUrl:
              senderInfo?.profilePhoto ||
              groupInfo?.groupPhotoUrl ||
              groupInfo?.communityLogoUrl ||
              groupInfo?.groupAvatarUrl,
          }))
      );

      if (notifications.length > 0) {
        const pushResult = await ctx.runAction(
          internal.functions.notifications.internal.sendBatchPushNotifications,
          { notifications }
        );
        results.pushSucceeded = pushResult.success ? notifications.length : 0;
        results.pushFailed = pushResult.success ? 0 : notifications.length;
      }
    }

    // Send SMS. Backstop for the cap `initiate` enforces: RSVPs can arrive
    // between initiate and this run, so re-check and skip the SMS leg
    // entirely (never text just the first N) if the audience grew past it.
    const smsOverCap = rsvpUserIds.length > MAX_SMS_BLAST_RECIPIENTS;
    if (args.channels.includes("sms") && smsOverCap) {
      console.warn(
        `[eventBlasts.send] Skipping SMS: ${rsvpUserIds.length} recipients exceeds MAX_SMS_BLAST_RECIPIENTS (${MAX_SMS_BLAST_RECIPIENTS})`,
      );
    }
    if (args.channels.includes("sms") && !smsOverCap) {
      const userPhones: Array<{ userId: string; phone: string | null }> =
        await ctx.runQuery(internal.functions.eventBlasts.getUserPhones, {
          userIds: rsvpUserIds,
        });

      const eventTitle = meeting.title || "Event";
      const eventUrl = meeting.shortId ? DOMAIN_CONFIG.eventShareUrl(meeting.shortId) : "";
      const smsPrefix = `The host of ${eventTitle} sent a new message:\n\n`;
      const smsSuffix = eventUrl ? `\n\n${eventUrl}` : "";
      // Twilio SMS limit is 1600 chars; truncate the user message to fit
      const maxBodyLen = 1600 - smsPrefix.length - smsSuffix.length;
      const truncatedMessage = args.message.length > maxBodyLen
        ? args.message.slice(0, maxBodyLen - 1) + "…"
        : args.message;
      const smsBody = smsPrefix + truncatedMessage + smsSuffix;

      for (const { phone } of userPhones) {
        if (!phone) continue;
        try {
          await ctx.runAction(
            internal.functions.auth.phoneOtp.sendSMS,
            { phone, message: smsBody }
          );
          results.smsSucceeded++;
        } catch {
          results.smsFailed++;
        }
      }
    }

    const totalSucceeded = results.pushSucceeded + results.smsSucceeded;
    const totalFailed = results.pushFailed + results.smsFailed;
    const status =
      totalSucceeded === 0 && totalFailed === 0
        ? "failed"
        : totalFailed === 0
          ? "sent"
          : totalSucceeded === 0
            ? "failed"
            : "partial";

    await ctx.runMutation(internal.functions.eventBlasts.recordBlast, {
      meetingId: args.meetingId,
      groupId: args.groupId,
      communityId,
      sentById: args.userId,
      message: args.message,
      channels: args.channels,
      recipientCount: rsvpUserIds.length,
      status,
      results,
    });

    return { success: true, recipientCount: rsvpUserIds.length, results };
  },
});

// ============================================================================
// Internal helpers
// ============================================================================

/**
 * Get user IDs who RSVPed with any of the given options AND whose option is
 * still enabled on the meeting. The enabled check excludes stale rows for an
 * option the host has since hidden (e.g. Maybe), mirroring chat access so a
 * hidden option's responders don't keep receiving blasts.
 */
export const getRsvpUserIds = internalQuery({
  args: {
    meetingId: v.id("meetings"),
    optionIds: v.array(v.number()),
  },
  handler: async (ctx, args) =>
    loadNotifiedRsvpUserIds(ctx, args.meetingId, args.optionIds),
});

/** Shared by `initiate` (cap check) and `getRsvpUserIds` (the send's audience). */
async function loadNotifiedRsvpUserIds(
  ctx: QueryCtx,
  meetingId: Id<"meetings">,
  optionIds: number[] = NOTIFIED_RSVP_OPTION_IDS,
): Promise<Id<"users">[]> {
  const meeting = await ctx.db.get(meetingId);
  const rsvpOptions = meeting?.rsvpOptions;
  const allowed = new Set(optionIds);
  const rsvps = await ctx.db
    .query("meetingRsvps")
    .withIndex("by_meeting", (q) => q.eq("meetingId", meetingId))
    .collect();

  return rsvps
    .filter(
      (r) =>
        allowed.has(r.rsvpOptionId) &&
        isAttendingRsvpOption(r.rsvpOptionId, rsvpOptions),
    )
    .map((r) => r.userId);
}

/**
 * Get sender info (name, profile photo) for blast notifications
 */
export const getSenderInfo = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, args) => {
    const user = await ctx.db.get(args.userId);
    if (!user) return null;
    return {
      name: `${user.firstName || ""} ${user.lastName || ""}`.trim() || "Someone",
      profilePhoto: getMediaUrl(user.profilePhoto) ?? null,
    };
  },
});

/**
 * Get phone numbers for a list of users
 */
export const getUserPhones = internalQuery({
  args: {
    userIds: v.array(v.id("users")),
  },
  handler: async (ctx, args) => {
    const users = await Promise.all(args.userIds.map((id) => ctx.db.get(id)));
    return args.userIds.map((id, i) => ({
      userId: id,
      phone: users[i]?.phone || null,
    }));
  },
});

/**
 * Record a blast in the database and mirror it into the event chat channel.
 *
 * The mirror appears as a real text message from the sender (not a system
 * message), carries `blastId` so the mobile UI can render an "Also sent via
 * SMS" badge, and denormalizes lastMessage* on the channel like `sendMessage`
 * does. If the event channel is disabled we skip the mirror silently — the
 * blast still delivers via SMS/push.
 */
export const recordBlast = internalMutation({
  args: {
    meetingId: v.id("meetings"),
    groupId: v.id("groups"),
    communityId: v.id("communities"),
    sentById: v.id("users"),
    message: v.string(),
    channels: v.array(v.string()),
    recipientCount: v.number(),
    status: v.string(),
    results: v.any(),
  },
  handler: async (ctx, args) => {
    const ts = now();

    const blastId = await ctx.db.insert("eventBlasts", {
      meetingId: args.meetingId,
      groupId: args.groupId,
      communityId: args.communityId,
      sentById: args.sentById,
      message: args.message,
      channels: args.channels,
      recipientCount: args.recipientCount,
      status: args.status,
      results: args.results,
      createdAt: ts,
    });

    // Mirror the blast into the event chat channel as a real text message
    // from the sender. Ensure the channel exists first — a blast is a
    // legitimate trigger for lazy channel creation.
    const channelId = await ctx.runMutation(
      internal.functions.messaging.eventChat.ensureEventChannel,
      { meetingId: args.meetingId },
    );

    const channel = await ctx.db.get(channelId);
    if (!channel) return;

    // If a leader has explicitly disabled the event chat, skip the mirror
    // but don't fail the blast — SMS/push still went out.
    if (channel.isEnabled === false) return;

    const sender = await ctx.db.get(args.sentById);
    const senderName = sender
      ? `${sender.firstName || ""} ${sender.lastName || ""}`.trim() || "Someone"
      : "Someone";
    const senderProfilePhoto = sender ? getMediaUrl(sender.profilePhoto) : undefined;

    const messageId = await ctx.db.insert("chatMessages", {
      channelId,
      communityId: await resolveChannelCommunityId(ctx, channelId),
      senderId: args.sentById,
      content: args.message,
      contentType: "text",
      attachments: undefined,
      createdAt: ts,
      isDeleted: false,
      senderName,
      senderProfilePhoto,
      lastActivityAt: ts,
      blastId,
    });

    await ctx.db.patch(channelId, {
      lastMessageAt: ts,
      lastMessagePreview: args.message.slice(0, 100),
      lastMessageSenderId: args.sentById,
      lastMessageSenderName: senderName,
      updatedAt: ts,
    });

    // Run onMessageSent so channel members' unread counts increment and the
    // Activity feed shows an inbox badge. onMessageSent short-circuits the
    // push fanout for blast-mirror messages (blastId set), so recipients
    // don't get a duplicate push after the SMS.
    await ctx.runMutation(internal.functions.messaging.events.onMessageSent, {
      messageId,
      channelId,
      senderId: args.sentById,
    });
  },
});
