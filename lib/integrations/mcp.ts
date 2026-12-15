import { z } from "zod";
import { getCampaign, getCampaignStats, listCampaigns } from "./campaigns";
import { createCampaign, listPosts, updateCampaign } from "./campaign-writes";
import { requireScope, type ServiceContext } from "./auth";
import { ApiError } from "./http";

const idSchema = { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 100 } }, required: ["id"], additionalProperties: false };

// Fields a write key may set. Opening DM buttons and the follow gate stay off
// until Meta grants Advanced Access (see campaign-writes.ts).
const campaignFields = {
  name: { type: "string", maxLength: 100 },
  keywords: { type: "array", items: { type: "string", maxLength: 50 }, maxItems: 10, description: "Lowercase variants, e.g. [\"video\",\"vidéo\",\"videos\"]. The keyword must be the first word of the comment." },
  wholeWordMatch: { type: "boolean" },
  dmMessage: { type: "string", maxLength: 1000, description: "The whole DM sent with the link button." },
  linkButtonLabel: { type: ["string", "null"], maxLength: 20, description: "Max 20 UTF-16 units; an emoji counts 2." },
  trackedDestinationUrl: { type: ["string", "null"], description: "The link behind the button. Clicks stay tracked." },
  publicReplyEnabled: { type: "boolean" },
  publicReplyMessages: { type: "array", items: { type: "string", maxLength: 1000 }, maxItems: 10, description: "Public reply variants under the comment." },
  isActive: { type: "boolean", description: "false pauses the campaign. Nothing is ever deleted." },
  postId: { type: "string", description: "Instagram media id from list_posts." },
  postUrl: { type: ["string", "null"] },
  matchAnyPost: { type: "boolean", description: "true answers on every post; post bound campaigns win over these." },
} as const;

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const readTools = [
  { name: "list_campaigns", description: "List up to 100 campaigns in this workspace; use get_campaign for complete settings and destination links.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "get_campaign", description: "Read campaign settings and ordered destination links. Missing links are null, not invented.", inputSchema: idSchema },
  { name: "get_campaign_stats", description: "Read aggregate send outcomes and raw link requests, not recipient conversions.", inputSchema: idSchema },
  { name: "list_posts", description: "Recent Instagram posts with their caption (where the call to action, like \"Commente VIDEO\", is written) and the campaigns that answer on each.", inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false } },
];
const writeTools = [
  { name: "update_campaign", description: "Change some fields of a campaign (texts, keywords, link, button label, post, public replies, active or paused). Only the fields given change. Returns the campaign as saved.", inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 100 }, ...campaignFields }, required: ["id"], additionalProperties: false } },
  { name: "create_campaign", description: "Create a campaign: a keyword commented as the first word of a comment on the post sends one DM with the link button. Give postId from list_posts, or matchAnyPost true.", inputSchema: { type: "object", properties: campaignFields, required: ["name", "keywords", "dmMessage"], additionalProperties: false } },
];

export function listTools(context: ServiceContext) {
  if (!context.scopes.includes("campaigns:read")) return [];
  const tools: Array<{ name: string; description: string; inputSchema: object; annotations: typeof readOnly }> = readTools.map(tool => ({ ...tool, annotations: readOnly }));
  if (context.scopes.includes("campaigns:write")) tools.push(...writeTools.map(tool => ({ ...tool, annotations: write })));
  return tools;
}

export async function callTool(context: ServiceContext, name: string, args: unknown) {
  requireScope(context, "campaigns:read");
  if (name === "list_campaigns") {
    if (!z.object({}).strict().safeParse(args).success) throw new ApiError("Invalid tool arguments");
    return listCampaigns(context);
  }
  if (name === "list_posts") return listPosts(context, args);
  if (name === "create_campaign") return createCampaign(context, args);
  if (name === "update_campaign") {
    const { id, ...rest } = (args ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !id || id.length > 100) throw new ApiError("Campaign id required");
    return updateCampaign(context, id, rest);
  }
  if (!readTools.some(tool => tool.name === name)) throw new ApiError("Unknown tool", 404);
  const input = z.object({ id: z.string().min(1).max(100) }).strict().safeParse(args);
  if (!input.success) throw new ApiError("Campaign id required");
  return name === "get_campaign" ? getCampaign(context, input.data.id) : getCampaignStats(context, input.data.id);
}
