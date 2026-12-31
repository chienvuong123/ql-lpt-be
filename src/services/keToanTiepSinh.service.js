"use strict";

/**
 * Phòng kế toán — thu học phí hồ sơ tiếp sinh đã được tổ tiếp sinh "Nộp KT".
 *
 *  - Phải thu = số tiền chốt lúc nộp kế toán (nop_kt_so_tien). Chưa có giá -> lần thu đầu tiên chốt luôn số phải thu.
 *  - Mỗi lần thu = 1 phiếu thu (số PTyyyyMMxxx, đánh số lại theo tháng).
 *  - Trạng thái: Chờ thu phí (chưa thu đồng nào) / Công nợ (thu thiếu) / Đã thu (đủ).
 */

const mssql = require("mssql");
const { docAnh } = require("../helpers/anhTiepSinh.helper");
const connectSQL = require("../configs/sql");
const tiepSinh = require("./tiepSinh.service");

const { KHOAN_TS_OTO, congTien, tenHs, vnd, locLoaiTs, ensureTables: ensureTiepSinh, TABLE, LOG_TABLE, NOP_KT_TABLE, CHUYEN_HANG_TABLE, NOP_KT_COLUMNS, httpError, trongGiaoDich, rowNopKt, getCauHinh, KHOAN_THU, TEN_KHOAN } = tiepSinh._internal;
const PHIEU_TABLE = "phieu_thu_tiep_sinh";
const HINH_THUC = { tien_mat: "Tiền mặt", chuyen_khoan: "Chuyển khoản" };

const PHIEU_HUY_TABLE = "phieu_thu_tiep_sinh_huy";
let _initPromise = null;
function ensureTables() {
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    await ensureTiepSinh();
    const pool = await connectSQL();
    await pool.request().query(`
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${PHIEU_TABLE}')
      BEGIN
        CREATE TABLE ${PHIEU_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          so_phieu VARCHAR(30) NOT NULL,
          ho_so_id INT NOT NULL,
          so_tien INT NOT NULL,
          hinh_thuc VARCHAR(20) NOT NULL DEFAULT 'tien_mat',
          ghi_chu NVARCHAR(500) NULL,
          nguoi_thu NVARCHAR(255) NULL,
          created_at DATETIME NOT NULL DEFAULT GETDATE()
        );
        CREATE INDEX IX_${PHIEU_TABLE}_ho_so ON ${PHIEU_TABLE}(ho_so_id);
        CREATE INDEX IX_${PHIEU_TABLE}_created ON ${PHIEU_TABLE}(created_at) INCLUDE (so_tien, ho_so_id);
      END
      -- Duyệt thu theo đợt: 1 phiếu thu (1 số phiếu) cho nhiều hồ sơ -> bỏ UNIQUE trên so_phieu
      DECLARE @uq NVARCHAR(255) = (
        SELECT TOP 1 kc.name FROM sys.key_constraints kc
        JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id
        JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE kc.parent_object_id = OBJECT_ID('${PHIEU_TABLE}') AND kc.type = 'UQ' AND c.name = 'so_phieu');
      IF @uq IS NOT NULL EXEC('ALTER TABLE ${PHIEU_TABLE} DROP CONSTRAINT ' + @uq);
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_${PHIEU_TABLE}_so_phieu')
        CREATE INDEX IX_${PHIEU_TABLE}_so_phieu ON ${PHIEU_TABLE}(so_phieu);
      -- Phiếu thu ghi các khoản đã thu (JSON { hoc_phi, phi_sk, phi_sh, phi_gplx, phi_khac }); NULL = phiếu cũ (chia theo thứ tự khoản)
      IF COL_LENGTH('${PHIEU_TABLE}', 'chi_tiet') IS NULL ALTER TABLE ${PHIEU_TABLE} ADD chi_tiet NVARCHAR(MAX) NULL;
      -- Người nộp tiền (mặc định giáo viên đầu mối; giáo viên khác nộp hộ thì chọn lại) + id GV trong DS giáo viên
      -- Phiếu thu đã hoàn tác (thu nhầm học viên): chuyển sang đây kèm lý do bắt buộc
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${PHIEU_HUY_TABLE}')
        CREATE TABLE ${PHIEU_HUY_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          phieu_id INT NOT NULL, so_phieu VARCHAR(30) NULL, ho_so_id INT NOT NULL, so_tien INT NOT NULL,
          hinh_thuc VARCHAR(20) NULL, ghi_chu NVARCHAR(500) NULL, nguoi_thu NVARCHAR(255) NULL, nguoi_nop NVARCHAR(255) NULL,
          chi_tiet NVARCHAR(MAX) NULL, thu_at DATETIME NULL,
          ly_do NVARCHAR(500) NOT NULL, nguoi_hoan_tac NVARCHAR(255) NULL, hoan_tac_at DATETIME NOT NULL DEFAULT GETDATE()
        );
      IF COL_LENGTH('${PHIEU_TABLE}', 'nguoi_nop') IS NULL ALTER TABLE ${PHIEU_TABLE} ADD nguoi_nop NVARCHAR(255) NULL;
      IF COL_LENGTH('${PHIEU_TABLE}', 'nguoi_nop_gv_id') IS NULL ALTER TABLE ${PHIEU_TABLE} ADD nguoi_nop_gv_id INT NULL;
    `);
  })().catch((err) => {
    _initPromise = null;
    throw err;
  });
  return _initPromise;
}

// ─── Thu theo khoản (Học phí, Phí SK, Phí SH, Phí GPLX, Phí khác) ───
const docChiTietPhieu = (p) => {
  if (!p?.chi_tiet) return null;
  try {
    return typeof p.chi_tiet === "string" ? JSON.parse(p.chi_tiet) : p.chi_tiet;
  } catch {
    return null;
  }
};
const tenCacKhoan = (ds) => ds.map((k) => TEN_KHOAN[k]).join(", ");
/** Phải thu theo khoản khớp với tổng phải thu đã chốt (chênh lệch dồn vào học phí) */
function khopTong(khoanTien, tong) {
  if (!khoanTien || tong === null || tong === undefined) return khoanTien;
  const kt = { ...khoanTien };
  let lech = Number(tong) - KHOAN_THU.reduce((s, k) => s + (kt[k] || 0), 0);
  if (lech > 0) kt.hoc_phi = (kt.hoc_phi || 0) + lech;
  for (const k of KHOAN_THU) {
    if (lech >= 0) break;
    const d = Math.min(kt[k] || 0, -lech);
    kt[k] -= d;
    lech += d;
  }
  return kt;
}
/** Đã thu / còn nợ theo khoản. Phiếu cũ không ghi khoản -> chia lần lượt theo thứ tự khoản */
function congNoKhoan(khoanTien, phieus = []) {
  if (!khoanTien) return null;
  const da = Object.fromEntries(KHOAN_THU.map((k) => [k, 0]));
  const ds = [...phieus].sort((a, b) => a.id - b.id);
  for (const p of ds) {
    const ct = docChiTietPhieu(p);
    if (ct) {
      for (const k of KHOAN_THU) da[k] += Number(ct[k]) || 0;
      continue;
    }
    let con = Number(p.so_tien) || 0;
    for (const k of KHOAN_THU) {
      const d = Math.min(Math.max(0, (khoanTien[k] || 0) - da[k]), con);
      da[k] += d;
      con -= d;
    }
    if (con > 0) da.hoc_phi += con;
  }
  const no = Object.fromEntries(KHOAN_THU.map((k) => [k, Math.max(0, (khoanTien[k] || 0) - da[k])]));
  return { da_thu_khoan: da, con_no_khoan: no };
}
/** Chia số tiền thu vào các khoản còn nợ (theo thứ tự khoản ưu tiên) */
function chiaKhoan(no, soTien, uuTien = KHOAN_THU) {
  const ct = {};
  let con = soTien;
  for (const k of [...uuTien, ...KHOAN_THU.filter((x) => !uuTien.includes(x))]) {
    const d = Math.min(no?.[k] || 0, con);
    if (d > 0) ct[k] = d;
    con -= d;
  }
  if (con > 0) ct.hoc_phi = (ct.hoc_phi || 0) + con;
  return ct;
}
const docKhoan = (v) => {
  const ds = (Array.isArray(v) ? v : []).filter((k) => KHOAN_THU.includes(k));
  return KHOAN_THU.filter((k) => ds.includes(k));
};

// Số đã thu của từng hồ sơ
const DA_THU_APPLY = `OUTER APPLY (SELECT ISNULL(SUM(p.so_tien), 0) AS da_thu, MAX(p.created_at) AS lan_thu_cuoi,
    ISNULL(SUM(CASE WHEN p.chi_tiet IS NULL OR p.chi_tiet LIKE '%hoc_phi%' THEN p.so_tien ELSE 0 END), 0) AS da_thu_hp
  FROM ${PHIEU_TABLE} p WITH (NOLOCK) WHERE p.ho_so_id = h.id) t`;
// Phạm vi kế toán ("Danh sách"): học viên tiếp sinh đã duyệt / đã in / cần bổ sung (+ mọi hồ sơ đã trình KT)
// + học viên bỏ học (đã từng được duyệt) — vẫn hiện, tô đỏ
// + HV nhập DS hàng loạt ở màn Vào khóa (vào học trước, thu học phí sau)
const PHAM_VI_SQL = `(h.nop_kt_at IS NOT NULL OR h.nhap_vao_khoa = 1 OR h.trang_thai IN ('da_duyet', 'da_in', 'can_bo_sung') OR (h.trang_thai = 'bo_hoc' AND h.duyet_at IS NOT NULL))`;
// Đã thu: tiếp sinh trình lên + kế toán duyệt thu, hoặc kế toán tự thu (đã có phiếu thu)
// Ô tô: duyệt đợt Tiếp sinh chỉ thu TSHS / TSSK -> "đã thu" khi kế toán đã thu học phí (phiếu có học phí / phiếu cũ không tách khoản)
const DA_THU_SQL = `(CASE WHEN ${locLoaiTs("oto", "h.hang")} THEN CASE WHEN t.da_thu_hp > 0 THEN 1 ELSE 0 END
  WHEN t.da_thu > 0 OR h.kt_duyet_at IS NOT NULL THEN 1 ELSE 0 END = 1)`;
const TRANG_THAI_SQL = {
  danh_sach: "1 = 1",
  da_thu: DA_THU_SQL,
  // còn nợ: chưa thu đồng nào, hoặc đã duyệt / thu nhưng còn khoản chưa thu (bỏ học KT đã duyệt -> không còn nợ)
  cong_no: `(h.kt_bo_hoc_at IS NULL AND (NOT ${DA_THU_SQL} OR (h.trang_thai <> 'bo_hoc' AND h.nop_kt_so_tien IS NOT NULL AND t.da_thu < h.nop_kt_so_tien)))`,
};
// Bên gửi lên kế toán (alias h): theo đợt đã gửi; chưa gửi mà nhập DS hàng loạt ở Vào khóa -> Đào tạo
const NGUON_GUI_SQL = `(CASE WHEN h.nop_kt_dot IS NOT NULL THEN ISNULL((SELECT d.nguon FROM ${NOP_KT_TABLE} d WITH (NOLOCK) WHERE d.id = h.nop_kt_dot), 'tiep_sinh')
  WHEN h.nhap_vao_khoa = 1 THEN 'dao_tao' ELSE 'tiep_sinh' END)`;
/** Điều kiện lọc theo bên gửi (query.nguon = tiep_sinh | dao_tao); không lọc -> "1 = 1" */
// + query.loai = moto | oto: màn Kế toán Mô-tô / Ô-tô chỉ xem hồ sơ của loại xe đó
const locNguon = (query = {}) => {
  const dk = [];
  if (["tiep_sinh", "dao_tao"].includes(query.nguon)) dk.push(`${NGUON_GUI_SQL} = '${query.nguon}'`);
  const loai = locLoaiTs(query.loai, "h.hang");
  if (loai) dk.push(loai);
  return dk.length ? `(${dk.join(" AND ")})` : "1 = 1";
};

// Trạng thái từng hồ sơ: đã thu / thu thiếu (đã thu nhưng chưa đủ) / chờ thu (đã trình KT) / chưa trình KT
const trangThaiThu = (r) =>
  r.trang_thai === "bo_hoc" ? (r.kt_bo_hoc_at ? "bo_hoc_da_duyet" : "bo_hoc")
  : r.da_thu > 0 || r.kt_duyet_at
    ? r.phai_thu !== null && r.da_thu < (r.phai_thu || 0) ? "thu_thieu" : "da_thu"
    : r.nop_kt_at ? "cho_thu" : "chua_trinh";

const ROW_COLUMNS = `h.id, h.ma_ho_so, h.ho_ten, h.cccd, h.hang, h.loai_hinh, h.dien_thoai, h.dia_chi, h.gioi_tinh,
  CONVERT(varchar(10), h.ngay_sinh, 23) AS ngay_sinh, h.kham_suc_khoe, h.dau_moi, h.dau_moi_gv_id, h.ctv, h.loai_dau_moi, h.ghi_chu AS ghi_chu_hs, CONVERT(varchar(19), h.kham_nhan_phieu_at, 120) AS kham_nhan_phieu_at, h.gplx_hang, h.gplx_so, CONVERT(varchar(10), h.gplx_ngay_cap, 23) AS gplx_ngay_cap, CONVERT(varchar(10), h.ngay_kham, 23) AS ngay_kham,
  h.nop_kt_so_tien AS phai_thu, t.da_thu, h.trang_thai, CONVERT(varchar(19), h.kt_duyet_at, 120) AS kt_duyet_at,
  CONVERT(varchar(19), h.thoi_gian_khai, 120) AS thoi_gian_khai,
  CONVERT(varchar(19), h.duyet_at, 120) AS duyet_at,
  CONVERT(varchar(19), h.nop_kt_at, 120) AS nop_kt_at,
  CONVERT(varchar(19), t.lan_thu_cuoi, 120) AS lan_thu_cuoi,
  h.chiet_khau, h.chiet_khau_phong, h.chiet_khau_nguoi, CONVERT(varchar(19), h.chiet_khau_at, 120) AS chiet_khau_at,
  h.nguoi_duyet, h.ly_do_bo_hoc, CONVERT(varchar(19), h.kt_bo_hoc_at, 120) AS kt_bo_hoc_at, h.kt_bo_hoc_nguoi, h.kt_bo_hoc_ghi_chu,
  h.bo_hoc_so_tien_cu,
  -- Bên gửi lên kế toán: theo đợt đã gửi; chưa gửi mà nhập DS hàng loạt ở Vào khóa -> Đào tạo
  ${NGUON_GUI_SQL} AS nguon_gui,
  (SELECT COUNT(*) FROM ${TABLE} x WITH (NOLOCK) WHERE x.cccd = h.cccd AND x.id <> h.id AND h.cccd <> '') AS so_trung_cccd,
  (SELECT TOP 1 x.ma_ho_so FROM ${TABLE} x WITH (NOLOCK) WHERE x.cccd = h.cccd AND x.id <> h.id AND h.cccd <> '' ORDER BY x.id DESC) AS trung_cccd_ma`;

const withTrangThai = (r) => ({ ...r, trang_thai_thu: trangThaiThu(r), con_lai: r.phai_thu === null ? null : Math.max(0, r.phai_thu - r.da_thu) });

/**
 * Ô tô (bảng giá theo mã): màn ngoài kế toán chỉ tính HỌC PHÍ (giá của kế toán) — TSHS / TSSK là tiền tiếp sinh thu,
 * hiện ở đợt gửi lên. Ghi đè phai_thu / da_thu / con_lai / trang_thai_thu của dòng ô tô theo khoản học phí.
 */
async function chiHocPhiOto(pool, rows) {
  const oto = rows.filter((x) => x && ["B", "B1", "B2", "C", "C1"].includes(String(x.hang || "").toUpperCase()));
  if (!oto.length) return rows;
  const ids = oto.map((x) => Number(x.id));
  const [ns, ph, cfg] = await Promise.all([
    pool.request().query(`SELECT ${NOP_KT_COLUMNS} FROM ${TABLE} WITH (NOLOCK) WHERE id IN (${ids.join(",")})`),
    pool.request().query(`SELECT id, ho_so_id, so_tien, chi_tiet FROM ${PHIEU_TABLE} WITH (NOLOCK) WHERE ho_so_id IN (${ids.join(",")})`),
    getCauHinh(),
  ]);
  const byId = new Map(ns.recordset.map((h) => [h.id, h]));
  for (const x of oto) {
    const hs = byId.get(x.id);
    if (!hs) continue;
    const base = rowNopKt(hs, cfg);
    if (!base.la_oto_ma || x.phai_thu === null || x.phai_thu === undefined) continue;
    const kt = khopTong(base.khoan_tien, x.phai_thu);
    const cn = congNoKhoan(kt, ph.recordset.filter((p) => p.ho_so_id === x.id));
    if (!kt || !cn) continue;
    x.ts_phai_thu = KHOAN_TS_OTO.reduce((t, k) => t + (kt[k] || 0), 0);
    x.ts_da_thu = KHOAN_TS_OTO.reduce((t, k) => t + (cn.da_thu_khoan[k] || 0), 0);
    x.phai_thu = kt.hoc_phi || 0;
    x.da_thu = cn.da_thu_khoan.hoc_phi || 0;
    x.con_lai = cn.con_no_khoan.hoc_phi || 0;
    x.ma_tinh_tien = base.ma_tinh_tien;
    if (x.trang_thai !== "bo_hoc") {
      x.trang_thai_thu = x.da_thu > 0 ? (x.con_lai > 0 ? "thu_thieu" : "da_thu") : x.nop_kt_at ? "cho_thu" : "chua_trinh";
    }
  }
  return rows;
}

/** Hồ sơ chưa trình KT: chưa chốt số phải thu -> tính tạm theo dữ liệu tiếp sinh hiện tại */
async function boSungPhaiThu(pool, rows) {
  const ids = rows.filter((x) => !x.nop_kt_at).map((x) => Number(x.id));
  if (!ids.length) return rows;
  const req = pool.request();
  ids.forEach((v, i) => req.input(`i${i}`, mssql.Int, v));
  const [r, cfg] = await Promise.all([
    req.query(`SELECT ${NOP_KT_COLUMNS} FROM ${TABLE} WITH (NOLOCK) WHERE id IN (${ids.map((_, i) => `@i${i}`).join(",")})`),
    getCauHinh(),
  ]);
  const tien = new Map(r.recordset.map((hs) => [hs.id, rowNopKt(hs, cfg).so_tien]));
  return rows.map((x) => (x.nop_kt_at ? x : { ...x, phai_thu: tien.get(x.id) ?? null }));
}

/**
 * Hồ sơ đã gửi kế toán, lớp chưa khai giảng: tiếp sinh vẫn sửa được (đổi loại hình, GPLX, chuyển tiền... — kể cả sau khi kế toán đã thu)
 * -> cập nhật lại số phải thu theo dữ liệu hiện tại trước khi kế toán xem.
 */
async function dongBoPhaiThu() {
  const pool = await connectSQL();
  const [r, cfg] = await Promise.all([
    pool.request().query(`SELECT ${NOP_KT_COLUMNS}, nop_kt_so_tien FROM ${TABLE} WITH (NOLOCK) WHERE nop_kt_at IS NOT NULL AND khai_giang_at IS NULL`),
    getCauHinh(),
  ]);
  for (const hs of r.recordset) {
    const moi = rowNopKt(hs, cfg).so_tien;
    if (moi === hs.nop_kt_so_tien) continue;
    await pool.request().input("id", mssql.Int, hs.id).input("st", mssql.Int, moi)
      .query(`UPDATE ${TABLE} SET nop_kt_so_tien = @st WHERE id = @id AND khai_giang_at IS NULL`);
  }
}

async function danhSach(query = {}) {
  await ensureTables();
  await dongBoPhaiThu();
  const pool = await connectSQL();
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(query.limit, 10) || 10));
  const base = [PHAM_VI_SQL];
  const req = pool.request();
  if (query.search && String(query.search).trim()) {
    req.input("q", mssql.NVarChar(255), `%${String(query.search).trim()}%`);
    base.push("(h.ho_ten LIKE @q OR h.cccd LIKE @q OR h.ma_ho_so LIKE @q OR h.ma_ho_so_cu LIKE @q OR h.dien_thoai LIKE @q)");
  }
  if (query.dau_moi && String(query.dau_moi).trim()) {
    req.input("dm", mssql.NVarChar(255), String(query.dau_moi).trim());
    base.push("h.dau_moi = @dm");
  }
  // Bên gửi: tiep_sinh | dao_tao (nhập DS hàng loạt ở Vào khóa)
  if (locNguon(query) !== "1 = 1") base.push(locNguon(query));
  if (query.hang && String(query.hang).trim()) {
    req.input("hang", mssql.VarChar(10), String(query.hang).trim().toUpperCase());
    base.push("UPPER(h.hang) = @hang");
  }
  // Lọc theo kỳ: Đã thu = có phiếu thu trong kỳ; Chưa thu = hồ sơ gửi/duyệt trong kỳ; DS học viên = gộp cả hai
  let daThuKy = TRANG_THAI_SQL.da_thu;
  let congNoKy = TRANG_THAI_SQL.cong_no;
  let kyApply = "";
  if (query.tu || query.den) {
    const ky = docKy(query);
    req.input("ktu", mssql.VarChar(10), ky.tu).input("kden", mssql.VarChar(10), ky.den);
    kyApply = `OUTER APPLY (SELECT COUNT(*) AS so_phieu_ky FROM ${PHIEU_TABLE} pk WITH (NOLOCK) WHERE pk.ho_so_id = h.id
      AND pk.created_at >= CONVERT(date, @ktu, 23) AND pk.created_at < DATEADD(day, 1, CONVERT(date, @kden, 23))) k`;
    const ngayHs = `(COALESCE(h.nop_kt_at, h.duyet_at, h.created_at) >= CONVERT(date, @ktu, 23)
      AND COALESCE(h.nop_kt_at, h.duyet_at, h.created_at) < DATEADD(day, 1, CONVERT(date, @kden, 23)))`;
    daThuKy = "k.so_phieu_ky > 0";
    congNoKy = `(${TRANG_THAI_SQL.cong_no} AND ${ngayHs})`;
    base.push(`(${ngayHs} OR k.so_phieu_ky > 0)`);
  }
  const where = [...base];
  // Tách số liệu Tiếp sinh / Kế toán:
  //  ts_da_nhap = HV do Tiếp sinh nhập · ts_cho_thu = Tiếp sinh đã gửi KT, chưa thu xong
  //  kt_chua_thu = chưa thu, không phải Tiếp sinh gửi chờ thu (kế toán thu trực tiếp / Đào tạo gửi)
  // (SUM không chứa được truy vấn con -> lấy bên gửi của đợt qua OUTER APPLY "dg")
  const nguonApply = `OUTER APPLY (SELECT TOP 1 d.nguon AS dot_nguon FROM ${NOP_KT_TABLE} d WITH (NOLOCK) WHERE d.id = h.nop_kt_dot) dg`;
  const tsDaNhap = `(CASE WHEN h.nop_kt_dot IS NOT NULL THEN ISNULL(dg.dot_nguon, 'tiep_sinh') WHEN h.nhap_vao_khoa = 1 THEN 'dao_tao' ELSE 'tiep_sinh' END) = 'tiep_sinh'`;
  const tsChoThu = `(${congNoKy} AND h.nop_kt_at IS NOT NULL AND ${tsDaNhap})`;
  const ktChuaThu = `(${congNoKy} AND NOT (h.nop_kt_at IS NOT NULL AND ${tsDaNhap}))`;
  if (query.tab === "da_thu") where.push(daThuKy);
  else if (query.tab === "cong_no") where.push(congNoKy);
  else if (query.tab === "ts_da_nhap") where.push(tsDaNhap);
  else if (query.tab === "ts_cho_thu") where.push(tsChoThu);
  else if (query.tab === "kt_chua_thu") where.push(ktChuaThu);
  req.input("offset", mssql.Int, (page - 1) * limit).input("limit", mssql.Int, limit);
  const r = await req.query(`
    SELECT
      COUNT(*) AS danh_sach,
      SUM(CASE WHEN ${congNoKy} THEN 1 ELSE 0 END) AS cong_no,
      SUM(CASE WHEN ${daThuKy} THEN 1 ELSE 0 END) AS da_thu,
      SUM(CASE WHEN ${tsDaNhap} THEN 1 ELSE 0 END) AS ts_da_nhap,
      SUM(CASE WHEN ${tsChoThu} THEN 1 ELSE 0 END) AS ts_cho_thu,
      SUM(CASE WHEN ${ktChuaThu} THEN 1 ELSE 0 END) AS kt_chua_thu
    FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} ${kyApply} ${nguonApply} WHERE ${base.join(" AND ")};

    SELECT COUNT(*) AS total FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} ${kyApply} ${nguonApply} WHERE ${where.join(" AND ")};

    SELECT ${ROW_COLUMNS} FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} ${kyApply} ${nguonApply}
    WHERE ${where.join(" AND ")}
    ORDER BY COALESCE(h.nop_kt_at, h.created_at) DESC, h.id DESC
    OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;
  `);
  const dem = r.recordsets[0][0] || {};
  const total = r.recordsets[1][0]?.total || 0;
  return {
    data: await chiHocPhiOto(pool, (await boSungPhaiThu(pool, r.recordsets[2])).map(withTrangThai)),
    dem: {
      danh_sach: dem.danh_sach || 0, cong_no: dem.cong_no || 0, da_thu: dem.da_thu || 0,
      ts_da_nhap: dem.ts_da_nhap || 0, ts_cho_thu: dem.ts_cho_thu || 0, kt_chua_thu: dem.kt_chua_thu || 0,
    },
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

/** Khoảng thời gian lọc: { tu, den } dạng YYYY-MM-DD (gồm cả ngày đến); thiếu -> hôm nay */
function docKy(query = {}) {
  const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
  const homNay = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const tu = ok(query.tu) ? query.tu : homNay;
  const den = ok(query.den) ? query.den : tu;
  return tu <= den ? { tu, den } : { tu: den, den: tu };
}

async function thongKe(query = {}) {
  await ensureTables();
  await dongBoPhaiThu();
  const pool = await connectSQL();
  const ky = docKy(query);
  // Lọc theo bên gửi (Tiếp sinh / Đào tạo): hồ sơ theo điều kiện, phiếu thu theo hồ sơ của phiếu
  const loc = locNguon(query);
  const locPhieu = loc === "1 = 1" ? "1 = 1" : `EXISTS (SELECT 1 FROM ${TABLE} h WITH (NOLOCK) WHERE h.id = ${PHIEU_TABLE}.ho_so_id AND ${loc})`;
  // Ô tô: TSHS / TSSK là tiền Tiếp sinh thu (duyệt ở đợt) -> không tính vào tiền / số HV kế toán thu
  const laOto = `EXISTS (SELECT 1 FROM ${TABLE} h WITH (NOLOCK) WHERE h.id = ${PHIEU_TABLE}.ho_so_id AND ${locLoaiTs("oto", "h.hang")})`;
  const chiTsOto = `(${PHIEU_TABLE}.chi_tiet IS NOT NULL AND ${PHIEU_TABLE}.chi_tiet NOT LIKE '%hoc_phi%' AND ${laOto})`;
  const hvId = "CASE WHEN chi_ts_oto = 1 THEN NULL ELSE ho_so_id END";
  // bảng phiếu + cờ chi_ts_oto (giữ tên bảng để ${locPhieu} dùng được)
  const phieuCo = `(SELECT ${PHIEU_TABLE}.*, CASE WHEN ${chiTsOto} THEN 1 ELSE 0 END AS chi_ts_oto FROM ${PHIEU_TABLE} WITH (NOLOCK)) AS ${PHIEU_TABLE}`;
  const r = await pool.request().input("tu", mssql.VarChar(10), ky.tu).input("den", mssql.VarChar(10), ky.den).query(`
    DECLARE @d DATE = CAST(GETDATE() AS DATE);
    -- kỳ đang xem [@k0, @k1) và kỳ trước cùng độ dài [@t0, @k0)
    DECLARE @k0 DATE = CONVERT(date, @tu, 23);
    DECLARE @k1 DATE = DATEADD(day, 1, CONVERT(date, @den, 23));
    DECLARE @t0 DATE = DATEADD(day, -DATEDIFF(day, @k0, @k1), @k0);
    DECLARE @d1 DATE = DATEADD(day, 1, @d);
    DECLARE @y DATE = DATEADD(day, -1, @d);
    DECLARE @m0 DATE = DATEFROMPARTS(YEAR(@d), MONTH(@d), 1);
    DECLARE @pm0 DATE = DATEADD(month, -1, @m0);
    DECLARE @pmCut DATETIME = DATEADD(month, -1, GETDATE());

    -- 0: thẻ hồ sơ (phạm vi: mọi hồ sơ tiếp sinh đã nhập)
    SELECT
      SUM(CASE WHEN h.nop_kt_at IS NOT NULL THEN 1 ELSE 0 END) AS da_duyet,
      SUM(CASE WHEN h.nop_kt_at >= @d THEN 1 ELSE 0 END) AS da_duyet_hom_nay,
      -- theo kỳ đang lọc (thẻ KPI) và kỳ trước cùng độ dài
      SUM(CASE WHEN h.nop_kt_at >= @k0 AND h.nop_kt_at < @k1 THEN 1 ELSE 0 END) AS da_duyet_ky,
      SUM(CASE WHEN h.nop_kt_at >= @t0 AND h.nop_kt_at < @k0 THEN 1 ELSE 0 END) AS da_duyet_ky_truoc,
      SUM(CASE WHEN ${TRANG_THAI_SQL.cong_no} AND COALESCE(h.nop_kt_at, h.duyet_at, h.created_at) >= @k0 AND COALESCE(h.nop_kt_at, h.duyet_at, h.created_at) < @k1 THEN 1 ELSE 0 END) AS cho_thu_ky,
      SUM(CASE WHEN ${TRANG_THAI_SQL.cong_no} AND COALESCE(h.nop_kt_at, h.duyet_at, h.created_at) >= @t0 AND COALESCE(h.nop_kt_at, h.duyet_at, h.created_at) < @k0 THEN 1 ELSE 0 END) AS cho_thu_ky_truoc,
      -- chờ thu phí = công nợ (chưa thu đồng nào)
      SUM(CASE WHEN ${TRANG_THAI_SQL.cong_no} THEN 1 ELSE 0 END) AS cho_thu,
      SUM(CASE WHEN ${TRANG_THAI_SQL.cong_no} AND COALESCE(h.nop_kt_at, h.duyet_at, h.created_at) >= @d THEN 1 ELSE 0 END) AS cho_thu_hom_nay,
      SUM(CASE WHEN ${TRANG_THAI_SQL.cong_no} THEN 1 ELSE 0 END) AS cong_no,
      SUM(CASE WHEN ${TRANG_THAI_SQL.cong_no} AND COALESCE(h.duyet_at, h.created_at) >= @d THEN 1 ELSE 0 END) AS cong_no_hom_nay,
      -- tổng quan thu phí (footer): hồ sơ đã trình KT (đã chốt số phải thu)
      ISNULL(SUM(CASE WHEN h.nop_kt_at IS NOT NULL THEN CAST(h.nop_kt_so_tien AS BIGINT) END), 0) AS tq_phai_thu,
      SUM(CASE WHEN ${TRANG_THAI_SQL.da_thu} THEN 1 ELSE 0 END) AS tq_hv_da_thu,
      ISNULL(SUM(CAST(t.da_thu AS BIGINT)), 0) AS tq_da_thu,
      SUM(CASE WHEN h.nop_kt_at IS NOT NULL AND NOT (${DA_THU_SQL}) THEN 1 ELSE 0 END) AS tq_hv_con_lai,
      ISNULL(SUM(CASE WHEN h.nop_kt_at IS NOT NULL AND ISNULL(h.nop_kt_so_tien, 0) > t.da_thu THEN CAST(h.nop_kt_so_tien - t.da_thu AS BIGINT) ELSE 0 END), 0) AS tq_con_lai
    FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE ${PHAM_VI_SQL} AND ${loc};

    -- 1: tiền thu
    SELECT
      COUNT(DISTINCT CASE WHEN created_at >= @k0 AND created_at < @k1 THEN ${hvId} END) AS hv_thu_ky,
      COUNT(DISTINCT CASE WHEN created_at >= @t0 AND created_at < @k0 THEN ${hvId} END) AS hv_thu_ky_truoc,
      ISNULL(SUM(CASE WHEN created_at >= @k0 AND created_at < @k1 THEN CAST(so_tien AS BIGINT) END), 0) AS tien_ky,
      ISNULL(SUM(CASE WHEN created_at >= @t0 AND created_at < @k0 THEN CAST(so_tien AS BIGINT) END), 0) AS tien_ky_truoc,
      COUNT(DISTINCT CASE WHEN created_at >= @d THEN ${hvId} END) AS hv_thu_hom_nay,
      COUNT(DISTINCT CASE WHEN created_at >= @y AND created_at < @d THEN ${hvId} END) AS hv_thu_hom_qua,
      ISNULL(SUM(CASE WHEN created_at >= @d THEN CAST(so_tien AS BIGINT) END), 0) AS tien_hom_nay,
      ISNULL(SUM(CASE WHEN created_at >= @y AND created_at < @d THEN CAST(so_tien AS BIGINT) END), 0) AS tien_hom_qua,
      ISNULL(SUM(CASE WHEN created_at >= @m0 THEN CAST(so_tien AS BIGINT) END), 0) AS tien_thang,
      ISNULL(SUM(CASE WHEN created_at >= @pm0 AND created_at < @pmCut THEN CAST(so_tien AS BIGINT) END), 0) AS tien_thang_truoc_cung_ky
    FROM ${phieuCo} WHERE created_at >= CASE WHEN @t0 < @pm0 THEN @t0 ELSE @pm0 END AND ${locPhieu};

    -- 2: tiền thu theo ngày trong tháng (biểu đồ)
    SELECT CONVERT(varchar(10), CAST(created_at AS DATE), 23) AS ngay, SUM(CAST(so_tien AS BIGINT)) AS tien
    FROM ${PHIEU_TABLE} WITH (NOLOCK) WHERE created_at >= @m0 AND ${locPhieu}
    GROUP BY CAST(created_at AS DATE) ORDER BY ngay;

    -- 3: khoá học (loại hình) nhiều hồ sơ nhất
    SELECT TOP 1 ISNULL(h.loai_hinh, h.hang) AS ten, COUNT(*) AS so_luong,
      (SELECT COUNT(*) FROM ${TABLE} h WITH (NOLOCK) WHERE h.nop_kt_at IS NOT NULL AND ${loc}) AS tong
    FROM ${TABLE} h WITH (NOLOCK) WHERE h.nop_kt_at IS NOT NULL AND ${loc}
    GROUP BY ISNULL(h.loai_hinh, h.hang) ORDER BY COUNT(*) DESC;

    -- 4: hồ sơ chờ thu trong kỳ (để tính số tiền chờ thu)
    SELECT h.id, h.nop_kt_so_tien AS phai_thu, t.da_thu, CONVERT(varchar(19), h.nop_kt_at, 120) AS nop_kt_at
    FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY}
    WHERE ${PHAM_VI_SQL} AND ${TRANG_THAI_SQL.cong_no} AND ${loc}
      AND COALESCE(h.nop_kt_at, h.duyet_at, h.created_at) >= @k0 AND COALESCE(h.nop_kt_at, h.duyet_at, h.created_at) < @k1;

    -- 5: phiếu ô tô có TSHS / TSSK (trừ khỏi tiền kế toán thu)
    SELECT so_tien, chi_tiet, CONVERT(varchar(10), CAST(created_at AS DATE), 23) AS ngay,
      CASE WHEN created_at >= @k0 AND created_at < @k1 THEN 1 ELSE 0 END AS ky,
      CASE WHEN created_at >= @t0 AND created_at < @k0 THEN 1 ELSE 0 END AS ky_truoc,
      CASE WHEN created_at >= @d THEN 1 ELSE 0 END AS hom_nay,
      CASE WHEN created_at >= @y AND created_at < @d THEN 1 ELSE 0 END AS hom_qua,
      CASE WHEN created_at >= @m0 THEN 1 ELSE 0 END AS thang,
      CASE WHEN created_at >= @pm0 AND created_at < @pmCut THEN 1 ELSE 0 END AS thang_truoc
    FROM ${PHIEU_TABLE} WITH (NOLOCK)
    WHERE created_at >= CASE WHEN @t0 < @pm0 THEN @t0 ELSE @pm0 END AND ${locPhieu}
      AND (chi_tiet LIKE '%phi_sk%' OR chi_tiet LIKE '%phi_khac%') AND ${laOto};
  `);
  // Hồ sơ chưa trình KT chưa chốt số phải thu -> tính theo dữ liệu hiện tại (theo lô, tránh giới hạn tham số SQL)
  const choThu = r.recordsets[4];
  let tienChoThu = 0;
  for (let i = 0; i < choThu.length; i += 1000) {
    const lo = await chiHocPhiOto(pool, await boSungPhaiThu(pool, choThu.slice(i, i + 1000)));
    tienChoThu += lo.reduce((s, x) => s + Math.max(0, Number(x.phai_thu || 0) - Number(x.da_thu || 0)), 0);
  }
  const pct = (a, b) => (b ? Math.round(((a - b) / b) * 100) : null);
  const tien = { ...(r.recordsets[1][0] || {}) };
  const truTs = { tien_ky: "ky", tien_ky_truoc: "ky_truoc", tien_hom_nay: "hom_nay", tien_hom_qua: "hom_qua", tien_thang: "thang", tien_thang_truoc_cung_ky: "thang_truoc" };
  const truNgay = {};
  for (const p of r.recordsets[5] || []) {
    const ct = docChiTietPhieu(p);
    const ts = KHOAN_TS_OTO.reduce((t, k) => t + (Number(ct?.[k]) || 0), 0);
    if (!ts) continue;
    for (const [f, c] of Object.entries(truTs)) if (p[c]) tien[f] = Number(tien[f] || 0) - ts;
    if (p.thang) truNgay[p.ngay] = (truNgay[p.ngay] || 0) + ts;
  }
  const top = r.recordsets[3][0] || null;
  const the = r.recordsets[0][0] || {};
  return {
    ...the,
    tq_phai_thu: Number(the.tq_phai_thu || 0),
    tq_da_thu: Number(the.tq_da_thu || 0),
    tq_con_lai: Number(the.tq_con_lai || 0),
    ...tien,
    tien_hom_nay: Number(tien.tien_hom_nay || 0),
    tien_thang: Number(tien.tien_thang || 0),
    // theo kỳ đang lọc (so với kỳ trước cùng độ dài)
    ky,
    tien_ky: Number(tien.tien_ky || 0),
    pct_hv_thu: pct(tien.hv_thu_ky, tien.hv_thu_ky_truoc),
    da_duyet_ky: the.da_duyet_ky || 0,
    cho_thu_ky: the.cho_thu_ky || 0,
    tien_cho_thu_ky: tienChoThu,
    pct_da_duyet: pct(the.da_duyet_ky || 0, the.da_duyet_ky_truoc || 0),
    pct_cho_thu: pct(the.cho_thu_ky || 0, the.cho_thu_ky_truoc || 0),
    pct_tien: pct(Number(tien.tien_ky), Number(tien.tien_ky_truoc)),
    pct_thang: pct(Number(tien.tien_thang), Number(tien.tien_thang_truoc_cung_ky)),
    bieu_do: r.recordsets[2].map((x) => ({ ngay: x.ngay, tien: Number(x.tien) - (truNgay[x.ngay] || 0) })),
    top_khoa: top ? { ten: top.ten, so_luong: top.so_luong, ty_le: top.tong ? Math.round((top.so_luong / top.tong) * 100) : 0 } : null,
    cap_nhat: new Date().toISOString(),
  };
}

/** Số phiếu kế tiếp trong tháng: PT + yyyyMM + 3 số */
async function soPhieuTiep(reqOrPool) {
  const now = new Date();
  const prefix = `PT${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
  const r = await reqOrPool
    .input("pf", mssql.VarChar(20), `${prefix}%`)
    .query(`SELECT TOP 1 so_phieu FROM ${PHIEU_TABLE} WITH (UPDLOCK, HOLDLOCK) WHERE so_phieu LIKE @pf ORDER BY so_phieu DESC`);
  const last = r.recordset[0]?.so_phieu;
  const n = last ? parseInt(last.slice(prefix.length), 10) + 1 : 1;
  return `${prefix}${String(n).padStart(3, "0")}`;
}

async function xemSoPhieu() {
  await ensureTables();
  const pool = await connectSQL();
  return { so_phieu: await soPhieuTiep(pool.request()) };
}

async function layHoSoKt(id, req) {
  const r = await req
    .input("hid", mssql.Int, Number(id))
    .query(`SELECT ${ROW_COLUMNS} FROM ${TABLE} h ${DA_THU_APPLY} WHERE h.id = @hid`);
  const hs = r.recordset[0];
  if (!hs) throw httpError(404, "Không tìm thấy hồ sơ");
  return withTrangThai(hs);
}

/** Công nợ theo khoản cho khung chi tiết — ô tô: màn kế toán chỉ tính học phí (TSHS / TSSK thuộc đợt Tiếp sinh) */
function congNoKhoanHien(dong, khoanTien, phieu) {
  const cn = congNoKhoan(khoanTien, phieu);
  if (!cn || dong.ts_phai_thu === undefined) return cn;
  const chiHp = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, k === "hoc_phi" ? v : 0]));
  return { ...cn, da_thu_khoan: chiHp(cn.da_thu_khoan), con_no_khoan: chiHp(cn.con_no_khoan) };
}

async function chiTiet(id) {
  await ensureTables();
  const pool = await connectSQL();
  const hs = await layHoSoKt(id, pool.request());
  const [anh, phieu, chuyen] = await Promise.all([
    pool.request().input("id", mssql.Int, Number(id))
      .query(`SELECT anh_chan_dung, trang_thai, CONVERT(varchar(19), bo_hoc_at, 120) AS bo_hoc_at, lop_id, CONVERT(varchar(19), khai_giang_at, 120) AS khai_giang_at,
        khoa_hoc, gplx_so, CONVERT(varchar(10), gplx_ngay_cap, 23) AS gplx_ngay_cap, CONVERT(varchar(10), ngay_kham, 23) AS ngay_kham FROM ${TABLE} WHERE id = @id`),
    danhSachPhieu(id, pool),
    // Chuyển học phí / phí khám giữa các học viên (nghiệp vụ bên tiếp sinh)
    pool.request().input("id", mssql.Int, Number(id)).query(`
      SELECT l.id, l.hanh_dong, l.noi_dung, l.so_tien, l.nguoi, CONVERT(varchar(19), l.created_at, 120) AS created_at,
        d.ma_ho_so AS doi_tac_ma, d.ho_ten AS doi_tac_ten
      FROM ${LOG_TABLE} l WITH (NOLOCK) LEFT JOIN ${TABLE} d WITH (NOLOCK) ON d.id = l.doi_tac_id
      WHERE l.ho_so_id = @id
        AND l.hanh_dong IN ('chuyen_hoc_phi_di', 'chuyen_hoc_phi_den', 'chuyen_phi_kham_di', 'chuyen_phi_kham_den', 'hoan_phi_kham')
      ORDER BY l.id DESC`),
  ]);
  const a = anh.recordset[0] || {};
  const [hsDu] = await boSungPhaiThu(pool, [hs]);
  const [ns, cfg] = await Promise.all([
    pool.request().input("id", mssql.Int, Number(id)).query(`SELECT ${NOP_KT_COLUMNS} FROM ${TABLE} WITH (NOLOCK) WHERE id = @id`),
    getCauHinh(),
  ]);
  const khoanTien = ns.recordset[0] ? khopTong(rowNopKt(ns.recordset[0], cfg).khoan_tien, hsDu.phai_thu) : null;
  const [dong] = await chiHocPhiOto(pool, [withTrangThai(hsDu)]);
  return {
    ...dong,
    khoan_tien: khoanTien,
    ...congNoKhoanHien(dong, khoanTien, phieu),
    anh_chan_dung: await docAnh(a.anh_chan_dung),
    trang_thai: a.trang_thai,
    bo_hoc_at: a.bo_hoc_at,
    lop_id: a.lop_id ?? null,
    khai_giang_at: a.khai_giang_at || null,
    khoa_hoc: a.khoa_hoc,
    gplx_so: a.gplx_so,
    gplx_ngay_cap: a.gplx_ngay_cap,
    ngay_kham: a.ngay_kham,
    phieu_thu: phieu,
    chuyen_tien: chuyen.recordset,
  };
}

async function danhSachPhieu(id, pool) {
  const r = await pool
    .request()
    .input("id", mssql.Int, Number(id))
    .query(`SELECT id, so_phieu, so_tien, hinh_thuc, ghi_chu, nguoi_thu, nguoi_nop, nguoi_nop_gv_id, chi_tiet, CONVERT(varchar(19), created_at, 120) AS created_at
            FROM ${PHIEU_TABLE} WITH (NOLOCK) WHERE ho_so_id = @id ORDER BY id DESC`);
  return r.recordset.map((p) => ({ ...p, chi_tiet: docChiTietPhieu(p) }));
}

/** Thu phí: { so_tien, hinh_thuc, ghi_chu } -> phiếu thu mới + hồ sơ sau khi thu */
const docSoTien = (v) => Number(String(v ?? "").replace(/[^\d]/g, "")) || 0;
function docNguoiNop(body) {
  return {
    ghiChu: String(body.ghi_chu || "").trim().slice(0, 500) || null,
    nguoiNop: String(body.nguoi_nop || "").trim().slice(0, 255) || null,
    nguoiNopGv: Number.isInteger(Number(body.nguoi_nop_gv_id)) && Number(body.nguoi_nop_gv_id) > 0 ? Number(body.nguoi_nop_gv_id) : null,
  };
}

async function thuPhi(id, body = {}, nguoi) {
  await ensureTables();
  const soTien = docSoTien(body.so_tien);
  if (soTien <= 0) throw httpError(400, "Số tiền thu phải lớn hơn 0");
  const hinhThuc = HINH_THUC[body.hinh_thuc] ? body.hinh_thuc : "tien_mat";
  await dongBoPhaiThu();
  const phieu = await trongGiaoDich((tx, log) =>
    thuTrongGiaoDich(tx, log, id, { soTien, hinhThuc, khoan: body.khoan, ...docNguoiNop(body) }, nguoi));
  return { phieu, ho_so: await chiTiet(id) };
}

/** Ghi 1 lần thu cho 1 hồ sơ trong giao dịch đang mở. opts.soPhieu: dùng chung số phiếu (thu gộp). */
async function thuTrongGiaoDich(tx, log, id, opts, nguoi) {
  const { soTien, hinhThuc, ghiChu, nguoiNop, nguoiNopGv } = opts;
  const body = { khoan: opts.khoan };
  {
    let hs = await layHoSoKt(id, new mssql.Request(tx));
    if (!hs.nop_kt_at) {
      if (!["da_duyet", "da_in", "can_bo_sung"].includes(hs.trang_thai)) throw httpError(400, "Hồ sơ chưa được tổ tiếp sinh duyệt — chưa thu phí được");
      const [ns, cfg] = await Promise.all([
        new mssql.Request(tx).input("id", mssql.Int, hs.id).query(`SELECT ${NOP_KT_COLUMNS} FROM ${TABLE} WHERE id = @id`),
        getCauHinh(),
      ]);
      const phaiThu = ns.recordset[0] ? rowNopKt(ns.recordset[0], cfg).so_tien : null;
      await new mssql.Request(tx).input("id", mssql.Int, hs.id).input("st", mssql.Int, phaiThu)
        .query(`UPDATE ${TABLE} SET nop_kt_at = GETDATE(), nop_kt_so_tien = @st WHERE id = @id AND nop_kt_at IS NULL`);
      await log(hs.id, "nop_ke_toan", `Kế toán tự thu (tiếp sinh chưa trình) — chốt phải thu ${phaiThu === null ? "theo lần thu đầu" : `${phaiThu.toLocaleString("vi-VN")} đ`}`, nguoi, { soTien: phaiThu });
      hs = await layHoSoKt(id, new mssql.Request(tx));
    }
    // Kế toán thu tiền = đã duyệt -> khoá dữ liệu hồ sơ bên tiếp sinh
    await new mssql.Request(tx).input("id", mssql.Int, hs.id).input("ng", mssql.NVarChar(255), nguoi || null)
      .query(`UPDATE ${TABLE} SET kt_duyet_at = ISNULL(kt_duyet_at, GETDATE()), kt_nguoi_duyet = ISNULL(kt_nguoi_duyet, @ng) WHERE id = @id`);
    // Ô tô: kế toán chỉ thu học phí (TSHS / TSSK là tiền tiếp sinh thu, duyệt ở đợt gửi lên)
    const [hsHp] = await chiHocPhiOto(await connectSQL(), [{ ...hs }]);
    const otoHp = hsHp && hsHp.ts_phai_thu !== undefined;
    if (otoHp) {
      if (hsHp.con_lai <= 0) throw httpError(400, "Học viên đã đóng đủ học phí");
      if (soTien > hsHp.con_lai) throw httpError(400, `Số tiền thu vượt số học phí còn phải thu (${hsHp.con_lai.toLocaleString("vi-VN")} đ)`);
    }
    if (!otoHp && hs.phai_thu !== null && hs.con_lai <= 0) throw httpError(400, "Học viên đã đóng đủ học phí");
    if (!otoHp && hs.phai_thu !== null && soTien > hs.con_lai) {
      throw httpError(400, `Số tiền thu vượt số còn phải thu (${hs.con_lai.toLocaleString("vi-VN")} đ)`);
    }
    // Chưa có giá lúc nộp -> lần thu đầu chốt số phải thu
    if (hs.phai_thu === null) {
      await new mssql.Request(tx).input("id", mssql.Int, hs.id).input("st", mssql.Int, soTien)
        .query(`UPDATE ${TABLE} SET nop_kt_so_tien = @st WHERE id = @id`);
    }
    // Ghi số tiền vào các khoản còn nợ (ưu tiên khoản kế toán chọn, còn lại theo thứ tự)
    // (tuần tự: 1 transaction không chạy song song nhiều request)
    const ns = await new mssql.Request(tx).input("id", mssql.Int, hs.id).query(`SELECT ${NOP_KT_COLUMNS} FROM ${TABLE} WHERE id = @id`);
    const cu = await new mssql.Request(tx).input("id", mssql.Int, hs.id).query(`SELECT id, so_tien, chi_tiet FROM ${PHIEU_TABLE} WHERE ho_so_id = @id`);
    const cfg = await getCauHinh();
    const khoanTien = ns.recordset[0] ? khopTong(rowNopKt(ns.recordset[0], cfg).khoan_tien, hs.phai_thu ?? soTien) : null;
    const no = congNoKhoan(khoanTien, cu.recordset)?.con_no_khoan || null;
    const uuTien = otoHp ? ["hoc_phi"] : docKhoan(body.khoan);
    const chiTiet = otoHp ? { hoc_phi: soTien } : chiaKhoan(no, soTien, uuTien.length ? uuTien : KHOAN_THU);
    const soPhieu = opts.soPhieu || (await soPhieuTiep(new mssql.Request(tx)));
    const ins = await new mssql.Request(tx)
      .input("sp", mssql.VarChar(30), soPhieu)
      .input("id", mssql.Int, hs.id)
      .input("st", mssql.Int, soTien)
      .input("ht", mssql.VarChar(20), hinhThuc)
      .input("gc", mssql.NVarChar(500), ghiChu)
      .input("ng", mssql.NVarChar(255), nguoi || null)
      .input("ct", mssql.NVarChar(mssql.MAX), JSON.stringify(chiTiet))
      .input("nn", mssql.NVarChar(255), nguoiNop)
      .input("nng", mssql.Int, nguoiNopGv)
      .query(`INSERT INTO ${PHIEU_TABLE}(so_phieu, ho_so_id, so_tien, hinh_thuc, ghi_chu, nguoi_thu, chi_tiet, nguoi_nop, nguoi_nop_gv_id)
              OUTPUT INSERTED.id, INSERTED.so_phieu, INSERTED.so_tien, INSERTED.hinh_thuc, INSERTED.ghi_chu, INSERTED.nguoi_thu, INSERTED.chi_tiet,
                     INSERTED.nguoi_nop, INSERTED.nguoi_nop_gv_id, CONVERT(varchar(19), INSERTED.created_at, 120) AS created_at
              VALUES (@sp, @id, @st, @ht, @gc, @ng, @ct, @nn, @nng)`);
    const moTa = Object.entries(chiTiet).map(([k, v]) => `${TEN_KHOAN[k]} ${v.toLocaleString("vi-VN")} đ`).join(", ");
    await log(hs.id, "thu_phi", `Kế toán thu ${soTien.toLocaleString("vi-VN")} đ (${HINH_THUC[hinhThuc]}: ${moTa}) — phiếu ${soPhieu}${nguoiNop ? ` — người nộp: ${nguoiNop}` : ""}${ghiChu ? ` — ${ghiChu}` : ""}`, nguoi, { soTien });
    return { ...ins.recordset[0], chi_tiet: chiTiet, ma_ho_so: hs.ma_ho_so, ho_ten: hs.ho_ten };
  }
}

/**
 * Thu gộp nhiều học viên vào 1 phiếu thu (chung 1 số phiếu), trong 1 giao dịch — lỗi 1 hồ sơ thì không ghi gì.
 * body: { items: [{ id, so_tien }], hinh_thuc: tien_mat|chuyen_khoan|ket_hop, tien_mat (khi kết hợp), nguoi_nop, nguoi_nop_gv_id, ghi_chu }
 * Kết hợp: phần tiền mặt chia lần lượt cho các học viên, phần còn lại ghi chuyển khoản.
 */
async function thuGop(body = {}, nguoi) {
  await ensureTables();
  const daGap = new Set();
  const items = (Array.isArray(body.items) ? body.items : [])
    .map((x) => ({ id: Number(x?.id), soTien: docSoTien(x?.so_tien) }))
    .filter((x) => Number.isInteger(x.id) && x.id > 0 && x.soTien > 0 && !daGap.has(x.id) && daGap.add(x.id));
  if (!items.length) throw httpError(400, "Chưa chọn học viên / số tiền thu");
  if (items.length > 200) throw httpError(400, "Tối đa 200 học viên một phiếu thu gộp");
  const tong = items.reduce((t, x) => t + x.soTien, 0);
  const ketHop = body.hinh_thuc === "ket_hop";
  const hinhThuc = HINH_THUC[body.hinh_thuc] ? body.hinh_thuc : "tien_mat";
  let tienMat = ketHop ? docSoTien(body.tien_mat) : 0;
  if (ketHop && (tienMat <= 0 || tienMat >= tong)) throw httpError(400, "Kết hợp: tiền mặt phải lớn hơn 0 và nhỏ hơn tổng thu");
  const nn = docNguoiNop(body);

  await dongBoPhaiThu();
  const ds = await trongGiaoDich(async (tx, log) => {
    const soPhieu = await soPhieuTiep(new mssql.Request(tx));
    const out = [];
    for (const it of items) {
      // tuần tự: 1 transaction không chạy song song nhiều request
      const tm = ketHop ? Math.min(tienMat, it.soTien) : 0;
      const phan = ketHop ? [["tien_mat", tm], ["chuyen_khoan", it.soTien - tm]].filter(([, v]) => v > 0) : [[hinhThuc, it.soTien]];
      tienMat -= tm;
      for (const [ht, st] of phan) {
        out.push(await thuTrongGiaoDich(tx, log, it.id, { soTien: st, hinhThuc: ht, soPhieu, ...nn,
          ghiChu: nn.ghiChu ? `Thu gộp — ${nn.ghiChu}` : `Thu gộp ${items.length} học viên` }, nguoi));
      }
    }
    return out;
  });
  return { so_phieu: ds[0]?.so_phieu, tong, so_hoc_vien: items.length, phieu: ds };
}

/**
 * Chiết khấu (giảm trừ lệ phí): { so_tien } VNĐ, 0 = bỏ chiết khấu. Tiếp sinh và kế toán dùng chung.
 * Phải thu mới = tổng phải thu − tiền được chuyển − chiết khấu; không được thấp hơn số đã thu.
 */
async function datChietKhau(id, body = {}, nguoi, phong) {
  await ensureTables();
  const ck = Number(String(body.so_tien ?? "").replace(/[^\d]/g, "")) || 0;
  const tenPhong = phong === "ke_toan" ? "Kế toán" : "Tiếp sinh";
  await trongGiaoDich(async (tx, log) => {
    const hs = await layHoSoKt(id, new mssql.Request(tx));
    const [ns, cfg] = await Promise.all([
      new mssql.Request(tx).input("id", mssql.Int, hs.id).query(`SELECT ${NOP_KT_COLUMNS}, khai_giang_at FROM ${TABLE} WHERE id = @id`),
      getCauHinh(),
    ]);
    if (ns.recordset[0]?.khai_giang_at) throw httpError(423, `Hồ sơ ${hs.ma_ho_so} đã vào khoá học (đã khai giảng) — không sửa chiết khấu được`);
    const goc = rowNopKt({ ...ns.recordset[0], chiet_khau: 0 }, cfg).so_tien;
    if (goc === null) throw httpError(400, "Hồ sơ chưa có giá — chưa nhập chiết khấu được");
    if (ck > goc) throw httpError(400, `Chiết khấu vượt số phải thu (${goc.toLocaleString("vi-VN")} đ)`);
    const phaiThuMoi = goc - ck;
    if (phaiThuMoi < (hs.da_thu || 0)) {
      throw httpError(400, `Học viên đã đóng ${hs.da_thu.toLocaleString("vi-VN")} đ — chiết khấu tối đa ${(goc - hs.da_thu).toLocaleString("vi-VN")} đ`);
    }
    await new mssql.Request(tx).input("id", mssql.Int, hs.id).input("ck", mssql.Int, ck)
      .input("ph", mssql.NVarChar(50), ck ? tenPhong : null).input("ng", mssql.NVarChar(255), ck ? nguoi || null : null)
      .input("st", mssql.Int, phaiThuMoi)
      .query(`UPDATE ${TABLE} SET chiet_khau = @ck, chiet_khau_phong = @ph, chiet_khau_nguoi = @ng,
                chiet_khau_at = CASE WHEN @ck > 0 THEN GETDATE() ELSE NULL END,
                nop_kt_so_tien = CASE WHEN nop_kt_at IS NULL THEN nop_kt_so_tien ELSE @st END, updated_at = GETDATE()
              WHERE id = @id`);
    await log(hs.id, "chiet_khau",
      ck ? `${tenPhong} giảm trừ lệ phí ${ck.toLocaleString("vi-VN")} đ — phải thu còn ${phaiThuMoi.toLocaleString("vi-VN")} đ`
        : `${tenPhong} bỏ chiết khấu — phải thu ${phaiThuMoi.toLocaleString("vi-VN")} đ`, nguoi, { soTien: -ck });
  });
  return chiTiet(id);
}

// ─── Đợt gửi từ Phòng Tiếp sinh: kế toán duyệt thu theo đợt ─────────────
// Còn chờ kế toán xử lý trong đợt d: báo bỏ học ở đợt này -> chờ duyệt bỏ học; bỏ học (báo ở đợt khác) -> xong; còn lại -> chờ duyệt thu
const CHO_DUYET_DOT = `(CASE WHEN h.bo_hoc_dot = d.id THEN CASE WHEN h.kt_bo_hoc_at IS NULL THEN 1 ELSE 0 END
  WHEN h.trang_thai = 'bo_hoc' THEN 0 WHEN h.kt_duyet_at IS NULL THEN 1 ELSE 0 END)`;
/** Trạng thái dòng trong đợt (JS, cùng logic CHO_DUYET_DOT) */
const xongTrongDot = (hs, dotId) =>
  hs.bo_hoc_dot === dotId ? !!hs.kt_bo_hoc_at : hs.trang_thai === "bo_hoc" ? true : !!hs.kt_duyet_at;
async function danhSachDot(query = {}) {
  await ensureTables();
  await dongBoPhaiThu();
  const pool = await connectSQL();
  const loai = locLoaiTs(query.loai, "h.hang"); // màn Kế toán Mô-tô / Ô-tô: chỉ đếm HV của loại xe đó
  const r = await pool.request().query(`
    SELECT d.id, ISNULL(d.ma_dot, CONCAT('TS', FORMAT(d.created_at, 'yyMMddHHmmss'))) AS ma_dot, ISNULL(d.nguon, 'tiep_sinh') AS nguon, d.nguoi, d.ghi_chu,
      CONVERT(varchar(19), d.created_at, 120) AS created_at,
      COUNT(h.id) AS so_hv,
      SUM(${CHO_DUYET_DOT}) AS cho_duyet,
      SUM(1 - ${CHO_DUYET_DOT}) AS da_duyet,
      -- bỏ học đã duyệt: đợt vẫn giữ số tiền cũ lúc gửi
      ISNULL(SUM(CASE WHEN h.nop_kt_dot = d.id AND h.trang_thai <> 'bo_hoc' THEN CAST(h.nop_kt_so_tien AS BIGINT) ELSE 0 END), 0) AS tong_tien
    FROM ${NOP_KT_TABLE} d WITH (NOLOCK)
    LEFT JOIN ${TABLE} h WITH (NOLOCK) ON (h.nop_kt_dot = d.id OR h.bo_hoc_dot = d.id)${loai ? ` AND ${loai}` : ""}
    GROUP BY d.id, d.ma_dot, d.nguon, d.nguoi, d.ghi_chu, d.created_at
    HAVING COUNT(h.id) > 0
    ORDER BY CASE WHEN SUM(${CHO_DUYET_DOT}) > 0 THEN 0 ELSE 1 END, d.created_at DESC`);
  const ds = r.recordset.map((d) => ({ ...d, tong_tien: Number(d.tong_tien) }));
  // Ô tô: tổng tiền đợt = tiền tiếp sinh thu (TSHS + TSSK), không gồm học phí (kế toán thu ở màn ngoài)
  if (query.loai !== "moto" && ds.length) {
    const [ot, cfg] = await Promise.all([
      pool.request().query(`SELECT ${NOP_KT_COLUMNS}, nop_kt_dot, nop_kt_so_tien FROM ${TABLE} h WITH (NOLOCK)
        WHERE h.nop_kt_dot IN (${ds.map((d) => Number(d.id)).join(",")}) AND h.trang_thai <> 'bo_hoc' AND ${locLoaiTs("oto", "h.hang")}`),
      getCauHinh(),
    ]);
    const byDot = new Map(ds.map((d) => [d.id, d]));
    for (const hs of ot.recordset) {
      const base = rowNopKt(hs, cfg);
      if (!base.la_oto_ma) continue;
      const kt = khopTong(base.khoan_tien, hs.nop_kt_so_tien);
      const d = byDot.get(hs.nop_kt_dot);
      if (d && kt) d.tong_tien -= kt.hoc_phi || 0;
    }
  }
  return ds;
}

/**
 * Badge menu "Kế toán Mô-tô / Ô-tô": số việc kế toán cần xử lý
 * = những gì Tiếp sinh gửi lên chờ kế toán duyệt: HV trong đợt nộp KT của Tiếp sinh (không tính Đào tạo gửi) + chuyển hạng chờ duyệt
 */
async function demCanXuLy() {
  await ensureTables();
  const pool = await connectSQL();
  const oto = locLoaiTs("oto", "h.hang");
  const r = await pool.request().query(`
    SELECT
      ISNULL(SUM(CASE WHEN ${oto} THEN 0 ELSE ${CHO_DUYET_DOT} END), 0) AS moto,
      ISNULL(SUM(CASE WHEN ${oto} THEN ${CHO_DUYET_DOT} ELSE 0 END), 0) AS oto
    FROM ${NOP_KT_TABLE} d WITH (NOLOCK)
    JOIN ${TABLE} h WITH (NOLOCK) ON (h.nop_kt_dot = d.id OR h.bo_hoc_dot = d.id)
    WHERE ISNULL(d.nguon, 'tiep_sinh') = 'tiep_sinh';
    SELECT
      ISNULL(SUM(CASE WHEN ${oto} THEN 0 ELSE 1 END), 0) AS moto,
      ISNULL(SUM(CASE WHEN ${oto} THEN 1 ELSE 0 END), 0) AS oto
    FROM ${CHUYEN_HANG_TABLE} c WITH (NOLOCK) JOIN ${TABLE} h WITH (NOLOCK) ON h.id = c.ho_so_id
    WHERE c.trang_thai = 'cho_duyet'`);
  const [a = {}, b = {}] = r.recordsets.map((x) => x[0]);
  return { moto: (a.moto || 0) + (b.moto || 0), oto: (a.oto || 0) + (b.oto || 0) };
}

const DOT_COLUMNS = `${NOP_KT_COLUMNS}, dia_chi, nop_kt_dot,
  nop_kt_so_tien, CONVERT(varchar(19), kt_duyet_at, 120) AS kt_duyet_at, kt_nguoi_duyet, kt_bo_hoc_nguoi, kt_bo_hoc_ghi_chu,
  bo_hoc_chuyen_den,
  (SELECT TOP 1 CONCAT(x.ho_ten, ' (', x.ma_ho_so, ')') FROM ${TABLE} x WITH (NOLOCK) WHERE x.id = h.bo_hoc_chuyen_den) AS bo_hoc_chuyen_den_ten`;

/** Bỏ học giữ lại để chuyển: số học phí chuyển sang HV nhận = số kế toán đã thu, chưa thu thì = số phải thu trước khi bỏ học */
const tienChuyenBoHoc = (daThu, soTienCu) => (Number(daThu) > 0 ? Number(daThu) : Number(soTienCu) || 0);

/** Dòng của đợt: chưa duyệt -> số tiền theo dữ liệu hiện tại; đã duyệt -> số đã chốt */
function rowDot(hs, cfg, phieu, dotId) {
  const base = rowNopKt(hs, cfg);
  const baoBoHoc = hs.bo_hoc_dot === dotId;
  const cuaHs = phieu.filter((p) => p.ho_so_id === hs.id);
  const soTienDong = base.bo_hoc ? 0 : hs.kt_duyet_at ? hs.nop_kt_so_tien : base.so_tien;
  let khoanTien = khopTong(base.khoan_tien, soTienDong);
  const cn = congNoKhoan(khoanTien, cuaHs);
  let daThuKhoan = cn?.da_thu_khoan || null;
  let conNoKhoan = cn?.con_no_khoan || null;
  let daThu = cuaHs.reduce((t, p) => t + (p.so_tien || 0), 0);
  let soTienHien = soTienDong;
  // Ô tô: đợt Tiếp sinh gửi lên chỉ là tiền tiếp sinh thu (TSHS + TSSK) — học phí kế toán thu ở màn ngoài
  if (base.la_oto_ma && khoanTien) {
    const chiTs = (o) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, KHOAN_TS_OTO.includes(k) ? v : 0])) : o);
    khoanTien = chiTs(khoanTien);
    daThuKhoan = chiTs(daThuKhoan);
    conNoKhoan = chiTs(conNoKhoan);
    daThu = KHOAN_TS_OTO.reduce((t, k) => t + (daThuKhoan?.[k] || 0), 0);
    soTienHien = base.bo_hoc ? 0 : KHOAN_TS_OTO.reduce((t, k) => t + (khoanTien[k] || 0), 0);
  }
  return {
    ...base,
    khoan_tien: khoanTien,
    da_thu_khoan: daThuKhoan,
    con_no_khoan: conNoKhoan,
    da_thu: daThu,
    dia_chi: hs.dia_chi,
    // báo bỏ học ở đợt này nhưng tiền đã gửi đợt trước -> không cộng tiền vào đợt này
    // bỏ học -> 0 (số cũ: bo_hoc_so_tien_cu); ô tô -> chỉ TSHS + TSSK
    so_tien: soTienHien,
    bao_bo_hoc: baoBoHoc,
    da_gui_truoc: baoBoHoc && hs.nop_kt_dot !== dotId,
    xong: xongTrongDot(hs, dotId),
    kt_bo_hoc_nguoi: hs.kt_bo_hoc_nguoi,
    kt_bo_hoc_ghi_chu: hs.kt_bo_hoc_ghi_chu,
    // bỏ học giữ lại để chuyển cho HV khác -> kế toán duyệt & xác nhận chuyển học phí
    chuyen_den_id: hs.bo_hoc_chuyen_den || null,
    chuyen_den_ten: hs.bo_hoc_chuyen_den_ten || null,
    chuyen_so_tien: hs.bo_hoc_chuyen_den ? tienChuyenBoHoc(cuaHs.reduce((t, p) => t + (p.so_tien || 0), 0), base.bo_hoc_so_tien_cu) : 0,
    kt_duyet_at: hs.kt_duyet_at,
    kt_nguoi_duyet: hs.kt_nguoi_duyet,
    bo_hoc: hs.trang_thai === "bo_hoc",
    phieu_thu: cuaHs,
  };
}

async function layDot(pool, id) {
  const d = await pool.request().input("id", mssql.Int, Number(id)).query(`
    SELECT id, ISNULL(ma_dot, CONCAT('TS', FORMAT(created_at, 'yyMMddHHmmss'))) AS ma_dot, ISNULL(nguon, 'tiep_sinh') AS nguon, nguoi, ghi_chu,
      CONVERT(varchar(10), tu_ngay, 23) AS tu_ngay, CONVERT(varchar(10), den_ngay, 23) AS den_ngay,
      CONVERT(varchar(19), created_at, 120) AS created_at
    FROM ${NOP_KT_TABLE} WHERE id = @id`);
  if (!d.recordset[0]) throw httpError(404, "Không tìm thấy đợt gửi");
  return d.recordset[0];
}

async function chiTietDot(id, query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const dot = await layDot(pool, id);
  const loai = locLoaiTs(query.loai, "h.hang");
  const andLoai = loai ? ` AND ${loai}` : "";
  const [r, cfg, ph] = await Promise.all([
    pool.request().input("id", mssql.Int, Number(id))
      .query(`SELECT ${DOT_COLUMNS} FROM ${TABLE} h WITH (NOLOCK) WHERE (nop_kt_dot = @id OR bo_hoc_dot = @id)${andLoai} ORDER BY duyet_at, id`),
    getCauHinh(),
    pool.request().input("id", mssql.Int, Number(id)).query(`
      SELECT p.id, p.ho_so_id, p.so_phieu, p.so_tien, p.hinh_thuc, p.ghi_chu, p.nguoi_thu, p.chi_tiet, CONVERT(varchar(19), p.created_at, 120) AS created_at
      FROM ${PHIEU_TABLE} p WITH (NOLOCK) JOIN ${TABLE} h WITH (NOLOCK) ON h.id = p.ho_so_id
      WHERE (h.nop_kt_dot = @id OR h.bo_hoc_dot = @id)${andLoai} ORDER BY p.id DESC`),
  ]);
  const phieu = ph.recordset.map((p) => ({ ...p, chi_tiet: docChiTietPhieu(p) }));
  const data = r.recordset.map((hs) => rowDot(hs, cfg, phieu, dot.id));
  return {
    dot,
    data,
    tong_hv: data.length,
    cho_duyet: data.filter((x) => !x.xong).length,
    da_duyet: data.filter((x) => x.xong).length,
    tong_tien: data.reduce((s, x) => s + (x.so_tien || 0), 0),
  };
}

/**
 * Phiếu thu đã thu của MỌI đợt theo bên gửi (tiep_sinh | dao_tao) — để chọn in / xuất lại phiếu,
 * không phụ thuộc đợt đang xem. Mỗi dòng = học viên có phiếu thu, kèm _dot (đợt gửi của học viên).
 */
async function phieuThuCacDot(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const nguon = query.nguon === "dao_tao" ? "dao_tao" : "tiep_sinh";
  const loai = locLoaiTs(query.loai, "h.hang");
  const andLoai = loai ? ` AND ${loai}` : "";
  const trongDot = `h.nop_kt_dot IN (SELECT id FROM ${NOP_KT_TABLE} WHERE ISNULL(nguon, 'tiep_sinh') = @ng)`;
  const [dots, r, cfg, ph] = await Promise.all([
    pool.request().input("ng", mssql.VarChar(20), nguon).query(`
      SELECT id, ISNULL(ma_dot, CONCAT('TS', FORMAT(created_at, 'yyMMddHHmmss'))) AS ma_dot, ISNULL(nguon, 'tiep_sinh') AS nguon, nguoi, ghi_chu,
        CONVERT(varchar(10), tu_ngay, 23) AS tu_ngay, CONVERT(varchar(10), den_ngay, 23) AS den_ngay,
        CONVERT(varchar(19), created_at, 120) AS created_at
      FROM ${NOP_KT_TABLE} WITH (NOLOCK) WHERE ISNULL(nguon, 'tiep_sinh') = @ng`),
    pool.request().input("ng", mssql.VarChar(20), nguon).query(`
      SELECT ${DOT_COLUMNS} FROM ${TABLE} h WITH (NOLOCK)
      WHERE ${trongDot}${andLoai} AND EXISTS (SELECT 1 FROM ${PHIEU_TABLE} p WITH (NOLOCK) WHERE p.ho_so_id = h.id)
      ORDER BY h.id`),
    getCauHinh(),
    pool.request().input("ng", mssql.VarChar(20), nguon).query(`
      SELECT p.id, p.ho_so_id, p.so_phieu, p.so_tien, p.hinh_thuc, p.ghi_chu, p.nguoi_thu, p.chi_tiet, CONVERT(varchar(19), p.created_at, 120) AS created_at
      FROM ${PHIEU_TABLE} p WITH (NOLOCK) JOIN ${TABLE} h WITH (NOLOCK) ON h.id = p.ho_so_id
      WHERE ${trongDot}${andLoai} ORDER BY p.id DESC`),
  ]);
  const dotTheoId = new Map(dots.recordset.map((d) => [d.id, d]));
  const phieu = ph.recordset.map((p) => ({ ...p, chi_tiet: docChiTietPhieu(p) }));
  const data = r.recordset.map((hs) => ({ ...rowDot(hs, cfg, phieu, hs.nop_kt_dot), _dot: dotTheoId.get(hs.nop_kt_dot) || null }));
  return { data };
}

/**
 * Kế toán duyệt thu các học viên đã chọn trong đợt: chốt số phải thu, lập phiếu thu các khoản được tích
 * (body.khoan — mặc định tất cả), khoản chưa tích -> còn nợ (công nợ). Khoá dữ liệu hồ sơ bên tiếp sinh. Trả về phiếu để in.
 */
async function duyetDot(id, body = {}, nguoi) {
  await ensureTables();
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Number.isInteger))];
  if (!ids.length) throw httpError(400, "Chưa chọn học viên nào để duyệt");
  const khoan = body.khoan === undefined ? KHOAN_THU : docKhoan(body.khoan);
  if (!khoan.length) throw httpError(400, "Chưa tích khoản thu nào");
  const pool = await connectSQL();
  const dot = await layDot(pool, id);
  const cfg = await getCauHinh();

  const ketQua = await trongGiaoDich(async (tx, log) => {
    const r = await new mssql.Request(tx).input("dot", mssql.Int, dot.id).query(`
      SELECT ${DOT_COLUMNS},
        (SELECT ISNULL(SUM(so_tien), 0) FROM ${PHIEU_TABLE} p WHERE p.ho_so_id = h.id) AS da_thu
      FROM ${TABLE} h WITH (UPDLOCK) WHERE nop_kt_dot = @dot AND id IN (${ids.join(",")})`);
    const byId = new Map(r.recordset.map((x) => [x.id, x]));
    const phieuCu = await new mssql.Request(tx).query(`SELECT id, ho_so_id, so_tien, chi_tiet FROM ${PHIEU_TABLE} WHERE ho_so_id IN (${ids.join(",")})`);
    const loi = [];
    for (const hid of ids) {
      const hs = byId.get(hid);
      if (!hs) loi.push(`#${hid}: không thuộc đợt ${dot.ma_dot}`);
      else if (hs.kt_duyet_at) loi.push(`${hs.ho_ten} (${hs.ma_ho_so}): đã duyệt trước đó`);
      else if (hs.trang_thai === "bo_hoc") loi.push(`${hs.ho_ten} (${hs.ma_ho_so}): đã bỏ học`);
      else if (rowNopKt(hs, cfg).so_tien === null) loi.push(`${hs.ho_ten} (${hs.ma_ho_so}): chưa có giá`);
    }
    if (loi.length) throw httpError(400, `Không duyệt được: ${loi.slice(0, 5).join("; ")}${loi.length > 5 ? "…" : ""}`);

    // Cả lần duyệt dùng chung 1 số phiếu thu (Phòng tiếp sinh nộp theo danh sách mã hồ sơ)
    let soPhieu = null;
    const out = [];
    for (const hid of ids) {
      const hs = byId.get(hid);
      const phaiThu = rowNopKt(hs, cfg).so_tien;
      await new mssql.Request(tx).input("id", mssql.Int, hid).input("st", mssql.Int, phaiThu).input("ng", mssql.NVarChar(255), nguoi || null)
        .query(`UPDATE ${TABLE} SET nop_kt_so_tien = @st, kt_duyet_at = GETDATE(), kt_nguoi_duyet = @ng WHERE id = @id`);
      // Thu các khoản được tích (phần còn nợ của khoản đó); khoản chưa tích để lại công nợ
      const khoanTien = khopTong(rowNopKt(hs, cfg).khoan_tien, phaiThu);
      const no = congNoKhoan(khoanTien, phieuCu.recordset.filter((p) => p.ho_so_id === hid)).con_no_khoan;
      const chiTiet = {};
      const khoanDuyet = rowNopKt(hs, cfg).la_oto_ma ? khoan.filter((k) => KHOAN_TS_OTO.includes(k)) : khoan;
      for (const k of khoanDuyet) if (no[k] > 0) chiTiet[k] = no[k];
      const canThu = Math.min(Object.values(chiTiet).reduce((t, v) => t + v, 0), Math.max(0, phaiThu - (hs.da_thu || 0)));
      const conNo = Math.max(0, phaiThu - (hs.da_thu || 0) - canThu);
      let phieu = null;
      if (canThu > 0) {
        if (!soPhieu) soPhieu = await soPhieuTiep(new mssql.Request(tx));
        const ins = await new mssql.Request(tx)
          .input("sp", mssql.VarChar(30), soPhieu).input("id", mssql.Int, hid).input("st", mssql.Int, canThu)
          .input("gc", mssql.NVarChar(500), `Đợt ${dot.ma_dot} — ${tenCacKhoan(Object.keys(chiTiet))}`).input("ng", mssql.NVarChar(255), nguoi || null)
          .input("ct", mssql.NVarChar(mssql.MAX), JSON.stringify(chiTiet))
          .query(`INSERT INTO ${PHIEU_TABLE}(so_phieu, ho_so_id, so_tien, hinh_thuc, ghi_chu, nguoi_thu, chi_tiet)
                  OUTPUT INSERTED.id, INSERTED.ho_so_id, INSERTED.so_phieu, INSERTED.so_tien, INSERTED.hinh_thuc, INSERTED.ghi_chu, INSERTED.nguoi_thu,
                         CONVERT(varchar(19), INSERTED.created_at, 120) AS created_at
                  VALUES (@sp, @id, @st, 'tien_mat', @gc, @ng, @ct)`);
        phieu = { ...ins.recordset[0], chi_tiet: chiTiet };
      }
      const moTaNo = KHOAN_THU.filter((k) => !chiTiet[k] && no[k] > 0).map((k) => `${TEN_KHOAN[k]} ${no[k].toLocaleString("vi-VN")} đ`);
      await log(hid, "kt_duyet_thu",
        `Kế toán duyệt thu (đợt ${dot.ma_dot}) — phải thu ${phaiThu.toLocaleString("vi-VN")} đ${phieu ? `, thu ${canThu.toLocaleString("vi-VN")} đ (${tenCacKhoan(Object.keys(chiTiet))}) phiếu ${phieu.so_phieu}` : ""}`
          + `${conNo > 0 ? `, còn nợ ${conNo.toLocaleString("vi-VN")} đ${moTaNo.length ? ` (${moTaNo.join(", ")})` : ""} -> công nợ` : ""}. Dữ liệu hồ sơ đã khoá`,
        nguoi, { soTien: phieu?.so_tien ?? null });
      out.push({ id: hid, phieu, con_no: conNo });
    }
    return out;
  });

  const chiTiet = await chiTietDot(dot.id);
  const byId = new Map(chiTiet.data.map((x) => [x.id, x]));
  const vuaDuyet = ketQua.map((k) => ({ ho_so: byId.get(k.id), phieu: k.phieu }));
  const coPhieu = vuaDuyet.filter((x) => x.phieu);
  return {
    ...chiTiet,
    vua_duyet: vuaDuyet,
    // phiếu thu chung để in
    phieu_chung: coPhieu.length
      ? {
          so_phieu: coPhieu[0].phieu.so_phieu,
          created_at: coPhieu[0].phieu.created_at,
          nguoi_thu: coPhieu[0].phieu.nguoi_thu,
          so_tien: coPhieu.reduce((s, x) => s + x.phieu.so_tien, 0),
          khoan: KHOAN_THU.filter((k) => coPhieu.some((x) => x.phieu.chi_tiet?.[k])).map((k) => TEN_KHOAN[k]),
          ho_so: coPhieu.map((x) => ({ ...x.ho_so, so_tien_thu: x.phieu.so_tien })),
        }
      : null,
    con_no: ketQua.reduce((t, k) => t + (k.con_no || 0), 0),
  };
}

/**
 * Kế toán duyệt học viên bỏ học trong đợt: lưu lại số tiền cũ, học phí phải thu về 0. Phiếu thu cũ (nếu có) giữ nguyên.
 */
async function duyetBoHoc(id, body = {}, nguoi) {
  await ensureTables();
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Number.isInteger))];
  if (!ids.length) throw httpError(400, "Chưa chọn học viên bỏ học nào để duyệt");
  const ghiChu = String(body.ghi_chu || "").trim().slice(0, 500) || null;
  const pool = await connectSQL();
  const dot = await layDot(pool, id);
  const cfg = await getCauHinh();
  await trongGiaoDich(async (tx, log) => {
    const r = await new mssql.Request(tx).input("dot", mssql.Int, dot.id).query(`
      SELECT ${DOT_COLUMNS} FROM ${TABLE} h WITH (UPDLOCK) WHERE bo_hoc_dot = @dot AND id IN (${ids.join(",")})`);
    const byId = new Map(r.recordset.map((x) => [x.id, x]));
    const loi = [];
    for (const hid of ids) {
      const hs = byId.get(hid);
      if (!hs) loi.push(`#${hid}: không phải học viên bỏ học của đợt ${dot.ma_dot}`);
      else if (hs.kt_bo_hoc_at) loi.push(`${hs.ho_ten} (${hs.ma_ho_so}): đã duyệt bỏ học trước đó`);
    }
    if (loi.length) throw httpError(400, `Không duyệt được: ${loi.slice(0, 5).join("; ")}${loi.length > 5 ? "…" : ""}`);
    for (const hid of ids) {
      const hs = byId.get(hid);
      const cu = rowNopKt(hs, cfg).bo_hoc_so_tien_cu ?? 0;
      await new mssql.Request(tx).input("id", mssql.Int, hid).input("cu", mssql.Int, cu)
        .input("ng", mssql.NVarChar(255), nguoi || null).input("gc", mssql.NVarChar(500), ghiChu)
        .query(`UPDATE ${TABLE} SET bo_hoc_so_tien_cu = @cu, nop_kt_so_tien = 0, kt_bo_hoc_at = GETDATE(),
                  kt_bo_hoc_nguoi = @ng, kt_bo_hoc_ghi_chu = @gc, updated_at = GETDATE() WHERE id = @id`);
      await log(hid, "kt_duyet_bo_hoc",
        `Kế toán duyệt bỏ học (đợt ${dot.ma_dot}) — học phí về 0 (trước đó ${Number(cu).toLocaleString("vi-VN")} đ)${ghiChu ? `. Ghi chú: ${ghiChu}` : ""}`,
        nguoi);
      // Giữ lại để chuyển cho HV khác: kế toán xác nhận -> chuyển học phí sang HV nhận (trừ vào số phải thu của HV đó)
      if (hs.bo_hoc_chuyen_den) {
        const kt = await new mssql.Request(tx).input("id", mssql.Int, hid).input("den", mssql.Int, hs.bo_hoc_chuyen_den).query(`
          SELECT (SELECT ISNULL(SUM(so_tien), 0) FROM ${PHIEU_TABLE} WHERE ho_so_id = @id) AS da_thu,
                 (SELECT COUNT(*) FROM ${LOG_TABLE} WHERE ho_so_id = @id AND hanh_dong = 'chuyen_hoc_phi_di') AS da_chuyen,
                 (SELECT TOP 1 trang_thai FROM ${TABLE} WHERE id = @den) AS tt_den,
                 (SELECT TOP 1 CONCAT(ho_ten, ' (', ma_ho_so, ')') FROM ${TABLE} WHERE id = @den) AS ten_den`);
        const k = kt.recordset[0] || {};
        if (k.tt_den === undefined || k.tt_den === null) throw httpError(400, `${tenHs(hs)}: không tìm thấy học viên nhận học phí`);
        if (k.tt_den === "bo_hoc") throw httpError(400, `${tenHs(hs)}: học viên nhận ${k.ten_den} đã bỏ học — không chuyển được`);
        const st = tienChuyenBoHoc(k.da_thu, cu);
        if (!k.da_chuyen && st > 0) {
          await congTien(tx, hs.bo_hoc_chuyen_den, st);
          await log(hid, "chuyen_hoc_phi_di", `Bỏ học — kế toán xác nhận chuyển học phí ${vnd(st)} sang ${k.ten_den}`, nguoi,
            { soTien: -st, doiTac: hs.bo_hoc_chuyen_den });
          await log(hs.bo_hoc_chuyen_den, "chuyen_hoc_phi_den", `Nhận học phí ${vnd(st)} từ ${tenHs(hs)} (bỏ học, kế toán xác nhận)`, nguoi,
            { soTien: st, doiTac: hid });
        }
      }
    }
  });
  return chiTietDot(dot.id);
}


// ─── Chuyển hạng: tiếp sinh báo lên, kế toán duyệt ───
// Không chênh giá: chỉ báo, kế toán bấm duyệt. Chênh giá: kế toán thu thêm / hoàn tiền rồi duyệt -> HV mới hiện ở danh sách Đào tạo.
const XU_LY_CH = { khong: "Không phát sinh chi phí", thu_them: "Thu thêm", hoan: "Hoàn tiền" };
const tienCanXuLy = (x) => ({
  thu_them: x.phai_thu === null || x.phai_thu === undefined ? 0 : Math.max(0, x.phai_thu - (x.da_thu || 0)),
  hoan: x.phai_thu === null || x.phai_thu === undefined ? 0 : Math.max(0, (x.da_thu || 0) - x.phai_thu),
});
const CH_COLUMNS = `c.id, c.ho_so_id, c.tu_loai_hinh, c.den_loai_hinh, c.phai_thu_cu, c.phai_thu_moi, c.chenh, c.da_thu AS da_thu_luc_gui,
  c.chan, c.trang_thai, c.ghi_chu, c.nguoi_gui, CONVERT(varchar(19), c.created_at, 120) AS created_at,
  c.kt_xu_ly, c.kt_so_tien, c.kt_ghi_chu, c.kt_nguoi, CONVERT(varchar(19), c.kt_at, 120) AS kt_at,
  h.ma_ho_so, h.ho_ten, h.cccd, h.dien_thoai, h.dau_moi, h.hang, h.loai_hinh, h.nop_kt_so_tien AS phai_thu, t.da_thu,
  CAST(CASE WHEN h.cho_kt_chuyen_hang = c.id THEN 1 ELSE 0 END AS BIT) AS dang_chan,
  CONVERT(varchar(19), h.nop_kt_at, 120) AS nop_kt_at, c.anh_minh_chung`;

// Không trả đường dẫn file ảnh, chỉ số ảnh (xem ảnh qua /tiep-sinh/chuyen-hang/:id/anh)
function boAnh({ anh_minh_chung: a, ...x }) {
  let n = 0;
  try { n = (JSON.parse(a || "[]") || []).length; } catch { n = 0; }
  return { ...x, so_anh: n, ...tienCanXuLy(x) };
}

/** Danh sách yêu cầu chuyển hạng: trang_thai = cho_duyet (mặc định) | da_duyet | tat_ca */
// Lịch sử xử lý (Chuyển/Bỏ học): nhóm -> hành động trong nhật ký hồ sơ
const NHOM_XU_LY = {
  chuyen_hoc_phi: { chuyen_hoc_phi_di: "Chuyển học phí đi", chuyen_hoc_phi_den: "Nhận học phí chuyển đến", chuyen_phi_kham_di: "Chuyển phí khám đi", chuyen_phi_kham_den: "Nhận phí khám chuyển đến", hoan_phi_kham: "Hoàn phí khám" },
  bo_hoc: { bo_hoc: "Bỏ học", kt_duyet_bo_hoc: "Kế toán duyệt bỏ học" },
  vao_khoa: { vao_khoa: "Vào khóa", nhap_vao_khoa: "Nhập vào khóa", xep_lop: "Xếp lớp", bo_xep_lop: "Bỏ xếp lớp", chuyen_lop: "Chuyển lớp", khai_giang: "Khai giảng" },
  khac: { chiet_khau: "Miễn/giảm (chiết khấu)", hoan_tac_thu: "Hoàn tác thu", doi_dau_moi: "Đổi đầu mối", kt_duyet_chuyen_hang: "Kế toán duyệt chuyển hạng" },
};
const LOAI_XU_LY = Object.fromEntries(Object.entries(NHOM_XU_LY).flatMap(([n, m]) => Object.keys(m).map((k) => [k, n])));

/**
 * Lịch sử Chuyển/Bỏ học (ô tô + mô tô): chuyển hạng, chuyển học phí, bỏ học, vào khóa, khác.
 * query: { ho_so_id, loai, nhom, search }. Có ho_so_id -> kèm tổng quan tài chính của học viên.
 */
async function lichSuXuLy(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const id = Number(query.ho_so_id) > 0 ? Number(query.ho_so_id) : null;
  const loc = locLoaiTs(query.loai, "h.hang");
  const tim = String(query.search || "").trim().slice(0, 100);
  const where = (alias) => [
    id ? `${alias}.ho_so_id = @id` : null,
    loc,
    tim ? "(h.ho_ten LIKE @tim OR h.ma_ho_so LIKE @tim OR h.cccd LIKE @tim)" : null,
  ].filter(Boolean).map((x) => ` AND ${x}`).join("");
  const req = () => pool.request().input("id", mssql.Int, id).input("tim", mssql.NVarChar(110), `%${tim}%`);
  const dsLoai = Object.keys(LOAI_XU_LY).map((k) => `'${k}'`).join(",");
  const [ch, lg] = await Promise.all([
    req().query(`SELECT TOP 1000 c.id, c.ho_so_id, c.tu_loai_hinh, c.den_loai_hinh, c.phai_thu_cu, c.phai_thu_moi, c.chenh, c.trang_thai,
        c.ghi_chu, c.nguoi_gui, c.kt_nguoi, c.kt_xu_ly, c.kt_so_tien, CONVERT(varchar(19), c.created_at, 120) AS created_at,
        h.ma_ho_so, h.ho_ten, h.hang, h.loai_hinh
      FROM ${CHUYEN_HANG_TABLE} c WITH (NOLOCK) JOIN ${TABLE} h WITH (NOLOCK) ON h.id = c.ho_so_id
      WHERE 1 = 1${where("c")} ORDER BY c.id DESC`),
    req().query(`SELECT TOP 2000 l.id, l.ho_so_id, l.hanh_dong, l.noi_dung, l.nguoi, l.so_tien, CONVERT(varchar(19), l.created_at, 120) AS created_at,
        h.ma_ho_so, h.ho_ten, h.hang, h.loai_hinh, d.ma_ho_so AS doi_tac_ma, d.ho_ten AS doi_tac_ten
      FROM ${LOG_TABLE} l WITH (NOLOCK) JOIN ${TABLE} h WITH (NOLOCK) ON h.id = l.ho_so_id
      LEFT JOIN ${TABLE} d WITH (NOLOCK) ON d.id = l.doi_tac_id
      WHERE l.hanh_dong IN (${dsLoai})${where("l")} ORDER BY l.id DESC`),
  ]);
  const hv = (x) => ({ ho_so_id: x.ho_so_id, ma_ho_so: x.ma_ho_so, ho_ten: x.ho_ten, hang: x.hang, loai_hinh: x.loai_hinh });
  let rows = [
    ...ch.recordset.map((c) => ({
      key: `ch${c.id}`, thoi_gian: c.created_at, ...hv(c), nhom: "chuyen_hang", loai_xu_ly: "Chuyển hạng",
      noi_dung: `Chuyển hạng ${c.tu_loai_hinh || "—"} → ${c.den_loai_hinh || "—"}${c.trang_thai === "cho_duyet" ? " (chờ kế toán duyệt)" : ""}`,
      truoc: c.tu_loai_hinh, sau: c.den_loai_hinh, tien_truoc: c.phai_thu_cu, tien_sau: c.phai_thu_moi,
      chenh: c.phai_thu_cu !== null && c.phai_thu_moi !== null ? c.phai_thu_moi - c.phai_thu_cu : c.chenh,
      nguoi: c.nguoi_gui, ghi_chu: [c.ghi_chu, c.kt_nguoi ? `KT duyệt: ${c.kt_nguoi}` : null].filter(Boolean).join(" — ") || null,
      trang_thai: c.trang_thai,
    })),
    ...lg.recordset.map((l) => {
      const nhom = LOAI_XU_LY[l.hanh_dong];
      const di = /_di$/.test(l.hanh_dong);
      return {
        key: `lg${l.id}`, thoi_gian: l.created_at, ...hv(l), nhom, loai_xu_ly: NHOM_XU_LY[nhom][l.hanh_dong],
        noi_dung: l.noi_dung, truoc: null, sau: null, tien_truoc: null, tien_sau: null,
        chenh: l.so_tien === null || l.so_tien === undefined ? null : di ? -Math.abs(l.so_tien) : l.so_tien,
        doi_tac: l.doi_tac_ten ? `${l.doi_tac_ten} (${l.doi_tac_ma})` : null,
        nguoi: l.nguoi, ghi_chu: null,
      };
    }),
  ].sort((a, b) => String(b.thoi_gian).localeCompare(String(a.thoi_gian)));
  const dem = { tat_ca: rows.length };
  for (const r of rows) dem[r.nhom] = (dem[r.nhom] || 0) + 1;
  if (query.nhom && query.nhom !== "tat_ca") rows = rows.filter((r) => r.nhom === query.nhom);

  let tong_quan = null;
  if (id) {
    const hs = await chiTiet(id);
    const sum = (f) => rows.filter(f).reduce((t, r) => t + (r.chenh || 0), 0);
    tong_quan = {
      ho_ten: hs.ho_ten, ma_ho_so: hs.ma_ho_so, hang: hs.hang, loai_hinh: hs.loai_hinh, trang_thai: hs.trang_thai, anh_chan_dung: hs.anh_chan_dung,
      phai_thu: hs.phai_thu, da_thu: hs.da_thu, con_lai: hs.con_lai, chiet_khau: hs.chiet_khau || 0,
      chuyen_di: -sum((r) => r.nhom === "chuyen_hoc_phi" && r.chenh < 0),
      nhan_den: sum((r) => r.nhom === "chuyen_hoc_phi" && r.chenh > 0),
      chenh_chuyen_hang: sum((r) => r.nhom === "chuyen_hang"),
    };
  }
  return { data: rows.slice(0, 1000), dem, tong_quan };
}

async function danhSachChuyenHang(query = {}) {
  await ensureTables();
  await dongBoPhaiThu();
  const pool = await connectSQL();
  const tt = ["cho_duyet", "da_duyet"].includes(query.trang_thai) ? query.trang_thai : query.trang_thai === "tat_ca" ? null : "cho_duyet";
  const [r, dem] = await Promise.all([
    pool.request().input("tt", mssql.VarChar(20), tt).query(`
      SELECT TOP 500 ${CH_COLUMNS}
      FROM ${CHUYEN_HANG_TABLE} c JOIN ${TABLE} h WITH (NOLOCK) ON h.id = c.ho_so_id ${DA_THU_APPLY}
      WHERE (@tt IS NULL OR c.trang_thai = @tt)${locLoaiTs(query.loai, "h.hang") ? ` AND ${locLoaiTs(query.loai, "h.hang")}` : ""}
      ORDER BY CASE WHEN c.trang_thai = 'cho_duyet' THEN 0 ELSE 1 END, c.id DESC`),
    pool.request().query(`SELECT COUNT(*) AS cho_duyet, ISNULL(SUM(CASE WHEN c.chan = 1 THEN 1 ELSE 0 END), 0) AS cho_thu_hoan
      FROM ${CHUYEN_HANG_TABLE} c WITH (NOLOCK) JOIN ${TABLE} h WITH (NOLOCK) ON h.id = c.ho_so_id
      WHERE c.trang_thai = 'cho_duyet'${locLoaiTs(query.loai, "h.hang") ? ` AND ${locLoaiTs(query.loai, "h.hang")}` : ""}`),
  ]);
  return { data: r.recordset.map(boAnh), ...dem.recordset[0] };
}

/**
 * Kế toán duyệt chuyển hạng. body: { hinh_thuc, ghi_chu }
 * Còn phải thu -> lập phiếu thu số còn thiếu; thu dư -> lập phiếu hoàn (số âm) phần dư; không chênh -> chỉ duyệt.
 */
async function duyetChuyenHang(id, body = {}, nguoi) {
  await ensureTables();
  const pool = await connectSQL();
  await dongBoPhaiThu();
  const doc = async () => {
    const r = await pool.request().input("id", mssql.Int, Number(id)).query(`
      SELECT ${CH_COLUMNS} FROM ${CHUYEN_HANG_TABLE} c JOIN ${TABLE} h ON h.id = c.ho_so_id ${DA_THU_APPLY} WHERE c.id = @id`);
    if (!r.recordset[0]) throw httpError(404, "Không tìm thấy yêu cầu chuyển hạng");
    return boAnh(r.recordset[0]);
  };
  const yc = await doc();
  if (yc.trang_thai !== "cho_duyet") throw httpError(400, "Yêu cầu này đã được duyệt");
  const hinhThuc = HINH_THUC[body.hinh_thuc] ? body.hinh_thuc : "tien_mat";
  const ghiChu = String(body.ghi_chu || "").trim().slice(0, 500) || null;
  const tenHang = `${yc.tu_loai_hinh || "—"} → ${yc.den_loai_hinh || "—"}`;

  // Chỉ thu thêm / hoàn tiền với yêu cầu chênh giá (yêu cầu cùng giá: kế toán chỉ bấm duyệt)
  let xuLy = "khong";
  let soTien = 0;
  if (yc.chan && yc.thu_them > 0) {
    xuLy = "thu_them";
    soTien = yc.thu_them;
    await thuPhi(yc.ho_so_id, { so_tien: soTien, hinh_thuc: hinhThuc, ghi_chu: `Thu thêm do chuyển hạng ${tenHang}${ghiChu ? ` — ${ghiChu}` : ""}` }, nguoi);
  } else if (yc.chan && yc.hoan > 0) {
    xuLy = "hoan";
    soTien = yc.hoan;
  }

  await trongGiaoDich(async (tx, log) => {
    if (xuLy === "hoan") {
      // Phiếu hoàn: số âm, trừ vào học phí đã thu
      await new mssql.Request(tx)
        .input("sp", mssql.VarChar(30), `HT${String(yc.id).padStart(6, "0")}`)
        .input("id", mssql.Int, yc.ho_so_id)
        .input("st", mssql.Int, -soTien)
        .input("ht", mssql.VarChar(20), hinhThuc)
        .input("gc", mssql.NVarChar(500), `Hoàn tiền do chuyển hạng ${tenHang}${ghiChu ? ` — ${ghiChu}` : ""}`.slice(0, 500))
        .input("ng", mssql.NVarChar(255), nguoi || null)
        .input("ct", mssql.NVarChar(mssql.MAX), JSON.stringify({ hoc_phi: -soTien }))
        .query(`INSERT INTO ${PHIEU_TABLE}(so_phieu, ho_so_id, so_tien, hinh_thuc, ghi_chu, nguoi_thu, chi_tiet) VALUES (@sp, @id, @st, @ht, @gc, @ng, @ct)`);
    }
    const up = await new mssql.Request(tx)
      .input("id", mssql.Int, yc.id)
      .input("xl", mssql.VarChar(20), xuLy)
      .input("st", mssql.Int, soTien)
      .input("gc", mssql.NVarChar(500), ghiChu)
      .input("ng", mssql.NVarChar(255), nguoi || null)
      .query(`UPDATE ${CHUYEN_HANG_TABLE} SET trang_thai = 'da_duyet', kt_xu_ly = @xl, kt_so_tien = @st, kt_ghi_chu = @gc, kt_nguoi = @ng, kt_at = GETDATE()
              WHERE id = @id AND trang_thai = 'cho_duyet'`);
    if (!up.rowsAffected[0]) throw httpError(409, "Yêu cầu vừa được người khác duyệt");
    await new mssql.Request(tx).input("hs", mssql.Int, yc.ho_so_id).input("yc", mssql.Int, yc.id)
      .query(`UPDATE ${TABLE} SET cho_kt_chuyen_hang = NULL WHERE id = @hs AND cho_kt_chuyen_hang = @yc`);
    const tien = soTien ? ` — ${XU_LY_CH[xuLy].toLowerCase()} ${soTien.toLocaleString("vi-VN")} đ (${HINH_THUC[hinhThuc]})` : ` — ${XU_LY_CH.khong.toLowerCase()}`;
    await log(yc.ho_so_id, "kt_duyet_chuyen_hang", `Kế toán duyệt chuyển hạng ${tenHang}${tien}${ghiChu ? `. Ghi chú: ${ghiChu}` : ""}`, nguoi,
      { soTien: xuLy === "hoan" ? -soTien : soTien || null });
  });
  return doc();
}

/**
 * Hoàn tác 1 lần thu (thu nhầm học viên): bắt buộc ghi lý do. Phiếu được chuyển sang bảng phiếu đã hoàn tác (lưu vết),
 * số đã thu của học viên giảm tương ứng. Học viên đã vào lớp / khai giảng thì không hoàn tác được.
 */
async function hoanTacThu(hoSoId, body = {}, nguoi) {
  await ensureTables();
  const lyDo = String(body.ly_do || "").trim().slice(0, 500);
  if (lyDo.length < 5) throw httpError(400, "Bắt buộc ghi rõ lý do hoàn tác (tối thiểu 5 ký tự)");
  const phieuId = Number(body.phieu_id);
  if (!Number.isInteger(phieuId) || phieuId <= 0) throw httpError(400, "Chưa chọn phiếu thu cần hoàn tác");
  await trongGiaoDich(async (tx, log) => {
    const hs = await layHoSoKt(hoSoId, new mssql.Request(tx));
    const k = await new mssql.Request(tx).input("id", mssql.Int, hs.id)
      .query(`SELECT lop_id, khai_giang_at FROM ${TABLE} WHERE id = @id`);
    if (k.recordset[0]?.lop_id || k.recordset[0]?.khai_giang_at) throw httpError(423, "Học viên đã được xếp lớp / vào khoá — không hoàn tác thu được");
    const p = (await new mssql.Request(tx).input("pid", mssql.Int, phieuId).input("hs", mssql.Int, hs.id)
      .query(`SELECT * FROM ${PHIEU_TABLE} WHERE id = @pid AND ho_so_id = @hs`)).recordset[0];
    if (!p) throw httpError(404, "Không tìm thấy phiếu thu của học viên này");
    await new mssql.Request(tx)
      .input("pid", mssql.Int, p.id).input("sp", mssql.VarChar(30), p.so_phieu).input("hs", mssql.Int, hs.id)
      .input("st", mssql.Int, p.so_tien).input("ht", mssql.VarChar(20), p.hinh_thuc).input("gc", mssql.NVarChar(500), p.ghi_chu)
      .input("nt", mssql.NVarChar(255), p.nguoi_thu).input("nn", mssql.NVarChar(255), p.nguoi_nop || null)
      .input("ct", mssql.NVarChar(mssql.MAX), p.chi_tiet).input("ta", mssql.DateTime, p.created_at)
      .input("ld", mssql.NVarChar(500), lyDo).input("ng", mssql.NVarChar(255), nguoi || null)
      .query(`INSERT INTO ${PHIEU_HUY_TABLE}(phieu_id, so_phieu, ho_so_id, so_tien, hinh_thuc, ghi_chu, nguoi_thu, nguoi_nop, chi_tiet, thu_at, ly_do, nguoi_hoan_tac)
              VALUES (@pid, @sp, @hs, @st, @ht, @gc, @nt, @nn, @ct, @ta, @ld, @ng);
              DELETE FROM ${PHIEU_TABLE} WHERE id = @pid;`);
    // không còn phiếu nào -> bỏ trạng thái "kế toán đã thu" (mở khoá dữ liệu bên tiếp sinh)
    await new mssql.Request(tx).input("id", mssql.Int, hs.id).query(`
      IF NOT EXISTS (SELECT 1 FROM ${PHIEU_TABLE} WHERE ho_so_id = @id)
        UPDATE ${TABLE} SET kt_duyet_at = NULL, kt_nguoi_duyet = NULL WHERE id = @id`);
    await log(hs.id, "hoan_tac_thu", `Hoàn tác thu ${Number(p.so_tien).toLocaleString("vi-VN")} đ — phiếu ${p.so_phieu} — lý do: ${lyDo}`, nguoi, { soTien: -p.so_tien });
  });
  return chiTiet(hoSoId);
}

/** Các lần thu đã hoàn tác của 1 học viên */
async function phieuDaHoanTac(hoSoId) {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool.request().input("id", mssql.Int, Number(hoSoId)).query(`
    SELECT id, phieu_id, so_phieu, so_tien, hinh_thuc, nguoi_thu, nguoi_nop, ly_do, nguoi_hoan_tac,
      CONVERT(varchar(19), thu_at, 120) AS thu_at, CONVERT(varchar(19), hoan_tac_at, 120) AS hoan_tac_at
    FROM ${PHIEU_HUY_TABLE} WITH (NOLOCK) WHERE ho_so_id = @id ORDER BY id DESC`);
  return r.recordset;
}

module.exports = { lichSuXuLy, hoanTacThu, thuGop, phieuDaHoanTac, demCanXuLy, danhSach, thongKe, xemSoPhieu, chiTiet, thuPhi, datChietKhau, danhSachDot, chiTietDot, phieuThuCacDot, duyetDot, duyetBoHoc, danhSachChuyenHang, duyetChuyenHang, HINH_THUC };
