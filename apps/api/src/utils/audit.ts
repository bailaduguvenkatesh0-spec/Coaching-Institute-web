import { getPrisma } from '../prisma.js';
import { store } from '../store/index.js';
import { logger } from '../logger.js';

export interface AuditEntryInput {
  userId?: string;
  userEmail?: string;
  action: string;
  entityType: string;
  entityId?: string;
  details?: any;
  ipAddress?: string;
}

/**
 * Writes an immutable audit log entry to PostgreSQL when Prisma is active,
 * or to the in-memory test store in unit test mode.
 */
export async function recordAuditLog(entry: AuditEntryInput): Promise<void> {
  const prisma = getPrisma();
  if (prisma) {
    try {
      await prisma.auditLog.create({
        data: {
          userId: entry.userId || null,
          userEmail: entry.userEmail || null,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId || null,
          details: entry.details ?? undefined,
          ipAddress: entry.ipAddress || null,
        },
      });
      return;
    } catch (err: any) {
      // Do not fail an already-committed request if audit foreign key (e.g. demo userId) isn't in users table;
      // retry without userId FK if needed.
      try {
        await prisma.auditLog.create({
          data: {
            userId: null,
            userEmail: entry.userEmail || null,
            action: entry.action,
            entityType: entry.entityType,
            entityId: entry.entityId || null,
            details: entry.details ?? undefined,
            ipAddress: entry.ipAddress || null,
          },
        });
      } catch (innerErr: any) {
        logger.warn({ err: innerErr.message, action: entry.action }, 'Failed to write audit log to PostgreSQL');
      }
      return;
    }
  }

  store.logAudit(entry);
}
