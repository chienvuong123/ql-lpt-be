"use strict";

/**
 * Điền thông tin học viên vào các mẫu đơn Word (thư mục src/templates/tiep-sinh):
 *  - don_de_nghi.docx : Đơn đề nghị học lái xe
 *  - tu_hoc_a1.docx   : Đơn đăng ký tự học các môn lý thuyết hạng A1
 *  - tu_hoc_a.docx    : Đơn đăng ký tự học các môn lý thuyết hạng A (TT14)
 *
 * Cách làm: tìm đoạn văn theo chữ đầu dòng (vd "Tôi là:") rồi thay các chấm "....."
 * bằng dữ liệu, giữ nguyên định dạng (font, cỡ chữ) của đoạn đó.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const JSZip = require("jszip");

const TEMPLATE_DIR = path.join(__dirname, "..", "templates", "tiep-sinh");
/**
 * Thư mục biểu mẫu người dùng tự sửa (ngoài mã nguồn, không bị git ghi đè): mặc định quan_ly_be/bieu-mau,
 * đổi bằng BIEU_MAU_DIR trong .env. Có file cùng tên ở đây -> in theo file đó (đọc lại mỗi lần in, sửa xong có hiệu lực ngay);
 * xoá file -> lần khởi động sau chép lại mẫu gốc.
 */
const BIEU_MAU_DIR = process.env.BIEU_MAU_DIR || path.join(__dirname, "..", "..", "bieu-mau");
const HUONG_DAN = `THU MUC BIEU MAU IN HO SO TIEP SINH
====================================
- Mo file .docx trong thu muc nay bang Word, sua noi dung roi Luu (giu nguyen ten file).
- Lan in tiep theo phan mem se in theo file da sua (khong can khoi dong lai).
- GIU NGUYEN chu dau cac dong phan mem tu dien du lieu, vi du: "Ho va ten hoc vien:", "Dia chi:", "So CCCD:",
  "Ngay thang nam sinh", "To Tiep Sinh", "Toi la:", "So Can cuoc", "Ngay cap", "De nghi cho toi", "BEN B", "Dien thoai lien he"...
  Doi chu nay thi dong do se khong tu dien nua.
- Muon quay ve mau goc: xoa file, khoi dong lai phan mem (se chep lai mau goc).

Danh sach file:
  phieu_xac_nhan_a1.docx / phieu_xac_nhan_a.docx : Phieu xac nhan hoc vien (hang A1 / A)
  don_de_nghi.docx                             : Don de nghi hoc lai xe
  tu_hoc_a1.docx / tu_hoc_a.docx               : Don dang ky tu hoc ly thuyet (hang A1 / A)
  hop_dong_a1.docx / hop_dong_a.docx           : Hop dong dao tao (hang A1 / A)
`;
function chuanBiThuMucMau() {
  try {
    fs.mkdirSync(BIEU_MAU_DIR, { recursive: true });
    for (const { file } of Object.values(MAU_DON)) {
      const dich = path.join(BIEU_MAU_DIR, file);
      if (!fs.existsSync(dich)) fs.copyFileSync(path.join(TEMPLATE_DIR, file), dich);
    }
    fs.writeFileSync(path.join(BIEU_MAU_DIR, "HUONG_DAN.txt"), HUONG_DAN);
  } catch (e) {
    console.warn("[BieuMau] Không tạo được thư mục biểu mẫu:", BIEU_MAU_DIR, e.message);
  }
}
// ─── Bộ biểu mẫu theo luồng (màn In hồ sơ -> nút cài đặt, chỉ admin) ─────────────────
// Chọn (tải lên) 1 thư mục cho luồng Mô-tô / Ô-tô: mọi file Word trong đó là 1 biểu mẫu in của luồng,
// tên file có "hạng ..." -> chỉ in cho HV hạng đó; phần mềm tự điền vào chỗ chấm sau các nhãn quen thuộc.
// Chưa chọn thư mục -> bộ mẫu dựng sẵn (mô tô) như cũ. Lưu ở tiep_sinh_cau_hinh, khoá "bieu_mau": { moto: {...}, oto: {...} }
const mssql = require("mssql");
const connectSQL = require("../configs/sql");
const CFG_TABLE = "tiep_sinh_cau_hinh";
const CFG_KHOA = "bieu_mau";
const LUONG = ["moto", "oto"];
const loiMau = (msg) => Object.assign(new Error(msg), { status: 400, statusCode: 400 });
const laDocx = (f) => /\.docx$/i.test(f) && !path.basename(f).startsWith("~$");
const laHangOto = (hang) => ["B", "B1", "B2", "C", "C1"].includes(String(hang || "").toUpperCase());
const luongCua = (hs) => (laHangOto(hs?.hang) ? "oto" : "moto");
const kiemLuong = (l) => {
  if (!LUONG.includes(l)) throw loiMau("Luồng không hợp lệ (moto / oto)");
  return l;
};

async function docCauHinhMau() {
  try {
    const pool = await connectSQL();
    const r = await pool.request().input("k", mssql.VarChar(100), CFG_KHOA).query(`SELECT gia_tri FROM ${CFG_TABLE} WHERE khoa = @k`);
    const v = JSON.parse(r.recordset[0]?.gia_tri || "{}");
    return Object.fromEntries(LUONG.map((l) => [l, v[l]?.thu_muc
      ? { thu_muc: String(v[l].thu_muc), ten: String(v[l].ten || ""), goc: v[l].goc ? String(v[l].goc) : null }
      : null]));
  } catch {
    return { moto: null, oto: null };
  }
}
async function ghiCauHinhMau(cfg) {
  const pool = await connectSQL();
  await pool.request().input("k", mssql.VarChar(100), CFG_KHOA).input("v", mssql.NVarChar(mssql.MAX), JSON.stringify(cfg))
    .query(`MERGE ${CFG_TABLE} AS t USING (SELECT @k AS khoa) AS s ON t.khoa = s.khoa
      WHEN MATCHED THEN UPDATE SET gia_tri = @v, updated_at = GETDATE()
      WHEN NOT MATCHED THEN INSERT (khoa, gia_tri) VALUES (@k, @v);`);
}

/** Mẫu dựng sẵn: bản cùng tên trong thư mục bieu-mau (nếu có), không thì mẫu gốc trong mã nguồn */
function timFileMau(ma) {
  try {
    const buf = fs.readFileSync(path.join(BIEU_MAU_DIR, MAU_DON[ma].file));
    if (buf.length) return buf;
  } catch {
    /* mẫu gốc */
  }
  return fs.readFileSync(path.join(TEMPLATE_DIR, MAU_DON[ma].file));
}
const khacGoc = (buf, ma) => {
  try {
    return !buf.equals(fs.readFileSync(path.join(TEMPLATE_DIR, MAU_DON[ma].file)));
  } catch {
    return false;
  }
};
/** Mẫu dựng sẵn đã sửa khác bản gốc (FE: Đơn đề nghị đã sửa -> in đúng file Word thay vì bản HTML) */
async function mauDaSua() {
  return Object.fromEntries(Object.keys(MAU_DON).map((ma) => [ma, khacGoc(timFileMau(ma), ma)]));
}

/** Hạng áp dụng theo tên file: "... hạng B số tự động" / "hạng B số sàn" / "hạng C1" ...; không ghi hạng -> mọi HV */
function hangCuaFile(ten) {
  const m = String(ten).replace(/\.docx$/i, "").match(/hạng\s+(.+)$/i);
  if (!m) return null;
  const t = m[1];
  if (/tự động|B01/i.test(t)) return { nhan: "B số tự động", kieu: "tu_dong" };
  if (/số sàn|cơ khí/i.test(t)) return { nhan: "B số sàn", kieu: "so_san" };
  const ds = t.toUpperCase().match(/(?<![A-Z0-9])(A1|A|B1|B2|B|C1|C|D1|D2|D|BE|C1E|CE|DE)(?![A-Z0-9])/g) || [];
  return ds.length ? { nhan: ds.join(", "), kieu: "ds", ds } : null;
}
function hopHang(info, hs) {
  if (!info) return true;
  const h = String(hs.hang || "").toUpperCase();
  const lh = String(hs.loai_hinh || "");
  if (info.kieu === "tu_dong") return h === "B1" || /số tự động/i.test(lh);
  if (info.kieu === "so_san") return h === "B2" || /số sàn/i.test(lh);
  return info.ds.some((x) => x === h || (x === "B" && ["B1", "B2"].includes(h)) || (x === "A" && h === "A"));
}
const tenHienThi = (f) => String(f).replace(/\.docx$/i, "").replace(/^\s*\d+\s*[.\-_)]\s*/, "").trim();

/**
 * Thư mục gốc trên máy chủ ứng với thư mục vừa chọn ở trình duyệt (khi máy chủ chạy trên chính máy có thư mục đó):
 * tìm thư mục cùng tên ở Desktop / Documents / Downloads của các tài khoản Windows và gốc các ổ đĩa (sâu 1 cấp),
 * khớp khi có đủ các file Word đã tải lên với nội dung giống hệt. Không thấy -> null (dùng bản tải lên).
 */
function timThuMucGoc(ten, bufs) {
  if (!ten || !bufs.length) return null;
  const goc = new Set();
  const them = (p) => { try { if (fs.statSync(p).isDirectory()) goc.add(p); } catch { /* bỏ qua */ } };
  const nguoiDung = [os.homedir()];
  try { for (const d of fs.readdirSync("C:\\Users", { withFileTypes: true })) if (d.isDirectory()) nguoiDung.push(path.join("C:\\Users", d.name)); } catch { /* không phải Windows */ }
  for (const u of nguoiDung) for (const sub of ["Desktop", "Documents", "Downloads", "OneDrive\\Desktop", "OneDrive\\Documents", ""]) them(path.join(u, sub));
  for (const o of "CDEFGH") them(`${o}:\\`);
  const ungVien = new Set();
  for (const g of goc) {
    ungVien.add(path.join(g, ten));
    try {
      for (const d of fs.readdirSync(g, { withFileTypes: true })) {
        if (d.isDirectory() && !/^(\$|Windows$|Program|AppData$|node_modules$)/i.test(d.name)) ungVien.add(path.join(g, d.name, ten));
      }
    } catch { /* không đọc được */ }
  }
  const taiLen = path.join(BIEU_MAU_DIR, "tai-len");
  for (const dir of ungVien) {
    if (dir.startsWith(taiLen)) continue;
    try {
      if (bufs.every((f) => fs.readFileSync(path.join(dir, f.ten)).equals(f.buf))) return dir;
    } catch { /* không khớp */ }
  }
  return null;
}
/** Thư mục để đọc mẫu: thư mục gốc trên máy (nếu còn) hoặc bản đã tải lên */
function thuMucDoc(c) {
  if (c.goc) {
    try { if (fs.statSync(c.goc).isDirectory()) return c.goc; } catch { /* thư mục gốc đã bị xoá / đổi tên */ }
  }
  return c.thu_muc;
}

/** Biểu mẫu của luồng (thư mục đã chọn); không có thư mục -> { co_thu_muc: false } */
async function dsBieuMau(luong, cfg) {
  kiemLuong(luong);
  const c = (cfg || (await docCauHinhMau()))[luong];
  if (!c) return { luong, co_thu_muc: false, mau: [] };
  const dir = thuMucDoc(c);
  let files = [];
  try {
    files = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && laDocx(d.name)).map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, "vi", { numeric: true }));
  } catch {
    return { luong, co_thu_muc: true, ten_thu_muc: c.ten, loi: "Không đọc được thư mục biểu mẫu trên máy chủ, hãy chọn lại thư mục", mau: [] };
  }
  return {
    luong, co_thu_muc: true, ten_thu_muc: c.ten, dir,
    // goc: đọc trực tiếp thư mục trên máy (sửa file Word + lưu là in theo bản mới); null: bản đã tải lên
    goc: dir === c.goc ? c.goc : null,
    mau: files.map((f) => ({ file: f, ten: tenHienThi(f), chi_hang: hangCuaFile(f)?.nhan || null })),
  };
}
/** Biểu mẫu in cho 1 hồ sơ: theo luồng của HV, bỏ mẫu không đúng hạng */
async function dsBieuMauCho(hs) {
  const ds = await dsBieuMau(luongCua(hs));
  return { ...ds, mau: ds.mau.map((m) => ({ ...m, hop: hopHang(hangCuaFile(m.file), hs) })) };
}

/** Tải thư mục lên cho 1 luồng (thay bản cũ): body { luong, ten_thu_muc, files: [{ ten, data (base64) }] } */
async function taiLenThuMuc(body = {}) {
  const luong = kiemLuong(body.luong);
  const sach = (x) => String(x || "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/^\.+/, "").trim().slice(0, 150);
  const files = (Array.isArray(body.files) ? body.files : []).filter((f) => laDocx(sach(f?.ten)));
  if (!files.length) throw loiMau("Thư mục không có file Word (.docx)");
  if (files.length > 60) throw loiMau("Thư mục có quá nhiều file Word (tối đa 60)");
  const bufs = files.map((f) => ({ ten: sach(f.ten), buf: Buffer.from(String(f.data || ""), "base64") }));
  for (const f of bufs) {
    if (f.buf.length < 4 || f.buf[0] !== 0x50 || f.buf[1] !== 0x4b) throw loiMau(`File không phải Word .docx hợp lệ: ${f.ten}`);
    if (f.buf.length > 5 * 1024 * 1024) throw loiMau(`File quá lớn (tối đa 5MB): ${f.ten}`);
  }
  const dir = path.join(BIEU_MAU_DIR, "tai-len", luong);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const f of bufs) fs.writeFileSync(path.join(dir, f.ten), f.buf);
  const cfg = await docCauHinhMau();
  cfg[luong] = { thu_muc: dir, ten: sach(body.ten_thu_muc) || luong, goc: timThuMucGoc(sach(body.ten_thu_muc), bufs) };
  await ghiCauHinhMau(cfg);
  return dsBieuMau(luong, cfg);
}
/** Bỏ thư mục của luồng -> in bộ mẫu dựng sẵn */
async function boThuMuc(luong) {
  kiemLuong(luong);
  const cfg = await docCauHinhMau();
  cfg[luong] = null;
  await ghiCauHinhMau(cfg);
  fs.rmSync(path.join(BIEU_MAU_DIR, "tai-len", luong), { recursive: true, force: true });
  return dsBieuMau(luong, cfg);
}

// Bộ hồ sơ in cho học viên (theo thứ tự in): mỗi hạng A / A1 có mẫu riêng
const MAU_DON = {
  phieu_xac_nhan_a1: { file: "phieu_xac_nhan_a1.docx", ten: "Phieu xac nhan hoc vien A1" },
  phieu_xac_nhan_a: { file: "phieu_xac_nhan_a.docx", ten: "Phieu xac nhan hoc vien A" },
  don_de_nghi: { file: "don_de_nghi.docx", ten: "Don de nghi hoc lai xe" },
  tu_hoc_a1: { file: "tu_hoc_a1.docx", ten: "Don dang ky tu hoc ly thuyet hang A1" },
  tu_hoc_a: { file: "tu_hoc_a.docx", ten: "Don dang ky tu hoc ly thuyet hang A" },
  hop_dong_a1: { file: "hop_dong_a1.docx", ten: "Hop dong dao tao lai xe mo to hang A1" },
  hop_dong_a: { file: "hop_dong_a.docx", ten: "Hop dong dao tao lai xe mo to hang A" },
};
// Mã chung (không kèm hạng) -> chọn file theo hạng của hồ sơ
const MAU_CHUNG = ["phieu_xac_nhan", "don_de_nghi", "tu_hoc", "hop_dong"];

function resolveMau(mau, hang) {
  if (MAU_DON[mau]) return mau;
  const suf = String(hang || "").toUpperCase() === "A" ? "a" : "a1";
  return MAU_DON[`${mau}_${suf}`] ? `${mau}_${suf}` : null;
}

// ─── Đọc số tiền bằng chữ ───
const SO = ["không", "một", "hai", "ba", "bốn", "năm", "sáu", "bảy", "tám", "chín"];
function doc3(n, du) {
  const tr = Math.floor(n / 100);
  const ch = Math.floor((n % 100) / 10);
  const dv = n % 10;
  const out = [];
  if (du || tr) out.push(`${SO[tr]} trăm`);
  if (ch > 1) out.push(`${SO[ch]} mươi`);
  else if (ch === 1) out.push("mười");
  else if (dv && (du || tr)) out.push("lẻ");
  if (dv) out.push(dv === 1 && ch > 1 ? "mốt" : dv === 5 && ch ? "lăm" : dv === 4 && ch > 1 ? "tư" : SO[dv]);
  return out.join(" ");
}
function docSoTien(so) {
  let n = Math.round(Number(so) || 0);
  if (!n) return "Không đồng";
  const DV = ["", " nghìn", " triệu", " tỷ"];
  const nhom = [];
  while (n > 0) {
    nhom.push(n % 1000);
    n = Math.floor(n / 1000);
  }
  const parts = [];
  for (let i = nhom.length - 1; i >= 0; i--) {
    if (!nhom[i]) continue;
    parts.push(doc3(nhom[i], i < nhom.length - 1) + DV[i % 4] + (i >= 4 ? " tỷ" : ""));
  }
  const s = parts.join(" ").replace(/\s+/g, " ").trim();
  return `${s.charAt(0).toUpperCase()}${s.slice(1)} đồng`;
}
const fmtTien = (n) => `${Number(n).toLocaleString("vi-VN")} đồng`;

/** Học phí theo loại hình học (bảng giá trong cấu hình); tong_thu nhập tay được ưu tiên */
function hocPhi(hs, cfg = {}) {
  const so = (v) => {
    const s = String(v ?? "").replace(/[^\d]/g, "");
    return s ? Number(s) : null;
  };
  const lh = String(hs.loai_hinh || "");
  const key = /^hạng\s*a1/i.test(lh) ? "gia_a1" : /côn tay/i.test(lh) ? "gia_a_con_tay" : /tay ga/i.test(lh) ? "gia_a_tay_ga"
    : /^hạng\s*b1/i.test(lh) ? "gia_b1" : /^hạng\s*b2/i.test(lh) ? "gia_b2" : /^hạng\s*c1/i.test(lh) ? "gia_c1" : null;
  // Bảng giá theo thời gian áp dụng: lấy biểu giá của ngày khai hồ sơ
  const ngay = String(hs.thoi_gian_khai || hs.created_at || new Date().toISOString()).slice(0, 10);
  const loai = ["gia_b1", "gia_b2", "gia_c1"].includes(key) ? "oto" : "moto"; // bảng giá mô tô / ô tô riêng
  const tim = (ds) => ds?.find((b) => (b.loai || "moto") === loai && b.tu_ngay <= ngay && (!b.den_ngay || b.den_ngay >= ngay));
  // CTV có bảng giá riêng hiệu lực ngày khai -> theo bảng giá CTV
  const bg = Array.isArray(cfg.bang_gia) ? tim(cfg.bang_gia_ctv?.[String(hs.dau_moi || "").trim()]) || tim(cfg.bang_gia) || {} : cfg;
  if (!key) return null;
  // biểu giá có chi tiết khoản thu -> học phí của hạng (tắt học phí = 0)
  let ct = bg.chi_tiet;
  if (typeof ct === "string") { try { ct = JSON.parse(ct); } catch { ct = null; } }
  if (ct?.hang) {
    if (!ct.khoan?.includes("hoc_phi")) return 0;
    // bảng giá ô tô theo đầu mối: học phí theo loại đầu mối TT / LK / CBNV
    if (ct.kieu === "dau_moi") {
      const ldm = String(hs.loai_dau_moi || "").toUpperCase() || (hs.dau_moi && String(hs.dau_moi).trim() !== "TT" ? "LK" : "TT");
      // mã tính tiền riêng (dòng thêm, vd C1KM)
      const maHang = { gia_b2: "B", gia_b1: "B01", gia_c1: "C1" }[key] || "";
      const ma = String(hs.ma_tinh_tien || "").toUpperCase();
      const rieng = ma ? (ct.dong_them || []).find((d) => d.hang === key && `${maHang}${d.loai || ""}` === ma) : null;
      if (rieng) return so(rieng.hoc_phi);
      return so(ct.hang[key]?.[ldm === "LK" ? "hoc_phi_lk" : ldm === "CBNV" ? "hoc_phi_cbnv" : "hoc_phi"]);
    }
    return so(ct.hang[key]?.hoc_phi);
  }
  return so(bg[key]);
}

const fmtDate = (iso) => {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
};
const xmlEscape = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const textOf = (pXml) =>
  (pXml.match(/<w:t(?:\s[^>]*)?>[^<]*<\/w:t>/g) || [])
    .map((t) => t.replace(/<[^>]+>/g, ""))
    .join("")
    .replace(/&amp;/g, "&");

/**
 * Viết lại nội dung chữ của 1 đoạn văn.
 * segments: [{ t: "chữ", b: true/false }]
 * Giữ <w:pPr> và các run có hình vẽ/ô (drawing); bỏ các run chữ cũ.
 */
function rewriteParagraph(pXml, segments) {
  const open = pXml.match(/^<w:p(?:\s[^>]*)?>/)[0];
  const pPr = (pXml.match(/<w:pPr>[\s\S]*?<\/w:pPr>/) || [""])[0];
  const runs = pXml.match(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g) || [];
  const textRun = runs.find((r) => /<w:t[\s>]/.test(r) && !/<w:drawing|<mc:AlternateContent/.test(r));
  let rPr = textRun ? (textRun.match(/<w:rPr>[\s\S]*?<\/w:rPr>/) || [""])[0] : "";
  rPr = rPr.replace(/<w:b\/>|<w:bCs\/>/g, "");
  const keep = runs.filter((r) => /<w:drawing|<mc:AlternateContent|<w:pict/.test(r));
  const newRuns = segments
    .filter((s) => s.t !== undefined && s.t !== null && s.t !== "")
    .map((s) => {
      const them = `${s.b ? "<w:b/><w:bCs/>" : ""}${s.i ? "<w:i/><w:iCs/>" : ""}`;
      const pr = them ? (rPr ? rPr.replace("</w:rPr>", `${them}</w:rPr>`) : `<w:rPr>${them}</w:rPr>`) : rPr;
      return `<w:r>${pr}<w:t xml:space="preserve">${xmlEscape(s.t)}</w:t></w:r>`;
    })
    .join("");
  return `${open}${pPr}${newRuns}${keep.join("")}</w:p>`;
}

/**
 * Thay đoạn văn có chữ (đã bỏ khoảng trắng) bắt đầu bằng prefix.
 * segments là mảng -> viết lại chữ; là hàm (pXml) => pXml -> sửa trực tiếp.
 * all = true: thay mọi đoạn khớp (vd phiếu xác nhận có 2 liên giống nhau).
 */
function replaceParagraph(xml, prefix, segments, all = false) {
  const re = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  let done = false;
  return xml.replace(re, (p) => {
    if (done) return p;
    // bỏ qua đoạn chứa bảng/khung lồng nhau để tránh cắt sai
    if (/<w:txbxContent/.test(p)) return p;
    const t = textOf(p).trim();
    if (t.startsWith(prefix)) {
      if (!all) done = true;
      return typeof segments === "function" ? segments(p) : rewriteParagraph(p, segments);
    }
    return p;
  });
}

/** Đánh dấu ô chọn thứ idx (chữ "o" font Wingdings = ô trống) thành ô có dấu tích "þ" */
function tichO(idx) {
  return (p) => {
    let i = -1;
    return p.replace(/(<w:r(?:\s[^>]*)?>(?:(?!<\/w:r>)[\s\S])*?Wingdings(?:(?!<\/w:r>)[\s\S])*?<w:t(?:\s[^>]*)?>)o(<\/w:t>)/g, (m, a, b) =>
      ++i === idx ? `${a}þ${b}` : m,
    );
  };
}

/**
 * Ô chọn Wingdings ("o" trống / "þ" đã tích) -> ký tự Unicode ☐ / ☑ font Segoe UI Symbol:
 * hiển thị đúng cả trong Word lẫn trên trình duyệt (trình duyệt không vẽ được Wingdings).
 */
function oVuongUnicode(xml) {
  return xml.replace(/<w:r(?:\s[^>]*)?>(?:(?!<\/w:r>)[\s\S])*?<\/w:r>/g, (r) => {
    if (!/w:ascii="Wingdings"/.test(r)) return r;
    const m = r.match(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/);
    if (!m || !/^[oþ]$/.test(m[1])) return r;
    return r
      .replace(/<w:rFonts [^>]*\/>/, '<w:rFonts w:ascii="Segoe UI Symbol" w:hAnsi="Segoe UI Symbol" w:cs="Segoe UI Symbol"/>')
      .replace(/<w:sz w:val="\d+"\/>/, '<w:sz w:val="26"/>')
      .replace(/<w:szCs w:val="\d+"\/>/, '<w:szCs w:val="26"/>')
      .replace(/(<w:t(?:\s[^>]*)?>)[oþ](<\/w:t>)/, `$1${m[1] === "þ" ? "☑" : "☐"}$2`);
  });
}

/** Ngày làm đơn: "YYYY-MM-DD" do người in chọn; không có thì lấy ngày học viên khai hồ sơ */
function docNgayLamDon(ngay, hs) {
  const m = String(ngay || hs.thoi_gian_khai || hs.created_at || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? { d: m[3], m: m[2], y: m[1] } : null;
}

function buildSegments(mau, hs, cfg = {}, ngayIn) {
  const ten = String(hs.ho_ten || "").toUpperCase();
  const ngaySinh = fmtDate(hs.ngay_sinh);
  const ngayCap = fmtDate(hs.ngay_cap_cccd);
  const noiCap = hs.noi_cap || "Cục Cảnh sát QLHC về TTXH";
  const dots = (s, n = 30) => s || ".".repeat(n);
  // ngày làm đơn: mặc định ngày khai hồ sơ, in lại có thể chọn ngày khác
  const nl = docNgayLamDon(ngayIn, hs);
  const ngayLam = [{ t: nl ? `Hải Phòng, ngày ${nl.d} tháng ${nl.m} năm ${nl.y}` : "Hải Phòng, ngày ........ tháng ........ năm .............." }];

  if (mau.startsWith("phieu_xac_nhan")) {
    const tuKham = /tự khám/i.test(hs.kham_suc_khoe || "");
    const ttKham = /trung tâm/i.test(hs.kham_suc_khoe || "");
    const segs = [
      ["Tổ Tiếp Sinh", [{ t: "Tổ Tiếp Sinh – Mã hồ sơ: " }, { t: hs.ma_ho_so || "", b: true }]],
      ["Họ và tên học viên", [{ t: "Họ và tên học viên: " }, { t: ten, b: true }]],
      ["Địa chỉ", [{ t: "Địa chỉ: " }, { t: dots(hs.dia_chi, 60), b: !!hs.dia_chi }]],
      ["Số CCCD", [{ t: "Số CCCD: " }, { t: dots(hs.cccd), b: !!hs.cccd }, { t: "          Cấp ngày: " }, { t: dots(ngayCap, 20), b: !!ngayCap }]],
      ["Ngày tháng năm sinh", [
        { t: "Ngày tháng năm sinh: " }, { t: dots(ngaySinh, 20), b: !!ngaySinh },
        { t: "          Số điện thoại: " }, { t: dots(hs.dien_thoai, 20), b: !!hs.dien_thoai },
      ]],
    ];
    if (tuKham || ttKham) segs.push(["Khám sức kho", tichO(tuKham ? 0 : 1)]);
    // phiếu hạng A: "Xác nhận đăng ký học: o Xe côn tay (A)  o Xe tay ga (A.02)"
    const lh = String(hs.loai_hinh || "");
    if (/côn tay|tay ga/i.test(lh)) segs.push(["Xác nhận đăng ký học", tichO(/côn tay/i.test(lh) ? 0 : 1)]);
    if (nl) segs.push(["Hải Phòng, ngày", ngayLam]);
    return segs.map((s) => [...s, true]); // 2 liên giống nhau
  }

  if (mau.startsWith("hop_dong")) {
    const tien = hocPhi(hs, cfg);
    return [
      ["BÊN B", [{ t: "BÊN B: Ông/bà: " }, { t: ten, b: true }]],
      ["Ngày sinh", [
        { t: "Ngày sinh: " }, { t: dots(ngaySinh, 20), b: !!ngaySinh },
        { t: ", số định danh cá nhân: " }, { t: dots(hs.cccd, 20), b: !!hs.cccd },
        { t: " ngày cấp " }, { t: dots(ngayCap, 15), b: !!ngayCap },
        { t: "; nơi cấp: " }, { t: noiCap, b: true },
      ]],
      ["Địa chỉ thường trú", [{ t: "Địa chỉ thường trú: " }, { t: dots(hs.dia_chi, 60), b: !!hs.dia_chi }]],
      ["Điện thoại liên hệ", [{ t: "Điện thoại liên hệ: " }, { t: dots(hs.dien_thoai, 40), b: !!hs.dien_thoai }]],
      // Hợp đồng hạng A: để trống số tiền (bằng số + bằng chữ) cho học viên/kế toán tự ghi
      ...(tien && mau !== "hop_dong_a"
        ? [["Số tiền", [{ t: "Số tiền: " }, { t: fmtTien(tien), b: true }, { t: " (Bằng chữ: " }, { t: docSoTien(tien), b: true, i: true }, { t: ")" }]]]
        : []),
    ];
  }

  if (mau === "don_de_nghi") {
    return [
      ["Tôi là", [{ t: "Tôi là: " }, { t: ten, b: true }, { t: "        Ngày, tháng, năm sinh: " }, { t: ngaySinh, b: true }]],
      ["Số Căn cước", [{ t: "Số Căn cước công dân hoặc Căn cước: " }, { t: hs.cccd || "", b: true }]],
      ["Ngày cấp", [
        { t: "Ngày cấp: " },
        { t: fmtDate(hs.ngay_cap_cccd) || "..............................", b: !!hs.ngay_cap_cccd },
        { t: "        nơi cấp: " },
        { t: hs.noi_cap || "Cục Cảnh sát QLHC về TTXH", b: true },
      ]],
      // Đã có GPLX ô tô: điền số / hạng / ngày cấp (không có thì giữ dòng chấm của mẫu)
      ...(hs.gplx_hang || hs.gplx_so
        ? [
            ["Đã có giấy phép", [
              { t: "Đã có giấy phép lái xe số: " },
              { t: hs.gplx_so || "......................................", b: !!hs.gplx_so },
              { t: "    hạng: " },
              { t: hs.gplx_hang || "..........", b: !!hs.gplx_hang },
            ]],
            ["do:", [
              { t: "do:.................................................................. cấp ngày: " },
              { t: fmtDate(hs.gplx_ngay_cap) || "..... /..... / ...........", b: !!hs.gplx_ngay_cap },
            ]],
          ]
        : []),
      ["Đề nghị cho tôi", [{ t: "Đề nghị cho tôi được học lái xe hạng: " }, { t: hs.hang || "", b: true }]],
      // ngày tháng năm gọn 1 dòng (dòng chấm dài bị xuống hàng trong cột chữ ký)
      ["Hải Phòng", nl ? ngayLam : [{ t: "Hải Phòng, ngày ...... tháng ...... năm 20......" }]],
    ];
  }
  return [
    ["Họ và tên", [{ t: "Họ và tên: " }, { t: ten, b: true }, { t: "        Ngày sinh: " }, { t: ngaySinh, b: true }]],
    ["Khóa học", [{ t: "Khóa học: " }, { t: hs.khoa_hoc || "", b: true }]],
    ["Hải Phòng", ngayLam],
  ];
}

// ─── QR mã hồ sơ (góc phải trên Đơn đề nghị) ─────────────────────────────
const QRCode = require("qrcode");
const QR_RID = "rIdQrMaHoSo";
const QR_EMU = 828000; // 2,3 cm

/** Ảnh PNG: chỉ mã QR chứa mã hồ sơ (không in chữ mã bên dưới) */
async function taoAnhQr(maHoSo) {
  return QRCode.toBuffer(String(maHoSo), { margin: 1, width: 300, errorCorrectionLevel: "M" });
}

/** Chèn ảnh QR nổi ở góc phải trên của trang (đoạn văn đầu tiên) */
async function chenQrMaHoSo(zip, xml, maHoSo) {
  if (!maHoSo) return xml;
  zip.file("word/media/qr_ma_ho_so.png", await taoAnhQr(maHoSo));
  const relPath = "word/_rels/document.xml.rels";
  let rels = await zip.file(relPath).async("string");
  if (!rels.includes(QR_RID)) {
    rels = rels.replace(
      "</Relationships>",
      `<Relationship Id="${QR_RID}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/qr_ma_ho_so.png"/></Relationships>`,
    );
    zip.file(relPath, rels);
  }
  let ct = await zip.file("[Content_Types].xml").async("string");
  if (!/Extension="png"/i.test(ct)) {
    ct = ct.replace("<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">",
      "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"png\" ContentType=\"image/png\"/>");
    zip.file("[Content_Types].xml", ct);
  }
  const anh =
    `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
    `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="margin"><wp:align>right</wp:align></wp:positionH>` +
    `<wp:positionV relativeFrom="margin"><wp:posOffset>-180000</wp:posOffset></wp:positionV>` +
    `<wp:extent cx="${QR_EMU}" cy="${QR_EMU}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>` +
    `<wp:docPr id="9001" name="QR ma ho so"/><wp:cNvGraphicFramePr/>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="9001" name="qr_ma_ho_so.png"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${QR_RID}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${QR_EMU}" cy="${QR_EMU}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;
  // sau <w:pPr>...</w:pPr> của đoạn đầu tiên trong body (hoặc ngay sau thẻ mở)
  const iBody = xml.indexOf("<w:body>");
  const m = /<w:p[ >]/.exec(xml.slice(iBody));
  if (!m) return xml;
  const iP = iBody + m.index;
  const iMoXong = xml.indexOf(">", iP) + 1;
  const sau = xml.slice(iMoXong);
  const ppr = /^<w:pPr>[\s\S]*?<\/w:pPr>/.exec(sau);
  const iChen = iMoXong + (ppr ? ppr[0].length : 0);
  return xml.slice(0, iChen) + anh + xml.slice(iChen);
}

/**
 * Đơn tự học: ghi họ tên học viên dưới "(Ký ghi rõ họ và tên)".
 * Dòng ký căn giữa + dãy khoảng trắng đứng trước đẩy sang phải -> dòng tên dùng cùng số khoảng trắng để thẳng cột.
 * Thay các đoạn trống ngay sau dòng ký bằng: 2 dòng trống (chỗ ký) + dòng tên.
 */
function themTenDuoiChuKy(xml, hoTen) {
  if (!hoTen) return xml;
  const iKy = xml.indexOf("(Ký ghi ");
  if (iKy < 0) return xml;
  const pDau = xml.lastIndexOf("<w:p ", iKy);
  const iHet = xml.indexOf("</w:p>", iKy) + 6;
  const pKy = xml.slice(pDau, iHet);
  // run khoảng trắng đẩy chữ ký sang phải: lấy số khoảng trắng + định dạng (cỡ chữ) của chính run đó
  const runs = pKy.match(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g) || [];
  const runTrang = runs.find((r) => /<w:t xml:space="preserve"> +<\/w:t>/.test(r)) || "";
  const dem = (runTrang.match(/<w:t xml:space="preserve">( +)<\/w:t>/) || ["", ""])[1].length;
  const rPr = ((runTrang.match(/<w:rPr>[\s\S]*?<\/w:rPr>/) || [""])[0]).replace(/<w:i\/>|<w:iCs\/>/g, "");
  const rPrDam = rPr ? rPr.replace("</w:rPr>", "<w:b/><w:bCs/></w:rPr>") : "<w:rPr><w:b/><w:bCs/></w:rPr>";
  const trong = '<w:p><w:pPr><w:jc w:val="center"/></w:pPr></w:p>';
  const dongTen =
    `<w:p><w:pPr><w:jc w:val="center"/></w:pPr>` +
    (dem ? `<w:r>${rPr}<w:t xml:space="preserve">${" ".repeat(dem)}</w:t></w:r>` : "") +
    `<w:r>${rPrDam}<w:t xml:space="preserve">${xmlEscape(hoTen)}</w:t></w:r></w:p>`;
  // các đoạn trống liền sau dòng ký (tối đa 3) -> thay bằng chỗ ký + tên
  const sau = xml.slice(iHet);
  const m = /^(?:<w:p\b[^>]*>(?:<w:pPr>[\s\S]*?<\/w:pPr>)?<\/w:p>){1,3}/.exec(sau);
  const boQua = m ? m[0].length : 0;
  return xml.slice(0, iHet) + trong + trong + dongTen + sau.slice(boQua);
}

/**
 * Hợp đồng: ghi họ tên học viên dưới "(ký và ghi rõ họ tên)" của BÊN B (ô bảng chữ ký bên phải).
 * Chèn vài dòng trống (chỗ ký) + dòng tên in đậm, cùng định dạng đoạn với dòng ký.
 */
function themTenBenB(xml, hoTen) {
  if (!hoTen) return xml;
  const iKy = xml.lastIndexOf("(ký và ghi rõ họ tên)");
  if (iKy < 0) return xml;
  const pDau = xml.lastIndexOf("<w:p ", iKy);
  const iHet = xml.indexOf("</w:p>", iKy) + 6;
  const pKy = xml.slice(pDau, iHet);
  const pPr = (pKy.match(/<w:pPr>[\s\S]*?<\/w:pPr>/) || [""])[0];
  const run = (pKy.match(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g) || []).find((r) => r.includes("ghi rõ họ tên")) || "";
  const rPr = ((run.match(/<w:rPr>[\s\S]*?<\/w:rPr>/) || [""])[0]).replace(/<w:i\/>|<w:iCs\/>/g, "");
  const rPrDam = rPr ? rPr.replace("</w:rPr>", "<w:b/><w:bCs/></w:rPr>") : "<w:rPr><w:b/><w:bCs/></w:rPr>";
  // mẫu A1 đẩy chữ sang phải bằng run khoảng trắng đầu dòng -> tên cũng lùi y như vậy cho thẳng hàng
  const runTrang = (pKy.match(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g) || []).find((r) => /<w:t xml:space="preserve"> +<\/w:t>/.test(r)) || "";
  const dem = (runTrang.match(/<w:t xml:space="preserve">( +)<\/w:t>/) || ["", ""])[1].length;
  const trong = `<w:p>${pPr}</w:p>`;
  const dongTen = `<w:p>${pPr}${dem ? `<w:r>${rPr}<w:t xml:space="preserve">${" ".repeat(dem)}</w:t></w:r>` : ""}` +
    `<w:r>${rPrDam}<w:t xml:space="preserve">${xmlEscape(hoTen)}</w:t></w:r></w:p>`;
  // mẫu A1: bỏ các đoạn trống / chỉ có khoảng trắng liền sau (tối đa 5) để không đẩy thêm trang
  let sau = xml.slice(iHet);
  if (dem) {
    const re = /^<w:p(?:\s[^>]*)?>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/;
    for (let k = 0; k < 5; k++) {
      const m = re.exec(sau);
      if (!m || textOf(m[0]).trim() || /<w:drawing|<w:pict|<w:tbl|<w:sectPr|<w:br w:type="page"/.test(m[0])) break;
      sau = sau.slice(m[0].length);
    }
  }
  return xml.slice(0, iHet) + trong.repeat(4) + dongTen + sau;
}

async function taoMauDon(mauReq, hs, cauHinh = {}, { ngay } = {}) {
  const mau = resolveMau(mauReq, hs.hang);
  const cfg = mau && MAU_DON[mau];
  if (!cfg) {
    const err = new Error("Mẫu đơn không hợp lệ");
    err.status = 400;
    throw err;
  }
  const buf = timFileMau(mau);
  const zip = await JSZip.loadAsync(buf);
  let xml = await zip.file("word/document.xml").async("string");
  for (const [prefix, segs, all] of buildSegments(mau, hs, cauHinh, ngay)) {
    xml = replaceParagraph(xml, prefix, segs, all);
  }
  xml = oVuongUnicode(xml);
  if (mau.startsWith("tu_hoc")) xml = themTenDuoiChuKy(xml, hs.ho_ten);
  if (mau.startsWith("hop_dong")) xml = themTenBenB(xml, hs.ho_ten);
  if (mau === "don_de_nghi") xml = await chenQrMaHoSo(zip, xml, hs.ma_ho_so);
  zip.file("word/document.xml", xml);
  const out = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const safeName = String(hs.ho_ten || "hoc-vien")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .replace(/[^a-zA-Z0-9 ]/g, "")
    .trim()
    .replace(/\s+/g, "_");
  return { buffer: out, fileName: `${cfg.ten} - ${safeName} - ${hs.ma_ho_so || ""}.docx` };
}

// ─── Tự điền biểu mẫu bất kỳ (bộ mẫu theo thư mục) ─────────────────────────────
// Mỗi dãy chấm (..... / ……) là 1 chỗ điền; nhãn ngay trước nó ("Họ và tên:", "Số CCCD:", "Cấp ngày:"...) quyết định dữ liệu.
// Nhãn lạ hoặc HV chưa có dữ liệu -> giữ nguyên dãy chấm. Ô chọn Wingdings được tích theo chữ đứng sau ô.
const RE_CHAM = /(?:[.…]{3,}|…+)(?:[\s/]*(?:[.…]{2,}|…+))*/g;
const chuanNhan = (s) => String(s).toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[\s:;,.–-]+$/g, "").replace(/\s+/g, " ").trim();
const hangHoc = (hs) => ({ B1: "B", B2: "B" })[String(hs.hang || "").toUpperCase()] || hs.hang || "";
/** Ô tô: hạng đăng ký ghi rõ loại xe — "B - Số tự động" / "B - Số cơ khí" / "C1" */
function hangHocOto(hs) {
  const h = String(hs.hang || "").toUpperCase();
  const lh = String(hs.loai_hinh || "");
  if (h === "B1" || /số tự động/i.test(lh)) return "B - Số tự động";
  if (h === "B2" || h === "B" || /số sàn|cơ khí/i.test(lh)) return "B - Số cơ khí";
  return h || "";
}

/** Giá trị cho 1 nhãn; ctx.chu_de = "cccd" | "gplx" (nhãn "Cấp ngày", "hạng", "Do" phụ thuộc đang nói về giấy tờ nào) */
function giaTriNhan(nhanGoc, hs, ctx) {
  const n = chuanNhan(nhanGoc);
  const set = (cd, v) => { ctx.chu_de = cd; return v; };
  if (/mã hồ sơ$/.test(n)) return hs.ma_ho_so;
  if (/(cấp ngày|ngày cấp)$/.test(n)) return ctx.chu_de === "gplx" ? fmtDate(hs.gplx_ngay_cap) : fmtDate(hs.ngay_cap_cccd);
  if (/(nơi cấp|^do)$/.test(n)) return ctx.chu_de === "gplx" ? "" : hs.noi_cap || "Cục Cảnh sát QLHC về TTXH";
  if (/(họ và tên( học viên)?|họ tên|tôi là|tôi tên là|ông\/bà|học viên)$/.test(n) && !/lớp/.test(n)) return String(hs.ho_ten || "").toUpperCase();
  if (/(năm sinh|ngày sinh|sinh ngày)$/.test(n)) return fmtDate(hs.ngay_sinh);
  if (/(địa chỉ( thường trú)?|nơi cư trú|hộ khẩu thường trú|nơi ở( hiện nay)?|thường trú)$/.test(n)) return hs.dia_chi;
  if (/hạng gplx$/.test(n)) return set("gplx", hs.gplx_hang);
  if (/(gplx|giấy phép lái xe)( số)?$/.test(n)) return set("gplx", hs.gplx_so);
  if (/(cccd|căn cước|định danh|cmnd|chứng minh)[^,]*$/.test(n) && !/ngày/.test(n.split(/cccd|căn cước|định danh|cmnd/).pop())) return set("cccd", hs.cccd);
  if (/(học|đăng ký|đề nghị)[^,]*hạng$/.test(n)) return ctx.oto ? hangHocOto(hs) : hangHoc(hs);
  if (/hạng$/.test(n) && ctx.chu_de === "gplx") return hs.gplx_hang;
  if (/(điện thoại( liên hệ)?|sđt|đt)$/.test(n)) return hs.dien_thoai;
  if (/(khóa|khoá) học$/.test(n)) return hs.khoa_hoc;
  if (/(^|\s)(khóa|khoá)$/.test(n)) return hs.lop_vao_khoa?.khoa || "";
  if (/học phí$/.test(n)) return ctx.tien ? "__TIEN__" : "";
  if (/bằng chữ$/.test(n)) return ctx.tien ? "__CHU__" : "";
  return "";
}

/** Điền 1 đoạn văn có dãy chấm; null = không đổi */
function dienDoan(t, hs, ctx) {
  const nl = ctx.ngayLam;
  // dòng ngày làm đơn: "Hải Phòng, ngày ...... tháng ...... năm 20...."
  const mNgay = t.match(/^(\s*)([^,.…]{2,40}),\s*ngày[\s.…]*tháng[\s.…]*năm[\s.…\d]*$/);
  if (mNgay && /[.…]/.test(t)) return nl ? [{ t: `${mNgay[1]}${mNgay[2].trim()}, ngày ${nl.d} tháng ${nl.m} năm ${nl.y}` }] : null;
  // "Ông/Bà Sinh ngày …… tháng ….. năm"
  const mSinh = t.match(/^(.*?)\s*Sinh ngày[\s.…]*tháng[\s.…]*năm[\s.…]*$/i);
  if (mSinh && /[.…]/.test(t)) {
    const truoc = mSinh[1].replace(/[\s:]+$/, "");
    const ten = truoc && !RE_CHAM.test(truoc) ? giaTriNhan(truoc, hs, ctx) : "";
    RE_CHAM.lastIndex = 0;
    const ns = String(hs.ngay_sinh || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!ten && !ns) return null;
    return [
      ...(truoc ? [{ t: `${truoc}: ` }, { t: ten || "", b: true }, { t: "        " }] : []),
      { t: "Sinh ngày " }, { t: ns ? ns[3] : "……", b: !!ns }, { t: " tháng " }, { t: ns ? ns[2] : "……", b: !!ns },
      { t: " năm " }, { t: ns ? ns[1] : "……", b: !!ns },
    ];
  }
  // "Số CCCD Cấp ngày………… tại"
  if (/^Số\s*CCCD\s*:?\s*Cấp ngày[\s.…]*tại[\s.…:]*$/i.test(t)) {
    ctx.chu_de = "cccd";
    return [
      { t: "Số CCCD: " }, { t: hs.cccd || "……………………", b: !!hs.cccd },
      { t: "        Cấp ngày: " }, { t: fmtDate(hs.ngay_cap_cccd) || "……………", b: !!hs.ngay_cap_cccd },
      { t: "        tại: " }, { t: hs.noi_cap || "Cục Cảnh sát QLHC về TTXH", b: true },
    ];
  }
  const segs = [];
  let i = 0;
  let doi = false;
  for (const m of t.matchAll(RE_CHAM)) {
    let nhan = t.slice(i, m.index);
    const sau = t.slice(m.index + m[0].length);
    let v = giaTriNhan(nhan, hs, ctx);
    if (v === "__TIEN__") v = /^\s*đồng/i.test(sau) ? Number(ctx.tien).toLocaleString("vi-VN") : fmtTien(ctx.tien);
    else if (v === "__CHU__") v = /^\s*đồng/i.test(sau) ? docSoTien(ctx.tien).replace(/\s*đồng$/, "") : docSoTien(ctx.tien);
    if (v) {
      if (segs.at(-1)?.b) nhan = nhan.replace(/^[ \t]*/, "    "); // cách giá trị vừa điền với nhãn sau
      segs.push({ t: /\s$/.test(nhan) || !nhan ? nhan : `${nhan} ` }, { t: String(v), b: true });
      doi = true;
    } else segs.push({ t: nhan + m[0] });
    i = m.index + m[0].length;
  }
  if (!doi) return null;
  let cuoi = t.slice(i);
  if (cuoi && /^\S/.test(cuoi) && !/^[.,;)/]/.test(cuoi) && segs.at(-1)?.b) cuoi = ` ${cuoi}`;
  segs.push({ t: cuoi });
  return segs;
}

/** Ô chọn Wingdings trong đoạn: chữ đứng sau mỗi ô */
function chuSauO(p) {
  const runs = p.match(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g) || [];
  const ds = [];
  for (const r of runs) {
    const tt = (r.match(/<w:t(?:\s[^>]*)?>[^<]*<\/w:t>/g) || []).map((x) => x.replace(/<[^>]+>/g, "")).join("");
    if (/Wingdings/.test(r) && /^[oþ]$/.test(tt)) ds.push("");
    else if (ds.length) ds[ds.length - 1] += tt;
  }
  return ds;
}
/** Chọn ô cần tích theo dữ liệu HV (khám sức khoẻ, hạng / loại xe đăng ký) */
function oCanTich(p, hs) {
  const ds = chuSauO(p);
  if (!ds.length) return -1;
  const ks = String(hs.kham_suc_khoe || "");
  const lh = String(hs.loai_hinh || "");
  const h = String(hs.hang || "").toUpperCase();
  const tests = [];
  if (/tự khám/i.test(ks)) tests.push(/tự khám/i);
  if (/trung tâm/i.test(ks)) tests.push(/trung tâm/i);
  if (h === "B1" || /số tự động/i.test(lh)) tests.push(/tự động|B01/i);
  else if (h === "B2" || /số sàn/i.test(lh)) tests.push(/cơ khí|số sàn|\(B\)/i);
  else if (/côn tay/i.test(lh)) tests.push(/côn tay/i);
  else if (/tay ga/i.test(lh)) tests.push(/tay ga/i);
  else if (h) tests.push(new RegExp(`(^|[^A-Z0-9])${h}([^A-Z0-9]|$)`));
  for (const re of tests) {
    const idx = ds.findIndex((x) => re.test(x));
    if (idx >= 0) return idx;
  }
  return -1;
}

const rPrTu = (run) => (run.match(/<w:rPr>[\s\S]*?<\/w:rPr>/) || [""])[0];
const rPrDam = (rPr) => {
  const bo = rPr.replace(/<w:i\/>|<w:iCs\/>|<w:b\/>|<w:bCs\/>/g, "");
  return bo ? bo.replace("</w:rPr>", "<w:b/><w:bCs/></w:rPr>") : "<w:rPr><w:b/><w:bCs/></w:rPr>";
};
const laDoanTrong = (p) => !textOf(p).trim() && !/<w:drawing|<w:pict|<w:tbl|<w:sectPr|<w:br w:type="page"|<mc:AlternateContent/.test(p);
const RE_P_DINH = /<w:p(?:\s[^>]*)?>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/y;

/**
 * Ô tô: ghi họ tên học viên dưới mọi dòng "(Ký ... họ tên)" / "(Ký và ghi rõ họ, tên)" (trừ "(Ký ghi ..." đã xử lý riêng).
 * Các đoạn trống liền sau (chỗ ký) được giữ tối đa 3 dòng, sau đó là dòng tên in đậm cùng căn lề với dòng ký.
 */
function themTenDuoiDongKy(xml, hoTen) {
  if (!hoTen) return xml;
  const re = /<w:p(?:\s[^>]*)?>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/g;
  let m;
  while ((m = re.exec(xml))) {
    const p = m[0];
    const t = textOf(p).trim();
    if (!/^\(\s*ký[\s,][^()]*tên\s*\)$/i.test(t) || /^\(\s*ký ghi /i.test(t)) continue;
    const pPr = (p.match(/<w:pPr>[\s\S]*?<\/w:pPr>/) || [""])[0];
    const run = (p.match(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g) || []).find((x) => /<w:t[\s>]/.test(x)) || "";
    const iHet = m.index + p.length;
    // bỏ các đoạn trống liền sau (tối đa 6) rồi chèn lại 3 dòng trống + dòng tên
    let j = iHet;
    for (let k = 0; k < 6; k++) {
      RE_P_DINH.lastIndex = j;
      const n = RE_P_DINH.exec(xml);
      if (!n || !laDoanTrong(n[0])) break;
      j += n[0].length;
    }
    const chen = `<w:p>${pPr}</w:p>`.repeat(3) +
      `<w:p>${pPr}<w:r>${rPrDam(rPrTu(run))}<w:t xml:space="preserve">${xmlEscape(hoTen)}</w:t></w:r></w:p>`;
    xml = xml.slice(0, iHet) + chen + xml.slice(j);
    re.lastIndex = iHet + chen.length;
  }
  return xml;
}

/**
 * Ô tô - Phiếu xác nhận: dòng "QLHS   Tổ tiếp sinh   Chữ ký học viên" -> thêm dòng tên học viên ngay dưới "Chữ ký học viên"
 * (chép dòng ký, phần chữ đứng trước tô trắng để tên thẳng cột), đặt ở đoạn trống cuối của chỗ ký.
 */
function themTenChuKyHocVien(xml, hoTen) {
  if (!hoTen) return xml;
  const re = /<w:p(?:\s[^>]*)?>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/g;
  let m;
  while ((m = re.exec(xml))) {
    const p = m[0];
    if (!/Chữ ký học viên\s*$/.test(textOf(p))) continue;
    const runs = p.match(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g) || [];
    const trang = (run, chu) => {
      const pr = rPrTu(run);
      const prW = pr ? pr.replace(/<w:color [^>]*\/>/, "").replace("</w:rPr>", '<w:color w:val="FFFFFF"/></w:rPr>') : '<w:rPr><w:color w:val="FFFFFF"/></w:rPr>';
      return `<w:r>${prW}<w:t xml:space="preserve">${xmlEscape(chu)}</w:t></w:r>`;
    };
    let truoc = "";
    let rPrTen = "";
    for (const run of runs) {
      const tt = (run.match(/<w:t(?:\s[^>]*)?>[^<]*<\/w:t>/g) || []).map((x) => x.replace(/<[^>]+>/g, "")).join("").replace(/&amp;/g, "&");
      const i = tt.indexOf("Chữ");
      if (i >= 0) {
        if (i > 0) truoc += trang(run, tt.slice(0, i));
        rPrTen = rPrTu(run);
        break;
      }
      if (tt) truoc += trang(run, tt);
    }
    const pPr = (p.match(/<w:pPr>[\s\S]*?<\/w:pPr>/) || [""])[0];
    const dongTen = `<w:p>${pPr}${truoc}<w:r>${rPrDam(rPrTen)}<w:t xml:space="preserve">${xmlEscape(hoTen)}</w:t></w:r></w:p>`;
    // đoạn trống liền sau: giữ lại (trừ đoạn cuối) làm chỗ ký, tên thay vào đoạn trống cuối
    const iHet = m.index + p.length;
    const trong = [];
    let j = iHet;
    for (let k = 0; k < 8; k++) {
      RE_P_DINH.lastIndex = j;
      const n = RE_P_DINH.exec(xml);
      if (!n || !laDoanTrong(n[0])) break;
      trong.push(n[0]);
      j += n[0].length;
    }
    const chen = trong.length >= 2 ? trong.slice(0, -1).join("") + dongTen : `<w:p>${pPr}</w:p>`.repeat(3) + dongTen;
    xml = xml.slice(0, iHet) + chen + xml.slice(j);
    re.lastIndex = iHet + chen.length;
  }
  return xml;
}

/**
 * Bảng đã đặt "không viền" ở cấp bảng (vd bảng chữ ký) nhưng dùng kiểu "Table Grid": Word không vẽ khung, còn trình duyệt
 * (docx-preview) lại lấy viền của kiểu bảng cho từng ô -> hiện khung. Ghi rõ "không viền" cho từng ô của các bảng đó.
 */
function boVienBangKhongVien(xml) {
  const NONE = '<w:tcBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/><w:right w:val="nil"/><w:insideH w:val="nil"/><w:insideV w:val="nil"/></w:tcBorders>';
  return xml.replace(/<w:tbl>[\s\S]*?<\/w:tbl>/g, (tbl) => {
    const tb = (tbl.match(/<w:tblPr>[\s\S]*?<\/w:tblPr>/) || [""])[0];
    const vien = (tb.match(/<w:tblBorders>([\s\S]*?)<\/w:tblBorders>/) || [])[1];
    if (!vien || /w:val="(?!none|nil)[^"]+"/.test(vien) || /<w:tbl>/.test(tbl.slice(5))) return tbl;
    return tbl
      .replace(/<w:tcPr>([\s\S]*?)<\/w:tcPr>/g, (m, a) => (/<w:tcBorders>/.test(a) ? m : `<w:tcPr>${a.replace(/(<w:tcW [^>]*\/>)/, `$1${NONE}`)}${/<w:tcW /.test(a) ? "" : NONE}</w:tcPr>`))
      .replace(/<w:tc>(?!<w:tcPr>)/g, `<w:tc><w:tcPr>${NONE}</w:tcPr>`);
  });
}

/** In 1 file Word trong thư mục biểu mẫu của luồng HV, tự điền thông tin */
async function taoMauDonFile(tenFile, hs, cauHinh = {}, { ngay } = {}) {
  const ds = await dsBieuMau(luongCua(hs));
  const m = ds.mau.find((x) => x.file === tenFile);
  if (!m) throw loiMau("Không tìm thấy biểu mẫu trong thư mục đã chọn");
  const buf = fs.readFileSync(path.join(ds.dir, m.file));
  const zip = await JSZip.loadAsync(buf);
  let xml = await zip.file("word/document.xml").async("string");
  // Ô tô: bỏ trống ngày làm đơn + giá tiền hợp đồng (HV / kế toán tự ghi), hạng ghi rõ loại xe, không in QR
  const oto = luongCua(hs) === "oto";
  const ctx = { chu_de: "cccd", oto, ngayLam: oto ? null : docNgayLamDon(ngay, hs), tien: oto ? null : hocPhi(hs, cauHinh) || null };
  let benA = false;
  xml = xml.replace(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g, (p) => {
    if (/<w:txbxContent/.test(p)) return p;
    const t = textOf(p);
    if (/^\s*BÊN A\b/.test(t)) benA = true;
    if (/^\s*BÊN B\b/.test(t)) benA = false;
    if (benA) return p;
    if (/Wingdings/.test(p)) {
      const idx = oCanTich(p, hs);
      return idx >= 0 ? tichO(idx)(p) : p;
    }
    if (/[.…]/.test(t)) {
      const segs = dienDoan(t, hs, ctx);
      return segs ? rewriteParagraph(p, segs) : p;
    }
    // nhãn trống cuối dòng, không có chấm: "Hộ khẩu thường trú:" / "Điện thoại liên hệ:"
    if (/:\s*$/.test(t) && t.trim().length < 40) {
      const v = giaTriNhan(t, hs, ctx);
      if (v && !String(v).startsWith("__")) return rewriteParagraph(p, [{ t: `${t.replace(/\s+$/, "")} ` }, { t: String(v), b: true }]);
    }
    return p;
  });
  xml = oVuongUnicode(xml);
  if (xml.includes("(Ký ghi ")) xml = themTenDuoiChuKy(xml, hs.ho_ten);
  if (oto) {
    xml = boVienBangKhongVien(xml);
    xml = themTenDuoiDongKy(xml, hs.ho_ten);
    xml = themTenChuKyHocVien(xml, hs.ho_ten);
  } else if (/đề nghị|de nghi/i.test(m.file)) xml = await chenQrMaHoSo(zip, xml, hs.ma_ho_so);
  zip.file("word/document.xml", xml);
  const out = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const safe = String(hs.ho_ten || "hoc-vien").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D")
    .replace(/[^a-zA-Z0-9 ]/g, "").trim().replace(/\s+/g, "_");
  return { buffer: out, fileName: `${m.ten} - ${safe} - ${hs.ma_ho_so || ""}.docx` };
}

/** Bộ hồ sơ in theo hạng: phiếu xác nhận, đơn đề nghị, đơn tự học, hợp đồng */
function mauTheoHang(hang) {
  return MAU_CHUNG.map((m) => resolveMau(m, hang));
}

chuanBiThuMucMau();

module.exports = {
  MAU_DON, MAU_CHUNG, taoMauDon, mauTheoHang, docSoTien, mauDaSua, BIEU_MAU_DIR,
  dsBieuMau, dsBieuMauCho, taiLenThuMuc, boThuMuc, taoMauDonFile, luongCua, timThuMucGoc, docCauHinhMau, ghiCauHinhMau,
};
