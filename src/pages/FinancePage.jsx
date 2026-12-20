import { useState, useEffect, useCallback, useRef } from 'react';
import { Wallet, Plus, ChevronLeft, Trash2, CheckCircle2, Clock, AlertCircle, TrendingDown, Calendar, Shield, Users, Pencil, FileText, ExternalLink } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogFooter, AlertDialogDescription } from '@/components/ui/alert-dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';

// ── API 工具 ────────────────────────────────────────────────
function getAuthHeaders(json = false) {
  const headers = {};
  try {
    const token = localStorage.getItem('ai_buddy_token');
    if (token) headers['Authorization'] = `Bearer ${token}`;
  } catch {}
  if (json) headers['Content-Type'] = 'application/json';
  return headers;
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { ...getAuthHeaders(options.body && typeof options.body === 'string'), ...options.headers },
  });
  return res.json();
}

// ── 常量 ────────────────────────────────────────────────────
const LOAN_TYPES = {
  mortgage: '房贷', car: '车贷', consumer: '消费贷',
  credit_card: '信用卡分期', other: '其他',
};

const REPAYMENT_METHODS = {
  equal_payment: '等额本息', equal_principal: '等额本金', fixed_payment: '自由还款(固定月供)',
};

const LOAN_STATUS = {
  active: '还款中', paid_off: '已结清', closed: '已关闭',
};

const PAYMENT_STATUS = {
  pending: '待还', paid: '已还', overdue: '逾期', partial: '部分还款',
};

// ── 工具函数 ────────────────────────────────────────────────
// 本地日期转 YYYY-MM-DD（避免 toISOString 的 UTC 偏移导致日期差一天）
function dateLocal(d) {
  if (!d) return '';
  const date = new Date(d);
  if (isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function todayLocal() {
  return dateLocal(new Date());
}

function formatDate(d) {
  if (!d) return '—';
  const date = new Date(d);
  if (isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function formatMoney(n) {
  if (n == null) return '—';
  return '¥' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function daysUntil(dateStr) {
  if (!dateStr) return null;
  const target = new Date(dateStr);
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  target.setHours(0, 0, 0, 0);
  return Math.round((target - now) / 86400000);
}

// 金额以「万」为单位展示：数字放大、单位小字，便于一眼读数
function Money({ value, className = '', small = false }) {
  if (value == null || isNaN(value)) return <span className={className}>—</span>;
  const n = Number(value);
  const numCls = small ? 'text-sm font-bold' : 'text-2xl font-bold align-baseline';
  const unitCls = small ? 'text-[10px] font-medium text-gray-400' : 'text-xs font-medium text-gray-400';
  const useWan = Math.abs(n) >= 10000;
  const num = useWan
    ? parseFloat((n / 10000).toFixed(3))
    : n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const unit = useWan ? '万' : '元';
  return (
    <span className={className}>
      <span className={numCls}>{num}</span>
      <span className={`${unitCls} ml-0.5`}>{unit}</span>
    </span>
  );
}

// 汇总区复用的小方块
function StatCard({ label, value, sub, accent = 'text-gray-800' }) {
  return (
    <div className="bg-white rounded-lg border border-gray-100 p-3">
      <div className="text-xs text-gray-400">{label}</div>
      <div className={`mt-0.5 ${accent}`}>{value}</div>
      {sub && <div className="text-[11px] text-gray-400 mt-0.5">{sub}</div>}
    </div>
  );
}

// 备注：默认最多 3 行，超出可展开/收起
function NotesBlock({ notes }) {
  const [open, setOpen] = useState(false);
  const [clampable, setClampable] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    setOpen(false);
    setClampable(false);
    if (ref.current) {
      setClampable(ref.current.scrollHeight > ref.current.clientHeight + 2);
    }
  }, [notes]);
  if (!notes) return null;
  return (
    <div className="pt-2 border-t border-gray-50">
      <div
        ref={ref}
        className={`text-sm text-gray-500 whitespace-pre-wrap break-words ${open ? '' : 'line-clamp-3'}`}
      >
        {notes}
      </div>
      {clampable && (
        <button
          onClick={() => setOpen(!open)}
          className="mt-1 text-xs font-medium"
          style={{ color: '#5a7a00' }}
        >
          {open ? '收起 ▲' : '展开全部 ▼'}
        </button>
      )}
    </div>
  );
}

// ── 贷款表单 ────────────────────────────────────────────────
function LoanFormDialog({ open, onClose, onSubmit, initial, initialPayments }) {
  const [form, setForm] = useState({
    name: '', loan_type: 'other', institution: '', principal: '',
    annual_rate: '', term_months: '', repayment_method: 'equal_payment', monthly_payment: '',
    start_date: todayLocal(), repayment_day: 1, status: 'active', notes: '',
  });
  // 还款计划模式：auto（自动计算）| manual（手动录入）
  const [scheduleMode, setScheduleMode] = useState('auto');
  // 手动模式的每期金额数组（字符串方便输入）
  const [manualAmounts, setManualAmounts] = useState([]);

  useEffect(() => {
    if (initial) {
      setForm({
        name: initial.name || '',
        loan_type: initial.loan_type || 'other',
        institution: initial.institution || '',
        principal: initial.principal != null ? String(initial.principal) : '',
        annual_rate: initial.annual_rate != null ? String(initial.annual_rate) : '',
        term_months: initial.term_months != null ? String(initial.term_months) : '',
        repayment_method: initial.repayment_method || 'equal_payment',
        start_date: dateLocal(initial.start_date) || todayLocal(),
        repayment_day: initial.repayment_day || 1,
        status: initial.status || 'active',
        notes: initial.notes || '',
      });
      // 编辑时，用已有还款计划回填手动金额
      if (Array.isArray(initialPayments) && initialPayments.length > 0) {
        setManualAmounts(initialPayments.map(p => String(p.due_amount)));
      }
    } else {
      setForm({
        name: '', loan_type: 'other', institution: '', principal: '',
        annual_rate: '', term_months: '', repayment_method: 'equal_payment',
        start_date: todayLocal(), repayment_day: 1, status: 'active', notes: '',
      });
      setManualAmounts([]);
    }
    setScheduleMode('auto');
  }, [initial, open, initialPayments]);

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const middleCount = (n) => n > 1 ? n - 1 : 0;

  const fillDefaultManual = () => {
    const n = parseInt(form.term_months) || 0;
    if (n > 0) setManualAmounts(Array(n).fill(''));
  };

  // 当 term_months 变化时，同步手动模式的期数
  useEffect(() => {
    const n = parseInt(form.term_months) || 0;
    if (scheduleMode !== 'manual' || n === 0) return;
    setManualAmounts(prev => {
      if (prev.length === n) return prev;
      const next = [...prev];
      if (next.length < n) {
        while (next.length < n) next.push('');
      } else {
        next.length = n;
      }
      return next;
    });
  }, [form.term_months, scheduleMode]);

  // 快捷填充：中间 N 期都是 X 元，最后一期单独 Y 元
  const fillPattern = (middleCount, middleAmount, lastAmount) => {
    const n = parseInt(form.term_months) || 0;
    if (n === 0) return;
    const result = [];
    for (let i = 0; i < n - 1; i++) result.push(String(middleAmount || ''));
    if (lastAmount !== undefined && n > 0) result.push(String(lastAmount || ''));
    setManualAmounts(result);
  };

  const updateAmount = (idx, val) => {
    setManualAmounts(prev => {
      const next = [...prev];
      next[idx] = val;
      return next;
    });
  };

  const totalManual = manualAmounts.reduce((s, a) => s + (parseFloat(a) || 0), 0);
  const principalNum = parseFloat(form.principal) || 0;
  const totalDiff = principalNum ? (totalManual - principalNum) : 0;

  const handleSubmit = () => {
    if (!form.name.trim()) { toast.error('请输入贷款名称'); return; }
    if (!form.principal || parseFloat(form.principal) <= 0) { toast.error('请输入有效的本金'); return; }
    if (!form.term_months || parseInt(form.term_months) <= 0) { toast.error('请输入有效的期数'); return; }
    if (!form.start_date) { toast.error('请选择放款日'); return; }

    const payload = {
      ...form,
      principal: parseFloat(form.principal),
      annual_rate: parseFloat(form.annual_rate) || 0,
      term_months: parseInt(form.term_months),
      repayment_day: parseInt(form.repayment_day) || 1,
    };

    if (scheduleMode === 'manual') {
      // 校验手动金额
      const amounts = manualAmounts.map(a => parseFloat(a)).filter(a => a > 0);
      if (amounts.length !== manualAmounts.length) {
        toast.error('请为每期都填写还款金额'); return;
      }
      if (amounts.length === 0) { toast.error('请至少填写一期金额'); return; }
      // 警告但不阻止：总金额 < 本金（用户可能是故意的）
      if (totalManual < principalNum && principalNum > 0) {
        if (!confirm(`所有期数合计 ${formatMoney(totalManual)}，小于本金 ${formatMoney(principalNum)}，确定要这样吗？`)) return;
      }
      payload.custom_schedule = manualAmounts.map(a => parseFloat(a));
    }

    onSubmit(payload);
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{initial ? '编辑贷款' : '新增贷款'}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-2 max-h-[70vh] overflow-y-auto pr-1">
          {/* 基础信息 */}
          <div>
            <label className="text-xs text-gray-500 mb-1 block">贷款名称 *</label>
            <Input value={form.name} onChange={e => set('name', e.target.value)} placeholder="如：房贷、车贷" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-500 mb-1 block">类型</label>
              <Select value={form.loan_type} onValueChange={v => set('loan_type', v)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(LOAN_TYPES).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">贷款机构</label>
              <Input value={form.institution} onChange={e => set('institution', e.target.value)} placeholder="如：招商银行" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-500 mb-1 block">本金 (元) *</label>
              <Input type="number" value={form.principal} onChange={e => set('principal', e.target.value)} placeholder="如：500000" />
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">年利率 (%)</label>
              <Input type="number" step="0.01" value={form.annual_rate} onChange={e => set('annual_rate', e.target.value)} placeholder="如：4.25" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-500 mb-1 block">期数 (月) *</label>
              <Input type="number" value={form.term_months} onChange={e => set('term_months', e.target.value)} placeholder="如：360" />
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">还款方式</label>
              <Select value={form.repayment_method} onValueChange={v => set('repayment_method', v)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(REPAYMENT_METHODS).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          {form.repayment_method === 'fixed_payment' && (
            <div className="pt-3 border-t border-gray-100">
              <label className="text-xs text-gray-500 mb-1 block">固定月供 (元) *</label>
              <Input type="number" min="1" value={form.monthly_payment} onChange={e => set('monthly_payment', e.target.value)} placeholder="银行锁定的每月还款额，如：2461" />
              <p className="text-[11px] text-gray-400 mt-1">自由还款：月供固定，按真实利率计息、本金递减（常见于公积金）</p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-500 mb-1 block">放款日 *</label>
              <Input type="date" value={form.start_date} onChange={e => set('start_date', e.target.value)} />
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">每月还款日</label>
              <Input type="number" min="1" max="31" value={form.repayment_day} onChange={e => set('repayment_day', e.target.value)} />
            </div>
          </div>
          <div>
            <label className="text-xs text-gray-500 mb-1 block">贷款状态</label>
            <Select value={form.status} onValueChange={v => set('status', v)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {Object.entries(LOAN_STATUS).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
              </SelectContent>
            </Select>
            <p className="text-[11px] text-gray-400 mt-1">全部期次还完后可改为「已结清」，已结清的贷款在列表中默认折叠</p>
          </div>

          {/* 还款计划模式切换 */}
          <div className="pt-3 border-t border-gray-100">
            <label className="text-xs text-gray-600 font-medium mb-2 block">还款计划</label>
            <div className="flex gap-2 p-1 bg-gray-50 rounded-lg text-sm">
              <button
                type="button"
                onClick={() => setScheduleMode('auto')}
                className={`flex-1 py-1.5 rounded-md font-medium transition-colors ${scheduleMode === 'auto' ? 'bg-white shadow text-gray-800' : 'text-gray-500 hover:text-gray-700'}`}
              >
                自动计算
              </button>
              <button
                type="button"
                onClick={() => { setScheduleMode('manual'); if (!initialPayments || initialPayments.length === 0) fillDefaultManual(); }}
                className={`flex-1 py-1.5 rounded-md font-medium transition-colors ${scheduleMode === 'manual' ? 'bg-white shadow text-gray-800' : 'text-gray-500 hover:text-gray-700'}`}
              >
                手动录入
              </button>
            </div>

            {scheduleMode === 'auto' && (
              <p className="text-xs text-gray-400 mt-2">
                根据本金、利率、期数和还款方式自动生成每期金额
              </p>
            )}

            {scheduleMode === 'manual' && (
              <div className="mt-3 space-y-3">
                {/* 快捷填充 */}
                <div className="p-3 bg-indigo-50 rounded-lg space-y-2">
                  <div className="text-xs font-medium text-indigo-700">快捷填充</div>
                  <div className="text-[11px] text-indigo-600">
                    规则：{middleCount(manualAmounts.length) || '?'} 期相同金额 + 最后一期不同
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[11px] text-gray-500 mb-0.5 block">中间每期金额</label>
                      <Input
                        type="number"
                        placeholder="如：1500"
                        onChange={e => {
                          const n = parseInt(form.term_months) || 0;
                          if (n > 1) fillPattern(n - 1, e.target.value, manualAmounts[n - 1] || '');
                        }}
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-gray-500 mb-0.5 block">最后一期金额</label>
                      <Input
                        type="number"
                        placeholder="如：2000"
                        onChange={e => {
                          const n = parseInt(form.term_months) || 0;
                          setManualAmounts(prev => {
                            const next = [...prev];
                            if (next.length < n) {
                              while (next.length < n) next.push(next[next.length - 1] || '');
                            }
                            next[n - 1] = e.target.value;
                            return next;
                          });
                        }}
                      />
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      // 一键按剩余金额填最后一期
                      const n = parseInt(form.term_months) || 0;
                      if (n < 2) return;
                      const middleAmt = parseFloat(manualAmounts[0]) || 0;
                      if (middleAmt <= 0) { toast.error('请先填中间每期金额'); return; }
                      const totalMiddle = middleAmt * (n - 1);
                      const principal = parseFloat(form.principal) || 0;
                      const last = Math.max(0, principal - totalMiddle);
                      setManualAmounts(prev => {
                        const next = prev.map(() => String(middleAmt));
                        next[n - 1] = String(Math.round(last * 100) / 100);
                        return next;
                      });
                    }}
                    className="text-[11px] text-indigo-600 hover:text-indigo-800 underline"
                  >
                    根据本金反推最后一期 = 本金 - 中间总金额
                  </button>
                </div>

                {/* 汇总提示 */}
                <div className="flex items-center justify-between text-xs px-2">
                  <span className="text-gray-500">
                    {manualAmounts.filter(a => parseFloat(a) > 0).length} / {manualAmounts.length} 期已填
                  </span>
                  <span className={`font-medium ${totalDiff < -0.5 ? 'text-red-500' : totalDiff > 0.5 ? 'text-amber-600' : 'text-green-600'}`}>
                    合计 {formatMoney(totalManual)}
                    {principalNum > 0 && (
                      <span className="ml-1 text-gray-400 font-normal">
                        (本金 {formatMoney(principalNum)})
                      </span>
                    )}
                  </span>
                </div>

                {/* 每期金额输入列表 */}
                <div className="max-h-40 overflow-y-auto rounded-lg border border-gray-100 p-2 space-y-1">
                  {manualAmounts.map((amt, i) => (
                    <div key={i} className="flex items-center gap-2 text-xs">
                      <span className={`w-14 flex-shrink-0 ${i === manualAmounts.length - 1 ? 'text-amber-600 font-medium' : 'text-gray-400'}`}>
                        {i === manualAmounts.length - 1 ? '末期' : `第 ${i + 1} 期`}
                      </span>
                      <Input
                        type="number"
                        step="0.01"
                        value={amt}
                        onChange={e => updateAmount(i, e.target.value)}
                        placeholder="金额"
                        className="h-8 text-xs"
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div>
            <label className="text-xs text-gray-500 mb-1 block">备注</label>
            <Textarea value={form.notes} onChange={e => set('notes', e.target.value)} rows={2} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button onClick={handleSubmit} style={{ backgroundColor: '#5a7a00' }} className="text-white hover:opacity-90">
            {initial ? '保存' : '创建'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── 保险常量 ────────────────────────────────────────────────
const INSURANCE_TYPE_OPTIONS = [
  { value: 'social_medical', label: '医保' },
  { value: 'puhui', label: '普惠保' },
  { value: 'medical', label: '医疗险' },
  { value: 'critical_illness', label: '重疾险' },
  { value: 'life', label: '寿险' },
  { value: 'annuity', label: '年金/储蓄' },
  { value: 'property', label: '财产险' },
  { value: 'accident', label: '意外险' },
  { value: 'auto', label: '车险' },
  { value: 'other', label: '其他' },
];

const PAYMENT_FREQUENCY_OPTIONS = [
  { value: 'yearly', label: '按年' },
  { value: 'half_year', label: '按半年' },
  { value: 'quarterly', label: '按季' },
  { value: 'monthly', label: '按月' },
  { value: 'single', label: '趸交' },
  { value: 'other', label: '其他' },
];

const INSURANCE_STATUS = {
  active: '有效',
  pending: '待生效',
  lapsed: '已失效',
  cancelled: '已退保',
};

const SOCIAL_SECURITY_OPTIONS = ['有社保', '无社保', '不适用'];

const CONTRACT_STATUS_OPTIONS = ['正式保单', '投保中', '临时保单', '已失效', '已退保', '理赔终止'];

function paymentFrequencyLabel(v) {
  return PAYMENT_FREQUENCY_OPTIONS.find(o => o.value === v)?.label || v || '';
}

function InsuranceTypeBadge({ type }) {
  const opt = INSURANCE_TYPE_OPTIONS.find(o => o.value === type);
  const colorMap = {
    social_medical: '#e3f0ff', puhui: '#e6f7f1',
    medical: '#e0f7e9', critical_illness: '#fde8e8', life: '#e8eefd',
    annuity: '#fdf3e7', property: '#eef1f5', accident: '#fdf0e7',
    auto: '#e6f4f7', other: '#f1f1f1',
  };
  return (
    <span
      className="px-1.5 py-0.5 rounded text-[11px] font-medium"
      style={{ backgroundColor: colorMap[type] || '#eee', color: '#444' }}
    >
      {opt?.label || type || '—'}
    </span>
  );
}

function InsuranceStatusBadge({ status }) {
  const text = INSURANCE_STATUS[status] || status || '';
  const colorMap = { active: '#15803d', pending: '#b45309', lapsed: '#dc2626', cancelled: '#6b7280' };
  return <span className="text-xs font-medium" style={{ color: colorMap[status] || '#6b7280' }}>{text}</span>;
}

// ── 保单 PDF 本地文件名 / 访问地址 ─────────────────────────
function policyFileName(p) {
  if (!p) return '';
  const str = String(p).replace(/^server:/, '');
  const i = str.lastIndexOf('/');
  return i >= 0 ? str.slice(i + 1) : str;
}

function policyFileUrl(p) {
  const name = policyFileName(p);
  if (!name) return '';
  let token = '';
  try { token = localStorage.getItem('ai_buddy_token') || ''; } catch {}
  return `/api/policy_file?name=${encodeURIComponent(name)}${token ? `&token=${encodeURIComponent(token)}` : ''}`;
}

// ── 保单 PDF 预览 ───────────────────────────────────────────
function InsurancePdfDialog({ open, onClose, title, src, externalUrl }) {
  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="w-full max-w-4xl mx-auto rounded-none sm:rounded-xl h-[92dvh] sm:h-[88dvh] p-0 gap-0 flex flex-col">
        <DialogHeader className="px-4 py-3 border-b border-gray-100 flex-row items-center justify-between space-y-0">
          <DialogTitle className="text-sm font-medium truncate pr-4">{title || '电子保单'}</DialogTitle>
          <div className="flex items-center gap-2 flex-shrink-0">
            {externalUrl && (
              <a href={externalUrl} target="_blank" rel="noreferrer" className="text-xs text-[#5a7a00] underline">原链</a>
            )}
            {src && (
              <a href={src} target="_blank" rel="noreferrer" className="text-xs text-[#5a7a00] underline">新窗口打开</a>
            )}
            <button onClick={onClose} className="text-xs text-gray-400 hover:text-gray-600">关闭</button>
          </div>
        </DialogHeader>
        {src ? (
          <iframe src={src} title={title || '电子保单'} className="flex-1 w-full border-0 bg-gray-50" />
        ) : (
          <div className="flex-1 flex items-center justify-center text-sm text-gray-400">没有可用的保单文件</div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ── 保险表单分区标题 ────────────────────────────────────────
function FormSection({ title, children }) {
  return (
    <div className="space-y-3">
      <div className="text-[11px] font-semibold tracking-wide text-[#5a7a00] pt-1">{title}</div>
      {children}
    </div>
  );
}

// ── 保险表单 ────────────────────────────────────────────────
function InsuranceFormDialog({ open, onClose, onSubmit, initial, members = [] }) {
  const EMPTY = {
    name: '', insurance_type: 'medical', company: '', policy_no: '', application_no: '',
    insured_person: '', profile_id: '', policyholder: '',
    coverage_amount: '', coverage_terms: '', insurance_period: '', riders: '',
    social_security: '', contract_status: '正式保单',
    effective_date: '', expiry_date: '', payment_frequency: 'yearly', payment_term: '',
    annual_premium: '', next_payment_amount: '', next_payment_date: '',
    bank_name: '', bank_account: '', auto_renew: false,
    auto_debit: false, pay_channel: '', pay_url: '',
    beneficiary: '', beneficiary_ratio: '',
    broker_name: '', broker_phone: '', claim_hotline: '', claim_process: '',
    e_policy_url: '', e_policy_path: '',
    status: 'active', notes: '',
  };
  const [form, setForm] = useState(EMPTY);

  useEffect(() => {
    if (open) {
      if (initial) {
        const n = initial;
        setForm({
          name: n.name || '',
          insurance_type: n.insurance_type || 'medical',
          company: n.company || '',
          policy_no: n.policy_no || '',
          application_no: n.application_no || '',
          insured_person: n.insured_person || '',
          profile_id: n.profile_id != null ? String(n.profile_id) : '',
          policyholder: n.policyholder || '',
          coverage_amount: n.coverage_amount != null ? String(n.coverage_amount) : '',
          coverage_terms: n.coverage_terms || '',
          insurance_period: n.insurance_period || '',
          riders: n.riders || '',
          social_security: n.social_security || '',
          contract_status: n.contract_status || '',
          effective_date: dateLocal(n.effective_date),
          expiry_date: dateLocal(n.expiry_date),
          payment_frequency: n.payment_frequency || 'yearly',
          payment_term: n.payment_term || '',
          annual_premium: n.annual_premium != null ? String(n.annual_premium) : '',
          next_payment_amount: n.next_payment_amount != null ? String(n.next_payment_amount) : '',
          next_payment_date: dateLocal(n.next_payment_date),
          bank_name: n.bank_name || '',
          bank_account: n.bank_account || '',
          auto_renew: !!n.auto_renew,
          auto_debit: !!n.auto_debit,
          pay_channel: n.pay_channel || '',
          pay_url: n.pay_url || '',
          beneficiary: n.beneficiary || '',
          beneficiary_ratio: n.beneficiary_ratio != null ? String(n.beneficiary_ratio) : '',
          broker_name: n.broker_name || '',
          broker_phone: n.broker_phone || '',
          claim_hotline: n.claim_hotline || '',
          claim_process: n.claim_process || '',
          e_policy_url: n.e_policy_url || '',
          e_policy_path: n.e_policy_path || '',
          status: n.status || 'active',
          notes: n.notes || '',
        });
      } else {
        setForm(EMPTY);
      }
    }
  }, [open, initial]);

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const handleSubmit = () => {
    if (!form.name.trim()) { toast.error('请填写保险名称'); return; }
    onSubmit(form);
  };

  // 选择被保人（家庭成员）：自动填充姓名 + profile_id
  const onPickMember = (memberId) => {
    if (!memberId) {
      set('profile_id', ''); set('insured_person', ''); return;
    }
    const m = members.find(x => String(x.id) === String(memberId));
    set('profile_id', String(memberId));
    set('insured_person', m ? m.patient_name : form.insured_person);
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="w-full max-w-lg mx-auto rounded-none sm:rounded-xl max-h-[100dvh] sm:max-h-[90dvh] overflow-y-auto overflow-x-hidden p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle className="text-base">{initial ? '编辑保险' : '添加保险'}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-2">
          <FormSection title="基本信息">
            <div>
              <label className="text-xs text-gray-500 mb-1 block">保险名称 *</label>
              <Input value={form.name} onChange={e => set('name', e.target.value)} placeholder="如：太保健康蓝医保长期医疗险（20年期费率可调）" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">类型</label>
                <Select value={form.insurance_type} onValueChange={v => set('insurance_type', v)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {INSURANCE_TYPE_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">保险公司</label>
                <Input value={form.company} onChange={e => set('company', e.target.value)} placeholder="如：太平洋健康" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">保单号</label>
                <Input value={form.policy_no} onChange={e => set('policy_no', e.target.value)} />
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">投保单号</label>
                <Input value={form.application_no} onChange={e => set('application_no', e.target.value)} placeholder="选填" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">保单状态</label>
                <Select value={form.contract_status || 'none'} onValueChange={v => set('contract_status', v === 'none' ? '' : v)}>
                  <SelectTrigger><SelectValue placeholder="选填" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">未填</SelectItem>
                    {CONTRACT_STATUS_OPTIONS.map(o => <SelectItem key={o} value={o}>{o}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">险种状态</label>
                <Select value={form.status} onValueChange={v => set('status', v)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {Object.entries(INSURANCE_STATUS).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </FormSection>

          <FormSection title="投保关系">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">投保人</label>
                <Input value={form.policyholder} onChange={e => set('policyholder', e.target.value)} placeholder="如：王君龙" />
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">被保人</label>
                <Select value={form.profile_id || 'none'} onValueChange={v => onPickMember(v === 'none' ? '' : v)}>
                  <SelectTrigger><SelectValue placeholder="选家庭成员" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">不在档案里（手填）</SelectItem>
                    {members.map(m => <SelectItem key={m.id} value={String(m.id)}>{m.patient_name || '未命名'}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <Input value={form.insured_person} onChange={e => set('insured_person', e.target.value)} placeholder="被保人姓名" />
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">身故受益人</label>
                <Input value={form.beneficiary} onChange={e => set('beneficiary', e.target.value)} placeholder="如：法定" />
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">受益比例</label>
                <Input value={form.beneficiary_ratio} onChange={e => set('beneficiary_ratio', e.target.value)} placeholder="如：100%" />
              </div>
            </div>
          </FormSection>

          <FormSection title="保障内容">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">保额（元）</label>
                <Input type="number" step="0.01" value={form.coverage_amount} onChange={e => set('coverage_amount', e.target.value)} placeholder="0.00" />
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">保险期间</label>
                <Input value={form.insurance_period} onChange={e => set('insurance_period', e.target.value)} placeholder="如：1年 / 30年 / 终身" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">有无社保</label>
                <Select value={form.social_security || 'none'} onValueChange={v => set('social_security', v === 'none' ? '' : v)}>
                  <SelectTrigger><SelectValue placeholder="选填" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">未填</SelectItem>
                    {SOCIAL_SECURITY_OPTIONS.map(o => <SelectItem key={o} value={o}>{o}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">缴费期间</label>
                <Input value={form.payment_term} onChange={e => set('payment_term', e.target.value)} placeholder="如：20年 / 1年" />
              </div>
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">附加险</label>
              <Textarea value={form.riders} onChange={e => set('riders', e.target.value)} rows={2} placeholder="如：重度疾病多次给付（附加）、住院津贴（不附加）" />
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">保障条款</label>
              <Textarea value={form.coverage_terms} onChange={e => set('coverage_terms', e.target.value)} rows={2} placeholder="保障范围、免赔额、免责等" />
            </div>
          </FormSection>

          <FormSection title="时间与缴费">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">生效日</label>
                <Input type="date" value={form.effective_date} onChange={e => set('effective_date', e.target.value)} />
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">保障结束日</label>
                <Input type="date" value={form.expiry_date} onChange={e => set('expiry_date', e.target.value)} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">缴费频率</label>
                <Select value={form.payment_frequency} onValueChange={v => set('payment_frequency', v)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {PAYMENT_FREQUENCY_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">保费 / 期（元）</label>
                <Input type="number" step="0.01" value={form.annual_premium} onChange={e => set('annual_premium', e.target.value)} placeholder="0.00" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">下期应缴保费（元）</label>
                <Input type="number" step="0.01" value={form.next_payment_amount} onChange={e => set('next_payment_amount', e.target.value)} placeholder="0.00" />
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">下期应缴日期</label>
                <Input type="date" value={form.next_payment_date} onChange={e => set('next_payment_date', e.target.value)} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">续期银行</label>
                <Input value={form.bank_name} onChange={e => set('bank_name', e.target.value)} placeholder="如：招商银行" />
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">续期账号</label>
                <Input value={form.bank_account} onChange={e => set('bank_account', e.target.value)} placeholder="如：6214****0421" />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Switch checked={form.auto_renew} onCheckedChange={v => set('auto_renew', v)} />
              <Label className="text-sm text-gray-600">自动续保 / 逾期垫缴</Label>
            </div>
            <div className="flex items-center gap-2">
              <Switch checked={form.auto_debit} onCheckedChange={v => set('auto_debit', v)} />
              <Label className="text-sm text-gray-600">自动扣费（到点自动从银行卡/账户扣款）</Label>
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">缴费渠道</label>
              <Input value={form.pay_channel} onChange={e => set('pay_channel', e.target.value)} placeholder="如：招商银行代扣 6214****0421 / 「太平洋蓝医保」公众号自助缴费" />
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">缴费入口链接</label>
              <Input value={form.pay_url} onChange={e => set('pay_url', e.target.value)} placeholder="https://...（可选，点「去缴费」直接打开）" />
            </div>
          </FormSection>

          <FormSection title="理赔与服务">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 mb-1 block">报案电话</label>
                <Input value={form.claim_hotline} onChange={e => set('claim_hotline', e.target.value)} placeholder="如：95500" />
              </div>
              <div>
                <label className="text-xs text-gray-500 mb-1 block">服务经纪人</label>
                <Input value={form.broker_name} onChange={e => set('broker_name', e.target.value)} placeholder="如：王春丹" />
              </div>
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">经纪人电话</label>
              <Input value={form.broker_phone} onChange={e => set('broker_phone', e.target.value)} placeholder="如：13810807992" />
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">理赔流程 / 报案方式</label>
              <Textarea value={form.claim_process} onChange={e => set('claim_process', e.target.value)} rows={4} placeholder="出险报案→理赔申请→资料受理→案件审核→理赔结案；报案渠道、快递地址等" />
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">电子保单链接</label>
              <Input value={form.e_policy_url} onChange={e => set('e_policy_url', e.target.value)} placeholder="https://..." />
            </div>
            <div>
              <label className="text-xs text-gray-500 mb-1 block">电子保单存放路径</label>
              <Input value={form.e_policy_path} onChange={e => set('e_policy_path', e.target.value)} placeholder="如：data/policies/xxx.pdf" />
            </div>
          </FormSection>

          <FormSection title="备注">
            <Textarea value={form.notes} onChange={e => set('notes', e.target.value)} rows={3} placeholder="交费历史、特殊约定等" />
          </FormSection>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button onClick={handleSubmit} style={{ backgroundColor: '#5a7a00' }} className="text-white hover:opacity-90">保存</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── 保险详情（默认只读，点编辑才可改） ──────────────────────
function InfoRow({ label, children }) {
  if (children === null || children === undefined || children === '' || children === '—') return null;
  return (
    <div className="flex gap-3 py-1.5 border-b border-gray-50 last:border-0">
      <div className="text-xs text-gray-400 w-24 flex-shrink-0 pt-0.5">{label}</div>
      <div className="text-sm text-gray-700 flex-1 min-w-0 break-words">{children}</div>
    </div>
  );
}

function InsuranceDetailDialog({ open, data, members = [], onClose, onEdit, onDelete, onOpenPolicy }) {
  if (!data) return null;
  const member = members.find(m => String(m.id) === String(data.profile_id));
  const days = daysUntil(data.expiry_date);
  const nearExpiry = days !== null && days >= 0 && days <= 30;
  const expired = days !== null && days < 0;
  const payDays = daysUntil(data.next_payment_date);
  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="w-full max-w-lg mx-auto rounded-none sm:rounded-xl max-h-[100dvh] sm:max-h-[90dvh] overflow-y-auto overflow-x-hidden p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle className="text-base leading-snug pr-6">{data.name}</DialogTitle>
        </DialogHeader>

        <div className="flex items-center gap-2 flex-wrap pb-2">
          <InsuranceTypeBadge type={data.insurance_type} />
          <InsuranceStatusBadge status={data.status} />
          {data.contract_status && <Badge variant="outline" className="text-xs">{data.contract_status}</Badge>}
          {data.auto_renew ? <Badge className="text-xs bg-[#bbea3b]/30 text-[#5a7a00]">自动续保</Badge> : null}
        </div>

        <div className="space-y-3 py-1">
          <div>
            <div className="text-[11px] font-semibold tracking-wide text-[#5a7a00] mb-1">基本信息</div>
            <InfoRow label="保险公司">{data.company}</InfoRow>
            <InfoRow label="保单号"><span className="font-mono text-xs">{data.policy_no}</span></InfoRow>
            <InfoRow label="投保单号"><span className="font-mono text-xs">{data.application_no}</span></InfoRow>
            <InfoRow label="投保人">{data.policyholder}</InfoRow>
            <InfoRow label="被保人">{member?.patient_name || data.insured_person}</InfoRow>
            <InfoRow label="受益人">{data.beneficiary}{data.beneficiary_ratio ? `（${data.beneficiary_ratio}）` : ''}</InfoRow>
            <InfoRow label="有无社保">{data.social_security}</InfoRow>
          </div>

          <div>
            <div className="text-[11px] font-semibold tracking-wide text-[#5a7a00] mb-1">保障内容</div>
            <InfoRow label="保额">{data.coverage_amount != null ? formatMoney(data.coverage_amount) : ''}</InfoRow>
            <InfoRow label="保险期间">{data.insurance_period}</InfoRow>
            <InfoRow label="生效日">{data.effective_date ? formatDate(data.effective_date) : ''}</InfoRow>
            <InfoRow label="保障结束日">
              {data.expiry_date ? (
                <span className={nearExpiry || expired ? 'text-red-500 font-medium' : ''}>
                  {formatDate(data.expiry_date)}
                  {nearExpiry ? `（${days}天后到期）` : expired ? '（已过期）' : ''}
                </span>
              ) : ''}
            </InfoRow>
            <InfoRow label="附加险"><span className="whitespace-pre-wrap">{data.riders}</span></InfoRow>
            <InfoRow label="保障条款"><span className="whitespace-pre-wrap">{data.coverage_terms}</span></InfoRow>
          </div>

          <div>
            <div className="text-[11px] font-semibold tracking-wide text-[#5a7a00] mb-1">缴费信息</div>
            <InfoRow label="缴费方式">
              {data.auto_debit === true ? (
                <span className="inline-flex items-center gap-1 font-medium" style={{ color: '#0f766e' }}>
                  <CheckCircle2 className="w-3.5 h-3.5" /> 自动扣费（到期自动扣款，无需手动操作）
                </span>
              ) : data.auto_debit === false ? (
                <span className="inline-flex items-center gap-1 font-medium text-orange-600">
                  <AlertCircle className="w-3.5 h-3.5" /> 需手动缴费（到期前自己主动交）
                </span>
              ) : (
                <span className="text-gray-400">未标注</span>
              )}
            </InfoRow>
            <InfoRow label="缴费渠道">
              {(data.pay_channel || data.bank_name) ? (
                <span className="flex items-center gap-2 flex-wrap">
                  <span>{data.pay_channel || `${data.bank_name}代扣${data.bank_account ? ` ${data.bank_account}` : ''}`}</span>
                  {data.pay_url && (
                    <a href={data.pay_url} target="_blank" rel="noreferrer"
                      className="inline-flex items-center gap-0.5 text-xs px-2 py-0.5 rounded-full text-white" style={{ backgroundColor: '#5a7a00' }}>
                      去缴费
                    </a>
                  )}
                </span>
              ) : ''}
            </InfoRow>
            <InfoRow label="缴费频率">{paymentFrequencyLabel(data.payment_frequency)}</InfoRow>
            <InfoRow label="缴费期间">{data.payment_term}</InfoRow>
            <InfoRow label="保费 / 期">{data.annual_premium != null ? formatMoney(data.annual_premium) : ''}</InfoRow>
            <InfoRow label="下期应缴">
              {data.next_payment_date || data.next_payment_amount ? (
                <span className={payDays !== null && payDays >= 0 && payDays <= 30 ? 'text-red-500 font-medium' : ''}>
                  {data.next_payment_amount != null ? formatMoney(data.next_payment_amount) : '—'}
                  {data.next_payment_date ? ` · ${formatDate(data.next_payment_date)}` : ''}
                  {payDays !== null && payDays >= 0 && payDays <= 30 ? `（${payDays}天后）` : ''}
                </span>
              ) : ''}
            </InfoRow>
            <InfoRow label="续期银行">{data.bank_name}{data.bank_account ? ` · ${data.bank_account}` : ''}</InfoRow>
          </div>

          {(data.claim_hotline || data.claim_process || data.broker_name || data.e_policy_url || data.e_policy_path) && (
            <div>
              <div className="text-[11px] font-semibold tracking-wide text-[#5a7a00] mb-1">理赔与服务</div>
              <InfoRow label="报案电话">
                {data.claim_hotline ? <a href={`tel:${data.claim_hotline}`} className="text-[#5a7a00] underline">{data.claim_hotline}</a> : ''}
              </InfoRow>
              <InfoRow label="经纪人">
                {data.broker_name}
                {data.broker_phone ? <> · <a href={`tel:${data.broker_phone}`} className="text-[#5a7a00] underline">{data.broker_phone}</a></> : ''}
              </InfoRow>
              <InfoRow label="理赔流程"><span className="whitespace-pre-wrap text-[13px] leading-relaxed">{data.claim_process}</span></InfoRow>
              <InfoRow label="电子保单">
                {(policyFileUrl(data.e_policy_path) || data.e_policy_url) ? (
                  <div className="flex items-center gap-2 flex-wrap">
                    <button onClick={onOpenPolicy}
                      className="inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-full text-white" style={{ backgroundColor: '#5a7a00' }}>
                      <FileText className="w-3.5 h-3.5" /> 查看保单 PDF
                    </button>
                    {data.e_policy_url && (
                      <a href={data.e_policy_url} target="_blank" rel="noreferrer" className="text-xs text-[#5a7a00] underline">原链</a>
                    )}
                  </div>
                ) : (
                  <span className="text-xs text-gray-400">未归档</span>
                )}
              </InfoRow>
            </div>
          )}

          {data.notes && (
            <div>
              <div className="text-[11px] font-semibold tracking-wide text-[#5a7a00] mb-1">备注</div>
              <p className="text-[13px] text-gray-600 whitespace-pre-wrap leading-relaxed">{data.notes}</p>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" className="text-red-500 border-red-200 hover:bg-red-50" onClick={onDelete}>
            <Trash2 className="w-3.5 h-3.5" /> 删除
          </Button>
          <div className="flex-1" />
          <Button variant="outline" onClick={onClose}>关闭</Button>
          <Button onClick={onEdit} style={{ backgroundColor: '#5a7a00' }} className="text-white hover:opacity-90">
            <Pencil className="w-3.5 h-3.5" /> 编辑
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── 主页面 ──────────────────────────────────────────────────
export default function FinancePage() {
  const [loans, setLoans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingLoan, setEditingLoan] = useState(null);
  const [editingPayments, setEditingPayments] = useState(null);
  const [selectedLoan, setSelectedLoan] = useState(null);
  const [loanDetail, setLoanDetail] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [loanSummary, setLoanSummary] = useState(null);
  const [expandedPaymentId, setExpandedPaymentId] = useState(null);
  // 已结清/已关闭的贷款默认折叠，按需展开
  const [showSettled, setShowSettled] = useState(false);

  const loadLoans = useCallback(async () => {
    setLoading(true);
    try {
      const [data, sum] = await Promise.all([
        api('/api/loans?order=created_at:desc'),
        api('/api/loans/summary').catch(() => null),
      ]);
      setLoans(data.data || []);
      if (sum && sum.data) setLoanSummary(sum.data);
    } catch (err) {
      toast.error('加载贷款列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadLoans(); }, [loadLoans]);

  const loadLoanDetail = useCallback(async (id) => {
    try {
      const data = await api(`/api/loans/${id}/detail`);
      if (data.data) {
        setLoanDetail(data.data);
      } else {
        toast.error('加载详情失败');
      }
    } catch {
      toast.error('加载详情失败');
    }
  }, []);

  const handleSelectLoan = (loan) => {
    setSelectedLoan(loan);
    loadLoanDetail(loan.id);
  };

  const handleCreate = async (formData) => {
    try {
      const data = await api('/api/loans/create', {
        method: 'POST',
        body: JSON.stringify(formData),
      });
      if (data.data) {
        const isCustom = Array.isArray(formData.custom_schedule);
        toast.success(isCustom ? '贷款创建成功，自定义还款计划已保存' : '贷款创建成功，还款计划已自动生成');
        setDialogOpen(false);
        loadLoans();
      } else {
        toast.error(data.error?.message || '创建失败');
      }
    } catch {
      toast.error('创建失败');
    }
  };

  const handleUpdate = async (formData) => {
    if (!editingLoan) return;
    try {
      // 1) 先更新 loans 表基础字段（排除 custom_schedule）
      const { custom_schedule, ...loanFields } = formData;
      const patchData = await api(`/api/loans?filter=eq:id:${editingLoan.id}`, {
        method: 'PATCH',
        body: JSON.stringify(loanFields),
      });
      if (patchData.data === null && patchData.error) {
        toast.error(patchData.error.message || '保存失败');
        return;
      }

      // 2) 判断是否需要重建还款计划：手动模式，或修改了影响计划的字段
      const scheduleFields = ['principal', 'annual_rate', 'term_months', 'repayment_method', 'start_date', 'repayment_day'];
      const normDate = v => v ? String(v).slice(0, 10) : '';
      const changed = (a, b) => {
        if (a == null && b == null) return false;
        if (a == null || b == null) return true;
        if (typeof a === 'number' || typeof b === 'number') return Number(a) !== Number(b);
        return String(a).trim() !== String(b).trim();
      };
      const needsRebuild = Array.isArray(custom_schedule) || scheduleFields.some(k =>
        k === 'start_date' ? normDate(formData[k]) !== normDate(editingLoan[k]) : changed(formData[k], editingLoan[k])
      );

      if (needsRebuild) {
        const hasPaid = Array.isArray(editingPayments) && editingPayments.some(p => p.status === 'paid');
        if (hasPaid) {
          toast.error('已有还款记录，不能修改本金/利率/期数等影响还款计划的字段');
          setDialogOpen(false);
          setEditingLoan(null);
          setEditingPayments(null);
          loadLoans();
          return;
        }
        const rebuildData = await api(`/api/loans/${editingLoan.id}/rebuild-schedule`, {
          method: 'POST',
          body: JSON.stringify(Array.isArray(custom_schedule) ? { custom_schedule } : {}),
        });
        if (rebuildData.error) {
          toast.error(rebuildData.error.message);
          setDialogOpen(false);
          setEditingLoan(null);
          setEditingPayments(null);
          loadLoans();
          return;
        }
      }

      toast.success('已保存');
      setDialogOpen(false);
      setEditingLoan(null);
      setEditingPayments(null);
      loadLoans();
    } catch {
      toast.error('保存失败');
    }
  };

  // 打开编辑对话框，先加载还款计划
  const openLoanEdit = async (loan) => {
    setEditingLoan(loan);
    setEditingPayments(null);
    setDialogOpen(true);
    try {
      const data = await api(`/api/loans/${loan.id}/detail`);
      if (data.data && Array.isArray(data.data.payments)) {
        setEditingPayments(data.data.payments);
      }
    } catch { /* 加载失败没关系，手动模式下数组为空 */ }
  };

  // 打开新建对话框
  const openLoanCreate = () => {
    setEditingLoan(null);
    setEditingPayments(null);
    setDialogOpen(true);
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api(`/api/loan_payments?filter=eq:loan_id:${deleteTarget.id}`, { method: 'DELETE' });
      await api(`/api/loans?filter=eq:id:${deleteTarget.id}`, { method: 'DELETE' });
      toast.success('已删除');
      setDeleteTarget(null);
      loadLoans();
    } catch {
      toast.error('删除失败');
    }
  };

  // 修正还款状态：默认过期即视同准时归还（后端自动结转），
  // 仅真实逾期时手动标记 overdue，补还后再改回 paid
  const setPaymentStatus = async (payment, status) => {
    try {
      const body = status === 'overdue'
        ? { status, paid_amount: 0, paid_date: null }
        : { status: 'paid', paid_amount: payment.due_amount, paid_date: todayLocal() };
      await api(`/api/loan-payments/${payment.id}/mark`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      toast.success(status === 'overdue' ? '已标记为逾期' : '已记为准时归还');
      if (selectedLoan) loadLoanDetail(selectedLoan.id);
    } catch {
      toast.error('操作失败');
    }
  };

  // 一键修改贷款状态（还款中 / 已结清 / 已关闭）
  const setLoanStatus = async (loan, status) => {
    if (!loan) return;
    try {
      const r = await api(`/api/loans?filter=eq:id:${loan.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      if (r.error) { toast.error(r.error.message || '修改状态失败'); return; }
      toast.success(`已改为「${LOAN_STATUS[status] || status}」`);
      setLoans(prev => prev.map(l => (String(l.id) === String(loan.id) ? { ...l, status } : l)));
      if (selectedLoan && String(selectedLoan.id) === String(loan.id)) {
        setSelectedLoan(prev => ({ ...prev, status }));
        loadLoanDetail(loan.id);
      }
      loadLoans();
    } catch {
      toast.error('修改状态失败');
    }
  };

  // ── 聚合 tab：贷款 / 保险 ─────────────────────────────────
  const [activeSection, setActiveSection] = useState('loan');
  const [members, setMembers] = useState([]);
  const [insurances, setInsurances] = useState([]);
  const [insuranceLoading, setInsuranceLoading] = useState(false);
  const [insuranceDialog, setInsuranceDialog] = useState({ open: false, initial: null });
  const [insuranceDetail, setInsuranceDetail] = useState(null);
  const [insurancePdf, setInsurancePdf] = useState(null);
  const [insuranceDeleteTarget, setInsuranceDeleteTarget] = useState(null);

  const loadMembers = useCallback(async () => {
    try {
      const d = await api('/api/health_profiles?filter=deleted_at.is.null&order=created_at:asc');
      setMembers(Array.isArray(d.data) ? d.data : []);
    } catch { /* 成员列表加载失败可忽略 */ }
  }, []);

  const loadInsurances = useCallback(async () => {
    setInsuranceLoading(true);
    try {
      const d = await api('/api/health_insurances?order=created_at:desc');
      setInsurances(Array.isArray(d.data) ? d.data : []);
    } catch { toast.error('加载保险列表失败'); }
    setInsuranceLoading(false);
  }, []);

  useEffect(() => {
    if (activeSection === 'insurance') {
      loadInsurances();
      if (!members.length) loadMembers();
    }
  }, [activeSection, members.length, loadInsurances, loadMembers]);

  const handleSaveInsurance = async (form) => {
    const isNew = !insuranceDialog.initial;
    const id = insuranceDialog.initial?.id;
    const body = { ...form };
    delete body.id;
    const num = (v) => (v === '' || v === null || v === undefined ? null : parseFloat(v));
    const str = (v) => (v === '' || v === null || v === undefined ? null : v);
    const dt = (v) => (v === '' || v === null || v === undefined ? null : v);
    body.coverage_amount = num(form.coverage_amount);
    body.annual_premium = num(form.annual_premium);
    body.next_payment_amount = num(form.next_payment_amount);
    body.beneficiary_ratio = str(form.beneficiary_ratio);
    body.profile_id = form.profile_id ? form.profile_id : null;
    body.effective_date = dt(form.effective_date);
    body.expiry_date = dt(form.expiry_date);
    body.next_payment_date = dt(form.next_payment_date);
    body.insurance_period = str(form.insurance_period);
    body.payment_term = str(form.payment_term);
    body.social_security = str(form.social_security);
    body.contract_status = str(form.contract_status);
    body.riders = str(form.riders);
    body.policyholder = str(form.policyholder);
    body.application_no = str(form.application_no);
    body.bank_name = str(form.bank_name);
    body.bank_account = str(form.bank_account);
    body.broker_name = str(form.broker_name);
    body.broker_phone = str(form.broker_phone);
    body.claim_hotline = str(form.claim_hotline);
    body.claim_process = str(form.claim_process);
    body.e_policy_url = str(form.e_policy_url);
    body.e_policy_path = str(form.e_policy_path);
    body.pay_channel = str(form.pay_channel);
    body.pay_url = str(form.pay_url);
    body.auto_renew = form.auto_renew ? 1 : 0;
    body.auto_debit = form.auto_debit ? 1 : 0;
    const path = isNew ? '/api/health_insurances' : `/api/health_insurances?filter=eq:id:${id}`;
    const method = isNew ? 'POST' : 'PATCH';
    const r = await api(path, { method, body: JSON.stringify(body) });
    if (r.error) { toast.error(r.error.message); return; }
    toast.success(isNew ? '保险已添加' : '已保存');
    setInsuranceDialog({ open: false, initial: null });
    setInsuranceDetail(null);
    loadInsurances();
  };

  const handleDeleteInsurance = async () => {
    if (!insuranceDeleteTarget) return;
    const r = await api(`/api/health_insurances?filter=eq:id:${insuranceDeleteTarget.id}`, { method: 'DELETE' });
    if (r.error) { toast.error(r.error.message); return; }
    toast.success('已删除');
    setInsuranceDeleteTarget(null);
    setInsuranceDetail(null);
    loadInsurances();
  };

  const goLoan = () => { setActiveSection('loan'); setSelectedLoan(null); setLoanDetail(null); };
  const goInsurance = () => { setActiveSection('insurance'); setSelectedLoan(null); setLoanDetail(null); };

  // 顶部双大标签（贷款 / 保险），样式与阅读中心一致
  const renderGoldenGate = (current) => {
    const tab = (key, label, Icon, active) => (
      <button
        key={key}
        onClick={() => (key === 'loan' ? goLoan() : goInsurance())}
        aria-selected={active}
        className="flex items-center justify-center gap-2 py-3 rounded-xl border font-semibold transition-all active:scale-[0.98]"
        style={
          active
            ? { backgroundColor: '#5a7a00', color: '#ffffff', borderColor: '#5a7a00', boxShadow: '0 0 0 2px #bbea3b inset' }
            : { backgroundColor: '#ffffff', color: '#6b7280', borderColor: '#e5e7eb' }
        }
      >
        <Icon className="w-5 h-5" />
        {label}
      </button>
    );
    return (
      <div className="flex-shrink-0 bg-white border-b border-gray-200 px-4 pt-3 pb-3">
        <div className="max-w-4xl mx-auto">
          <div className="grid grid-cols-2 gap-3 max-w-md">
            {tab('loan', '贷款', TrendingDown, current === 'loan')}
            {tab('insurance', '保险', Shield, current === 'insurance')}
          </div>
        </div>
      </div>
    );
  };

  // ── 贷款详情视图（含还款计划表） ─────────────────────────
  if (activeSection === 'loan' && selectedLoan && loanDetail) {
    const s = loanDetail.summary || {};

    // 派生指标（用于方块展示）
    const totalPrincipal = parseFloat(loanDetail.principal) || 0;
    const totalInterest = s.total_interest || 0;
    const paidInterest = (loanDetail.payments || [])
      .filter(p => p.status === 'paid')
      .reduce((sum, p) => sum + (parseFloat(p.interest_amount) || 0), 0);
    const remainingInterest = Math.max(0, Math.round((totalInterest - paidInterest) * 100) / 100);
    const remainingPrincipal = s.remaining_principal || 0;
    const remainingAmount = Math.round((remainingPrincipal + remainingInterest) * 100) / 100;
    const principalPaid = Math.round((totalPrincipal - remainingPrincipal) * 100) / 100;
    const progressPct = s.total_installments ? Math.round((s.paid_installments / s.total_installments) * 100) : 0;
    const principalPct = totalPrincipal ? Math.round((principalPaid / totalPrincipal) * 100) : 0;
    const rateDiff = s.effective_rate != null
      ? Math.round((s.effective_rate - (parseFloat(loanDetail.annual_rate) || 0)) * 100) / 100
      : null;

    return (
      <div className="h-full overflow-y-auto bg-[#f5f5f5]">
        <div className="max-w-4xl mx-auto px-4 py-4 space-y-4">
          {/* 返回 + 标题 */}
          <div className="flex items-center gap-3">
            <Button variant="ghost" size="sm" onClick={() => { setSelectedLoan(null); setLoanDetail(null); }}>
              <ChevronLeft className="w-4 h-4" /> 返回
            </Button>
            <h2 className="text-lg font-bold text-gray-800 flex-1 truncate">{loanDetail.name}</h2>
            <Badge style={{ backgroundColor: '#bbea3b33', color: '#5a7a00' }}>
              {LOAN_STATUS[loanDetail.status] || loanDetail.status}
            </Badge>
            {loanDetail.status === 'paid_off' ? (
              <Button size="sm" variant="outline" onClick={() => setLoanStatus(loanDetail, 'active')}>
                改回还款中
              </Button>
            ) : (
              <Button
                size="sm"
                onClick={() => setLoanStatus(loanDetail, 'paid_off')}
                style={{ backgroundColor: '#5a7a00' }}
                className="text-white hover:opacity-90"
              >
                标记已结清
              </Button>
            )}
          </div>

          {/* 已结清提示：全部期次还完时给出建议 */}
          {loanDetail.status !== 'paid_off' && (s.remaining_installments || 0) === 0 && (
            <div className="bg-[#f4fbdc] border border-[#dcefa8] rounded-lg px-3 py-2 text-xs text-[#4b6b00]">
              所有期次已还完，可点右上角「标记已结清」归档这笔贷款。
            </div>
          )}

          {/* 身份卡：来源 / 类型 / 还款方式 */}
          <div className="bg-white rounded-lg border border-gray-100 p-4">
            <div className="grid grid-cols-3 gap-3">
              <div className="min-w-0">
                <div className="text-xs text-gray-400 mb-0.5">来源</div>
                <div className="text-sm font-bold text-gray-800 truncate">{loanDetail.institution || '—'}</div>
              </div>
              <div className="min-w-0">
                <div className="text-xs text-gray-400 mb-0.5">类型</div>
                <div className="text-sm font-bold text-gray-800 truncate">{LOAN_TYPES[loanDetail.loan_type] || '—'}</div>
              </div>
              <div className="min-w-0">
                <div className="text-xs text-gray-400 mb-0.5">还款方式</div>
                <div className="text-sm font-bold text-gray-800 truncate">{REPAYMENT_METHODS[loanDetail.repayment_method] || '—'}</div>
              </div>
            </div>
          </div>

          {/* 日期信息 + 备注（最多3行，可展开） */}
          <div className="bg-white rounded-lg border border-gray-100 p-4">
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div><span className="text-gray-400">放款日：</span>{formatDate(loanDetail.start_date)}</div>
            </div>
            <NotesBlock notes={loanDetail.notes} />
          </div>

          {/* 汇总卡片 · 进度与利率 */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {/* 还款进度：期数 + 本金，同卡两块 */}
            <div className="bg-white rounded-lg border border-gray-100 p-4">
              <div className="text-xs text-gray-400 mb-1">还款进度（期数）</div>
              <div className="flex items-baseline gap-2">
                <span className="text-2xl font-bold text-green-600">{s.paid_installments || 0}</span>
                <span className="text-sm text-gray-400">/ 共 {s.total_installments || 0} 期</span>
              </div>
              <div className="mt-2 h-2 rounded-full bg-gray-100 overflow-hidden">
                <div className="h-full rounded-full" style={{ width: `${progressPct}%`, backgroundColor: '#5a7a00' }} />
              </div>
              <div className="mt-1 text-[11px] text-gray-400">已完成 {progressPct}% · 剩 {s.remaining_installments || 0} 期</div>

              <div className="mt-3 pt-3 border-t border-gray-50">
                <div className="text-xs text-gray-400 mb-1">本金已还进度</div>
                <div className="flex items-baseline gap-1.5 flex-wrap">
                  <Money value={principalPaid} className="text-gray-800" />
                  <span className="text-xs font-bold text-gray-600">/ 共 <Money value={totalPrincipal} className="text-gray-600" /></span>
                </div>
                <div className="mt-2 h-2 rounded-full bg-gray-100 overflow-hidden">
                  <div className="h-full rounded-full" style={{ width: `${principalPct}%`, backgroundColor: '#bbea3b' }} />
                </div>
                <div className="mt-1 text-[11px] text-gray-400">已还本金 {principalPct}%</div>
                <div className="mt-0.5 text-[11px] text-orange-400">总利息 <Money value={totalInterest} small /></div>
              </div>
            </div>

            {/* 利率：IRR(重点) + 名义利率(次重点) 同格 */}
            <div className="bg-white rounded-lg border border-gray-100 p-4">
              <div className="text-xs text-gray-400 mb-1">利率</div>
              <div className="flex items-baseline gap-2">
                <span className="text-2xl font-bold" style={{ color: '#5a7a00' }}>
                  {s.effective_rate != null ? s.effective_rate.toFixed(2) + '%' : '—'}
                </span>
                <span className="text-sm text-gray-400">IRR 实际年化</span>
              </div>
              <div className="mt-2 flex items-center justify-between text-sm">
                <span className="text-gray-500">
                  名义年化 <span className="font-medium text-gray-700">{loanDetail.annual_rate}%</span>
                </span>
                {rateDiff != null && (
                  <span
                    className="text-[11px] px-1.5 py-0.5 rounded font-medium"
                    style={{ backgroundColor: rateDiff > 0 ? '#fef3c7' : '#dcfce7', color: rateDiff > 0 ? '#b45309' : '#15803d' }}
                  >
                    实际{rateDiff > 0 ? '高' : '低'} {Math.abs(rateDiff).toFixed(2)}pt
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* 汇总卡片 · 金额明细 */}
          <div className="grid grid-cols-2 md:grid-cols-2 gap-3">
            <StatCard
              label="已还金额"
              value={<Money value={s.total_paid} />}
              sub={`已还本金 ${formatMoney(principalPaid)} + 已还利息 ${formatMoney(paidInterest)}`}
            />
            <StatCard
              label="待还金额"
              value={<Money value={remainingAmount} />}
              accent="text-orange-600"
              sub={`本金 ${formatMoney(remainingPrincipal)} + 利息 ${formatMoney(remainingInterest)}`}
            />
          </div>

          {/* 汇总卡片 · 下一期待还 */}
          <div className="bg-white rounded-lg border border-gray-100 p-4 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs text-gray-400">下一期待还</div>
              <div className="text-xl font-bold text-gray-800">{s.next_due_amount != null ? <Money value={s.next_due_amount} /> : '—'}</div>
              <div className="text-[11px] text-gray-400">{formatDate(s.next_due_date) || '暂无待还期次'}</div>
            </div>
          </div>

          {/* 还款计划（两行式列表：默认准时归还，点击行可修正状态） */}
          <div className="bg-white rounded-lg border border-gray-100">
            <div className="px-4 py-3 border-b border-gray-50 flex items-center justify-between">
              <span className="text-sm font-medium text-gray-900">还款详情</span>
              <span className="text-[11px] text-gray-400">默认准时归还 · 点击条目可修正逾期</span>
            </div>
            <div>
              {(loanDetail.payments || []).map((p) => {
                const days = daysUntil(p.due_date);
                const isUpcoming = p.status === 'pending' && days != null && days <= 3 && days >= 0;
                const isOverdue = p.status === 'overdue';
                const expanded = expandedPaymentId === p.id;
                const statusBadge = p.status === 'paid' ? (
                  <Badge className="bg-green-100 text-green-700">准时归还</Badge>
                ) : p.status === 'overdue' ? (
                  <Badge className="bg-red-100 text-red-700">逾期</Badge>
                ) : p.status === 'partial' ? (
                  <Badge className="bg-blue-100 text-blue-700">部分还款</Badge>
                ) : (
                  <Badge className="bg-gray-100 text-gray-500">待还</Badge>
                );
                return (
                  <div
                    key={p.id}
                    className={`border-b border-gray-50 last:border-b-0 ${isOverdue ? 'bg-red-50' : isUpcoming ? 'bg-orange-50' : ''}`}
                  >
                    <div
                      className="px-4 py-2.5 cursor-pointer active:bg-gray-50"
                      onClick={() => setExpandedPaymentId(expanded ? null : p.id)}
                    >
                      {/* 第一行：期次 + 应还日 + 金额 + 状态 */}
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-400 w-9 flex-shrink-0">#{p.installment}</span>
                        <span className="text-sm text-gray-600">{formatDate(p.due_date)}</span>
                        {isUpcoming && <span className="text-xs text-orange-500 flex-shrink-0">（{days}天后）</span>}
                        <span className="ml-auto text-sm font-semibold text-gray-800 flex-shrink-0">{formatMoney(p.due_amount)}</span>
                        <span className="flex-shrink-0">{statusBadge}</span>
                      </div>
                      {/* 第二行：本金/利息拆解 */}
                      <div className="flex items-center gap-3 mt-0.5 pl-11 text-xs text-gray-400">
                        <span>本金 {formatMoney(p.principal_amount)}</span>
                        <span>利息 {formatMoney(p.interest_amount)}</span>
                        {p.status === 'paid' && p.paid_date && <span className="ml-auto">归还 {formatDate(p.paid_date)}</span>}
                        {isOverdue && <span className="ml-auto text-red-400">逾期未还</span>}
                      </div>
                    </div>
                    {/* 展开区：状态修正（默认不在列表上直接修改） */}
                    {expanded && (
                      <div className="px-4 pb-3 pl-14 flex items-center gap-2">
                        {p.status === 'overdue' ? (
                          <button
                            onClick={() => { setExpandedPaymentId(null); setPaymentStatus(p, 'paid'); }}
                            className="text-xs px-2.5 py-1.5 rounded-md font-medium text-white"
                            style={{ backgroundColor: '#5a7a00' }}
                          >
                            标记为准时归还
                          </button>
                        ) : (p.status === 'paid' || p.status === 'partial') ? (
                          <button
                            onClick={() => { setExpandedPaymentId(null); setPaymentStatus(p, 'overdue'); }}
                            className="text-xs px-2.5 py-1.5 rounded-md font-medium bg-red-500 text-white hover:bg-red-600"
                          >
                            标记为逾期
                          </button>
                        ) : (
                          <span className="text-xs text-gray-400">未到期，到期后将自动记为准时归还</span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ── 聚合视图：金刚区 + （贷款列表 | 保险列表） ───────────
  return (
    <div className="h-full flex flex-col bg-[#f5f5f5]">
      {renderGoldenGate(activeSection)}

      <div className="flex-1 overflow-y-auto min-h-0">
        {activeSection === 'insurance' ? (
          <div className="max-w-4xl mx-auto px-4 py-4 space-y-4">
            {/* 标题栏 */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Shield className="w-5 h-5" style={{ color: '#5a7a00' }} />
                <h2 className="text-lg font-bold text-gray-800">保险管理</h2>
              </div>
              <Button size="sm" onClick={() => setInsuranceDialog({ open: true, initial: null })} style={{ backgroundColor: '#5a7a00' }} className="text-white hover:opacity-90">
                <Plus className="w-4 h-4" /> 添加保险
              </Button>
            </div>

            {/* 保险列表 */}
            {insuranceLoading ? (
              <div className="space-y-3">
                {[1, 2, 3].map(i => <div key={i} className="h-16 bg-white rounded-lg animate-pulse" />)}
              </div>
            ) : insurances.length === 0 ? (
              <div className="bg-white rounded-lg border border-gray-100 py-16 text-center">
                <Shield className="w-10 h-10 mx-auto text-gray-300 mb-3" />
                <p className="text-sm text-gray-400">还没有保险记录</p>
                <p className="text-xs text-gray-300 mt-1">点击右上角「添加保险」记录家庭保单</p>
              </div>
            ) : (
              <div className="space-y-5">
                {(() => {
                  const groups = [];
                  const idx = new Map();
                  insurances.forEach((ins) => {
                    const member = members.find(m => String(m.id) === String(ins.profile_id));
                    const name = member?.patient_name || ins.insured_person || '未指定被保人';
                    const key = member ? `m-${member.id}` : `n-${name}`;
                    if (!idx.has(key)) {
                      const g = { key, name, items: [] };
                      idx.set(key, g);
                      groups.push(g);
                    }
                    idx.get(key).items.push(ins);
                  });
                  const yearlyOf = (ins) => {
                    const p = Number(ins.annual_premium) || 0;
                    switch (ins.payment_frequency) {
                      case 'monthly': return p * 12;
                      case 'quarterly': return p * 4;
                      case 'half_year': return p * 2;
                      default: return p;
                    }
                  };
                  return groups.map(g => (
                    <div key={g.key} className="space-y-2">
                      <div className="flex items-center justify-between px-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Users className="w-4 h-4" style={{ color: '#5a7a00' }} />
                          <span className="text-sm font-semibold text-gray-800">{g.name}</span>
                          <span className="text-[11px] text-gray-400">{g.items.length} 份</span>
                        </div>
                        <span className="text-[11px] text-gray-400">
                          年缴约 {formatMoney(Math.round(g.items.reduce((s, i) => s + yearlyOf(i), 0) * 100) / 100)}
                        </span>
                      </div>
                      <div className="space-y-2">
                        {g.items.map(ins => {
                          const days = daysUntil(ins.expiry_date);
                          const nearExpiry = days !== null && days >= 0 && days <= 7;
                          const expired = days !== null && days < 0;
                          const member = members.find(m => String(m.id) === String(ins.profile_id));
                          return (
                            <div key={ins.id}
                              onClick={() => setInsuranceDetail(ins)}
                              className="bg-white rounded-lg border border-gray-100 p-4 cursor-pointer hover:shadow-md active:scale-[0.99] transition-all">
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex-1 min-w-0">
                                  <button
                                    onClick={(e) => { e.stopPropagation(); setInsuranceDetail(ins); }}
                                    className="block w-full font-medium text-[#5a7a00] underline decoration-dotted underline-offset-2 hover:decoration-solid text-left whitespace-normal break-words leading-snug">
                                    {ins.name}
                                  </button>
                                  <div className="flex items-center gap-2 flex-wrap mt-1.5">
                                    <InsuranceTypeBadge type={ins.insurance_type} />
                                    <InsuranceStatusBadge status={ins.status} />
                                    {ins.auto_debit === true ? (
                                      <Badge className="text-xs" style={{ backgroundColor: '#e6f7f1', color: '#0f766e' }}>自动扣费</Badge>
                                    ) : ins.auto_debit === false ? (
                                      <Badge variant="outline" className="text-xs" style={{ borderColor: '#fed7aa', color: '#c2410c' }}>需手动缴费</Badge>
                                    ) : null}
                                    {ins.auto_renew ? <Badge className="text-xs bg-[#bbea3b]/30 text-[#5a7a00]">自动续保</Badge> : null}
                                  </div>
                                  {(ins.company || ins.policy_no) && (
                                    <div className="text-xs text-gray-500 mt-1.5 flex items-center gap-2 flex-wrap">
                                      {ins.company && <span className="truncate">{ins.company}</span>}
                                      {ins.policy_no && <span className="text-gray-400">保单号：{ins.policy_no}</span>}
                                    </div>
                                  )}
                                  {(ins.coverage_amount != null || ins.annual_premium != null) && (
                                    <div className="text-xs text-gray-500 mt-1 flex items-center gap-3 flex-wrap">
                                      {ins.coverage_amount != null && <span>保额：{formatMoney(ins.coverage_amount)}</span>}
                                      {ins.annual_premium != null && (
                                        <span>
                                          保费：{formatMoney(ins.annual_premium)}
                                          {ins.payment_frequency ? `（${paymentFrequencyLabel(ins.payment_frequency)}）` : ''}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                  {(ins.effective_date || ins.expiry_date) && (
                                    <div className="text-xs mt-1 flex items-center gap-2 flex-wrap">
                                      {ins.effective_date && <span className="text-gray-400">生效：{formatDate(ins.effective_date)}</span>}
                                      {ins.expiry_date && (
                                        <span className={nearExpiry || expired ? 'text-red-500 font-medium' : 'text-gray-400'}>
                                          到期：{formatDate(ins.expiry_date)}
                                          {nearExpiry ? `（${days}天后）` : expired ? '（已过期）' : ''}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                  {(ins.next_payment_date || ins.next_payment_amount) && (() => {
                                    const pd = daysUntil(ins.next_payment_date);
                                    const soon = pd !== null && pd >= 0 && pd <= 30;
                                    return (
                                      <div className={`text-xs mt-1 ${soon ? 'text-orange-600 font-medium' : 'text-gray-500'}`}>
                                        下期应缴 {ins.next_payment_amount != null ? formatMoney(ins.next_payment_amount) : '—'}
                                        {ins.next_payment_date ? ` · ${formatDate(ins.next_payment_date)}` : ''}
                                        {ins.auto_debit ? '（自动扣款）' : ''}
                                        {soon ? `（${pd}天后）` : ''}
                                      </div>
                                    );
                                  })()}
                                  {ins.pay_channel && (
                                    <div className="text-xs text-gray-400 mt-1 flex items-center gap-1 min-w-0">
                                      <Wallet className="w-3 h-3 flex-shrink-0" />
                                      <span className="truncate">缴费：{ins.pay_channel}</span>
                                    </div>
                                  )}
                                </div>
                                <div className="flex gap-1 flex-shrink-0">
                                  <button onClick={(e) => { e.stopPropagation(); setInsuranceDialog({ open: true, initial: ins }); }}
                                    title="编辑"
                                    className="p-1.5 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-600">
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                  <button onClick={(e) => { e.stopPropagation(); setInsuranceDeleteTarget(ins); }}
                                    title="删除"
                                    className="p-1.5 rounded hover:bg-red-50 text-gray-400 hover:text-red-500">
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ));
                })()}
              </div>
            )}
          </div>
        ) : (
          <div className="max-w-4xl mx-auto px-4 py-4 space-y-4">
            {/* 贷款列表标题栏 */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Wallet className="w-5 h-5" style={{ color: '#5a7a00' }} />
                <h2 className="text-lg font-bold text-gray-800">贷款管理</h2>
              </div>
              <Button size="sm" onClick={openLoanCreate} style={{ backgroundColor: '#5a7a00' }} className="text-white hover:opacity-90">
                <Plus className="w-4 h-4" /> 新增贷款
              </Button>
            </div>

            {/* 本月汇总：应还 / 已还 / 待还 */}
            {loanSummary && (
              <div className="bg-white rounded-lg border border-gray-100 p-4">
                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <div className="text-xs text-gray-400 mb-0.5">本月应还</div>
                    <div className="text-base font-bold text-gray-800"><Money value={loanSummary.month_due_total} /></div>
                    <div className="text-[11px] text-gray-400">共 {loanSummary.month_due_count ?? 0} 期</div>
                  </div>
                  <div>
                    <div className="text-xs text-gray-400 mb-0.5">本月已还</div>
                    <div className="text-base font-bold text-green-600"><Money value={loanSummary.month_paid_total} /></div>
                  </div>
                  <div>
                    <div className="text-xs text-gray-400 mb-0.5">本月待还</div>
                    <div className="text-base font-bold text-orange-600">
                      <Money value={Math.max(0, Math.round(((loanSummary.month_due_total || 0) - (loanSummary.month_paid_total || 0)) * 100) / 100)} />
                    </div>
                  </div>
                </div>
                {(loanSummary.overdue_count || 0) > 0 && (
                  <div className="mt-2 pt-2 border-t border-gray-50 text-xs text-red-500 font-medium">
                    ⚠ 有 {loanSummary.overdue_count} 期逾期未还，合计 {formatMoney(loanSummary.overdue_total)}
                  </div>
                )}
              </div>
            )}

            {/* 贷款列表 */}
            {loading ? (
              <div className="space-y-3">
                {[1, 2, 3].map(i => <div key={i} className="h-24 bg-white rounded-lg animate-pulse" />)}
              </div>
            ) : loans.length === 0 ? (
              <div className="bg-white rounded-lg border border-gray-100 py-16 text-center">
                <Wallet className="w-10 h-10 mx-auto text-gray-300 mb-3" />
                <p className="text-sm text-gray-400">还没有贷款记录</p>
                <p className="text-xs text-gray-300 mt-1">点击右上角「新增贷款」开始记录</p>
              </div>
            ) : (
              (() => {
                const activeList = loans.filter(l => l.status !== 'paid_off' && l.status !== 'closed');
                const settledList = loans.filter(l => l.status === 'paid_off' || l.status === 'closed');
                const renderLoanCard = (loan, muted = false) => {
                  const nextDue = (loanSummary?.next_by_loan || []).find(n => String(n.loan_id) === String(loan.id));
                  const prog = (loanSummary?.progress_by_loan || []).find(p => String(p.loan_id) === String(loan.id));
                  const totalIns = prog?.total_installments ?? loan.term_months ?? 0;
                  const remainingIns = prog?.remaining_installments ?? (loan.status === 'paid_off' ? 0 : totalIns);
                  const allPaid = remainingIns === 0;
                  return (
                    <div key={loan.id}
                      onClick={() => handleSelectLoan(loan)}
                      className={`bg-white rounded-lg border border-gray-100 p-4 cursor-pointer hover:shadow-md active:scale-[0.99] transition-all ${muted ? 'opacity-70' : ''}`}>
                      <div className="flex items-start justify-between mb-2">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 mb-1 flex-wrap">
                            <span className="font-medium text-gray-800 truncate">{loan.name}</span>
                            <Badge style={{ backgroundColor: '#bbea3b33', color: '#5a7a00' }}>
                              {LOAN_TYPES[loan.loan_type] || loan.loan_type}
                            </Badge>
                            <Badge
                              variant="outline"
                              className="text-xs"
                              style={loan.status === 'paid_off' ? { borderColor: '#d1d5db', color: '#6b7280' } : undefined}
                            >
                              {LOAN_STATUS[loan.status] || loan.status}
                            </Badge>
                          </div>
                          <div className="text-xs text-gray-400">{loan.institution || '—'}</div>
                        </div>
                        <div className="flex gap-1 flex-shrink-0">
                          <button onClick={(e) => { e.stopPropagation(); openLoanEdit(loan); }}
                            className="p-1.5 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-600">
                            <Wallet className="w-3.5 h-3.5" />
                          </button>
                          <button onClick={(e) => { e.stopPropagation(); setDeleteTarget(loan); }}
                            className="p-1.5 rounded hover:bg-red-50 text-gray-400 hover:text-red-500">
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm">
                        <div>
                          <div className="text-xs text-gray-400">本金</div>
                          <div className="font-medium text-gray-700"><Money value={loan.principal} /></div>
                        </div>
                        <div>
                          <div className="text-xs text-gray-400">剩余期数</div>
                          <div className={`font-medium ${allPaid ? 'text-green-600' : 'text-orange-600'}`}>
                            {remainingIns}<span className="text-xs font-normal text-gray-400"> / {totalIns} 期</span>
                          </div>
                        </div>
                        <div>
                          <div className="text-xs text-gray-400">实际年化(IRR)</div>
                          <div className="font-medium text-gray-700">
                            {loan.effective_rate != null ? loan.effective_rate.toFixed(2) + '%' : '—'}
                          </div>
                        </div>
                        <div>
                          <div className="text-xs text-gray-400">期限</div>
                          <div className="font-medium text-gray-700">{loan.term_months} 月</div>
                        </div>
                      </div>
                      {/* 最近一次应还日期 */}
                      {!allPaid && nextDue && nextDue.next_due_date && (
                        <div className="mt-2 pt-2 border-t border-gray-50 flex items-center justify-between text-xs">
                          <span className="text-gray-400">下次应还 {formatDate(nextDue.next_due_date)}</span>
                          <span className="font-medium text-orange-600"><Money value={nextDue.next_due_amount} /></span>
                        </div>
                      )}
                      {/* 全部还完但状态仍是还款中：给一键结清 */}
                      {!muted && allPaid && loan.status === 'active' && (
                        <div className="mt-2 pt-2 border-t border-gray-50 flex items-center justify-between text-xs">
                          <span className="text-gray-400">全部期次已还完</span>
                          <button
                            onClick={(e) => { e.stopPropagation(); setLoanStatus(loan, 'paid_off'); }}
                            className="text-xs px-2 py-1 rounded-md font-medium text-white"
                            style={{ backgroundColor: '#5a7a00' }}
                          >
                            标记已结清
                          </button>
                        </div>
                      )}
                    </div>
                  );
                };
                return (
                  <>
                    <div className="space-y-3">
                      {activeList.map(l => renderLoanCard(l, false))}
                    </div>

                    {settledList.length > 0 && (
                      <div className="space-y-3">
                        <button
                          onClick={() => setShowSettled(v => !v)}
                          className="w-full flex items-center justify-between px-3 py-2 bg-white rounded-lg border border-gray-100 text-xs text-gray-500 hover:text-gray-700"
                        >
                          <span className="font-medium">已结清 / 已关闭 {settledList.length} 笔</span>
                          <span>{showSettled ? '收起 ▲' : '展开查看 ▼'}</span>
                        </button>
                        {showSettled && settledList.map(l => renderLoanCard(l, true))}
                      </div>
                    )}
                  </>
                );
              })()
            )}
          </div>
        )}
      </div>

      {/* 保险弹窗 */}
      {activeSection === 'insurance' && (
        <>
          <InsuranceDetailDialog
            open={!!insuranceDetail}
            data={insuranceDetail}
            members={members}
            onClose={() => setInsuranceDetail(null)}
            onEdit={() => {
              const cur = insuranceDetail;
              setInsuranceDetail(null);
              setInsuranceDialog({ open: true, initial: cur });
            }}
            onDelete={() => {
              const cur = insuranceDetail;
              setInsuranceDetail(null);
              setInsuranceDeleteTarget(cur);
            }}
            onOpenPolicy={() => {
              const cur = insuranceDetail;
              setInsurancePdf({
                title: cur?.name,
                src: policyFileUrl(cur?.e_policy_path) || cur?.e_policy_url || '',
                externalUrl: cur?.e_policy_url || '',
              });
            }}
          />
          <InsurancePdfDialog
            open={!!insurancePdf}
            title={insurancePdf?.title}
            src={insurancePdf?.src}
            externalUrl={insurancePdf?.externalUrl}
            onClose={() => setInsurancePdf(null)}
          />
          <InsuranceFormDialog
            open={insuranceDialog.open}
            onClose={() => setInsuranceDialog({ open: false, initial: null })}
            onSubmit={handleSaveInsurance}
            initial={insuranceDialog.initial}
            members={members}
          />
          <AlertDialog open={!!insuranceDeleteTarget} onOpenChange={(o) => !o && setInsuranceDeleteTarget(null)}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>确认删除这份保险？</AlertDialogTitle>
                <AlertDialogDescription>
                  将删除「{insuranceDeleteTarget?.name}」及其保单信息，此操作不可撤销。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogAction onClick={handleDeleteInsurance} className="bg-red-500 hover:bg-red-600 text-white">
                  删除
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}

      {/* 贷款弹窗 */}
      {activeSection === 'loan' && (
        <>
          <LoanFormDialog
            open={dialogOpen}
            onClose={() => { setDialogOpen(false); setEditingLoan(null); setEditingPayments(null); }}
            onSubmit={editingLoan ? handleUpdate : handleCreate}
            initial={editingLoan}
            initialPayments={editingPayments}
          />
          <AlertDialog open={!!deleteTarget} onOpenChange={(o) => !o && setDeleteTarget(null)}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>确认删除？</AlertDialogTitle>
              </AlertDialogHeader>
              <p className="text-sm text-gray-500 px-6">
                将删除「{deleteTarget?.name}」及其所有还款记录，此操作不可撤销。
              </p>
              <AlertDialogFooter>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogAction onClick={handleDelete} className="bg-red-500 hover:bg-red-600 text-white">
                  删除
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
    </div>
  );
}
