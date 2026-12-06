import type { NotificationChannelView } from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import type { MessageProject } from "./notification-messages.js";

export type ChannelRow = typeof schema.notificationChannels.$inferSelect;
const iso = (value: Date | null) => value?.toISOString() ?? null;

/** Name of a project for message text and the channel list; null when none is bound or it is gone. */
export async function projectOf(
  db: DatabaseAccess,
  projectId: string | null | undefined,
): Promise<MessageProject> {
  if (!projectId) return null;
  const [row] = await db
    .select({ id: schema.projects.id, name: schema.projects.name })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  return row ?? null;
}
/**
 * The live channels a message about `projectId` goes to: every global channel (no project bound)
 * plus the channels bound to exactly that project. A message with no project reaches global
 * channels only, so a project's channel never receives another project's events.
 */
export async function routeChannels(
  db: DatabaseAccess,
  projectId: string | null | undefined,
): Promise<ChannelRow[]> {
  const scope = projectId
    ? or(
        isNull(schema.notificationChannels.projectId),
        eq(schema.notificationChannels.projectId, projectId),
      )
    : isNull(schema.notificationChannels.projectId);
  return db
    .select()
    .from(schema.notificationChannels)
    .where(and(eq(schema.notificationChannels.state, "active"), scope))
    .orderBy(asc(schema.notificationChannels.createdAt), asc(schema.notificationChannels.id));
}
/** The owner-facing view of a channel: display host, hint, binding and fixed result codes only. */
export async function channelView(
  db: DatabaseAccess,
  row: ChannelRow,
): Promise<NotificationChannelView> {
  const project = await projectOf(db, row.projectId);
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    host: row.host,
    hint: row.hint,
    signed: row.signed,
    projectId: row.projectId,
    projectName: project?.name ?? null,
    revision: row.revision,
    test: {
      state: row.testState,
      at: iso(row.testAt),
      reason: row.testReason,
      httpStatus: row.testHttpStatus,
      attempts: row.testAttempts,
    },
    delivery: {
      state: row.deliveryState,
      at: iso(row.deliveryAt),
      reason: row.deliveryReason,
      httpStatus: row.deliveryHttpStatus,
      attempts: row.deliveryAttempts,
    },
    createdAt: row.createdAt.toISOString(),
  };
}
