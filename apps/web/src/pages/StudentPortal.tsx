import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchApi } from '../lib/api.js';
import { useAuth } from '../context/AuthContext.js';
import { QueryErrorBanner, LoadingPanel, EmptyPanel } from '../components/common/QueryState.js';
import { Award, CheckCircle, AlertCircle, Printer } from 'lucide-react';

export const StudentPortal: React.FC = () => {
  const { user } = useAuth();
  const isStaffPreview = user?.role !== 'STUDENT';
  const [selectedStudentId, setSelectedStudentId] = useState<string>('');

  const { data: studentsData } = useQuery({
    queryKey: ['students-portal-list'],
    queryFn: () => fetchApi('/api/students?limit=50'),
    enabled: isStaffPreview,
  });

  const students = studentsData?.students || [];
  const activeTargetId = isStaffPreview ? (selectedStudentId || students[0]?.id || '') : '';
  const portalUrl = activeTargetId ? `/api/portal/student/${activeTargetId}` : '/api/portal/student';

  const {
    data: portalData,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['student-portal', activeTargetId],
    queryFn: () => fetchApi(portalUrl),
    enabled: !isStaffPreview || students.length > 0 || Boolean(selectedStudentId),
  });

  const student = portalData?.student;
  const attendance = portalData?.attendance;
  const fees = portalData?.fees;
  const examResults = portalData?.examResults || [];

  const avgExamPct =
    examResults.length > 0
      ? Math.round((examResults.reduce((sum: number, r: any) => sum + Number(r.percentage || 0), 0) / examResults.length) * 10) / 10
      : null;

  const totalExpected = Number(fees?.totalExpected || 0);
  const totalPaid = Number(fees?.totalPaid || 0);
  const totalBalance = Number(fees?.totalBalance || 0);
  const feePct = totalExpected > 0 ? Math.min(100, Math.round((totalPaid / totalExpected) * 100)) : 0;

  return (
    <div className="space-y-6">
      {/* Header & Student Switcher (Staff Preview Only) */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center space-x-3">
            <h1 className="text-xl font-bold text-white tracking-tight">Student Self-Service Portal</h1>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-cyan-500/10 text-cyan-400 border border-cyan-500/20 font-mono">
              {isStaffPreview ? 'Staff Preview' : 'Student View'}
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Personal academic dashboard: enrolled batch, verified attendance track, fee balance, and published exam grades
          </p>
        </div>

        {isStaffPreview && students.length > 0 && (
          <div className="flex items-center space-x-2">
            <span className="text-xs text-slate-400">Viewing Student:</span>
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
        <LoadingPanel message="Loading student academic portal..." />
      ) : isError ? (
        <QueryErrorBanner title="Unable to load student portal data" error={error} onRetry={() => refetch()} />
      ) : !student ? (
        <div className="glass-panel rounded-2xl border border-slate-800">
          <EmptyPanel
            message="No linked student profile found."
            subtext="Enroll or link a student account to view academic progress."
          />
        </div>
      ) : (
        <>
          {/* Profile Overview Card */}
          <div className="glass-panel p-6 rounded-2xl border border-slate-800 bg-gradient-to-r from-slate-950 via-slate-900 to-slate-950">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="flex items-center space-x-4">
                <div className="w-14 h-14 rounded-2xl bg-gradient-to-tr from-cyan-600 to-indigo-600 flex items-center justify-center text-white font-bold text-xl shadow-lg">
                  {student.name?.charAt(0) || 'S'}
                </div>
                <div>
                  <div className="flex items-center space-x-2">
                    <h2 className="text-lg font-bold text-white">{student.name}</h2>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                      {student.studentStatus || 'ACTIVE'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Roll ID: <span className="font-mono text-cyan-400 font-semibold">{student.studentIdNumber}</span> • {student.email}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="px-3 py-2 rounded-xl bg-slate-900/80 border border-slate-800 text-xs">
                  <span className="text-[10px] text-slate-500 block">Enrolled Course</span>
                  <span className="font-semibold text-slate-200">{student.courseName || 'Unassigned'}</span>
                </div>
                <div className="px-3 py-2 rounded-xl bg-slate-900/80 border border-slate-800 text-xs">
                  <span className="text-[10px] text-slate-500 block">Current Batch</span>
                  <span className="font-semibold text-cyan-400">
                    {student.batch ? `${student.batch.name} (${student.batch.classCode})` : 'Unassigned'}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Real KPI Stats */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {/* Attendance */}
            <div className="glass-panel p-5 rounded-2xl border border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-400">Class Attendance (30d)</span>
                <span
                  className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                    (attendance?.attendancePercentage ?? 0) >= 75
                      ? 'bg-emerald-500/10 text-emerald-400'
                      : 'bg-rose-500/10 text-rose-400'
                  }`}
                >
                  {(attendance?.classesHeld ?? 0) === 0
                    ? 'No Sessions'
                    : (attendance?.attendancePercentage ?? 0) >= 75
                    ? 'Good Standing'
                    : 'Needs Attention'}
                </span>
              </div>
              <div className="flex items-baseline space-x-2">
                <span className="text-3xl font-extrabold text-white font-mono">
                  {(attendance?.classesHeld ?? 0) > 0 ? `${attendance.attendancePercentage}%` : '—'}
                </span>
                <span className="text-xs text-slate-500">of {attendance?.classesHeld ?? 0} sessions</span>
              </div>
              <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-emerald-500 rounded-full"
                  style={{ width: `${Math.min(100, attendance?.attendancePercentage ?? 0)}%` }}
                />
              </div>
              <p className="text-[10px] text-slate-400">
                {attendance?.classesPresent ?? 0} Present • {attendance?.classesExcused ?? 0} Excused • {attendance?.classesAbsent ?? 0} Absent
              </p>
            </div>

            {/* Fee Status */}
            <div className="glass-panel p-5 rounded-2xl border border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-400">Fee Account</span>
                <span
                  className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                    fees?.feeStatus === 'PAID'
                      ? 'bg-emerald-500/10 text-emerald-400'
                      : fees?.feeStatus === 'PARTIALLY_PAID'
                      ? 'bg-amber-500/10 text-amber-400'
                      : 'bg-rose-500/10 text-rose-400'
                  }`}
                >
                  {fees?.feeStatus || student.feeStatus || 'PENDING'}
                </span>
              </div>
              <div className="flex items-baseline space-x-2">
                <span className="text-3xl font-extrabold text-white font-mono">
                  {totalExpected > 0 ? `₹${totalPaid.toLocaleString('en-IN')}` : '—'}
                </span>
                <span className="text-xs text-slate-500">
                  {totalExpected > 0 ? `Paid of ₹${totalExpected.toLocaleString('en-IN')}` : 'No fee invoice assigned'}
                </span>
              </div>
              <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden">
                <div className="h-full bg-cyan-500 rounded-full" style={{ width: `${feePct}%` }} />
              </div>
              <p className="text-[10px] text-slate-400">
                {totalExpected === 0
                  ? 'Contact accounts to view fee schedule'
                  : totalBalance <= 0
                  ? 'No outstanding dues'
                  : `Remaining balance: ₹${totalBalance.toLocaleString('en-IN')}`}
              </p>
            </div>

            {/* Academic GPA / Exam Summary */}
            <div className="glass-panel p-5 rounded-2xl border border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-400">Published Exam Average</span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-cyan-500/10 text-cyan-400 font-bold">
                  {examResults.length} Results
                </span>
              </div>
              <div className="flex items-baseline space-x-2">
                <span className="text-3xl font-extrabold text-white font-mono">
                  {avgExamPct !== null ? `${avgExamPct}%` : '—'}
                </span>
                <span className="text-xs text-slate-500">Cumulative Score</span>
              </div>
              <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden">
                <div className="h-full bg-indigo-500 rounded-full" style={{ width: `${Math.min(100, avgExamPct ?? 0)}%` }} />
              </div>
              <p className="text-[10px] text-slate-400">
                {avgExamPct !== null ? 'Calculated from published exam marks' : 'No published exam results yet'}
              </p>
            </div>
          </div>

          {/* Examination Performance Report Cards */}
          <div className="glass-panel p-6 rounded-2xl border border-slate-800 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-2">
                <Award className="w-5 h-5 text-amber-400" />
                <h3 className="text-sm font-bold text-white">Published Examination Report Cards</h3>
              </div>
              <button
                onClick={() => window.print()}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium border border-slate-700 flex items-center space-x-1.5"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print Transcript</span>
              </button>
            </div>

            {examResults.length === 0 ? (
              <EmptyPanel
                message="No published examination results available."
                subtext="Report cards appear here once faculty publish exam results."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs text-slate-300">
                  <thead className="bg-slate-950/80 text-[10px] uppercase font-bold text-slate-400 tracking-wider border-b border-slate-800">
                    <tr>
                      <th className="py-3 px-4">Exam Assessment</th>
                      <th className="py-3 px-4">Date</th>
                      <th className="py-3 px-4">Marks Obtained</th>
                      <th className="py-3 px-4">Percentage</th>
                      <th className="py-3 px-4">Grade</th>
                      <th className="py-3 px-4">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-sans">
                    {examResults.map((resItem: any) => (
                      <tr key={resItem.id} className="hover:bg-slate-800/40 transition">
                        <td className="py-3 px-4 font-semibold text-white">{resItem.examTitle}</td>
                        <td className="py-3 px-4 text-slate-400">
                          {new Date(resItem.examDate).toLocaleDateString()}
                        </td>
                        <td className="py-3 px-4 font-mono font-semibold text-white">
                          {resItem.marksObtained} / {resItem.totalMarks || 100}
                        </td>
                        <td className="py-3 px-4 font-mono font-semibold text-cyan-400">
                          {resItem.percentage}%
                        </td>
                        <td className="py-3 px-4">
                          <span className="px-2 py-0.5 rounded font-mono font-bold bg-cyan-500/10 text-cyan-400 border border-cyan-500/20">
                            {resItem.grade}
                          </span>
                        </td>
                        <td className="py-3 px-4">
                          <span
                            className={`text-[10px] font-semibold flex items-center space-x-1 ${
                              resItem.status === 'PASSED' ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {resItem.status === 'PASSED' ? (
                              <CheckCircle className="w-3.5 h-3.5" />
                            ) : (
                              <AlertCircle className="w-3.5 h-3.5" />
                            )}
                            <span>{resItem.status}</span>
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default StudentPortal;
