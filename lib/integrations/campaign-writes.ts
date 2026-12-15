/**
 * Write tools for the MCP and REST integration (fork: scope "campaigns:write").
 *
 * Deliberately narrow: a key can edit the texts, keywords, post and link of a
 * campaign, create one, and pause or resume it. It can never delete a
 * campaign, send a message, or turn on the opening DM button or the follow
 * gate: those rely on button taps (postbacks), which Meta only delivers with
 * Advanced Access. Set INTEGRATION_ALLOW_BUTTON_FLOWS=true once it is granted.
 */
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { buildInitialCampaignLinks, syncCampaignLinks } from "@/lib/campaigns/links";
import { generateReportShareSlug } from "@/lib/reports/share";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import { createInstagramContext, getUserMedia } from "@/lib/instagram/provider";
import { requireScope, type ServiceContext } from "./auth";
import { ApiError } from "./http";
import { getCampaign } from "./campaigns";

const buttonFlowsAllowed = () => process.env.INTEGRATION_ALLOW_BUTTON_FLOWS === "true";

// A button label is capped at 20 UTF-16 units by Instagram; an emoji counts 2.
const buttonLabel = z.string().trim().min(1).max(20);
const keywordList = z.array(z.string().trim().min(1).max(50)).min(1).max(10);
const replyList = z.array(z.string().trim().min(1).max(1000)).max(10);
const url = z.string().url().max(2000);

const editableFields = {
  name: z.string().trim().min(1).max(100),
  keywords: keywordList,
  wholeWordMatch: z.boolean(),
  dmMessage: z.string().trim().min(1).max(1000),
  linkButtonLabel: buttonLabel.nullable(),
  trackedDestinationUrl: url.nullable(),
  publicReplyEnabled: z.boolean(),
  publicReplyMessages: replyList,
  isActive: z.boolean(),
  postId: z.string().trim().min(1).max(100),
  postUrl: url.nullable(),
  matchAnyPost: z.boolean(),
  openingDmEnabled: z.boolean(),
  openingDmMessage: z.string().trim().min(1).max(1000).nullable(),
  openingDmButtonLabel: z.string().trim().min(1).max(64).nullable(),
  requireFollow: z.boolean(),
  followPromptMessage: z.string().trim().min(1).max(1000).nullable(),
  followPromptButtonLabel: buttonLabel.nullable(),
};

const updateSchema = z.object(editableFields).partial().strict();
const createSchema = z.object(editableFields).partial().strict().extend({
  name: editableFields.name,
  keywords: keywordList,
  dmMessage: editableFields.dmMessage,
});

export type CampaignUpdate = z.infer<typeof updateSchema>;
export type CampaignCreate = z.infer<typeof createSchema>;

function guardButtonFlows(input: { openingDmEnabled?: boolean; requireFollow?: boolean }) {
  if (buttonFlowsAllowed()) return;
  if (input.openingDmEnabled === true || input.requireFollow === true) {
    throw new ApiError(
      "Opening DM buttons and the follow gate are off: Meta only delivers button taps with Advanced Access, so followers would never get the link."
    );
  }
}

function invalid(error: z.ZodError): never {
  const issue = error.issues[0];
  throw new ApiError(`Invalid ${issue?.path.join(".") || "input"}: ${issue?.message ?? "check the values"}`);
}

function normalizeReplies(list: string[] | undefined) {
  return list?.map((m) => m.trim()).filter(Boolean);
}

export async function updateCampaign(context: ServiceContext, id: string, args: unknown) {
  requireScope(context, "campaigns:write");
  const parsed = updateSchema.safeParse(args);
  if (!parsed.success) invalid(parsed.error);
  if (Object.keys(parsed.data).length === 0) throw new ApiError("Nothing to change");
  guardButtonFlows(parsed.data);

  const existing = await prisma.automation.findFirst({ where: { id, workspaceId: context.workspaceId }, select: { id: true } });
  if (!existing) throw new ApiError("Campaign not found", 404);

  const { trackedDestinationUrl, publicReplyMessages, ...rest } = parsed.data;
  const data: Record<string, unknown> = { ...rest };
  const replies = normalizeReplies(publicReplyMessages);
  if (replies) {
    data.publicReplyMessages = replies;
    data.publicReplyMessage = replies[0] ?? null;
  }
  if (rest.matchAnyPost === true) {
    data.postId = null;
    data.postUrl = null;
  }

  await prisma.$transaction(async (tx) => {
    await tx.automation.update({ where: { id }, data });
    if (trackedDestinationUrl !== undefined) {
      await syncCampaignLinks(tx, {
        workspaceId: context.workspaceId,
        automationId: id,
        primaryUrl: trackedDestinationUrl ?? "",
        secondaryUrl: undefined,
        secondaryLabel: undefined,
      });
    }
  });
  return getCampaign(context, id);
}

export async function createCampaign(context: ServiceContext, args: unknown) {
  requireScope(context, "campaigns:write");
  const parsed = createSchema.safeParse(args);
  if (!parsed.success) invalid(parsed.error);
  const input = parsed.data;
  guardButtonFlows(input);
  if (!input.matchAnyPost && !input.postId) throw new ApiError("Give postId (from list_posts) or set matchAnyPost true");

  const account = await getWorkspaceInstagramAccount(context.workspaceId);
  if (!account) throw new ApiError("No Instagram account connected");

  const replies = normalizeReplies(input.publicReplyMessages) ?? [];
  const created = await prisma.automation.create({
    data: {
      name: input.name,
      keywords: input.keywords,
      wholeWordMatch: input.wholeWordMatch ?? true,
      matchAnyPost: Boolean(input.matchAnyPost),
      postId: input.matchAnyPost ? null : input.postId,
      postUrl: input.matchAnyPost ? null : input.postUrl ?? null,
      dmMessage: input.dmMessage,
      linkButtonLabel: input.linkButtonLabel ?? null,
      openingDmEnabled: Boolean(input.openingDmEnabled),
      openingDmMessage: input.openingDmMessage ?? null,
      openingDmButtonLabel: input.openingDmButtonLabel ?? null,
      requireFollow: Boolean(input.requireFollow),
      followPromptMessage: input.followPromptMessage ?? null,
      followPromptButtonLabel: input.followPromptButtonLabel ?? null,
      publicReplyEnabled: Boolean(input.publicReplyEnabled) && replies.length > 0,
      publicReplyMessages: replies,
      publicReplyMessage: replies[0] ?? null,
      isActive: input.isActive ?? true,
      workspaceId: context.workspaceId,
      instagramAccountId: account.id,
      reportShareSlug: generateReportShareSlug(),
      trackedLinks: {
        create: buildInitialCampaignLinks({
          workspaceId: context.workspaceId,
          primaryUrl: input.trackedDestinationUrl ?? null,
          secondaryUrl: null,
          secondaryLabel: null,
        }),
      },
    },
    select: { id: true },
  });
  return getCampaign(context, created.id);
}

export async function listPosts(context: ServiceContext, args: unknown) {
  requireScope(context, "campaigns:read");
  const parsed = z.object({ limit: z.number().int().min(1).max(50).optional() }).strict().safeParse(args);
  if (!parsed.success) invalid(parsed.error);
  const account = await getWorkspaceInstagramAccount(context.workspaceId);
  if (!account) throw new ApiError("No Instagram account connected");
  const media = await getUserMedia({ context: await createInstagramContext(account), limit: parsed.data.limit ?? 20 });
  const campaigns = await prisma.automation.findMany({
    where: { workspaceId: context.workspaceId },
    select: { id: true, name: true, postId: true, matchAnyPost: true, keywords: true, isActive: true },
  });
  return media.map((m) => ({
    postId: m.id,
    date: m.timestamp?.slice(0, 10) ?? null,
    type: m.media_product_type ?? m.media_type ?? null,
    url: m.permalink ?? null,
    caption: (m.caption ?? "").replace(/\s+/g, " ").slice(0, 300),
    campaigns: campaigns
      .filter((c) => c.postId === m.id || c.matchAnyPost)
      .map((c) => ({ id: c.id, name: c.name, keywords: c.keywords, isActive: c.isActive, scope: c.postId === m.id ? "this post" : "any post" })),
  }));
}
