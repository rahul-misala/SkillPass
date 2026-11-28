import { and, desc, eq, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole, validate, type DbOrTx } from "@skillpass/shared";
import type { FeatureDeps } from "../app.js";
import { courseRules, courses } from "../db/schema.js";
import { actorOf, claims, emit } from "../http/context.js";
import { notFound } from "../http/errors.js";
import { RuleDefinitionSchema } from "./definition.js";

const CourseParams = z.object({ courseId: z.uuid() });
const VersionParams = CourseParams.extend({ version: z.coerce.number().int().positive() });
const PublishBody = z.object({ definition: RuleDefinitionSchema, reason: z.string().trim().min(1).max(1000) });

/** The newest rule version of a course, or undefined. */
export async function latestRule(db: DbOrTx, courseId: string) {
  const [row] = await db
    .select()
    .from(courseRules)
    .where(eq(courseRules.courseId, courseId))
    .orderBy(desc(courseRules.version))
    .limit(1);
  return row;
}

export function rulesRouter({ db, jwtSecret }: FeatureDeps): Router {
  const r = Router();
  r.use("/courses", requireAuth(jwtSecret));

  r.get("/courses/:courseId/rules", validate("params", CourseParams), async (req, res) => {
    const { courseId } = req.params as z.infer<typeof CourseParams>;
    res.json(await db.select().from(courseRules).where(eq(courseRules.courseId, courseId)).orderBy(desc(courseRules.version)));
  });

  r.get("/courses/:courseId/rules/:version", validate("params", VersionParams), async (req, res) => {
    const { courseId, version } = req.params as unknown as z.infer<typeof VersionParams>;
    const [row] = await db
      .select()
      .from(courseRules)
      .where(and(eq(courseRules.courseId, courseId), eq(courseRules.version, version)));
    if (!row) throw notFound("rule version not found");
    res.json(row);
  });

  // FR-02: a change is always a new version; nothing is ever edited.
  r.post(
    "/courses/:courseId/rules",
    requireRole("STATE_OFFICE"),
    validate("params", CourseParams),
    validate("body", PublishBody),
    async (req, res) => {
      const { courseId } = req.params as z.infer<typeof CourseParams>;
      const { definition, reason } = req.body as z.infer<typeof PublishBody>;
      const c = claims(req);
      const row = await db.transaction(async (tx) => {
        // Serialise publishers per course so max+1 is never taken twice (PK is the backstop).
        const [course] = await tx.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId)).for("update");
        if (!course) throw notFound("course not found");
        const [{ next }] = (await tx
          .select({ next: sql<number>`coalesce(max(${courseRules.version}), 0) + 1` })
          .from(courseRules)
          .where(eq(courseRules.courseId, courseId))) as [{ next: number }];
        const [inserted] = await tx
          .insert(courseRules)
          .values({ courseId, version: Number(next), definition, authorId: c.sub, reason })
          .returning();
        await emit(
          tx,
          "rule.version_published",
          { type: "course", id: courseId, version: inserted!.version },
          { courseId, version: inserted!.version, definition, reason, actor: actorOf(c) },
          actorOf(c),
        );
        return inserted!;
      });
      res.status(201).json(row);
    },
  );
  return r;
}
