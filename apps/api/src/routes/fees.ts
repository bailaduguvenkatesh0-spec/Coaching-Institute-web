import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/auth.js';
import { getPrisma } from '../prisma.js';
import { logger } from '../logger.js';

const router = Router();
const FINANCE_ROLES = ['ADMIN', 'MANAGER', 'ACCOUNTANT', 'ACADEMIC_COORDINATOR'];

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const assignFeeSchema = z.object({
  studentId: z.string().min(1, 'studentId is required'),
  courseId: z.string().optional().nullable(),
  totalAmount: z.coerce.number().positive('totalAmount must be greater than 0'),
  dueDate: z.string().optional().nullable(),
});

const recordPaymentSchema = z.object({
  feeId: z.string().optional(),
  studentId: z.string().optional(),
  amount: z.coerce.number().positive('Payment amount must be greater than 0'),
  paymentMethod: z.enum(['CASH', 'UPI', 'CARD', 'NET_BANKING', 'CHEQUE']).default('CASH'),
  paymentMode: z.enum(['CASH', 'UPI', 'CARD', 'NET_BANKING', 'CHEQUE']).optional(),
  transactionReference: z.string().trim().optional().nullable(),
  transactionRef: z.string().trim().optional().nullable(),
  remarks: z.string().trim().optional().nullable(),
});

// GET /api/fees/stats (Overall financial metrics from real Fee/Payment/Student records)
router.get('/fees/stats', authenticate, requireRole(...FINANCE_ROLES), async (req: Request, res: Response) => {
  const prisma = getPrisma();

  try {
    if (prisma) {
      const [fees, payments, students] = await Promise.all([
        prisma.fee.findMany({ select: { totalAmount: true, paidAmount: true, balanceAmount: true } }),
        prisma.payment.findMany({
          include: {
            student: { select: { name: true, studentIdNumber: true } },
            fee: { include: { course: { select: { title: true } } } },
          },
          orderBy: { paymentDate: 'desc' },
          take: 10,
        }),
        prisma.student.findMany({ select: { feeStatus: true } }),
      ]);

      const totalFeesExpected = fees.reduce((acc, f) => acc + f.totalAmount, 0);
      const totalCollected = fees.reduce((acc, f) => acc + f.paidAmount, 0);
      const totalOutstanding = Math.max(0, totalFeesExpected - totalCollected);
      const collectionRate = totalFeesExpected > 0 ? Math.round((totalCollected / totalFeesExpected) * 1000) / 10 : 0;

      const statusCounts = {
        PAID: students.filter((s) => s.feeStatus === 'PAID').length,
        PARTIALLY_PAID: students.filter((s) => s.feeStatus === 'PARTIALLY_PAID').length,
        PENDING: students.filter((s) => s.feeStatus === 'PENDING').length,
      };

      return res.json({
        success: true,
        stats: {
          totalFeesExpected,
          totalCollected,
          totalOutstanding,
          collectionRate,
          feeRecordsCount: fees.length,
          statusCounts,
          recentPayments: payments.map((p) => ({
            id: p.id,
            receiptNumber: p.receiptNumber,
            studentIdNumber: p.student?.studentIdNumber || '',
            studentName: p.student?.name || '',
            courseName: p.fee?.course?.title || 'General',
            amount: p.amount,
            paymentMethod: p.paymentMethod,
            transactionReference: p.transactionReference,
            paymentDate: p.paymentDate.toISOString(),
          })),
        },
      });
    }

    return res.json({
      success: true,
      stats: {
        totalFeesExpected: 0,
        totalCollected: 0,
        totalOutstanding: 0,
        collectionRate: 0,
        feeRecordsCount: 0,
        statusCounts: { PAID: 0, PARTIALLY_PAID: 0, PENDING: 0 },
        recentPayments: [],
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to compute fee stats from DB');
    return res.status(500).json({ success: false, error: 'Failed to calculate fee statistics' });
  }
});

// GET /api/fees (List all student fees with status & search filters)
router.get('/fees', authenticate, requireRole(...FINANCE_ROLES), async (req: Request, res: Response) => {
  const { status, search } = req.query;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const where: any = {};
      if (status && status !== 'ALL') where.status = String(status);
      if (search && String(search).trim()) {
        const q = String(search).trim();
        where.student = {
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { studentIdNumber: { contains: q, mode: 'insensitive' } },
            { email: { contains: q, mode: 'insensitive' } },
          ],
        };
      }

      const fees = await prisma.fee.findMany({
        where,
        include: {
          student: { select: { id: true, studentIdNumber: true, name: true, email: true, phone: true } },
          course: { select: { id: true, title: true, courseCode: true } },
          payments: { orderBy: { paymentDate: 'desc' } },
        },
        orderBy: { createdAt: 'desc' },
      });

      return res.json({ success: true, count: fees.length, fees });
    }

    return res.json({ success: true, count: 0, fees: [] });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch fees list from DB');
    return res.status(500).json({ success: false, error: 'Failed to load fee ledger from database' });
  }
});

// POST /api/fees/assign (Assign fee to a student)
router.post('/fees/assign', authenticate, requireRole(...FINANCE_ROLES), async (req: Request, res: Response) => {
  const parsed = assignFeeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: 'Invalid fee assignment input', details: parsed.error.issues });
  }

  const { studentId, courseId, totalAmount, dueDate } = parsed.data;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const student = await prisma.student.findUnique({ where: { id: studentId } });
      if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

      const fee = await prisma.$transaction(async (tx) => {
        const created = await tx.fee.create({
          data: {
            id: `fee-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            studentId,
            courseId: courseId || student.courseId || null,
            totalAmount,
            paidAmount: 0,
            balanceAmount: totalAmount,
            dueDate: dueDate ? new Date(dueDate) : null,
            status: 'PENDING',
          },
          include: { student: true, course: true },
        });

        await tx.auditLog.create({
          data: {
            userId: req.user?.id || null,
            userEmail: req.user?.email || null,
            action: 'FEE_ASSIGNED',
            entityType: 'Fee',
            entityId: created.id,
            details: { studentId, totalAmount },
            ipAddress: req.ip || null,
          },
        });

        return created;
      });

      return res.status(201).json({ success: true, fee });
    }

    return res.status(503).json({ success: false, error: 'Database connection required to assign fee records.' });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to assign fee');
    return res.status(500).json({ success: false, error: 'Failed to assign fee record' });
  }
});

// POST /api/payments (Record a payment and generate receipt atomically)
router.post('/payments', authenticate, requireRole(...FINANCE_ROLES), async (req: Request, res: Response) => {
  const parsed = recordPaymentSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: 'Invalid payment payload', details: parsed.error.issues });
  }

  const { feeId, studentId, amount, remarks } = parsed.data;
  const method = parsed.data.paymentMode || parsed.data.paymentMethod || 'CASH';
  const ref = parsed.data.transactionRef ?? parsed.data.transactionReference ?? null;

  if (!feeId && !studentId) {
    return res.status(400).json({ success: false, error: 'Either feeId or studentId is required' });
  }

  const receiptNumber = `RCT-${new Date().getFullYear()}-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 89)}`;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const outcome = await prisma.$transaction(async (tx) => {
        let targetFee: any = null;
        if (feeId) {
          targetFee = await tx.fee.findUnique({ where: { id: feeId } });
          if (!targetFee) return { errorStatus: 404, error: 'Fee record not found' };
        } else if (studentId) {
          const student = await tx.student.findUnique({
            where: { id: studentId },
            include: { course: true },
          });
          if (!student) return { errorStatus: 404, error: 'Student not found' };

          targetFee = await tx.fee.findFirst({ where: { studentId } });
          if (!targetFee) {
            const defaultAmount = student.course?.fee && student.course.fee > 0 ? student.course.fee : 45000;
            targetFee = await tx.fee.create({
              data: {
                id: `fee-${Date.now()}`,
                studentId,
                courseId: student.courseId || null,
                totalAmount: defaultAmount,
                paidAmount: 0,
                balanceAmount: defaultAmount,
                status: 'PENDING',
              },
            });
          }
        }

        const remainingBalance = Math.max(0, targetFee.totalAmount - targetFee.paidAmount);
        if (remainingBalance === 0) {
          return { errorStatus: 400, error: 'This fee account is already paid in full.' };
        }
        if (amount > remainingBalance) {
          return {
            errorStatus: 400,
            error: `Payment amount (${amount}) exceeds remaining balance (${remainingBalance}).`,
          };
        }

        const newPaid = targetFee.paidAmount + amount;
        const newBalance = Math.max(0, targetFee.totalAmount - newPaid);
        const newStatus = newBalance === 0 ? 'PAID' : 'PARTIALLY_PAID';

        const payment = await tx.payment.create({
          data: {
            id: `pay-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            feeId: targetFee.id,
            studentId: targetFee.studentId,
            amount,
            paymentDate: new Date(),
            paymentMethod: method,
            transactionReference: ref,
            receiptNumber,
            remarks: remarks || null,
          },
        });

        await tx.fee.update({
          where: { id: targetFee.id },
          data: {
            paidAmount: newPaid,
            balanceAmount: newBalance,
            status: newStatus,
          },
        });

        await tx.student.update({
          where: { id: targetFee.studentId },
          data: { feeStatus: newStatus },
        });

        await tx.auditLog.create({
          data: {
            userId: req.user?.id || null,
            userEmail: req.user?.email || null,
            action: 'PAYMENT_RECORDED',
            entityType: 'Payment',
            entityId: payment.id,
            details: { receiptNumber, amount, studentId: targetFee.studentId, newStatus },
            ipAddress: req.ip || null,
          },
        });

        return { payment, newStatus, newBalance };
      });

      if ('errorStatus' in outcome) {
        return res.status(outcome.errorStatus as number).json({ success: false, error: outcome.error });
      }

      return res.status(201).json({
        success: true,
        message: 'Payment recorded and official receipt issued successfully',
        payment: outcome.payment,
        feeStatus: outcome.newStatus,
        balanceRemaining: outcome.newBalance,
      });
    }

    return res.status(503).json({ success: false, error: 'Database connection required to record real financial payments.' });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to record payment');
    return res.status(500).json({ success: false, error: 'Failed to process payment transaction' });
  }
});

// GET /api/payments/:id/receipt (Printable receipt HTML/JSON with ownership validation)
router.get('/payments/:id/receipt', authenticate, async (req: Request, res: Response) => {
  const { id } = req.params;
  const prisma = getPrisma();

  try {
    if (!prisma) {
      return res.status(404).json({ success: false, error: 'Payment receipt not found' });
    }

    const payment = await prisma.payment.findFirst({
      where: { OR: [{ id }, { receiptNumber: id }] },
      include: {
        student: { include: { guardians: true } },
        fee: { include: { course: true } },
      },
    });

    if (!payment) {
      return res.status(404).json({ success: false, error: 'Payment receipt not found' });
    }

    // Object-level authorization for Student & Parent roles
    const role = req.user?.role;
    if (role === 'STUDENT' && payment.student.email.toLowerCase() !== req.user?.email?.toLowerCase()) {
      return res.status(403).json({ success: false, error: 'Forbidden: You may only access your own fee receipts.' });
    }
    if (role === 'PARENT') {
      const isGuardian = payment.student.guardians.some(
        (g) => g.email.toLowerCase() === req.user?.email?.toLowerCase()
      );
      if (!isGuardian) {
        return res.status(403).json({ success: false, error: 'Forbidden: You may only access receipts for your linked ward.' });
      }
    }

    if (req.query.format === 'html') {
      const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Receipt ${escapeHtml(payment.receiptNumber)} - TEAM B Coaching Institute</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #fff; color: #1e293b; padding: 40px; margin: 0; }
    .receipt-box { max-width: 650px; margin: auto; border: 2px solid #e2e8f0; border-radius: 16px; padding: 32px; }
    .header { display: flex; justify-content: space-between; border-bottom: 2px solid #0284c7; padding-bottom: 20px; }
    .badge { background: #e0f2fe; color: #0284c7; padding: 4px 12px; border-radius: 9999px; font-weight: bold; font-size: 12px; }
    .table { width: 100%; border-collapse: collapse; margin-top: 24px; }
    .table td { padding: 12px; text-align: left; border-bottom: 1px solid #e2e8f0; }
    .total-box { margin-top: 24px; background: #f8fafc; padding: 16px; border-radius: 12px; }
    .print-btn { display: block; margin: 20px auto 0; padding: 10px 20px; background: #0284c7; color: white; border: none; border-radius: 8px; cursor: pointer; }
    @media print { .print-btn { display: none; } }
  </style>
</head>
<body>
  <div class="receipt-box">
    <div class="header">
      <div>
        <h2 style="margin: 0; color: #0284c7;">TEAM B COACHING INSTITUTE</h2>
        <p style="margin: 4px 0 0; font-size: 12px; color: #64748b;">Official Tuition & Academic Fee Receipt</p>
      </div>
      <div style="text-align: right;">
        <span class="badge">PAID</span>
        <p style="margin: 6px 0 0; font-family: monospace; font-size: 14px; font-weight: bold;">${escapeHtml(payment.receiptNumber)}</p>
      </div>
    </div>
    <table class="table">
      <tr><td><strong>Student Name:</strong></td><td>${escapeHtml(payment.student?.name || 'Student')}</td></tr>
      <tr><td><strong>Student ID:</strong></td><td>${escapeHtml(payment.student?.studentIdNumber || 'N/A')}</td></tr>
      <tr><td><strong>Course Enrolled:</strong></td><td>${escapeHtml(payment.fee?.course?.title || 'General Curriculum')}</td></tr>
      <tr><td><strong>Payment Date:</strong></td><td>${escapeHtml(new Date(payment.paymentDate).toLocaleDateString())}</td></tr>
      <tr><td><strong>Payment Mode:</strong></td><td>${escapeHtml(payment.paymentMethod)}</td></tr>
      ${payment.transactionReference ? `<tr><td><strong>Transaction Ref:</strong></td><td>${escapeHtml(payment.transactionReference)}</td></tr>` : ''}
    </table>
    <div class="total-box">
      <div style="display: flex; justify-content: space-between; font-size: 18px; font-weight: bold;">
        <span>Amount Paid:</span>
        <span style="color: #059669;">₹${Number(payment.amount).toLocaleString('en-IN')}</span>
      </div>
      <div style="display: flex; justify-content: space-between; font-size: 12px; color: #64748b; margin-top: 8px;">
        <span>Total Course Fee: ₹${Number(payment.fee?.totalAmount || payment.amount).toLocaleString('en-IN')}</span>
        <span>Outstanding Balance: ₹${Number(payment.fee?.balanceAmount || 0).toLocaleString('en-IN')}</span>
      </div>
    </div>
    <p style="text-align: center; font-size: 11px; color: #94a3b8; margin-top: 30px;">
      This is a computer-generated receipt issued by TEAM B Coaching Institute Management System.
    </p>
    <button class="print-btn" onclick="window.print()">Print / Save as PDF</button>
  </div>
</body>
</html>`;
      res.setHeader('Content-Type', 'text/html');
      return res.send(html);
    }

    return res.json({ success: true, receipt: payment });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch receipt');
    return res.status(500).json({ success: false, error: 'Failed to retrieve payment receipt' });
  }
});

export default router;
