import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchApi } from '../lib/api.js';
import { useAuth } from '../context/AuthContext.js';
import { QueryErrorBanner, LoadingPanel, EmptyPanel } from '../components/common/QueryState.js';
import { Users, CheckCircle, AlertTriangle, Printer, MessageSquare } from 'lucide-react';

export const ParentPortal: React.FC = () => {
  const { user } = useAuth();
  const isStaffPreview = user?.role !== 'PARENT';
  const [selectedStudentId, setSelectedStudentId] = useState<string>('');

  const { data: studentsData } = useQuery({
    queryKey: ['students-parent-list'],
    queryFn: () => fetchApi('/api/students?limit=50'),
    enabled: isStaffPreview,
  });

  const students = studentsData?.students || [];
  const activeTargetId = isStaffPreview ? (selectedStudentId || students[0]?.id || '') : '';
  const portalUrl = activeTargetId ? `/api/portal/parent/${activeTargetId}` : '/api/portal/parent';

  const {
    data: portalData,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['parent-portal', activeTargetId],
    queryFn: () => fetchApi(portalUrl),
    enabled: !isStaffPreview || students.length > 0 || Boolean(selectedStudentId),
  });

  const student = portalData?.student;
  const attendance = portalData?.attendance;
  const fees = portalData?.fees;
  const activeFlags = portalData?.activeFlags || [];
  const communications = portalData?.communications || [];

  const hasSessions = (attendance?.classesHeld ?? 0) > 0;
  const attendancePercent = Number(attendance?.attendancePercentage ?? 0);
  const isAttendanceAtRisk = hasSessions && attendancePercent < 75;

  const totalExpected = Number(fees?.totalExpected || 0);
  const totalPaid = Number(fees?.totalPaid || 0);
  const totalBalance = Number(fees?.totalBalance || 0);
  const feePct = totalExpected > 0 ? Math.min(100, Math.round((totalPaid / totalExpected) * 100)) : 0;

  return (
    <div className="space-y-6">
      {/* Header & Ward Selector (Staff Preview Only) */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center space-x-3">
            <h1 className="text-xl font-bold text-white tracking-tight">Parent Transparency & Engagement Portal</h1>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-indigo-500/10 text-indigo-400 border border-indigo-500/20 font-mono">
              {isStaffPreview ? 'Staff Preview (Guardian)' : 'Parent & Guardian View'}
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Verified oversight of attendance cadence, active engagement alerts, fee account, and parent communications
          </p>
        </div>

        {isStaffPreview && students.length > 0 && (
          <div className="flex items-center space-x-2">
            <span className="text-xs text-slate-400">Child Ward:</span>
            <select
              value={activeTargetId}
              onChange={(e) => setSelectedStudentId(e.target.value)}
              className="px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-medium focus:outline-none focus:border-cyan-500"
            >
              {students.slice(0, 25).map((s: any) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.studentIdNumber})
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {isLoading ? (
        <LoadingPanel message="Loading parent portal overview..." />
      ) : isError ? (
        <QueryErrorBanner title="Unable to load parent portal data" error={error} onRetry={() => refetch()} />
      ) : !student ? (
        <div className="glass-panel rounded-2xl border border-slate-800">
          <EmptyPanel
            message="No linked student ward found."
            subtext="Only guardians linked to an active student record can view ward reports."
          />
        </div>
      ) : (
        <>
          {/* Ward Profile Banner */}
          <div className="glass-panel p-6 rounded-2xl border border-slate-800 bg-gradient-to-r from-indigo-950/40 via-slate-900 to-slate-950">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="flex items-center space-x-4">
                <div className="w-14 h-14 rounded-2xl bg-indigo-600/30 border border-indigo-500/40 flex items-center justify-center text-indigo-300 font-bold text-xl">
                  <Users className="w-7 h-7" />
                </div>
                <div>
                  <div className="flex items-center space-x-2">
                    <h2 className="text-lg font-bold text-white">{student.name}</h2>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                      {student.studentStatus || 'ACTIVE'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Roll ID: <span className="font-mono text-cyan-400 font-semibold">{student.studentIdNumber}</span> • Course: {student.courseName || 'Unassigned'}
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {/* Attendance Monitor */}
            <div className="glass-panel p-5 rounded-2xl border border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-400">Class Attendance</span>
                {!hasSessions ? (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 font-bold">
                    No Records Yet
                  </span>
                ) : isAttendanceAtRisk ? (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-400 font-bold flex items-center space-x-1">
                    <AlertTriangle className="w-3 h-3" />
                    <span>Attendance Alert (&lt;75%)</span>
                  </span>
                ) : (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 font-bold flex items-center space-x-1">
                    <CheckCircle className="w-3 h-3" />
                    <span>Compliant (&gt;=75%)</span>
                  </span>
                )}
              </div>
              <div className="flex items-baseline space-x-2">
                <span className="text-3xl font-extrabold text-white font-mono">
                  {hasSessions ? `${attendancePercent}%` : '—'}
                </span>
                <span className="text-xs text-slate-500">across {attendance?.classesHeld ?? 0} sessions</span>
              </div>
              <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full ${isAttendanceAtRisk ? 'bg-rose-500' : 'bg-emerald-500'}`}
                  style={{ width: `${Math.min(100, attendancePercent)}%` }}
                />
              </div>
              <p className="text-[10px] text-slate-400">Mandatory criteria for exam qualification is 75%.</p>
            </div>

            {/* Fee Standing */}
            <div className="glass-panel p-5 rounded-2xl border border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-400">Tuition Fee Account</span>
                <span
                  className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                    fees?.feeStatus === 'PAID'
                      ? 'bg-emerald-500/10 text-emerald-400'
                      : 'bg-amber-500/10 text-amber-400'
                  }`}
                >
                  {fees?.feeStatus || student.feeStatus || 'PENDING'}
                </span>
              </div>
              <div className="flex items-baseline space-x-2">
                <span className="text-3xl font-extrabold text-emerald-400 font-mono">
                  {totalExpected > 0 ? `₹${totalPaid.toLocaleString('en-IN')}` : '—'}
                </span>
                <span className="text-xs text-slate-500">Paid in total</span>
              </div>
              <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden">
                <div className="h-full bg-cyan-500 rounded-full" style={{ width: `${feePct}%` }} />
              </div>
              <div className="flex items-center justify-between text-[10px] text-slate-400">
                <span>
                  {totalExpected === 0
                    ? 'No fee ledger assigned'
                    : totalBalance <= 0
                    ? 'All dues cleared'
                    : `Balance: ₹${totalBalance.toLocaleString('en-IN')}`}
                </span>
                <button
                  onClick={() => window.print()}
                  className="text-cyan-400 hover:underline flex items-center space-x-0.5"
                >
                  <Printer className="w-3 h-3" />
                  <span>Print Summary</span>
                </button>
              </div>
            </div>

            {/* Active Risk Flags Summary */}
            <div className="glass-panel p-5 rounded-2xl border border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-400">Engagement Status</span>
                <span
                  className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                    activeFlags.length > 0 ? 'bg-rose-500/10 text-rose-400' : 'bg-emerald-500/10 text-emerald-400'
                  }`}
                >
                  {activeFlags.length} Active Alerts
                </span>
              </div>
              <div className="text-xs text-slate-300">
                {activeFlags.length > 0
                  ? activeFlags[0].evidence
                  : 'No active attendance or academic engagement alerts for this student.'}
              </div>
            </div>
          </div>

          {/* Official Weekly Reports & Communication Log */}
          <div className="glass-panel p-6 rounded-2xl border border-slate-800 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center space-x-2">
                <MessageSquare className="w-5 h-5 text-indigo-400" />
                <h3 className="text-sm font-bold text-white">Approved Parent Notifications & Communication History</h3>
              </div>
              <span className="text-xs text-slate-400 font-mono">Verified Gateway Records</span>
            </div>

            {communications.length === 0 ? (
              <EmptyPanel
                message="No dispatched parent communications recorded yet."
                subtext="Approved coordinator notifications appear here after staff approval."
              />
            ) : (
              <div className="space-y-3">
                {communications.map((msg: any) => (
                  <div
                    key={msg.id}
                    className="p-3 rounded-xl bg-slate-950/60 border border-slate-800 flex items-start space-x-3 text-xs"
                  >
                    <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                    <div className="flex-1">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-white">
                          {msg.channel || 'NOTIFICATION'} • {msg.deliveryStatus || msg.status}
                        </span>
                        <span className="text-[10px] text-slate-500">
                          {msg.createdAt ? new Date(msg.createdAt).toLocaleString() : ''}
                        </span>
                      </div>
                      <p className="text-slate-400 mt-0.5">{msg.draftContent || msg.content}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default ParentPortal;
