import React, { useEffect, useState } from 'react';
import { fetchLeaveRequests, fetchLeaveTypes, createLeaveRequest, updateLeaveRequestStatus } from '../../api/attendance';

export const LeaveManagement: React.FC = () => {
  const [requests, setRequests] = useState<any[]>([]);
  const [leaveTypes, setLeaveTypes] = useState<any[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [showApplyModal, setShowApplyModal] = useState<boolean>(false);
  const [leaveTypeId, setLeaveTypeId] = useState<string>('');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [reason, setReason] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);

  const loadData = async () => {
    setLoading(true);
    try {
      const [reqData, typeData] = await Promise.all([
        fetchLeaveRequests(),
        fetchLeaveTypes().catch(() => ({ leave_types: [] })),
      ]);
      setRequests(reqData.leave_requests || []);
      setLeaveTypes(typeData.leave_types || []);
      if (typeData.leave_types?.length > 0) {
        setLeaveTypeId(typeData.leave_types[0].id);
      }
    } catch (err: any) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const handleApplyLeave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!startDate || !endDate) {
      alert('Please select start and end dates');
      return;
    }
    setSubmitting(true);
    try {
      await createLeaveRequest({
        leave_type_id: leaveTypeId,
        start_date: startDate,
        end_date: endDate,
        reason: reason.trim(),
      });
      setShowApplyModal(false);
      setReason('');
      await loadData();
    } catch (err: any) {
      alert(err.message || 'Failed to submit leave request');
    } finally {
      setSubmitting(false);
    }
  };

  const handleStatusChange = async (requestId: string, status: 'approved' | 'rejected') => {
    try {
      await updateLeaveRequestStatus(requestId, status);
      await loadData();
    } catch (err: any) {
      alert(err.message || 'Failed to update leave status');
    }
  };

  return (
    <div className="space-y-6">
      <div className="att-section-header">
        <div>
          <h1 className="att-h1">Structured Leave Management</h1>
          <p className="att-subtext">Submit leave applications & manage approval queue</p>
        </div>
        <button onClick={() => setShowApplyModal(true)} className="att-btn att-btn-emerald">
          + Apply for Leave
        </button>
      </div>

      {/* Leave Requests Table */}
      <div className="att-table-box">
        <table className="att-table">
          <thead>
            <tr>
              <th className="att-th">Staff Member</th>
              <th className="att-th">Leave Type</th>
              <th className="att-th">Date Range</th>
              <th className="att-th">Reason</th>
              <th className="att-th">Status</th>
              <th className="att-th" style={{ textAlign: 'right' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {requests.map((r) => (
              <tr key={r.id} className="att-tr">
                <td className="att-td" style={{ fontWeight: 600 }}>
                  {(r.users && r.users.display_name) || 'Staff'}
                </td>
                <td className="att-td" style={{ fontSize: '0.75rem' }}>
                  {(r.leave_types && r.leave_types.name) || 'Leave'}
                </td>
                <td className="att-td" style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>
                  {r.start_date} to {r.end_date}
                </td>
                <td className="att-td" style={{ color: 'var(--text-secondary)', fontSize: '0.75rem' }}>
                  {r.reason || '--'}
                </td>
                <td className="att-td">
                  <span
                    className={`att-badge ${
                      r.status === 'approved' ? 'att-badge-in' : r.status === 'rejected' ? 'att-badge-absent' : 'att-badge-out'
                    }`}
                  >
                    {r.status.toUpperCase()}
                  </span>
                </td>
                <td className="att-td" style={{ textAlign: 'right' }}>
                  {r.status === 'pending' && (
                    <div style={{ display: 'flex', gap: '0.375rem', justifyContent: 'flex-end' }}>
                      <button
                        onClick={() => handleStatusChange(r.id, 'approved')}
                        className="att-btn att-btn-emerald att-btn-sm"
                      >
                        Approve
                      </button>
                      <button
                        onClick={() => handleStatusChange(r.id, 'rejected')}
                        className="att-btn att-btn-danger att-btn-sm"
                      >
                        Reject
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ))}

            {requests.length === 0 && !loading && (
              <tr>
                <td colSpan={6} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-tertiary)' }}>
                  No leave requests found.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Apply Leave Modal */}
      {showApplyModal && (
        <div className="att-modal-backdrop">
          <form onSubmit={handleApplyLeave} className="att-modal-box">
            <h3 style={{ fontSize: '1.125rem', fontWeight: 700, marginBottom: '1rem' }}>Apply for Leave</h3>

            <div className="att-form-group">
              <label className="att-label">Leave Type</label>
              <select
                value={leaveTypeId}
                onChange={(e) => setLeaveTypeId(e.target.value)}
                className="att-select"
              >
                {leaveTypes.map((t) => (
                  <option key={t.id} value={t.id}>{t.name} ({t.is_paid ? 'Paid' : 'Unpaid'})</option>
                ))}
                {leaveTypes.length === 0 && <option value="">Casual Leave</option>}
              </select>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
              <div className="att-form-group">
                <label className="att-label">Start Date</label>
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  required
                  className="att-input"
                />
              </div>
              <div className="att-form-group">
                <label className="att-label">End Date</label>
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  required
                  className="att-input"
                />
              </div>
            </div>

            <div className="att-form-group">
              <label className="att-label">Reason</label>
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={3}
                placeholder="State your leave reason..."
                className="att-textarea"
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '1rem' }}>
              <button
                type="button"
                onClick={() => setShowApplyModal(false)}
                className="att-btn att-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="att-btn att-btn-emerald"
              >
                {submitting ? 'Submitting...' : 'Submit Application'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
