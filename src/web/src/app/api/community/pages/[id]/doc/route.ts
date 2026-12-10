import {
  ALOOK_DOC_MAX_BYTES,
  AlookDocUpdateSchema,
  AlookPageSourceSchema,
  deriveDocTitle,
  queries,
  readBoundedJsonRequest,
} from "@alook/shared"
import { NextResponse } from "next/server"
import { withAuth } from "@/lib/middleware/auth-policy"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { getDb, getPrimaryDb } from "@/lib/db"
import {
  extractDocHeadings,
  markdownToDocJson,
  stripLeadingMatchingTitleHeading,
} from "@/lib/community/doc/doc-markdown"
import {
  normalizeDocEtag,
  purgePublicDocEdgeCache,
  readDocFromR2,
  resolveDocAccess,
  writeDocToR2,
} from "@/lib/community/server/doc-storage.server"

function buildHumanDocAst(
  actor: { kind: "human" | "bot" },
  markdown: string,
  title: string,
) {
  if (actor.kind !== "human") return {}
  const doc = stripLeadingMatchingTitleHeading(markdownToDocJson(markdown), title)
  return {
    doc,
    headings: extractDocHeadings(doc),
  }
}

const noStoreHeaders = {
  "Cache-Control": "private, no-cache",
  "X-Content-Type-Options": "nosniff",
}

function actorIdentity(ctx: { actor: { kind: "human"; userId: string } | { kind: "bot"; userId: string; ownerUserId: string } }) {
  return ctx.actor
}

export const GET = withAuth(communityActorPolicy(), async (request, ctx) => {
  const source = AlookPageSourceSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams))
  if (!source.success) {
    return NextResponse.json({ error: "Invalid Doc source" }, { status: 400, headers: noStoreHeaders })
  }
  const readDb = getDb(ctx.env.DB)
  const primaryDb = getPrimaryDb(ctx.env.DB)
  const access = await resolveDocAccess(
    readDb,
    ctx.params!.id!,
    actorIdentity(ctx),
    source.data.sourceMessageId,
    primaryDb,
  )
  if (!access) {
    return NextResponse.json({ error: "Doc not found" }, { status: 404, headers: noStoreHeaders })
  }
  if (!ctx.env.COMMUNITY_MEDIA) {
    return NextResponse.json({ error: "Doc storage unavailable" }, { status: 503, headers: noStoreHeaders })
  }
  const stored = await readDocFromR2(ctx.env, access.page.id)
  if (!stored) {
    return NextResponse.json({ error: "Doc content not found" }, { status: 404, headers: noStoreHeaders })
  }
  const quotedEtag = `"${stored.etag}"`
  const ifNoneMatch = request.headers.get("if-none-match")
  if (ifNoneMatch) {
    const matched = ifNoneMatch
      .split(",")
      .some((part) => part.trim() === "*" || normalizeDocEtag(part) === stored.etag)
    if (matched) {
      return new Response(null, { status: 304, headers: { ...noStoreHeaders, ETag: quotedEtag } })
    }
  }
  return NextResponse.json(
    {
      id: access.page.id,
      type: "docs" as const,
      title: access.page.title,
      markdown: stored.markdown,
      ...buildHumanDocAst(ctx.actor, stored.markdown, access.page.title),
      etag: stored.etag,
      ...(stored.excerpt ? { excerpt: stored.excerpt } : {}),
      updatedAt: stored.updatedAt ?? access.page.createdAt,
      ...(stored.updatedBy ? { updatedBy: stored.updatedBy } : {}),
      canEdit: access.canEdit,
      canManageShare: access.canManageShare,
    },
    { headers: { ...noStoreHeaders, ETag: quotedEtag } },
  )
})

export const PUT = withAuth(communityActorPolicy(), async (request, ctx) => {
  const source = AlookPageSourceSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams))
  if (!source.success) {
    return NextResponse.json({ error: "Invalid Doc source" }, { status: 400, headers: noStoreHeaders })
  }
  const raw = await readBoundedJsonRequest(request, ALOOK_DOC_MAX_BYTES + 16 * 1024)
  if (!raw.ok) {
    return NextResponse.json({ error: "Doc payload too large or invalid" }, { status: 400, headers: noStoreHeaders })
  }
  const parsed = AlookDocUpdateSchema.safeParse(raw.value)
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid Doc update payload" }, { status: 400, headers: noStoreHeaders })
  }
  const primaryDb = getPrimaryDb(ctx.env.DB)
  const access = await resolveDocAccess(
    primaryDb,
    ctx.params!.id!,
    actorIdentity(ctx),
    source.data.sourceMessageId,
  )
  if (!access) {
    return NextResponse.json({ error: "Doc not found" }, { status: 404, headers: noStoreHeaders })
  }
  if (!access.canEdit) {
    return NextResponse.json({ error: "Read-only access to this Doc" }, { status: 403, headers: noStoreHeaders })
  }
  const nextTitle = parsed.data.title ?? deriveDocTitle(parsed.data.markdown, access.page.title)
  const written = await writeDocToR2(ctx.env, {
    pageId: access.page.id,
    ownerUserId: access.page.ownerUserId,
    markdown: parsed.data.markdown,
    title: nextTitle,
    updatedBy: ctx.actor.userId,
    ifMatch: parsed.data.ifMatch,
  })
  if (!written.ok) {
    if (written.status === 409) {
      return NextResponse.json(
        {
          error: written.error,
          code: "DOC_ETAG_CONFLICT" as const,
          ...(written.current
            ? {
                current: {
                  title: written.current.title ?? access.page.title,
                  markdown: written.current.markdown,
                  ...buildHumanDocAst(
                    ctx.actor,
                    written.current.markdown,
                    written.current.title ?? access.page.title,
                  ),
                  etag: written.current.etag,
                  updatedAt: written.current.updatedAt ?? access.page.createdAt,
                  ...(written.current.updatedBy ? { updatedBy: written.current.updatedBy } : {}),
                },
              }
            : {}),
        },
        { status: 409, headers: noStoreHeaders },
      )
    }
    return NextResponse.json({ error: written.error }, { status: written.status, headers: noStoreHeaders })
  }

  let publicShareToken = access.page.publicShareToken
  if (written.title !== access.page.title) {
    const updatedRow = await queries.communityPage.updatePageTitle(primaryDb, access.page.id, written.title)
    if (updatedRow) {
      publicShareToken = updatedRow.publicShareToken
    }
  }
  if (publicShareToken) {
    await purgePublicDocEdgeCache(publicShareToken)
  }

  return NextResponse.json(
    {
      id: access.page.id,
      type: "docs" as const,
      title: written.title,
      markdown: parsed.data.markdown,
      ...buildHumanDocAst(ctx.actor, parsed.data.markdown, written.title),
      etag: written.etag,
      ...(written.excerpt ? { excerpt: written.excerpt } : {}),
      updatedAt: written.updatedAt,
      updatedBy: written.updatedBy,
      canEdit: access.canEdit,
      canManageShare: access.canManageShare,
    },
    { headers: { ...noStoreHeaders, ETag: `"${written.etag}"` } },
  )
})
