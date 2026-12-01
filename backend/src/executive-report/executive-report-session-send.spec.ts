/**
 * Kiểm thử TÍCH HỢP luồng gửi báo cáo điều hành: số buổi chơi (tổng vs hoàn thành) phải khớp ở tóm tắt + bảng của email và PDF.
 * - DB giả trong bộ nhớ (áp dụng bộ lọc clubId / fundPeriodId / ngày / trạng thái như Prisma) → chạy generate() THẬT.
 * - Transport giả: EmailService.send là jest.fn → đếm số lần gọi (ca chặn = 0, ca hợp lệ = 1 mỗi người nhận).
 * - PDF: Chrome bị mock tắt → dùng nhánh jsPDF THẬT; nội dung PDF được trích ra từ file PDF thật để đối chiếu.
 * Không gửi email thật, không chạm production.
 */
jest.mock('./render-pdf', () => ({
  renderHtmlToPdf: jest.fn().mockRejectedValue(new Error('no chrome in test')),
}));

import { ExecutiveReportService } from './executive-report.service';
import { ExecutiveReportScheduler } from './executive-report.scheduler';
import * as guard from './report-session-guard';
import { extractPdfTextItems } from './pdf-text';

type Sess = {
  id: string;
  clubId: string;
  fundPeriodId: string;
  sessionDate: Date;
  status: 'scheduled' | 'completed' | 'cancelled';
  courtName?: string;
};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

interface World {
  clubs: Record<
    string,
    {
      id: string;
      name: string;
      code: string;
      status: string;
      settings: any;
      logoUrl: null;
    }
  >;
  periods: Array<{
    id: string;
    clubId: string;
    name: string;
    type: string;
    status: string;
    startDate: Date;
    endDate: Date | null;
  }>;
  sessions: Sess[];
}

function makeWorld(): World {
  return {
    clubs: {
      ping: {
        id: 'ping',
        name: 'THE PING',
        code: 'PING',
        status: 'active',
        settings: { autoMonthlyReport: true },
        logoUrl: null,
      },
      other: {
        id: 'other',
        name: 'CLB Khác',
        code: 'OTH',
        status: 'active',
        settings: {},
        logoUrl: null,
      },
    },
    periods: [
      {
        id: 'p-nov',
        clubId: 'ping',
        name: 'THE PING 01/11/2026',
        type: 'chung',
        status: 'active',
        startDate: d('2026-11-01'),
        endDate: d('2026-11-30'),
      },
      {
        id: 'p-dec',
        clubId: 'ping',
        name: 'THE PING 01/12/2026',
        type: 'chung',
        status: 'active',
        startDate: d('2026-12-01'),
        endDate: d('2026-12-31'),
      },
      {
        id: 'p-oth',
        clubId: 'other',
        name: 'CLB Khác 01/11/2026',
        type: 'chung',
        status: 'active',
        startDate: d('2026-11-01'),
        endDate: d('2026-11-30'),
      },
    ],
    sessions: [],
  };
}

/** n buổi cho (clubId, kỳ): completed hoàn thành, cancelled hủy, phần còn lại scheduled. */
function addSessions(
  w: World,
  clubId: string,
  periodId: string,
  base: string,
  total: number,
  completed: number,
  cancelled = 0,
) {
  const [y, m] = base.split('-').map(Number);
  for (let i = 0; i < total; i++) {
    const status =
      i < completed
        ? 'completed'
        : i < completed + cancelled
          ? 'cancelled'
          : 'scheduled';
    w.sessions.push({
      id: `${periodId}-s${i}`,
      clubId,
      fundPeriodId: periodId,
      sessionDate: d(
        `${y}-${String(m).padStart(2, '0')}-${String(i + 1).padStart(2, '0')}`,
      ),
      status,
      courtName: `Sân ${i + 1}`,
    });
  }
}

function inRange(date: Date, f: any) {
  if (!f) return true;
  if (f.gte && date < f.gte) return false;
  if (f.lte && date > f.lte) return false;
  return true;
}

function makePrisma(w: World) {
  const model = (impl: Record<string, (...a: any[]) => any>) =>
    new Proxy(impl, {
      get: (t, k: string) => {
        if (k in t) return t[k];
        if (k === 'findMany' || k === 'groupBy') return async () => [];
        if (k === 'count') return async () => 0;
        if (k === 'aggregate')
          return async () => ({ _sum: {}, _count: {}, _avg: {} });
        return async () => null;
      },
    });
  const base: any = {
    fundPeriod: model({
      findFirst: async ({ where }: any) => {
        if (where.id)
          return (
            w.periods.find(
              (p) => p.id === where.id && p.clubId === where.clubId,
            ) ?? null
          );
        if (where.startDate?.lt) return null; // kỳ trước: không có
        const list = w.periods.filter(
          (p) =>
            p.clubId === where.clubId &&
            (!where.type || p.type === where.type) &&
            (!where.status || p.status === where.status),
        );
        return list.sort((a, b) => +b.startDate - +a.startDate)[0] ?? null;
      },
    }),
    club: model({
      findUnique: async ({ where }: any) => w.clubs[where.id] ?? null,
      update: async ({ where, data }: any) =>
        Object.assign(w.clubs[where.id], data),
      findMany: async () =>
        Object.values(w.clubs).filter((c) => c.status === 'active'),
    }),
    member: model({
      findMany: async () => [
        { id: 'm1', fullName: 'An', status: 'active' },
        { id: 'm2', fullName: 'Bình', status: 'active' },
      ],
    }),
    user: model({
      findMany: async () => [
        { email: 'admin@ping.vn' },
        { email: 'bao@ping.vn' },
      ],
    }),
    attendanceSession: model({
      findMany: async ({ where }: any) =>
        w.sessions
          .filter(
            (s) =>
              s.clubId === where.clubId &&
              (!where.fundPeriodId || s.fundPeriodId === where.fundPeriodId) &&
              (!where.status || s.status === where.status) &&
              inRange(s.sessionDate, where.sessionDate),
          )
          .map((s) => ({ ...s, _count: { attendanceRecords: 0 } })),
    }),
  };
  return new Proxy(base, {
    get: (t, k: string) => (k in t ? t[k] : model({})),
  });
}

const FIN = {
  totalIncome: 4_000_000,
  totalExpenses: 1_000_000,
  courtExpenses: 600_000,
  livingExpenses: 400_000,
  balance: 3_000_000,
  carryForward: { balance: 0 },
  clubAssets: { balance: 3_000_000 },
  unpaidCount: 0,
  negativeBalanceCount: 0,
  costPerAttendance: 0,
  miniIncome: 0,
  miniExpense: 0,
  miniBalance: 0,
  lowAttendanceCount: 0,
  members: [],
};

function build(opts: {
  world: World;
  ai?: string;
  smtp?: boolean;
  period?: 'p-nov' | 'p-dec';
}) {
  const w = opts.world;
  // Luồng thật gửi báo cáo cho kỳ 'chung' đang hoạt động mới nhất của CLB → chỉ để 1 kỳ của THE PING ở trạng thái active.
  const target = opts.period ?? 'p-nov';
  for (const p of w.periods)
    if (p.clubId === 'ping') p.status = p.id === target ? 'active' : 'closed';
  const email = {
    isEnabled: opts.smtp ?? true,
    send: jest.fn(async () => true),
  };
  const maika = {
    composeText: jest.fn(async (_p: string, fb: string) =>
      opts.ai !== undefined
        ? { text: opts.ai, byAi: true }
        : { text: fb, byAi: false },
    ),
  };
  const fundPeriods = {
    summary: jest.fn(async () => FIN),
    trends: jest.fn(async () => []),
  };
  const scoring = { getPeriodScores: jest.fn(async () => []) };
  const svc = new ExecutiveReportService(
    makePrisma(w) as any,
    fundPeriods as any,
    scoring as any,
    maika as any,
    email as any,
  );
  const errors: string[] = [];
  if ((svc as any).logger)
    jest
      .spyOn((svc as any).logger, 'error')
      .mockImplementation((m: any) => void errors.push(String(m))); // mã cũ chưa có logger
  return { svc, email, maika, w, errors };
}

const lastEmailHtml = (email: { send: jest.Mock }) =>
  (email.send.mock.calls[0] as any[])[2] as string;
const lastPdfOf = (email: { send: jest.Mock }) =>
  ((email.send.mock.calls[0] as any[])[3] as any).attachments?.[0]
    ?.content as Buffer;

describe('Gửi báo cáo điều hành — chặn sai số buổi chơi', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('A. Hồi quy THE PING 01/11/2026 (tổng 13, hoàn thành 5)', () => {
    it('AI tóm tắt "đã tổ chức 13 buổi" (bảng đúng 5/13) → CHẶN, 0 lần gọi gửi, không đánh dấu đã gửi', async () => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-nov', '2026-11', 13, 5);
      const { svc, email, errors } = build({
        world: w,
        ai: 'CLB hoạt động tốt. Đã tổ chức 13 buổi trong kỳ.',
      });
      const r = await svc.sendMonthlyReportEmail('ping', '2026-11');
      expect(email.send).toHaveBeenCalledTimes(0); // báo cáo sai KHÔNG được tới transport
      expect(r.blocked).toBe(true);
      expect(r.sent).toBe(0);
      const v = (r as any).violations.find(
        (x: any) => x.where === 'email.summary',
      );
      expect(v).toMatchObject({
        field: 'session_count_claim',
        actual: '13 buổi',
      });
      expect(errors.length).toBe(1);
      const log = JSON.parse(errors[0]);
      expect(log).toMatchObject({
        event: 'report_blocked',
        clubId: 'ping',
        periodId: 'p-nov',
        periodName: 'THE PING 01/11/2026',
      });
      expect(typeof log.reportId).toBe('string');
      expect(w.clubs.ping.settings.autoMonthlyReportLastSent).toBeUndefined(); // không ghi mốc "đã gửi"
    });

    it('sửa thành "đã hoàn thành 5/13 buổi" → QUA, đúng 1 lần gọi gửi cho mỗi người nhận', async () => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-nov', '2026-11', 13, 5);
      const { svc, email } = build({
        world: w,
        ai: 'CLB hoạt động tốt, đã hoàn thành 5/13 buổi.',
      });
      const r = await svc.sendMonthlyReportEmail('ping', '2026-11');
      expect(r.blocked).toBe(false);
      expect(r.sent).toBe(2);
      expect(email.send).toHaveBeenCalledTimes(2); // admin@ping.vn + bao@ping.vn, mỗi người đúng 1 lần
      expect(w.clubs.ping.settings.autoMonthlyReportLastSent).toBe('2026-11');
      // nhãn rõ nghĩa ở cả email lẫn PDF thật
      const html = lastEmailHtml(email);
      expect(html).toContain('Tổng số buổi trong kỳ');
      expect(html).toContain('Đã hoàn thành');
      const items = extractPdfTextItems(lastPdfOf(email));
      const at = (label: string) =>
        items[
          items.findIndex((x) => x.toLowerCase() === label.toLowerCase()) + 1
        ];
      expect(at('Tổng số buổi trong kỳ')).toBe('13');
      expect(at('Đã hoàn thành')).toBe('5');
      expect(at('Buổi đã hoàn thành')).toBe('5/13');
    });

    it('AI không nêu số buổi (đúng chỉ thị) → QUA, câu số buổi do hệ thống dựng từ mẫu cố định', async () => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-nov', '2026-11', 13, 5);
      const { svc, email, maika } = build({
        world: w,
        ai: 'CLB vận hành ổn định, quỹ lành mạnh.',
      });
      const r = await svc.sendMonthlyReportEmail('ping', '2026-11');
      expect(r.blocked).toBe(false);
      expect(lastEmailHtml(email)).toContain(
        'Đã hoàn thành 5/13 buổi trong kỳ.',
      );
      // AI không được cung cấp số buổi trong prompt và bị cấm nêu số buổi
      const prompt = maika.composeText.mock.calls[0][0] as string;
      expect(prompt).not.toMatch(/Buổi chơi:/);
      expect(prompt).toMatch(/KHÔNG nêu số lượng buổi/);
    });
  });

  describe('B. THE PING 01/12/2026 (tổng 13, hoàn thành 8)', () => {
    it('"đã hoàn thành 8/13 buổi" → QUA', async () => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-dec', '2026-12', 13, 8);
      const { svc, email } = build({
        world: w,
        period: 'p-dec',
        ai: 'Đã hoàn thành 8/13 buổi.',
      });
      const r = await svc.sendMonthlyReportEmail('ping');
      expect(r.blocked).toBe(false);
      expect(email.send).toHaveBeenCalledTimes(2);
    });
    it.each([
      ['đã hoàn thành 13/8 buổi'],
      ['đã hoàn thành 5/13 buổi (dùng lại số của kỳ trước)'],
    ])('"%s" → CHẶN', async (ai) => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-dec', '2026-12', 13, 8);
      const { svc, email } = build({ world: w, period: 'p-dec', ai });
      const r = await svc.sendMonthlyReportEmail('ping');
      expect(r.blocked).toBe(true);
      expect(email.send).toHaveBeenCalledTimes(0);
      expect((r as any).violations[0]).toMatchObject({
        where: 'email.summary',
        field: 'completed/total',
        expected: '8/13',
      });
    });
  });

  describe('C. Biên trạng thái', () => {
    it.each([
      [0, 0, 0],
      [13, 0, 0],
      [13, 13, 0],
    ])(
      'tổng %i, hoàn thành %i, hủy %i → hợp lệ khi trình bày đúng',
      async (total, completed, cancelled) => {
        const w = makeWorld();
        addSessions(w, 'ping', 'p-nov', '2026-11', total, completed, cancelled);
        const { svc, email } = build({
          world: w,
          ai: `Đã hoàn thành ${completed}/${total} buổi.`,
        });
        const r = await svc.sendMonthlyReportEmail('ping');
        expect(r.blocked).toBe(false);
        expect(email.send).toHaveBeenCalledTimes(2);
      },
    );

    it('buổi hủy / chưa diễn ra KHÔNG được cộng vào số hoàn thành (13 buổi: 4 xong, 3 hủy, 6 chưa diễn ra → 4/13)', async () => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-nov', '2026-11', 13, 4, 3);
      const { svc } = build({ world: w });
      const report = await svc.generate('ping', 'p-nov');
      expect(report.summary).toMatchObject({
        totalSessions: 13,
        completedSessions: 4,
        cancelledSessions: 3,
      });
      expect(guard.figuresFromReport(report).figures).toEqual({
        totalSessions: 13,
        completedSessions: 4,
        cancelledSessions: 3,
      });
    });

    it('dữ liệu thiếu / âm / lẻ / hoàn thành > tổng → CHẶN (0 lần gửi, không sửa số)', async () => {
      const cases: Array<[string, (r: any) => void]> = [
        ['thiếu completed', (r) => delete r.summary.completedSessions],
        ['thiếu total', (r) => delete r.summary.totalSessions],
        ['số âm', (r) => (r.summary.completedSessions = -1)],
        ['số lẻ', (r) => (r.summary.totalSessions = 12.5)],
        ['hoàn thành > tổng', (r) => (r.summary.completedSessions = 14)],
        ['summary ≠ activity', (r) => (r.activity.completed = 4)],
      ];
      for (const [name, tamper] of cases) {
        const w = makeWorld();
        addSessions(w, 'ping', 'p-nov', '2026-11', 13, 5);
        const { svc, email } = build({ world: w, ai: 'ổn định' });
        const real = svc.generate.bind(svc);
        jest
          .spyOn(svc, 'generate')
          .mockImplementation(async (c: string, p: string) => {
            const r = await real(c, p);
            tamper(r);
            return r;
          });
        const r = await svc.sendMonthlyReportEmail('ping');
        expect({
          name,
          blocked: r.blocked,
          calls: email.send.mock.calls.length,
        }).toEqual({ name, blocked: true, calls: 0 });
        expect(
          (r as any).violations.some((v: any) => v.where === 'figures'),
        ).toBe(true);
        jest.restoreAllMocks();
      }
    });
  });

  describe('D. Phạm vi CLB / kỳ / ranh giới ngày', () => {
    it('buổi của CLB khác, của kỳ khác, sát mốc giao kỳ không bị đếm lẫn', async () => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-nov', '2026-11', 13, 5); // 01..13/11 của THE PING
      addSessions(w, 'other', 'p-oth', '2026-11', 7, 7); // CLB khác cùng ngày
      addSessions(w, 'ping', 'p-dec', '2026-12', 3, 3); // kỳ sau của chính CLB (01..03/12)
      // sát mốc giao kỳ: 30/11 (cuối kỳ Nov) và 01/12 (đầu kỳ Dec), đều gắn đúng kỳ của nó
      w.sessions.push({
        id: 'edge-nov',
        clubId: 'ping',
        fundPeriodId: 'p-nov',
        sessionDate: d('2026-11-30'),
        status: 'completed',
      });
      w.sessions.push({
        id: 'edge-dec',
        clubId: 'ping',
        fundPeriodId: 'p-dec',
        sessionDate: d('2026-12-01'),
        status: 'completed',
      });
      const { svc } = build({ world: w });
      const nov = await svc.generate('ping', 'p-nov');
      expect(nov.summary).toMatchObject({
        totalSessions: 14,
        completedSessions: 6,
      });
      const dec = await svc.generate('ping', 'p-dec');
      expect(dec.summary).toMatchObject({
        totalSessions: 4,
        completedSessions: 4,
      });
      const oth = await svc.generate('other', 'p-oth');
      expect(oth.summary).toMatchObject({
        totalSessions: 7,
        completedSessions: 7,
      });
    });

    it('kỳ chưa gán buổi (fallback theo ngày): dùng ĐÚNG cửa sổ ngày của kỳ, gồm cả ngày đầu và ngày cuối, loại ngày sát ngoài', async () => {
      const w = makeWorld();
      const mk = (id: string, date: string) =>
        w.sessions.push({
          id,
          clubId: 'ping',
          fundPeriodId: 'p-old',
          sessionDate: d(date),
          status: 'completed',
        });
      mk('before', '2026-10-31'); // sát trước kỳ
      mk('first', '2026-11-01'); // ngày đầu kỳ
      mk('last', '2026-11-30'); // ngày cuối kỳ
      mk('after', '2026-12-01'); // sát sau kỳ
      w.sessions.push({
        id: 'oth',
        clubId: 'other',
        fundPeriodId: 'p-oth',
        sessionDate: d('2026-11-15'),
        status: 'completed',
      });
      const { svc } = build({ world: w });
      const report = await svc.generate('ping', 'p-nov'); // p-nov không có buổi gắn kỳ → fallback theo ngày
      expect(report.summary).toMatchObject({
        totalSessions: 2,
        completedSessions: 2,
      });
    });
  });

  describe('E. Mỗi lỗi ở từng đầu ra đều chặn gửi (mọi đường gửi)', () => {
    const WRONG = 'đã hoàn thành 13/5 buổi';
    type Inject = (svc: any, ctx: { ai: string }) => void;
    const injects: Record<string, Inject> = {
      'tóm tắt email sai': (svc) => {
        const orig = svc.buildEmailHtml.bind(svc);
        svc.buildEmailHtml = (r: any, ai: string) => orig(r, `${ai}\n${WRONG}`);
      },
      'bảng email sai': (svc) => {
        const orig = svc.buildEmailHtml.bind(svc);
        svc.buildEmailHtml = (r: any, ai: string) =>
          orig(r, ai).replace(/(Đã hoàn thành<\/div><div[^>]*>)5</, '$113<');
      },
      'tóm tắt PDF sai': (svc) => {
        const orig = svc.buildReportPdf.bind(svc);
        svc.buildReportPdf = (c: string, p: string, r: any, ai: string) =>
          orig(c, p, r, `${ai}\n${WRONG}`);
      },
      'bảng PDF sai': (svc) => {
        const orig = svc.buildReportPdf.bind(svc);
        svc.buildReportPdf = (c: string, p: string, r: any, ai: string) => {
          const bad = JSON.parse(JSON.stringify(r));
          bad.summary.completedSessions = 13; // PDF dựng từ số sai, còn email/chuẩn vẫn 5
          bad.activity.completed = 13;
          return orig(c, p, bad, ai);
        };
      },
    };

    const channels: Array<[string, (svc: any, w: World) => Promise<any>]> = [
      ['thủ công', (svc) => svc.sendMonthlyReportEmail('ping')],
      [
        'theo lịch (cron)',
        async (svc) => {
          await new ExecutiveReportScheduler(svc).sendMonthly();
        },
      ],
      [
        'gửi lại sau lần bị chặn',
        async (svc) => {
          await svc.sendMonthlyReportEmail('ping');
          return svc.sendMonthlyReportEmail('ping');
        },
      ],
    ];

    for (const [channel, run] of channels) {
      for (const [name, inject] of Object.entries(injects)) {
        it(`${channel} · ${name} → 0 lần gọi gửi, không đánh dấu đã gửi`, async () => {
          const w = makeWorld();
          addSessions(w, 'ping', 'p-nov', '2026-11', 13, 5);
          const { svc, email, errors } = build({
            world: w,
            ai: 'CLB ổn định.',
          });
          inject(svc, { ai: 'CLB ổn định.' });
          await run(svc, w);
          expect(email.send).toHaveBeenCalledTimes(0);
          expect(
            w.clubs.ping.settings.autoMonthlyReportLastSent,
          ).toBeUndefined();
          expect(errors.length).toBeGreaterThanOrEqual(1);
          const log = JSON.parse(errors[0]);
          expect(log.violations.length).toBeGreaterThan(0);
          expect(log.violations[0]).toEqual(
            expect.objectContaining({
              where: expect.any(String),
              field: expect.any(String),
              expected: expect.any(String),
            }),
          );
        });
      }
    }

    it('cron: bị chặn thì mốc tháng được trả về như cũ → lần chạy sau (đã sửa) gửi được, đúng 1 lần/người nhận', async () => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-nov', '2026-11', 13, 5);
      const { svc, email } = build({ world: w, ai: 'CLB ổn định.' });
      const orig = (svc as any).buildEmailHtml.bind(svc);
      (svc as any).buildEmailHtml = (r: any, ai: string) =>
        orig(r, `${ai}\n${WRONG}`);
      const sched = new ExecutiveReportScheduler(svc);
      jest
        .spyOn((sched as any).logger, 'error')
        .mockImplementation(() => undefined);
      await sched.sendMonthly();
      expect(email.send).toHaveBeenCalledTimes(0);
      (svc as any).buildEmailHtml = orig; // bản mới đã sửa
      await sched.sendMonthly();
      expect(email.send).toHaveBeenCalledTimes(2);
    });

    it('lỗi tại bước kiểm tra (verifier ném lỗi) → CHẶN, 0 lần gọi gửi', async () => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-nov', '2026-11', 13, 5);
      const { svc, email, errors } = build({ world: w, ai: 'CLB ổn định.' });
      jest.spyOn(guard, 'assertReportSendable').mockImplementation(() => {
        throw new Error('verifier crashed');
      });
      const r = await svc.sendMonthlyReportEmail('ping');
      expect(r.blocked).toBe(true);
      expect((r as any).violations[0]).toMatchObject({
        where: 'verifier',
        field: 'guard_error',
        detail: 'verifier crashed',
      });
      expect(email.send).toHaveBeenCalledTimes(0);
      expect(errors.length).toBe(1);
    });

    it('PDF không đọc được nội dung (hỏng) → CHẶN (không bỏ qua bước kiểm tra PDF)', async () => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-nov', '2026-11', 13, 5);
      const { svc, email } = build({ world: w, ai: 'CLB ổn định.' });
      jest
        .spyOn(svc, 'buildReportPdf')
        .mockResolvedValue(Buffer.from('%PDF-1.4\n%garbage\n'));
      const r = await svc.sendMonthlyReportEmail('ping');
      expect(r.blocked).toBe(true);
      expect(
        (r as any).violations.some((v: any) => v.where === 'pdf.verifier'),
      ).toBe(true);
      expect(email.send).toHaveBeenCalledTimes(0);
    });

    it('bản đi qua cổng chính là bản được gửi (HTML + PDF y nguyên byte)', async () => {
      const w = makeWorld();
      addSessions(w, 'ping', 'p-nov', '2026-11', 13, 5);
      const { svc, email } = build({ world: w, ai: 'CLB ổn định.' });
      const spy = jest.spyOn(guard, 'assertReportSendable');
      await svc.sendMonthlyReportEmail('ping');
      const checked = spy.mock.calls[0][0] as any;
      for (const call of email.send.mock.calls as any[]) {
        expect(call[2]).toBe(checked.emailHtml);
        expect(
          Buffer.compare(call[3].attachments[0].content, checked.pdf),
        ).toBe(0);
      }
    });
  });
});
