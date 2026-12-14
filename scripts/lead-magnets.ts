/**
 * Lead magnet consistency tool (fork only, run from the repo root):
 *
 *   npx tsx --env-file=.env scripts/lead-magnets.ts audit [--days N]
 *       Lists every post's comment call to action ("Commente VIDEO et je
 *       t'envoie ..."), the keyword it asks for, and the campaign that would
 *       answer a comment made only of that keyword (same order as the worker:
 *       post bound campaigns first, then oldest). JSON on stdout.
 *
 *   npx tsx --env-file=.env scripts/lead-magnets.ts create <file.json>
 *   npx tsx --env-file=.env scripts/lead-magnets.ts update <campaignId> <file.json>
 *       Create or update a campaign with the same fields as POST/PATCH
 *       /api/automations, without a browser session. Links go through the
 *       app's own helpers, so tracking keeps working.
 *
 * Nothing is ever deleted here.
 */
import { readFileSync } from "fs";
import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import {
  buildInitialCampaignLinks,
  syncCampaignLinks,
} from "@/lib/campaigns/links";
import { generateReportShareSlug } from "@/lib/reports/share";

const USERNAME = process.env.LEAD_MAGNET_ACCOUNT ?? "generathon";

// A call to action names its keyword in quotes or in capitals: "Commente
// « VIDEO »", "Écris "FILM"", "Comment LINK". Lowercase words after "comment"
// ("comment elle allait") are ordinary French and are ignored below.
const CTA =
  /(?:commente|comment|écris|ecris|tape|drop|réponds|reponds)(?![\p{L}])[^«"“\p{L}\n]{0,12}([«"“])?\s*([\p{L}\p{N}]{2,30})\s*[»"”]?([^\n]{0,160})/giu;

type Media = {
  id: string;
  timestamp: string;
  permalink: string;
  media_product_type?: string;
  caption?: string;
  comments_count?: number;
};

async function account() {
  return prisma.instagramAccount.findFirstOrThrow({
    where: { username: USERNAME },
  });
}

async function fetchMedia(days: number): Promise<Media[]> {
  const acc = await account();
  const token = decryptToken(acc.accessToken);
  const base =
    acc.metaLogin === "UNIFIED"
      ? "https://graph.facebook.com/v25.0"
      : "https://graph.instagram.com/v25.0";
  const since = Date.now() - days * 86400000;
  let url: string | null =
    `${base}/${acc.instagramId}/media?fields=id,timestamp,media_product_type,permalink,caption,comments_count&limit=100`;
  const all: Media[] = [];
  while (url) {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body: any = await res.json();
    if (body.error) throw new Error(body.error.message);
    const page: Media[] = body.data ?? [];
    all.push(...page);
    const oldest = page[page.length - 1];
    if (!oldest || Date.parse(oldest.timestamp) < since) break;
    url = body.paging?.next ?? null;
  }
  return all.filter((m) => Date.parse(m.timestamp) >= since);
}

async function audit(days: number) {
  const acc = await account();
  const media = await fetchMedia(days);
  const campaigns = await prisma.automation.findMany({
    where: { instagramAccountId: acc.id },
    include: { trackedLinks: { orderBy: { position: "asc" } } },
    orderBy: [{ matchAnyPost: "asc" }, { createdAt: "asc" }],
  });

  const posts = media.map((m) => {
    const caption = m.caption ?? "";
    const ctas = new Map<string, string>();
    for (const hit of caption.matchAll(CTA)) {
      const quoted = Boolean(hit[1]);
      const keyword = hit[2];
      if (!quoted && keyword !== keyword.toUpperCase()) continue;
      if (/^(en|le|la|les|un|une|ici|moi|nous|ton|ta|tes|ci)$/i.test(keyword)) continue;
      const key = keyword.toUpperCase();
      if (!ctas.has(key)) ctas.set(key, hit[0].replace(/\s+/g, " ").trim());
    }
    return {
      mediaId: m.id,
      date: m.timestamp.slice(0, 10),
      type: m.media_product_type,
      url: m.permalink,
      comments: m.comments_count ?? 0,
      captionStart: caption.replace(/\s+/g, " ").slice(0, 160),
      ctas: [...ctas.entries()].map(([keyword, sentence]) => {
        const handler = campaigns.find(
          (c) =>
            (c.postId === m.id || c.matchAnyPost) &&
            (c.matchAnyWord ||
              matchKeywords(keyword, c.keywords, c.wholeWordMatch).matched)
        );
        return {
          keyword,
          sentence,
          campaign: handler
            ? {
                id: handler.id,
                name: handler.name,
                active: handler.isActive,
                scope: handler.postId ? "this post" : "any post",
                openingDm: handler.openingDmMessage,
                linkButton: handler.linkButtonLabel,
                links: handler.trackedLinks.map((l) => l.destinationUrl),
              }
            : null,
        };
      }),
    };
  });

  console.log(
    JSON.stringify(
      {
        account: USERNAME,
        campaigns: campaigns.map((c) => ({
          id: c.id,
          name: c.name,
          active: c.isActive,
          postId: c.postId,
          keywords: c.keywords,
          links: c.trackedLinks.map((l) => l.destinationUrl),
        })),
        posts,
      },
      null,
      1
    )
  );
}

const ALLOWED = [
  "name", "postId", "postUrl", "matchAnyPost", "keywords", "wholeWordMatch",
  "dmMessage", "openingDmEnabled", "openingDmMessage", "openingDmButtonLabel",
  "linkButtonLabel", "requireFollow", "followPromptMessage",
  "followPromptButtonLabel", "followUpEnabled", "followUpMessage",
  "followUpDelayMinutes", "publicReplyEnabled", "publicReplyMessages",
  "isActive",
] as const;

function pick(input: Record<string, unknown>) {
  const data: Record<string, unknown> = {};
  for (const key of ALLOWED) if (key in input) data[key] = input[key];
  if (Array.isArray(data.publicReplyMessages)) {
    data.publicReplyMessage = (data.publicReplyMessages as string[])[0] ?? null;
  }
  for (const key of ["linkButtonLabel", "followPromptButtonLabel"]) {
    const v = data[key];
    if (typeof v === "string" && v.length > 20)
      throw new Error(`${key} is over 20 characters (emoji count as 2)`);
  }
  return data;
}

async function create(file: string) {
  const input = JSON.parse(readFileSync(file, "utf8"));
  const acc = await account();
  const data = pick(input);
  if (!data.postId && !data.matchAnyPost) throw new Error("postId or matchAnyPost required");
  const created = await prisma.automation.create({
    data: {
      ...(data as any),
      matchAnyPost: Boolean(data.matchAnyPost),
      workspaceId: acc.workspaceId,
      instagramAccountId: acc.id,
      reportShareSlug: generateReportShareSlug(),
      trackedLinks: {
        create: buildInitialCampaignLinks({
          workspaceId: acc.workspaceId,
          primaryUrl: input.trackedDestinationUrl ?? null,
          secondaryUrl: null,
          secondaryLabel: null,
        }),
      },
    },
  });
  console.log(JSON.stringify({ created: created.id, name: created.name }));
}

async function update(id: string, file: string) {
  const input = JSON.parse(readFileSync(file, "utf8"));
  const acc = await account();
  const data = pick(input);
  await prisma.$transaction(async (tx) => {
    await tx.automation.update({ where: { id }, data: data as any });
    if ("trackedDestinationUrl" in input) {
      await syncCampaignLinks(tx, {
        workspaceId: acc.workspaceId,
        automationId: id,
        primaryUrl: input.trackedDestinationUrl,
        secondaryUrl: undefined,
        secondaryLabel: undefined,
      });
    }
  });
  console.log(JSON.stringify({ updated: id }));
}

async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  const daysFlag = process.argv.indexOf("--days");
  const days = daysFlag > 0 ? Number(process.argv[daysFlag + 1]) : 3650;
  if (cmd === "audit") await audit(days);
  else if (cmd === "create" && a) await create(a);
  else if (cmd === "update" && a && b) await update(a, b);
  else throw new Error("usage: audit [--days N] | create <file> | update <id> <file>");
  await prisma.$disconnect();
}

main().catch(async (error) => {
  console.error(String(error?.message ?? error));
  await prisma.$disconnect();
  process.exit(1);
});
