import { inflateSync } from 'zlib';

/**
 * Trích chữ từ PDF THẬT (không thêm thư viện): đọc object, giải nén Flate, đọc bản đồ ToUnicode của font, gom chuỗi theo
 * từng lệnh vẽ chữ (Tj/TJ). Dùng để đối chiếu nội dung báo cáo ĐÃ RENDER (jsPDF hoặc Chrome/Skia) trước khi gửi.
 *
 * Giới hạn có chủ đích: không hỗ trợ file mã hóa, object-stream (PDF 1.5 nén xref) hay font không có ToUnicode ngoài bộ chuẩn.
 * Gặp các trường hợp đó → ném PdfTextError, nơi gọi coi là "không xác minh được" và CHẶN gửi (fail-closed).
 */
export class PdfTextError extends Error {}

interface PdfObj {
  dict: string;
  stream: Buffer | null;
}

const latin1 = (b: Buffer) => b.toString('latin1');

function parseObjects(buf: Buffer): Map<number, PdfObj> {
  const s = latin1(buf);
  const objs = new Map<number, PdfObj>();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const num = Number(m[1]);
    const start = m.index + m[0].length;
    const sIdx = s.indexOf('stream', start);
    const eIdx = s.indexOf('endobj', start);
    if (eIdx < 0) continue;
    let dict: string;
    let stream: Buffer | null = null;
    if (sIdx >= 0 && sIdx < eIdx) {
      dict = s.slice(start, sIdx);
      let from = sIdx + 6;
      if (s[from] === '\r') from++;
      if (s[from] === '\n') from++;
      const end = s.indexOf('endstream', from);
      if (end < 0) throw new PdfTextError('stream không có endstream');
      let raw = buf.subarray(from, end);
      // bỏ EOL trước endstream
      while (
        raw.length &&
        (raw[raw.length - 1] === 0x0a || raw[raw.length - 1] === 0x0d)
      )
        raw = raw.subarray(0, raw.length - 1);
      if (/\/FlateDecode/.test(dict)) {
        try {
          raw = inflateSync(raw);
        } catch {
          // thử bỏ vài byte cuối (EOL thừa) — nếu vẫn lỗi coi là không đọc được
          try {
            raw = inflateSync(buf.subarray(from, end));
          } catch {
            throw new PdfTextError('không giải nén được một stream');
          }
        }
      }
      stream = raw;
    } else {
      dict = s.slice(start, eIdx);
    }
    objs.set(num, { dict, stream });
    re.lastIndex = eIdx;
  }
  return objs;
}

/** Bản đồ ToUnicode: mã (số) → chuỗi. codeLen = số byte mỗi mã (từ độ dài hex nguồn). */
function parseToUnicode(cmap: string): {
  map: Map<number, string>;
  codeLen: number;
} {
  const map = new Map<number, string>();
  let codeLen = 2;
  const uni = (hex: string) => {
    let out = '';
    for (let i = 0; i + 3 < hex.length + 1; i += 4)
      out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    return out;
  };
  for (const blk of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const p of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      codeLen = Math.max(1, Math.ceil(p[1].length / 2));
      map.set(parseInt(p[1], 16), uni(p[2]));
    }
  }
  for (const blk of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const p of blk[1].matchAll(
      /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]+>|\[[^\]]*\])/g,
    )) {
      codeLen = Math.max(1, Math.ceil(p[1].length / 2));
      const a = parseInt(p[1], 16);
      const b = parseInt(p[2], 16);
      if (p[3].startsWith('[')) {
        const items = [...p[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) =>
          uni(x[1]),
        );
        for (let c = a; c <= b && c - a < items.length; c++)
          map.set(c, items[c - a]);
      } else {
        const base = p[3].slice(1, -1);
        const first = parseInt(base.slice(-4), 16);
        const head = base.slice(0, -4);
        for (let c = a; c <= b; c++)
          map.set(c, uni(head) + String.fromCharCode(first + (c - a)));
      }
    }
  }
  return { map, codeLen };
}

interface FontInfo {
  map: Map<number, string> | null;
  codeLen: number;
}

function refOf(dict: string, key: string): number | null {
  const m = new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`).exec(dict);
  return m ? Number(m[1]) : null;
}

function dictAfter(
  dict: string,
  key: string,
  objs: Map<number, PdfObj>,
): string {
  const ref = refOf(dict, key);
  if (ref != null) return objs.get(ref)?.dict ?? '';
  const i = dict.indexOf(`/${key}`);
  if (i < 0) return '';
  const j = dict.indexOf('<<', i);
  if (j < 0) return '';
  let depth = 0;
  for (let k = j; k < dict.length - 1; k++) {
    if (dict[k] === '<' && dict[k + 1] === '<') {
      depth++;
      k++;
    } else if (dict[k] === '>' && dict[k + 1] === '>') {
      depth--;
      k++;
      if (depth === 0) return dict.slice(j, k + 1);
    }
  }
  return '';
}

function decodeString(bytes: number[], font: FontInfo | undefined): string {
  if (!font || !font.map)
    return bytes.map((b) => String.fromCharCode(b)).join('');
  let out = '';
  const n = font.codeLen;
  for (let i = 0; i + n <= bytes.length; i += n) {
    let code = 0;
    for (let k = 0; k < n; k++) code = (code << 8) | bytes[i + k];
    const ch = font.map.get(code);
    out += ch ?? '';
  }
  return out;
}

type Tok = { t: 'name' | 'str' | 'num' | 'op' | 'arr'; v: any };

function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const readString = (): number[] => {
    const bytes: number[] = [];
    let depth = 1;
    i++; // (
    while (i < src.length && depth > 0) {
      const c = src[i];
      if (c === '\\') {
        const n = src[i + 1];
        const map: Record<string, number> = {
          n: 10,
          r: 13,
          t: 9,
          b: 8,
          f: 12,
          '(': 40,
          ')': 41,
          '\\': 92,
        };
        if (n in map) {
          bytes.push(map[n]);
          i += 2;
        } else if (/[0-7]/.test(n)) {
          let o = '';
          let k = 1;
          while (k <= 3 && /[0-7]/.test(src[i + k] ?? '')) o += src[i + k++];
          bytes.push(parseInt(o, 8) & 255);
          i += k;
        } else {
          i += 2;
        }
      } else if (c === '(') {
        depth++;
        bytes.push(40);
        i++;
      } else if (c === ')') {
        depth--;
        if (depth > 0) bytes.push(41);
        i++;
      } else {
        bytes.push(src.charCodeAt(i) & 255);
        i++;
      }
    }
    return bytes;
  };
  const readHex = (): number[] => {
    const j = src.indexOf('>', i);
    const hex = src.slice(i + 1, j).replace(/\s+/g, '');
    i = j + 1;
    const bytes: number[] = [];
    const h = hex.length % 2 ? hex + '0' : hex;
    for (let k = 0; k < h.length; k += 2)
      bytes.push(parseInt(h.slice(k, k + 2), 16));
    return bytes;
  };
  const readArray = (): Array<{ s?: number[]; n?: number }> => {
    const out: Array<{ s?: number[]; n?: number }> = [];
    i++; // [
    while (i < src.length && src[i] !== ']') {
      const c = src[i];
      if (c === '(') out.push({ s: readString() });
      else if (c === '<' && src[i + 1] !== '<') out.push({ s: readHex() });
      else if (/[-+.\d]/.test(c)) {
        const m = /^[-+]?\d*\.?\d+/.exec(src.slice(i));
        if (m) {
          out.push({ n: Number(m[0]) });
          i += m[0].length;
        } else i++;
      } else i++;
    }
    i++; // ]
    return out;
  };
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) i++;
    else if (c === '%') {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
    } else if (c === '/') {
      const m = /^\/[^\s/<>()[\]{}%]*/.exec(src.slice(i));
      toks.push({ t: 'name', v: m![0].slice(1) });
      i += m![0].length;
    } else if (c === '(') toks.push({ t: 'str', v: readString() });
    else if (c === '<' && src[i + 1] === '<') {
      i += 2;
    } else if (c === '>' && src[i + 1] === '>') {
      i += 2;
    } else if (c === '<') toks.push({ t: 'str', v: readHex() });
    else if (c === '[') toks.push({ t: 'arr', v: readArray() });
    else {
      const m = /^[^\s/<>()[\]{}%]+/.exec(src.slice(i));
      if (!m) {
        i++;
        continue;
      }
      i += m[0].length;
      toks.push(
        /^[-+]?(\d+\.?\d*|\.\d+)$/.test(m[0])
          ? { t: 'num', v: Number(m[0]) }
          : { t: 'op', v: m[0] },
      );
    }
  }
  return toks;
}

/** Trích các "mục chữ" (mỗi lệnh Tj/TJ một mục, theo thứ tự vẽ, từng trang). */
export function extractPdfTextItems(pdf: Buffer): string[] {
  if (!pdf || pdf.length < 8 || latin1(pdf.subarray(0, 5)) !== '%PDF-')
    throw new PdfTextError('không phải PDF');
  if (/\/Encrypt\b/.test(latin1(pdf))) throw new PdfTextError('PDF mã hóa');
  const objs = parseObjects(pdf);
  if (
    /\/ObjStm\b/.test(latin1(pdf)) &&
    ![...objs.values()].some((o) => /\/Type\s*\/Page\b/.test(o.dict))
  ) {
    throw new PdfTextError('PDF dùng object-stream (chưa hỗ trợ)');
  }
  const pageNums = [...objs.entries()]
    .filter(([, o]) => /\/Type\s*\/Page\b(?!s)/.test(o.dict))
    .map(([n]) => n);
  if (pageNums.length === 0) throw new PdfTextError('không tìm thấy trang');

  const fontCache = new Map<number, FontInfo>();
  const fontOf = (ref: number): FontInfo => {
    let f = fontCache.get(ref);
    if (f) return f;
    const d = objs.get(ref)?.dict ?? '';
    const tu = refOf(d, 'ToUnicode');
    if (tu != null && objs.get(tu)?.stream) {
      const { map, codeLen } = parseToUnicode(latin1(objs.get(tu)!.stream!));
      f = { map, codeLen };
    } else if (/\/Subtype\s*\/Type0/.test(d)) {
      throw new PdfTextError('font Type0 không có ToUnicode');
    } else {
      f = { map: null, codeLen: 1 };
    }
    fontCache.set(ref, f);
    return f;
  };

  const items: string[] = [];
  for (const pn of pageNums.sort((a, b) => a - b)) {
    const pd = objs.get(pn)!.dict;
    // Resources → Font: tên → ref
    const res = dictAfter(pd, 'Resources', objs);
    const fontDict = dictAfter(res, 'Font', objs);
    const fonts = new Map<string, number>();
    for (const m of fontDict.matchAll(/\/([^\s/<>[\]]+)\s+(\d+)\s+\d+\s+R/g))
      fonts.set(m[1], Number(m[2]));
    // Contents
    const cm = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(pd);
    if (!cm) continue;
    const refs = [...cm[1].matchAll(/(\d+)\s+\d+\s+R/g)].map((x) =>
      Number(x[1]),
    );
    const content = refs
      .map((r) => latin1(objs.get(r)?.stream ?? Buffer.alloc(0)))
      .join('\n');
    const toks = tokenize(content);
    let cur: FontInfo | undefined;
    const stack: Tok[] = [];
    // Một khối BT…ET = một "mục chữ" (Chrome/Skia vẽ TỪNG KÝ TỰ bằng Tj + Td ngang, gồm cả ký tự khoảng trắng → phải ghép lại
    // theo khối). Xuống dòng trong khối (Td có ty≠0, T*, Tm thứ hai) = một khoảng trắng.
    let buf = '';
    let tmSeen = false;
    const flush = () => {
      const t = buf.replace(/\s+/g, ' ').trim();
      if (t) items.push(t);
      buf = '';
      tmSeen = false;
    };
    for (const tk of toks) {
      if (tk.t !== 'op') {
        stack.push(tk);
        continue;
      }
      const op = tk.v as string;
      if (op === 'BT') flush();
      else if (op === 'ET') flush();
      else if (op === 'Tm') {
        if (tmSeen) buf += ' ';
        tmSeen = true;
      } else if (op === 'Td' || op === 'TD') {
        const nums = stack
          .filter((x) => x.t === 'num')
          .map((x) => x.v as number);
        if (nums.length >= 2 && Math.abs(nums[nums.length - 1]) > 0.01)
          buf += ' ';
      } else if (op === 'T*') buf += ' ';
      else if (op === 'Tf') {
        const nm = stack.find((x) => x.t === 'name');
        const ref = nm ? fonts.get(nm.v) : undefined;
        cur = ref != null ? fontOf(ref) : undefined;
      } else if (op === 'Tj' || op === "'" || op === '"') {
        if (op !== 'Tj') buf += ' ';
        const s = [...stack].reverse().find((x) => x.t === 'str');
        if (s) buf += decodeString(s.v, cur);
      } else if (op === 'TJ') {
        const a = stack.find((x) => x.t === 'arr');
        if (a) {
          let text = '';
          for (const p of a.v as Array<{ s?: number[]; n?: number }>) {
            if (p.s) text += decodeString(p.s, cur);
            else if (p.n != null && p.n < -250) text += ' ';
          }
          buf += text;
        }
      }
      stack.length = 0;
    }
    flush();
  }
  return items;
}
