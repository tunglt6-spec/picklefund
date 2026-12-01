import { extractPdfTextItems } from './pdf-text';

/**
 * CHẶN GỬI BÁO CÁO SAI SỐ BUỔI CHƠI.
 *
 * Một bộ số chuẩn cho mỗi CLB/kỳ (SessionFigures, lấy từ cùng tập buổi đã chốt của báo cáo) được dùng cho bảng chỉ số,
 * câu tóm tắt, PDF và email. Trước khi gửi, bản CUỐI CÙNG (HTML email + chữ trích từ PDF thật) được đối chiếu với bộ số
 * chuẩn theo nhãn/trường; lệnh gọi bên gửi chỉ xảy ra khi mọi đối chiếu đều qua. Thiếu/ sai/ không đọc được → ném
 * ReportBlockedError, KHÔNG gửi một phần.
 */

export interface SessionFigures {
  /** Tổng số buổi trong kỳ (mọi trạng thái: đã hoàn thành, đã hủy, chưa diễn ra). */
  totalSessions: number;
  /** Số buổi có trạng thái 'completed'. Buổi hủy / chưa diễn ra / đang diễn ra KHÔNG được cộng vào. */
  completedSessions: number;
  /** Số buổi 'cancelled' (chỉ dùng để xác minh câu "N buổi bị hủy" do hệ thống dựng). */
  cancelledSessions?: number;
}

export interface GuardViolation {
  /** Đầu ra bị sai: email.summary | email.table | pdf.summary | pdf.table | figures | verifier... */
  where: string;
  field: string;
  expected: string;
  actual: string | null;
  detail?: string;
}

export interface BlockContext {
  clubId?: string;
  clubName?: string;
  periodId?: string;
  periodName?: string;
  reportId?: string;
}

export class ReportBlockedError extends Error {
  constructor(
    public readonly violations: GuardViolation[],
    public readonly context: BlockContext = {},
  ) {
    super(
      `Báo cáo bị chặn gửi: ${violations.map((v) => `${v.where}/${v.field}`).join(', ')}`,
    );
    this.name = 'ReportBlockedError';
  }
  /** Bản ghi lỗi có cấu trúc (log/ghi nhận). */
  toLog() {
    return {
      event: 'report_blocked',
      ...this.context,
      violations: this.violations,
    };
  }
}

/** Nhãn dùng ĐÚNG như nhau ở bảng email, bảng PDF và bộ kiểm tra. */
export const LABELS = {
  total: 'Tổng số buổi trong kỳ',
  completed: 'Đã hoàn thành',
  completedOfTotal: 'Buổi đã hoàn thành',
} as const;

const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 0;

/** Số liệu chuẩn có hợp lệ không (số nguyên không âm, completed ≤ total, có thể dựng câu). */
export function validateFigures(
  f: Partial<SessionFigures> | null | undefined,
): GuardViolation[] {
  const v: GuardViolation[] = [];
  if (!f)
    return [
      {
        where: 'figures',
        field: 'figures',
        expected: 'SessionFigures',
        actual: null,
        detail: 'thiếu bộ số liệu',
      },
    ];
  if (!isCount(f.totalSessions))
    v.push({
      where: 'figures',
      field: 'total_sessions',
      expected: 'số nguyên ≥ 0',
      actual: String(f.totalSessions),
    });
  if (!isCount(f.completedSessions))
    v.push({
      where: 'figures',
      field: 'completed_sessions',
      expected: 'số nguyên ≥ 0',
      actual: String(f.completedSessions),
    });
  if (f.cancelledSessions !== undefined && !isCount(f.cancelledSessions))
    v.push({
      where: 'figures',
      field: 'cancelled_sessions',
      expected: 'số nguyên ≥ 0',
      actual: String(f.cancelledSessions),
    });
  if (v.length === 0) {
    if (f.completedSessions! > f.totalSessions!)
      v.push({
        where: 'figures',
        field: 'completed_sessions',
        expected: `≤ total_sessions (${f.totalSessions})`,
        actual: String(f.completedSessions),
      });
    if (
      f.cancelledSessions !== undefined &&
      f.completedSessions! + f.cancelledSessions > f.totalSessions!
    )
      v.push({
        where: 'figures',
        field: 'cancelled_sessions',
        expected: `completed + cancelled ≤ total (${f.totalSessions})`,
        actual: String(f.cancelledSessions),
      });
  }
  return v;
}

/**
 * Lấy bộ số chuẩn từ báo cáo đã dựng. summary.* là nguồn chuẩn; activity.* (cùng tập buổi) phải KHỚP, lệch → chặn.
 * KHÔNG sửa/ép số: dữ liệu bất nhất là lỗi, không được "hợp thức hóa".
 */
export function figuresFromReport(report: any): {
  figures: SessionFigures | null;
  violations: GuardViolation[];
} {
  const s = report?.summary;
  const a = report?.activity;
  const figures: SessionFigures = {
    totalSessions: s?.totalSessions,
    completedSessions: s?.completedSessions,
    cancelledSessions: s?.cancelledSessions,
  };
  const violations = validateFigures(figures);
  if (violations.length === 0 && a) {
    if (a.totalSessions !== figures.totalSessions)
      violations.push({
        where: 'figures',
        field: 'activity.total_sessions',
        expected: String(figures.totalSessions),
        actual: String(a.totalSessions),
        detail: 'summary ≠ activity',
      });
    if (a.completed !== figures.completedSessions)
      violations.push({
        where: 'figures',
        field: 'activity.completed_sessions',
        expected: String(figures.completedSessions),
        actual: String(a.completed),
        detail: 'summary ≠ activity',
      });
  }
  return { figures: violations.length ? null : figures, violations };
}

/** Câu số buổi dựng từ mẫu cố định + số chuẩn (KHÔNG do AI sinh). */
export function sessionSentence(f: SessionFigures): string {
  return `Đã hoàn thành ${f.completedSessions}/${f.totalSessions} buổi trong kỳ.`;
}

const norm = (s: string) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/[  ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Bỏ thẻ HTML + giải mã thực thể cơ bản. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/**
 * Mọi phát biểu "N buổi" trong văn bản phải khớp bộ số chuẩn:
 *  - "A/B buổi" → (A,B) phải đúng (hoàn thành, tổng);
 *  - "(đã) hoàn thành N buổi" → N = hoàn thành;  "tổng (số) N buổi" / "N buổi trong kỳ" sau từ "tổng" → N = tổng;
 *  - "N buổi (bị) hủy" → N = hủy (chỉ khi có số hủy chuẩn);
 *  - nhãn "Tổng số buổi trong kỳ: N" / "Đã hoàn thành: N".
 * "N buổi" gắn với từ khác ("đã tổ chức 13 buổi", "diễn ra 13 buổi", "13 buổi") là KHÔNG XÁC MINH ĐƯỢC → vi phạm.
 */
export function verifySessionText(
  text: string,
  f: SessionFigures,
  where: string,
): GuardViolation[] {
  const v: GuardViolation[] = [];
  const t = norm(text);
  const consumed: Array<[number, number]> = [];
  const mark = (m: RegExpMatchArray) =>
    consumed.push([m.index!, m.index! + m[0].length]);
  const inConsumed = (i: number) => consumed.some(([a, b]) => i >= a && i < b);
  const snippet = (m: RegExpMatchArray) =>
    text
      .replace(/\s+/g, ' ')
      .trim()
      .slice(
        Math.max(0, norm(text).indexOf(m[0]) - 20),
        norm(text).indexOf(m[0]) + m[0].length + 20,
      );

  // 1) A/B buổi
  for (const m of t.matchAll(/(\d+)\s*\/\s*(\d+)\s*buổi/g)) {
    mark(m);
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a !== f.completedSessions || b !== f.totalSessions)
      v.push({
        where,
        field: 'completed/total',
        expected: `${f.completedSessions}/${f.totalSessions}`,
        actual: `${a}/${b}`,
        detail: snippet(m),
      });
  }
  // 2) nhãn "Tổng số buổi trong kỳ: N" và "Đã hoàn thành: N"
  for (const m of t.matchAll(
    /tổng số buổi trong kỳ\s*[:：]\s*(\d+)(?!\s*\/)/g,
  )) {
    mark(m);
    if (Number(m[1]) !== f.totalSessions)
      v.push({
        where,
        field: 'total_sessions',
        expected: String(f.totalSessions),
        actual: m[1],
        detail: snippet(m),
      });
  }
  for (const m of t.matchAll(
    /đã hoàn thành\s*[:：]\s*(\d+)(?!\s*\/)(?!\s*buổi)/g,
  )) {
    mark(m);
    if (Number(m[1]) !== f.completedSessions)
      v.push({
        where,
        field: 'completed_sessions',
        expected: String(f.completedSessions),
        actual: m[1],
        detail: snippet(m),
      });
  }
  // 3) "N buổi" còn lại: phân loại theo từ đứng trước / sau
  for (const m of t.matchAll(/(\d+)\s*buổi/g)) {
    if (inConsumed(m.index!)) continue;
    const n = Number(m[1]);
    const before = t.slice(Math.max(0, m.index! - 24), m.index!);
    const after = t.slice(m.index! + m[0].length, m.index! + m[0].length + 14);
    if (/hoàn thành\s*$/.test(before)) {
      if (n !== f.completedSessions)
        v.push({
          where,
          field: 'completed_sessions',
          expected: String(f.completedSessions),
          actual: String(n),
          detail: snippet(m),
        });
    } else if (/tổng(\s+số)?\s*$/.test(before)) {
      if (n !== f.totalSessions)
        v.push({
          where,
          field: 'total_sessions',
          expected: String(f.totalSessions),
          actual: String(n),
          detail: snippet(m),
        });
    } else if (/^\s*(bị\s+)?hủy/.test(after)) {
      if (f.cancelledSessions === undefined || n !== f.cancelledSessions)
        v.push({
          where,
          field: 'cancelled_sessions',
          expected: String(f.cancelledSessions ?? 'không có số chuẩn'),
          actual: String(n),
          detail: snippet(m),
        });
    } else {
      v.push({
        where,
        field: 'session_count_claim',
        expected:
          'phát biểu số buổi chỉ được dùng mẫu chuẩn (đã hoàn thành A/B buổi)',
        actual: `${n} buổi`,
        detail: snippet(m),
      });
    }
  }
  return v;
}

/** Tìm giá trị đứng ngay sau nhãn (mục kế tiếp). Trả mọi lần xuất hiện của nhãn. */
function valuesAfterLabel(
  items: string[],
  label: string,
): Array<string | null> {
  const L = norm(label);
  const out: Array<string | null> = [];
  // Nhãn có thể bị trình render ngắt dòng (vd Chrome: "TỔNG SỐ BUỔI TRONG" / "KỲ") → ghép tối đa 3 mục liền nhau.
  for (let i = 0; i < items.length; i++) {
    let joined = '';
    for (let len = 1; len <= 3 && i + len <= items.length; len++) {
      joined = norm(`${joined} ${items[i + len - 1]}`);
      if (joined === L) {
        out.push(i + len < items.length ? items[i + len].trim() : null);
        break;
      }
      if (!L.startsWith(joined)) break;
    }
  }
  return out;
}

/** Đối chiếu theo trường/nhãn: nhãn phải xuất hiện, và MỌI lần xuất hiện phải đi kèm đúng giá trị. */
export function verifyLabelled(
  items: string[],
  f: SessionFigures,
  where: string,
  required: Array<'total' | 'completed' | 'completedOfTotal'>,
): GuardViolation[] {
  const v: GuardViolation[] = [];
  const expect: Record<string, string> = {
    total: String(f.totalSessions),
    completed: String(f.completedSessions),
    completedOfTotal: `${f.completedSessions}/${f.totalSessions}`,
  };
  for (const key of required) {
    const label = LABELS[key];
    const vals = valuesAfterLabel(items, label);
    if (vals.length === 0) {
      v.push({
        where,
        field: label,
        expected: expect[key],
        actual: null,
        detail: 'không thấy nhãn',
      });
      continue;
    }
    for (const val of vals) {
      if (val === null || norm(val) !== norm(expect[key]))
        v.push({ where, field: label, expected: expect[key], actual: val });
    }
  }
  return v;
}

/** Email: các cặp <div>nhãn</div><div>giá trị</div> + toàn bộ văn bản (tóm tắt AI, cảnh báo, …). */
export function verifyEmailHtml(
  html: string,
  f: SessionFigures,
): GuardViolation[] {
  const items: string[] = [];
  // mọi phần tử lá theo thứ tự → cặp nhãn/giá trị liền kề
  for (const m of html.matchAll(/<div[^>]*>([^<]*)<\/div>/gi))
    items.push(htmlToText(m[1]).replace(/\s+/g, ' ').trim());
  const table = verifyLabelled(
    items.filter((x) => x.length > 0),
    f,
    'email.table',
    ['total', 'completed'],
  );
  const summary = verifySessionText(htmlToText(html), f, 'email.summary');
  return [...table, ...summary];
}

/** PDF: chữ trích từ PDF thật. Không đọc được → vi phạm (fail-closed). */
export function verifyPdf(pdf: Buffer, f: SessionFigures): GuardViolation[] {
  let items: string[];
  try {
    items = extractPdfTextItems(pdf);
  } catch (e) {
    return [
      {
        where: 'pdf.verifier',
        field: 'pdf_text',
        expected: 'đọc được nội dung PDF',
        actual: null,
        detail: e instanceof Error ? e.message : String(e),
      },
    ];
  }
  if (items.length === 0)
    return [
      {
        where: 'pdf.verifier',
        field: 'pdf_text',
        expected: 'có nội dung',
        actual: null,
        detail: 'PDF không có chữ',
      },
    ];
  const table = verifyLabelled(items, f, 'pdf.table', [
    'completedOfTotal',
    'total',
    'completed',
  ]);
  const summary = verifySessionText(items.join(' '), f, 'pdf.summary');
  return [...table, ...summary];
}

/**
 * Cổng kiểm tra chung trước khi xếp hàng gửi / gọi bên gửi. Truyền ĐÚNG bản sắp gửi (html + pdf cuối cùng).
 * Lỗi bất kỳ (kể cả bước kiểm tra tự ném) → ReportBlockedError.
 */
export function assertReportSendable(
  input: { report: any; emailHtml: string; pdf: Buffer | null | undefined },
  ctx: BlockContext = {},
): SessionFigures {
  try {
    const { figures, violations } = figuresFromReport(input.report);
    if (!figures) throw new ReportBlockedError(violations, ctx);
    const all: GuardViolation[] = [
      ...verifyEmailHtml(input.emailHtml, figures),
    ];
    // Không có PDF (sinh lỗi → email gửi không kèm file, hành vi cũ) thì chỉ đối chiếu email. Có PDF → BẮT BUỘC đối chiếu.
    if (input.pdf) all.push(...verifyPdf(input.pdf, figures));
    if (all.length) throw new ReportBlockedError(all, ctx);
    return figures;
  } catch (e) {
    if (e instanceof ReportBlockedError) throw e;
    throw new ReportBlockedError(
      [
        {
          where: 'verifier',
          field: 'guard_error',
          expected: 'kiểm tra chạy được',
          actual: null,
          detail: e instanceof Error ? e.message : String(e),
        },
      ],
      ctx,
    );
  }
}
