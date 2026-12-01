import {
  LABELS,
  assertReportSendable,
  figuresFromReport,
  sessionSentence,
  validateFigures,
  verifyEmailHtml,
  verifySessionText,
} from './report-session-guard';

const F = (completed: number, total: number, cancelled?: number) => ({
  totalSessions: total,
  completedSessions: completed,
  cancelledSessions: cancelled,
});
const fields = (v: Array<{ field: string }>) => v.map((x) => x.field);

describe('validateFigures', () => {
  it.each([[F(0, 0)], [F(0, 13)], [F(13, 13)], [F(5, 13, 3)]])(
    'hợp lệ: %j',
    (f) => expect(validateFigures(f)).toEqual([]),
  );

  it.each([
    ['thiếu hoàn thành', { totalSessions: 13 }, 'completed_sessions'],
    ['thiếu tổng', { completedSessions: 5 }, 'total_sessions'],
    ['số âm', F(-1, 13), 'completed_sessions'],
    ['số lẻ', { totalSessions: 13.5, completedSessions: 5 }, 'total_sessions'],
    ['chuỗi', { totalSessions: '13', completedSessions: 5 }, 'total_sessions'],
    ['NaN', { totalSessions: NaN, completedSessions: 5 }, 'total_sessions'],
    ['hoàn thành > tổng', F(14, 13), 'completed_sessions'],
    ['hoàn thành + hủy > tổng', F(10, 13, 4), 'cancelled_sessions'],
  ])('không hợp lệ: %s', (_n, f, field) =>
    expect(fields(validateFigures(f as any))).toContain(field),
  );

  it('null/undefined → vi phạm', () => {
    expect(validateFigures(null).length).toBe(1);
    expect(validateFigures(undefined).length).toBe(1);
  });
});

describe('sessionSentence', () => {
  it('mẫu cố định "Đã hoàn thành A/B buổi trong kỳ."', () => {
    expect(sessionSentence(F(5, 13))).toBe('Đã hoàn thành 5/13 buổi trong kỳ.');
    expect(sessionSentence(F(0, 0))).toBe('Đã hoàn thành 0/0 buổi trong kỳ.');
  });
});

describe('verifySessionText — mọi phát biểu "N buổi" phải khớp số chuẩn', () => {
  const f = F(5, 13);
  it.each([
    ['đã hoàn thành 5/13 buổi'],
    ['Đã hoàn thành 5/13 buổi trong kỳ.'],
    ['Tổng số buổi trong kỳ: 13'],
    ['Đã hoàn thành: 5'],
    ['đã hoàn thành 5 buổi'],
    ['tổng 13 buổi'],
    ['tổng số 13 buổi'],
    ['Quỹ ổn định, tham gia 82%.'], // không nêu số buổi
  ])('QUA: %s', (t) => expect(verifySessionText(t, f, 'x')).toEqual([]));

  it('A. "đã tổ chức 13 buổi" khi bảng là 5/13 → CHẶN (không xác minh được / sai nghĩa)', () => {
    const v = verifySessionText(
      'CLB đã tổ chức 13 buổi trong kỳ.',
      f,
      'email.summary',
    );
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({
      where: 'email.summary',
      field: 'session_count_claim',
      actual: '13 buổi',
    });
  });

  it.each([
    ['đã hoàn thành 13/5 buổi', 'completed/total'],
    ['đã hoàn thành 13/8 buổi', 'completed/total'],
    ['đã hoàn thành 8/13 buổi', 'completed/total'], // dùng nhầm số của kỳ khác
    ['đã hoàn thành 13 buổi', 'completed_sessions'],
    ['tổng 5 buổi', 'total_sessions'],
    ['Tổng số buổi trong kỳ: 5', 'total_sessions'],
    ['Đã hoàn thành: 13', 'completed_sessions'],
    ['diễn ra 13 buổi', 'session_count_claim'],
    ['13 buổi', 'session_count_claim'],
    ['2 buổi bị hủy', 'cancelled_sessions'], // không có số hủy chuẩn
  ])('CHẶN: %s', (t, field) =>
    expect(fields(verifySessionText(t, f, 'x'))).toContain(field),
  );

  it('"N buổi bị hủy" khớp số hủy chuẩn thì QUA, sai thì CHẶN', () => {
    expect(
      verifySessionText('3 buổi bị hủy trong kỳ', F(5, 13, 3), 'x'),
    ).toEqual([]);
    expect(
      fields(verifySessionText('4 buổi bị hủy trong kỳ', F(5, 13, 3), 'x')),
    ).toEqual(['cancelled_sessions']);
  });

  it('khoảng trắng/NBSP/hoa-thường không làm lọt', () => {
    expect(
      fields(verifySessionText('ĐÃ  HOÀN THÀNH 13 / 5   BUỔI', f, 'x')),
    ).toContain('completed/total');
  });
});

describe('verifyEmailHtml — đối chiếu theo nhãn, không chỉ dò số', () => {
  const cell = (l: string, v: string) =>
    `<td><div>${l}</div><div>${v}</div></td>`;
  const html = (total: string, done: string, summary: string) =>
    `<table><tr>${cell(LABELS.total, total)}${cell(LABELS.completed, done)}</tr></table><div>✨ Tóm tắt điều hành (AI)</div><div>${summary}</div>`;
  const f = F(5, 13);

  it('đúng → QUA', () =>
    expect(
      verifyEmailHtml(html('13', '5', 'Đã hoàn thành 5/13 buổi trong kỳ.'), f),
    ).toEqual([]));

  it('hai con số đều có mặt nhưng ĐẢO nhãn → CHẶN (không đủ nếu chỉ dò sự xuất hiện của số)', () => {
    const v = verifyEmailHtml(html('5', '13', 'ok'), f);
    expect(
      v.map((x) => `${x.where}:${x.field}:${x.expected}->${x.actual}`),
    ).toEqual([
      `email.table:${LABELS.total}:13->5`,
      `email.table:${LABELS.completed}:5->13`,
    ]);
  });

  it('thiếu nhãn → CHẶN', () => {
    const v = verifyEmailHtml(`<div>${LABELS.total}</div><div>13</div>`, f);
    expect(v).toEqual([
      expect.objectContaining({
        where: 'email.table',
        field: LABELS.completed,
        actual: null,
      }),
    ]);
  });

  it('bảng đúng nhưng tóm tắt sai → CHẶN ở email.summary', () => {
    const v = verifyEmailHtml(html('13', '5', 'Đã tổ chức 13 buổi'), f);
    expect(v.map((x) => x.where)).toEqual(['email.summary']);
  });
});

describe('assertReportSendable', () => {
  const report = (s: any, a: any) => ({ summary: s, activity: a });
  it('summary ≠ activity → ném ReportBlockedError kèm vị trí + số chuẩn + số thực tế', () => {
    try {
      assertReportSendable(
        {
          report: report(
            { totalSessions: 13, completedSessions: 5, cancelledSessions: 0 },
            { totalSessions: 13, completed: 8 },
          ),
          emailHtml: '',
          pdf: null,
        },
        { clubId: 'c', periodId: 'p', reportId: 'r' },
      );
      throw new Error('không được qua');
    } catch (e: any) {
      expect(e.name).toBe('ReportBlockedError');
      expect(e.violations[0]).toMatchObject({
        where: 'figures',
        field: 'activity.completed_sessions',
        expected: '5',
        actual: '8',
      });
      expect(e.toLog()).toMatchObject({
        event: 'report_blocked',
        clubId: 'c',
        periodId: 'p',
        reportId: 'r',
      });
    }
  });
  it('figuresFromReport không sửa số: dữ liệu sai trả violations, figures=null', () => {
    const r = figuresFromReport(
      report({ totalSessions: 5, completedSessions: 13 }, null),
    );
    expect(r.figures).toBeNull();
    expect(r.violations.length).toBe(1);
  });
});
