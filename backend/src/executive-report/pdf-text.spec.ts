import { PdfTextError, extractPdfTextItems } from './pdf-text';
import { verifyPdf } from './report-session-guard';

/** Dựng PDF tối thiểu (không nén) với 1 font Type0 có ToUnicode, nội dung trang do ta chỉ định. */
function miniPdf(content: string, chars: string): Buffer {
  // glyph id = vị trí ký tự trong `chars` + 1 (4 chữ số hex)
  const bf = [...chars]
    .map(
      (c, i) =>
        `<${(i + 1).toString(16).padStart(4, '0')}> <${c.codePointAt(0)!.toString(16).padStart(4, '0')}>`,
    )
    .join('\n');
  const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${chars.length} beginbfchar\n${bf}\nendbfchar\nendcmap\nend end`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [] /ToUnicode 6 0 R >>',
    `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  objs.forEach((o, i) => (out += `${i + 1} 0 obj\n${o}\nendobj\n`));
  return Buffer.from(out + '%%EOF', 'latin1');
}

const CHARS = 'ĐãhoàntBuổ 513/';
const g = (c: string) =>
  `<${(CHARS.indexOf(c) + 1).toString(16).padStart(4, '0')}>`;
/** Kiểu Chrome/Skia: mỗi ký tự một Tj + Td ngang (kể cả ký tự khoảng trắng); một khối BT…ET cho mỗi dòng chữ. */
const skiaRun = (text: string, y: number) =>
  `BT\n/F1 9 Tf\n1 0 0 -1 30 ${y} Tm\n${[...text].map((c, i) => (i ? `6 0 Td ${g(c)} Tj` : `${g(c)} Tj`)).join('\n')}\nET\n`;

describe('extractPdfTextItems', () => {
  it('ghép các glyph theo khối BT…ET (kể cả khoảng trắng) thành một mục chữ', () => {
    const pdf = miniPdf(
      skiaRun('Đã hoàn t', 700) + skiaRun('5/13', 680),
      CHARS,
    );
    expect(extractPdfTextItems(pdf)).toEqual(['Đã hoàn t', '5/13']);
  });

  it('xuống dòng trong cùng khối (Td có ty≠0) được tính là khoảng trắng', () => {
    const pdf = miniPdf(
      `BT\n/F1 9 Tf\n1 0 0 -1 30 700 Tm\n${g('5')} Tj\n0 -12 Td ${g('1')} Tj\nET\n`,
      CHARS,
    );
    expect(extractPdfTextItems(pdf)).toEqual(['5 1']);
  });

  it('không phải PDF / hỏng / thiếu trang → PdfTextError (để bên gọi chặn gửi)', () => {
    expect(() => extractPdfTextItems(Buffer.from('hello'))).toThrow(
      PdfTextError,
    );
    expect(() => extractPdfTextItems(Buffer.from('%PDF-1.4\n%junk'))).toThrow(
      PdfTextError,
    );
  });

  it('PDF mã hóa → PdfTextError', () => {
    expect(() =>
      extractPdfTextItems(
        Buffer.from(
          '%PDF-1.4\n1 0 obj\n<< /Encrypt 2 0 R /Type /Page >>\nendobj\n',
        ),
      ),
    ).toThrow(PdfTextError);
  });
});

describe('verifyPdf — nhãn bị ngắt dòng khi render', () => {
  it('"Tổng số buổi trong" + "kỳ" (Chrome ngắt dòng trong thẻ hẹp) vẫn đối chiếu được giá trị liền sau', () => {
    // dùng PDF thật tối thiểu với font ký tự hạn chế → kiểm bằng hàm trích chữ giả qua jest.spyOn không cần: chỉ kiểm logic ghép nhãn
    const pdfText = [
      'TỔNG SỐ BUỔI TRONG',
      'KỲ',
      '13',
      'ĐÃ HOÀN THÀNH',
      '5',
      'BUỔI ĐÃ HOÀN THÀNH',
      '5/13',
      'Đã hoàn thành 5/13 buổi trong kỳ.',
    ];
    jest.isolateModules(() => {
      jest.doMock('./pdf-text', () => ({
        extractPdfTextItems: () => pdfText,
        PdfTextError: Error,
      }));
      const guard = require('./report-session-guard');
      expect(
        guard.verifyPdf(Buffer.from('x'), {
          totalSessions: 13,
          completedSessions: 5,
        }),
      ).toEqual([]);
      const bad = guard.verifyPdf(Buffer.from('x'), {
        totalSessions: 13,
        completedSessions: 8,
      });
      expect(bad.map((v: any) => v.field)).toEqual(
        expect.arrayContaining([
          'Đã hoàn thành',
          'Buổi đã hoàn thành',
          'completed/total',
        ]),
      );
    });
    expect(typeof verifyPdf).toBe('function');
  });
});
