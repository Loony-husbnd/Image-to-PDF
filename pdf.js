/*
 * 화질 무손실 이미지→PDF 생성기 (의존성 없음)
 *
 * - JPEG : 원본 바이트를 그대로 DCTDecode 로 삽입 (재인코딩 없음)
 * - PNG  : 가능하면 IDAT 압축 데이터를 그대로 삽입 (재인코딩 없음)
 * - 그 외(WebP, GIF, BMP, AVIF, 특이한 PNG 등): 브라우저로 디코딩한 원본 픽셀을
 *   Flate(무손실)로 압축해 삽입
 * - EXIF 회전/사용자 회전은 픽셀을 건드리지 않고 PDF 변환 행렬로만 처리
 */
(function (global) {
  'use strict';

  const enc = new TextEncoder();

  // ───────────── 유틸 ─────────────
  function concat(arrs) {
    let n = 0;
    for (const a of arrs) n += a.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const a of arrs) { out.set(a, o); o += a.length; }
    return out;
  }

  async function streamThrough(bytes, transform) {
    const stream = new Blob([bytes]).stream().pipeThrough(transform);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function deflate(bytes) {
    if (typeof CompressionStream === 'undefined') throw new Error('이 브라우저는 CompressionStream 을 지원하지 않습니다. 최신 브라우저를 사용해 주세요.');
    return streamThrough(bytes, new CompressionStream('deflate'));
  }
  async function inflate(bytes) {
    return streamThrough(bytes, new DecompressionStream('deflate'));
  }

  const f = (n) => {
    const s = (Math.round(n * 10000) / 10000).toString();
    return s.indexOf('e') >= 0 ? '0' : s;
  };

  // 2x3 아핀 행렬 [a,b,c,d,e,f] : x' = a*x + c*y + e, y' = b*x + d*y + f
  function mul(m2, m1) { // m1 먼저, m2 나중
    return [
      m2[0] * m1[0] + m2[2] * m1[1],
      m2[1] * m1[0] + m2[3] * m1[1],
      m2[0] * m1[2] + m2[2] * m1[3],
      m2[1] * m1[2] + m2[3] * m1[3],
      m2[0] * m1[4] + m2[2] * m1[5] + m2[4],
      m2[1] * m1[4] + m2[3] * m1[5] + m2[5],
    ];
  }
  function exifMatrix(o, w, h) {
    switch (o) {
      case 2: return [-1, 0, 0, 1, w, 0];
      case 3: return [-1, 0, 0, -1, w, h];
      case 4: return [1, 0, 0, -1, 0, h];
      case 5: return [0, 1, 1, 0, 0, 0];
      case 6: return [0, 1, -1, 0, h, 0];
      case 7: return [0, -1, -1, 0, h, w];
      case 8: return [0, -1, 1, 0, 0, w];
      default: return [1, 0, 0, 1, 0, 0];
    }
  }
  function userRotMatrix(rot, W, H) { // 화면 기준 시계방향
    switch (((rot % 360) + 360) % 360) {
      case 90: return [0, 1, -1, 0, H, 0];
      case 180: return [-1, 0, 0, -1, W, H];
      case 270: return [0, -1, 1, 0, 0, W];
      default: return [1, 0, 0, 1, 0, 0];
    }
  }

  // ───────────── JPEG 파서 ─────────────
  function parseJpeg(u8) {
    if (u8.length < 4 || u8[0] !== 0xFF || u8[1] !== 0xD8) return null;
    const info = { orientation: 1, adobe: -1, icc: null };
    const iccParts = [];
    let i = 2;
    let sof = false;
    while (i + 4 <= u8.length) {
      if (u8[i] !== 0xFF) { i++; continue; }
      const m = u8[i + 1];
      if (m === 0xFF) { i++; continue; }
      if (m === 0x00 || m === 0x01 || (m >= 0xD0 && m <= 0xD8)) { i += 2; continue; }
      const len = (u8[i + 2] << 8) | u8[i + 3];
      const d = i + 4; // 세그먼트 데이터 시작
      if (m === 0xE1 && u8[d] === 0x45 && u8[d + 1] === 0x78 && u8[d + 2] === 0x69 && u8[d + 3] === 0x66) {
        info.orientation = readExifOrientation(u8, d + 6, i + 2 + len) || 1;
      } else if (m === 0xE2 && len > 16 && String.fromCharCode(...u8.subarray(d, d + 11)) === 'ICC_PROFILE') {
        iccParts.push({ seq: u8[d + 12], data: u8.subarray(d + 14, i + 2 + len) });
      } else if (m === 0xEE && len >= 14 && String.fromCharCode(...u8.subarray(d, d + 5)) === 'Adobe') {
        info.adobe = u8[d + 11];
      } else if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
        if (m >= 0xC9) return null; // 산술부호화 JPEG 는 PDF 미지원 → 캔버스 경로
        info.precision = u8[d];
        info.h = (u8[d + 1] << 8) | u8[d + 2];
        info.w = (u8[d + 3] << 8) | u8[d + 4];
        info.comps = u8[d + 5];
        sof = true;
        break;
      } else if (m === 0xDA) break;
      i += 2 + len;
    }
    if (!sof || info.precision !== 8 || !info.w || !info.h || ![1, 3, 4].includes(info.comps)) return null;
    if (iccParts.length) {
      iccParts.sort((a, b) => a.seq - b.seq);
      const icc = concat(iccParts.map((p) => p.data));
      if (icc.length > 128) {
        const cs = String.fromCharCode(...icc.subarray(16, 20));
        const n = { 'RGB ': 3, 'GRAY': 1, 'CMYK': 4 }[cs];
        if (n === info.comps) info.icc = icc;
      }
    }
    return info;
  }

  function readExifOrientation(u8, t, end) {
    if (t + 8 > end) return 0;
    const le = u8[t] === 0x49;
    const r16 = (p) => (le ? u8[p] | (u8[p + 1] << 8) : (u8[p] << 8) | u8[p + 1]);
    const r32 = (p) => (le ? (u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16) | (u8[p + 3] << 24)) >>> 0
      : ((u8[p] << 24) | (u8[p + 1] << 16) | (u8[p + 2] << 8) | u8[p + 3]) >>> 0);
    const ifd = t + r32(t + 4);
    if (ifd + 2 > end) return 0;
    const n = r16(ifd);
    for (let k = 0; k < n; k++) {
      const e = ifd + 2 + k * 12;
      if (e + 12 > end) break;
      if (r16(e) === 0x0112) { const v = r16(e + 8); return v >= 1 && v <= 8 ? v : 1; }
    }
    return 0;
  }

  // ───────────── PNG 파서 ─────────────
  function parsePng(u8) {
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    if (u8.length < 33 || sig.some((v, k) => u8[k] !== v)) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let p = 8;
    const info = { idat: [], plte: null, trns: false, iccp: null };
    while (p + 8 <= u8.length) {
      const len = dv.getUint32(p);
      const type = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
      const d = p + 8;
      if (d + len > u8.length) return null;
      if (type === 'IHDR') {
        info.w = dv.getUint32(d); info.h = dv.getUint32(d + 4);
        info.bd = u8[d + 8]; info.ct = u8[d + 9]; info.interlace = u8[d + 12];
      } else if (type === 'PLTE') info.plte = u8.subarray(d, d + len);
      else if (type === 'tRNS') info.trns = true;
      else if (type === 'iCCP') info.iccp = u8.subarray(d, d + len);
      else if (type === 'IDAT') info.idat.push(u8.subarray(d, d + len));
      else if (type === 'IEND') break;
      p = d + len + 4;
    }
    if (!info.w || !info.idat.length) return null;
    return info;
  }

  // ───────────── PDF 작성기 ─────────────
  class PdfWriter {
    constructor() {
      this.chunks = [];
      this.len = 0;
      this.offsets = [0];
      this.nextId = 1;
      this.catalogId = this.alloc();
      this.pagesId = this.alloc();
      this.pageIds = [];
      this.str('%PDF-1.5\n%\xE2\xE3\xCF\xD3\n');
    }
    alloc() { return this.nextId++; }
    push(b) { this.chunks.push(b); this.len += b.length; }
    str(s) {
      const b = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255;
      this.push(b);
    }
    obj(id, body) {
      this.offsets[id] = this.len;
      this.str(`${id} 0 obj\n${body}\nendobj\n`);
    }
    stream(id, dict, bytes) {
      this.offsets[id] = this.len;
      this.str(`${id} 0 obj\n<<${dict}/Length ${bytes.length}>>\nstream\n`);
      this.push(bytes);
      this.str('\nendstream\nendobj\n');
    }
    finish(title) {
      const kids = this.pageIds.map((i) => `${i} 0 R`).join(' ');
      this.obj(this.catalogId, `<</Type/Catalog/Pages ${this.pagesId} 0 R>>`);
      this.obj(this.pagesId, `<</Type/Pages/Count ${this.pageIds.length}/Kids[${kids}]>>`);
      const infoId = this.alloc();
      this.obj(infoId, `<</Producer(Image to PDF)/Title<FEFF${[...title].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>>>`);
      const xref = this.len;
      let x = `xref\n0 ${this.nextId}\n0000000000 65535 f \n`;
      for (let i = 1; i < this.nextId; i++) x += String(this.offsets[i]).padStart(10, '0') + ' 00000 n \n';
      x += `trailer\n<</Size ${this.nextId}/Root ${this.catalogId} 0 R/Info ${infoId} 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
      this.str(x);
      return new Blob(this.chunks, { type: 'application/pdf' });
    }
  }

  // ───────────── 이미지 삽입 ─────────────
  async function writeIcc(w, icc, n) {
    const id = w.alloc();
    w.stream(id, `/N ${n}/Filter/FlateDecode`, await deflate(icc));
    return `[/ICCBased ${id} 0 R]`;
  }

  async function embedJpeg(w, u8, j) {
    const id = w.alloc();
    let cs = { 1: '/DeviceGray', 3: '/DeviceRGB', 4: '/DeviceCMYK' }[j.comps];
    if (j.icc) cs = await writeIcc(w, j.icc, j.comps);
    let extra = '';
    if (j.comps === 4 && j.adobe >= 0) extra = '/Decode[1 0 1 0 1 0 1 0]'; // Adobe CMYK 는 반전 저장
    w.stream(id, `/Type/XObject/Subtype/Image/Width ${j.w}/Height ${j.h}/ColorSpace ${cs}/BitsPerComponent 8/Filter/DCTDecode${extra}`, u8);
    return { id, w: j.w, h: j.h, orientation: j.orientation };
  }

  async function embedPngPassthrough(w, p) {
    const ct = p.ct, bd = p.bd;
    const okDepth = ct === 2 ? bd === 8 || bd === 16 : ct === 0 ? [1, 2, 4, 8, 16].includes(bd) : ct === 3 ? [1, 2, 4, 8].includes(bd) : false;
    if (!okDepth || p.interlace !== 0 || p.trns || (ct === 3 && !p.plte)) return null;
    const colors = ct === 2 ? 3 : 1;
    let cs;
    if (ct === 3) {
      const n = Math.floor(p.plte.length / 3);
      let hex = '';
      for (let i = 0; i < n * 3; i++) hex += p.plte[i].toString(16).padStart(2, '0');
      cs = `[/Indexed/DeviceRGB ${n - 1}<${hex}>]`;
    } else {
      cs = ct === 2 ? '/DeviceRGB' : '/DeviceGray';
      if (p.iccp) {
        try {
          let z = 0;
          while (p.iccp[z] !== 0) z++;
          const icc = await inflate(p.iccp.subarray(z + 2));
          const sp = String.fromCharCode(...icc.subarray(16, 20));
          if ((sp === 'RGB ' && colors === 3) || (sp === 'GRAY' && colors === 1)) cs = await writeIcc(w, icc, colors);
        } catch (e) { /* ICC 무시 */ }
      }
    }
    const id = w.alloc();
    w.stream(id, `/Type/XObject/Subtype/Image/Width ${p.w}/Height ${p.h}/ColorSpace ${cs}/BitsPerComponent ${bd}/Filter/FlateDecode/DecodeParms<</Predictor 15/Colors ${colors}/BitsPerComponent ${bd}/Columns ${p.w}>>`, concat(p.idat));
    return { id, w: p.w, h: p.h, orientation: 1 };
  }

  async function embedDecoded(w, blob) {
    let bmp;
    try { bmp = await createImageBitmap(blob); } catch (e) { throw new Error('이미지를 읽을 수 없습니다 (지원하지 않는 형식이거나 손상된 파일).'); }
    const W = bmp.width, H = bmp.height;
    if (W * H > 268435456 || W > 32767 || H > 32767) { bmp.close && bmp.close(); throw new Error('이미지가 너무 큽니다 (브라우저 캔버스 한계 초과).'); }
    const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : Object.assign(document.createElement('canvas'), { width: W, height: H });
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bmp, 0, 0);
    bmp.close && bmp.close();
    const rgba = ctx.getImageData(0, 0, W, H).data;
    const n = W * H;
    const rgb = new Uint8Array(n * 3);
    let alpha = null, hasAlpha = false;
    for (let i = 0, a = 0, o = 0; i < n; i++, a += 4, o += 3) {
      rgb[o] = rgba[a]; rgb[o + 1] = rgba[a + 1]; rgb[o + 2] = rgba[a + 2];
      if (rgba[a + 3] !== 255) hasAlpha = true;
    }
    if (hasAlpha) {
      alpha = new Uint8Array(n);
      for (let i = 0; i < n; i++) alpha[i] = rgba[i * 4 + 3];
    }
    let smaskRef = '';
    if (alpha) {
      const sid = w.alloc();
      w.stream(sid, `/Type/XObject/Subtype/Image/Width ${W}/Height ${H}/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode`, await deflate(alpha));
      smaskRef = `/SMask ${sid} 0 R`;
    }
    const id = w.alloc();
    w.stream(id, `/Type/XObject/Subtype/Image/Width ${W}/Height ${H}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/FlateDecode${smaskRef}`, await deflate(rgb));
    return { id, w: W, h: H, orientation: 1 };
  }

  async function embedImage(w, file) {
    const u8 = new Uint8Array(await file.arrayBuffer());
    const j = parseJpeg(u8);
    if (j) return embedJpeg(w, u8, j);
    const p = parsePng(u8);
    if (p) {
      const r = await embedPngPassthrough(w, p);
      if (r) return r;
    }
    return embedDecoded(w, file);
  }

  function addPage(w, img, rotation, dpi) {
    const o = img.orientation;
    const sw = o >= 5 ? img.h : img.w, sh = o >= 5 ? img.w : img.h; // EXIF 적용 후 크기
    const rot = ((rotation % 360) + 360) % 360;
    const dw = rot === 90 || rot === 270 ? sh : sw, dh = rot === 90 || rot === 270 ? sw : sh;
    let s = 72 / dpi;
    if (Math.max(dw, dh) * s > 14400) s = 14400 / Math.max(dw, dh); // PDF 최대 페이지 한계
    const Wpt = dw * s, Hpt = dh * s;
    const M = mul(userRotMatrix(rot, sw, sh), exifMatrix(o, img.w, img.h));
    const [A, B, C, D, E, F] = M;
    const a = s * A * img.w, c = -s * C * img.h, e = s * (C * img.h + E);
    const b = -s * B * img.w, d = s * D * img.h, ff = Hpt - s * (D * img.h + F);
    const content = enc.encode(`q ${f(a)} ${f(b)} ${f(c)} ${f(d)} ${f(e)} ${f(ff)} cm /Im0 Do Q`);
    const cid = w.alloc();
    w.stream(cid, '', content);
    const pid = w.alloc();
    w.obj(pid, `<</Type/Page/Parent ${w.pagesId} 0 R/MediaBox[0 0 ${f(Wpt)} ${f(Hpt)}]/Resources<</XObject<</Im0 ${img.id} 0 R>>>>/Contents ${cid} 0 R>>`);
    w.pageIds.push(pid);
  }

  /**
   * items: [{file: Blob/File, rotation: 0|90|180|270}]
   * onProgress(doneCount, total)
   */
  async function buildPdf(items, opts) {
    const o = Object.assign({ dpi: 150, title: 'images', onProgress() {} }, opts);
    const w = new PdfWriter();
    for (let i = 0; i < items.length; i++) {
      const img = await embedImage(w, items[i].file);
      addPage(w, img, items[i].rotation || 0, o.dpi);
      o.onProgress(i + 1, items.length);
      await new Promise((r) => setTimeout(r, 0)); // UI 갱신 양보
    }
    return w.finish(o.title);
  }

  global.ImagePdf = { buildPdf, _parseJpeg: parseJpeg, _parsePng: parsePng };
})(typeof window !== 'undefined' ? window : globalThis);
