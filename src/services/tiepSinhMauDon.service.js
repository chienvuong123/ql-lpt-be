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
// ─── Cài đặt đường dẫn biểu mẫu (màn In hồ sơ -> nút cài đặt, chỉ admin) ─────────────────
// Lưu ở tiep_sinh_cau_hinh, khoá "bieu_mau": { thu_muc, file: { <mã mẫu>: tên file trong thư mục hoặc đường dẫn đầy đủ } }
// Thứ tự lấy file: file chọn riêng -> thư mục đã cài (cùng tên file mẫu) -> thư mục bieu-mau mặc định -> mẫu gốc trong mã nguồn.
const mssql = require("mssql");
const connectSQL = require("../configs/sql");
const CFG_TABLE = "tiep_sinh_cau_hinh";
const CFG_KHOA = "bieu_mau";
const TEN_MAU = {
  phieu_xac_nhan_a1: "Phiếu xác nhận học viên - hạng A1",
  phieu_xac_nhan_a: "Phiếu xác nhận học viên - hạng A",
  don_de_nghi: "Đơn đề nghị học lái xe",
  tu_hoc_a1: "Đơn đăng ký tự học lý thuyết - hạng A1",
  tu_hoc_a: "Đơn đăng ký tự học lý thuyết - hạng A",
  hop_dong_a1: "Hợp đồng đào tạo - hạng A1",
  hop_dong_a: "Hợp đồng đào tạo - hạng A",
};
const loiMau = (msg) => Object.assign(new Error(msg), { status: 400, statusCode: 400 });

async function docCauHinhMau() {
  try {
    const pool = await connectSQL();
    const r = await pool.request().input("k", mssql.VarChar(100), CFG_KHOA).query(`SELECT gia_tri FROM ${CFG_TABLE} WHERE khoa = @k`);
    const v = JSON.parse(r.recordset[0]?.gia_tri || "{}");
    return { thu_muc: typeof v.thu_muc === "string" ? v.thu_muc : "", file: v.file && typeof v.file === "object" ? v.file : {} };
  } catch {
    return { thu_muc: "", file: {} };
  }
}
const laDocx = (f) => /\.docx$/i.test(f) && !path.basename(f).startsWith("~$");
/** Các đường dẫn thử lần lượt cho 1 mẫu (theo cấu hình) */
function ungVien(cfg, ma) {
  const file = MAU_DON[ma].file;
  const ds = [];
  const rieng = String(cfg.file?.[ma] || "").trim();
  if (rieng) ds.push({ p: path.isAbsolute(rieng) ? rieng : path.join(cfg.thu_muc || BIEU_MAU_DIR, rieng), nguon: "rieng" });
  if (cfg.thu_muc) ds.push({ p: path.join(cfg.thu_muc, file), nguon: "thu_muc" });
  ds.push({ p: path.join(BIEU_MAU_DIR, file), nguon: "mac_dinh" });
  return ds;
}
/** File mẫu đang dùng (đọc lại mỗi lần in -> sửa file xong có hiệu lực ngay) */
async function timFileMau(ma, cfg) {
  const c = cfg || (await docCauHinhMau());
  for (const u of ungVien(c, ma)) {
    try {
      const buf = fs.readFileSync(u.p);
      if (buf.length) return { buf, duong_dan: u.p, nguon: u.nguon };
    } catch {
      /* thử đường dẫn tiếp theo */
    }
  }
  const goc = path.join(TEMPLATE_DIR, MAU_DON[ma].file);
  return { buf: fs.readFileSync(goc), duong_dan: goc, nguon: "goc" };
}
const khacGoc = (buf, ma) => {
  try {
    return !buf.equals(fs.readFileSync(path.join(TEMPLATE_DIR, MAU_DON[ma].file)));
  } catch {
    return false;
  }
};
/** Mẫu đang dùng khác bản gốc (FE: Đơn đề nghị đã đổi -> xem / in đúng file Word thay vì bản HTML dựng sẵn) */
async function mauDaSua() {
  const cfg = await docCauHinhMau();
  const kq = {};
  for (const ma of Object.keys(MAU_DON)) kq[ma] = khacGoc((await timFileMau(ma, cfg)).buf, ma);
  return kq;
}
function quetThuMuc(thuMuc) {
  const tm = String(thuMuc || "").trim();
  if (!tm) return [];
  if (!path.isAbsolute(tm)) throw loiMau("Đường dẫn thư mục phải là đường dẫn đầy đủ, vd C:\\Users\\Admin\\Desktop\\Biểu mẫu");
  let ds;
  try {
    ds = fs.readdirSync(tm, { withFileTypes: true });
  } catch {
    throw loiMau(`Máy chủ không mở được thư mục: ${tm}`);
  }
  return ds.filter((d) => d.isFile() && laDocx(d.name)).map((d) => d.name).sort((a, b) => a.localeCompare(b, "vi"));
}
/** Màn cài đặt: cấu hình + file đang dùng của từng mẫu */
async function layCaiDatMau() {
  const cfg = await docCauHinhMau();
  let dsFile = [];
  let loiThuMuc = null;
  try {
    dsFile = quetThuMuc(cfg.thu_muc);
  } catch (e) {
    loiThuMuc = e.message;
  }
  const mau = [];
  for (const [ma, { file }] of Object.entries(MAU_DON)) {
    const f = await timFileMau(ma, cfg);
    mau.push({ ma, ten: TEN_MAU[ma] || ma, file_goc: file, chon: cfg.file?.[ma] || "", duong_dan: f.duong_dan, nguon: f.nguon, khac_goc: khacGoc(f.buf, ma) });
  }
  return { thu_muc: cfg.thu_muc, thu_muc_mac_dinh: BIEU_MAU_DIR, ds_file: dsFile, loi_thu_muc: loiThuMuc, mau };
}
async function luuCaiDatMau(body = {}) {
  const thuMuc = String(body.thu_muc || "").trim();
  if (thuMuc) quetThuMuc(thuMuc); // kiểm tra mở được
  const file = {};
  for (const [ma, v] of Object.entries(body.file || {})) {
    const f = String(v || "").trim();
    if (!MAU_DON[ma] || !f) continue;
    if (!laDocx(f)) throw loiMau(`${TEN_MAU[ma] || ma}: chỉ chọn file Word .docx`);
    const p = path.isAbsolute(f) ? f : path.join(thuMuc || BIEU_MAU_DIR, f);
    if (!fs.existsSync(p)) throw loiMau(`${TEN_MAU[ma] || ma}: không tìm thấy file ${p}`);
    file[ma] = f;
  }
  const pool = await connectSQL();
  await pool.request().input("k", mssql.VarChar(100), CFG_KHOA).input("v", mssql.NVarChar(mssql.MAX), JSON.stringify({ thu_muc: thuMuc, file }))
    .query(`MERGE ${CFG_TABLE} AS t USING (SELECT @k AS khoa) AS s ON t.khoa = s.khoa
      WHEN MATCHED THEN UPDATE SET gia_tri = @v, updated_at = GETDATE()
      WHEN NOT MATCHED THEN INSERT (khoa, gia_tri) VALUES (@k, @v);`);
  return layCaiDatMau();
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
  const { buf } = await timFileMau(mau);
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

/** Bộ hồ sơ in theo hạng: phiếu xác nhận, đơn đề nghị, đơn tự học, hợp đồng */
function mauTheoHang(hang) {
  return MAU_CHUNG.map((m) => resolveMau(m, hang));
}

chuanBiThuMucMau();

module.exports = { MAU_DON, MAU_CHUNG, taoMauDon, mauTheoHang, docSoTien, mauDaSua, layCaiDatMau, luuCaiDatMau, quetThuMuc, BIEU_MAU_DIR };
