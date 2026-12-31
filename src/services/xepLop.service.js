"use strict";

/**
 * Đào tạo — xếp lớp học viên.
 *
 *  - Chỉ học viên đã được Phòng kế toán thu ĐỦ tiền (đã thu >= phải thu) và chưa bỏ học mới đủ điều kiện.
 *  - "Tạo lớp": lớp dự kiến (hạng, khoá, ngày khai giảng, cơ sở, sức chứa) để nhặt tạm học viên vào.
 *  - Chọn trong danh sách hoặc quét QR mã hồ sơ -> học viên vào lớp đang chọn.
 *  - "Vào khoá": chốt lớp -> lớp chuyển sang mục "Danh sách lớp", học viên được đánh dấu đã vào khoá.
 */

const mssql = require("mssql");
const connectSQL = require("../configs/sql");
const tiepSinh = require("./tiepSinh.service");

const { ensureTables: ensureTiepSinh, TABLE, LOG_TABLE, httpError, trongGiaoDich } = tiepSinh._internal;
const LOP_TABLE = "lop_hoc_du_kien";
const PHIEU_TABLE = "phieu_thu_tiep_sinh";
const DAU_MOI_TABLE = "tiep_sinh_dau_moi";
const TT_LOP = { DU_KIEN: "du_kien", VAO_KHOA: "da_vao_khoa" };
const NHOM_TABLE = "lop_nhom_gv_xe";
// Hạng ô tô (màn "Vào khóa ô tô" tách riêng); còn lại là mô tô (A1, A, A.02...)
const HANG_O_TO = ["B", "B1", "B2", "C", "C1"];
const HANG_O_TO_SQL = HANG_O_TO.map((h) => `'${h}'`).join(",");
const laHangOTo = (hang) => HANG_O_TO.includes(String(hang || "").toUpperCase());
/** Điều kiện SQL theo loại: "oto" | "moto" | khác = tất cả */
const locLoai = (loai, cot) => (loai === "oto" ? `${cot} IN (${HANG_O_TO_SQL})` : loai === "moto" ? `ISNULL(${cot}, '') NOT IN (${HANG_O_TO_SQL})` : "1 = 1");

let _initPromise = null;
function ensureTables() {
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    await ensureTiepSinh();
    const pool = await connectSQL();
    await pool.request().query(`
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${LOP_TABLE}')
      BEGIN
        CREATE TABLE ${LOP_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          hang NVARCHAR(20) NOT NULL,
          khoa NVARCHAR(50) NOT NULL,
          ngay_khai_giang DATE NULL,
          co_so NVARCHAR(255) NULL,
          suc_chua INT NOT NULL DEFAULT 40,
          ghi_chu NVARCHAR(500) NULL,
          trang_thai VARCHAR(20) NOT NULL DEFAULT '${TT_LOP.DU_KIEN}',
          nguoi_tao NVARCHAR(255) NULL,
          created_at DATETIME NOT NULL DEFAULT GETDATE(),
          vao_khoa_at DATETIME NULL,
          nguoi_vao_khoa NVARCHAR(255) NULL
        );
      END
      -- Cột lop_id / xep_lop_at / nhom_id / thoi_gian_kham của hồ sơ: thêm ở tiepSinh.service (bảng gốc + VIEW gộp)
      -- Nhóm GV – xe của lớp (Vào khóa ô tô / tiến độ đào tạo): xe = xe tập lái chính, xe_b1 = xe số tự động đi kèm (hạng B2, C1)
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${NHOM_TABLE}')
      BEGIN
        CREATE TABLE ${NHOM_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          lop_id INT NOT NULL,
          stt INT NOT NULL,
          giao_vien NVARCHAR(255) NULL,
          xe NVARCHAR(50) NULL,
          created_at DATETIME NOT NULL DEFAULT GETDATE()
        );
        CREATE INDEX IX_${NHOM_TABLE}_lop ON ${NHOM_TABLE}(lop_id);
      END
      IF COL_LENGTH('${NHOM_TABLE}', 'xe_b1') IS NULL ALTER TABLE ${NHOM_TABLE} ADD xe_b1 NVARCHAR(50) NULL;
      IF COL_LENGTH('${DAU_MOI_TABLE}', 'dien_thoai') IS NULL ALTER TABLE ${DAU_MOI_TABLE} ADD dien_thoai VARCHAR(20) NULL;
      -- Quản lý đầu mối: mã ĐMxxx, NV phụ trách, ghi chú, hạn thu dự kiến
      IF COL_LENGTH('${DAU_MOI_TABLE}', 'ma') IS NULL ALTER TABLE ${DAU_MOI_TABLE} ADD ma NVARCHAR(20) NULL;
      IF COL_LENGTH('${DAU_MOI_TABLE}', 'nv_phu_trach') IS NULL ALTER TABLE ${DAU_MOI_TABLE} ADD nv_phu_trach NVARCHAR(255) NULL;
      IF COL_LENGTH('${DAU_MOI_TABLE}', 'ghi_chu') IS NULL ALTER TABLE ${DAU_MOI_TABLE} ADD ghi_chu NVARCHAR(500) NULL;
      IF COL_LENGTH('${DAU_MOI_TABLE}', 'han_thu') IS NULL ALTER TABLE ${DAU_MOI_TABLE} ADD han_thu DATE NULL;
      -- Quản lý CTV (cộng tác viên): chỉ đầu mối được thêm làm CTV mới hiện ở màn Quản lý CTV, mã riêng CTVxxx
      IF COL_LENGTH('${DAU_MOI_TABLE}', 'la_ctv') IS NULL ALTER TABLE ${DAU_MOI_TABLE} ADD la_ctv BIT NOT NULL CONSTRAINT DF_ts_dau_moi_la_ctv DEFAULT 0;
      IF COL_LENGTH('${DAU_MOI_TABLE}', 'ma_ctv') IS NULL ALTER TABLE ${DAU_MOI_TABLE} ADD ma_ctv NVARCHAR(20) NULL;
      -- Khai giảng: thông tin lớp + công việc chuẩn bị
      IF COL_LENGTH('${LOP_TABLE}', 'nguoi_phu_trach') IS NULL ALTER TABLE ${LOP_TABLE} ADD nguoi_phu_trach NVARCHAR(255) NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'phong_hoc') IS NULL ALTER TABLE ${LOP_TABLE} ADD phong_hoc NVARCHAR(255) NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'xe_thuc_hanh') IS NULL ALTER TABLE ${LOP_TABLE} ADD xe_thuc_hanh NVARCHAR(255) NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'giao_vien') IS NULL ALTER TABLE ${LOP_TABLE} ADD giao_vien NVARCHAR(255) NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'si_so_toi_thieu') IS NULL ALTER TABLE ${LOP_TABLE} ADD si_so_toi_thieu INT NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'cv_xe') IS NULL ALTER TABLE ${LOP_TABLE} ADD cv_xe BIT NOT NULL DEFAULT 0;
      IF COL_LENGTH('${LOP_TABLE}', 'cv_giao_vien') IS NULL ALTER TABLE ${LOP_TABLE} ADD cv_giao_vien BIT NOT NULL DEFAULT 0;
      IF COL_LENGTH('${LOP_TABLE}', 'cv_tai_lieu') IS NULL ALTER TABLE ${LOP_TABLE} ADD cv_tai_lieu BIT NOT NULL DEFAULT 0;
      IF COL_LENGTH('${LOP_TABLE}', 'khai_giang_at') IS NULL ALTER TABLE ${LOP_TABLE} ADD khai_giang_at DATETIME NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'nguoi_khai_giang') IS NULL ALTER TABLE ${LOP_TABLE} ADD nguoi_khai_giang NVARCHAR(255) NULL;
    `);
    await pool.request().query(`
      -- (VIEW gộp có trigger: không UPDATE kèm JOIN -> dùng truy vấn con)
      UPDATE ${TABLE} SET khai_giang_at = (SELECT l.khai_giang_at FROM ${LOP_TABLE} l WHERE l.id = lop_id)
      WHERE khai_giang_at IS NULL AND lop_id IN (SELECT id FROM ${LOP_TABLE} WHERE khai_giang_at IS NOT NULL);
    `);
  })().catch((err) => {
    _initPromise = null;
    throw err;
  });
  return _initPromise;
}

// Tiền đã thu + ngày thu đủ (lần thu cuối) của từng hồ sơ
const DA_THU_APPLY = `OUTER APPLY (SELECT ISNULL(SUM(p.so_tien), 0) AS da_thu, MAX(p.created_at) AS lan_thu_cuoi
  FROM ${PHIEU_TABLE} p WITH (NOLOCK) WHERE p.ho_so_id = h.id) t`;
// Đủ điều kiện xếp lớp: kế toán đã thu đủ, chưa bỏ học
// hoặc được nhập thẳng từ "Nhập DS hàng loạt" ở màn Vào khóa (nhap_vao_khoa = 1)
// + không có lần chuyển hạng chênh giá đang chờ kế toán thu thêm / hoàn tiền
const DU_DIEU_KIEN = `h.bo_hoc_at IS NULL AND h.cho_kt_chuyen_hang IS NULL AND (h.nhap_vao_khoa = 1 OR (h.nop_kt_at IS NOT NULL AND h.nop_kt_so_tien IS NOT NULL
  AND t.da_thu > 0 AND t.da_thu >= h.nop_kt_so_tien))`;

// Hạng đào tạo của học viên: hạng A chia 2 loại — A (xe côn tay) và A.02 (xe tay ga, theo loại hình đăng ký)
const HANG_HV = "(CASE WHEN h.loai_hinh LIKE N'%A.02%' THEN 'A.02' ELSE h.hang END)";

const HV_COLUMNS = `h.id, h.ma_ho_so, h.ho_ten, CONVERT(varchar(10), h.ngay_sinh, 23) AS ngay_sinh, h.cccd, h.dien_thoai,
  h.dia_chi, ${HANG_HV} AS hang, h.dau_moi, h.dia_diem_hoc AS co_so, h.nguoi_tiep_nhan, h.lop_id,
  h.loai_hinh, h.khoa_hoc, h.kt_nguoi_duyet, CONVERT(varchar(19), h.thoi_gian_khai, 120) AS thoi_gian_khai,
  CONVERT(varchar(19), t.lan_thu_cuoi, 120) AS ngay_du_dk,
  CONVERT(varchar(19), h.nop_kt_at, 120) AS ngay_nop,
  CONVERT(varchar(19), h.xep_lop_at, 120) AS xep_lop_at, CAST(ISNULL(h.nhap_vao_khoa, 0) AS bit) AS nhap_vao_khoa,
  CASE WHEN h.nop_kt_so_tien IS NOT NULL AND t.da_thu > 0 AND t.da_thu >= h.nop_kt_so_tien THEN 1 ELSE 0 END AS da_thu_du`;

const LOP_COLUMNS = `l.id, l.hang, l.khoa, CONVERT(varchar(10), l.ngay_khai_giang, 23) AS ngay_khai_giang, l.co_so, l.suc_chua,
  l.ghi_chu, l.trang_thai, l.nguoi_tao, CONVERT(varchar(19), l.created_at, 120) AS created_at,
  CONVERT(varchar(19), l.vao_khoa_at, 120) AS vao_khoa_at, l.nguoi_vao_khoa,
  l.nguoi_phu_trach, l.phong_hoc, l.xe_thuc_hanh, l.giao_vien, l.si_so_toi_thieu, l.cv_xe, l.cv_giao_vien, l.cv_tai_lieu,
  CONVERT(varchar(19), l.khai_giang_at, 120) AS khai_giang_at, l.nguoi_khai_giang,
  (SELECT COUNT(*) FROM ${TABLE} x WITH (NOLOCK) WHERE x.lop_id = l.id) AS si_so`;

const chuoi = (v, max = 255) => {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
};

async function layLop(pool, id) {
  const r = await pool.request().input("id", mssql.Int, Number(id))
    .query(`SELECT ${LOP_COLUMNS} FROM ${LOP_TABLE} l WHERE l.id = @id`);
  const lop = r.recordset[0];
  if (!lop) throw httpError(404, "Không tìm thấy lớp");
  return lop;
}

function canDuKien(lop) {
  if (lop.trang_thai !== TT_LOP.DU_KIEN) throw httpError(400, `Lớp ${lop.hang} - ${lop.khoa} đã vào khoá, không thay đổi được nữa`);
}

/** Danh sách lớp: trang_thai = du_kien (mặc định) | da_vao_khoa | tat_ca */
async function danhSachLop(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const tt = query.trang_thai || TT_LOP.DU_KIEN;
  const req = pool.request();
  const where = [];
  if (tt !== "tat_ca") {
    req.input("tt", mssql.VarChar(20), tt);
    where.push("l.trang_thai = @tt");
  }
  if (query.loai) where.push(locLoai(query.loai, "l.hang"));
  const r = await req.query(`SELECT ${LOP_COLUMNS} FROM ${LOP_TABLE} l
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY CASE WHEN l.trang_thai = '${TT_LOP.DU_KIEN}' THEN 0 ELSE 1 END, l.ngay_khai_giang, l.id`);
  return r.recordset;
}

function docLop(body = {}) {
  const hang = chuoi(body.hang, 20);
  const khoa = chuoi(body.khoa, 50);
  if (!hang) throw httpError(400, "Vui lòng chọn hạng");
  if (!khoa) throw httpError(400, "Vui lòng nhập tên khoá (vd K25)");
  const sucChua = parseInt(body.suc_chua, 10);
  if (!sucChua || sucChua < 1 || sucChua > 500) throw httpError(400, "Sức chứa phải từ 1 đến 500 học viên");
  const ngay = chuoi(body.ngay_khai_giang, 10);
  if (ngay && !/^\d{4}-\d{2}-\d{2}$/.test(ngay)) throw httpError(400, "Ngày khai giảng không hợp lệ");
  return { hang: hang.toUpperCase(), khoa, sucChua, ngay, coSo: chuoi(body.co_so), ghiChu: chuoi(body.ghi_chu, 500) };
}

async function taoLop(body = {}, nguoi = null) {
  await ensureTables();
  const d = docLop(body);
  const pool = await connectSQL();
  const r = await pool.request()
    .input("hang", mssql.NVarChar(20), d.hang)
    .input("khoa", mssql.NVarChar(50), d.khoa)
    .input("ngay", mssql.VarChar(10), d.ngay)
    .input("co_so", mssql.NVarChar(255), d.coSo)
    .input("sc", mssql.Int, d.sucChua)
    .input("gc", mssql.NVarChar(500), d.ghiChu)
    .input("nguoi", mssql.NVarChar(255), nguoi)
    .query(`INSERT INTO ${LOP_TABLE} (hang, khoa, ngay_khai_giang, co_so, suc_chua, ghi_chu, nguoi_tao)
            OUTPUT INSERTED.id
            VALUES (@hang, @khoa, CONVERT(date, @ngay, 23), @co_so, @sc, @gc, @nguoi)`);
  return layLop(pool, r.recordset[0].id);
}

async function suaLop(id, body = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await layLop(pool, id);
  canDuKien(lop);
  const d = docLop(body);
  if (d.sucChua < lop.si_so) throw httpError(400, `Lớp đang có ${lop.si_so} học viên, sức chứa không được nhỏ hơn`);
  if (d.hang !== lop.hang && lop.si_so > 0) throw httpError(400, "Lớp đã có học viên, không đổi hạng được");
  await pool.request().input("id", mssql.Int, lop.id)
    .input("hang", mssql.NVarChar(20), d.hang)
    .input("khoa", mssql.NVarChar(50), d.khoa)
    .input("ngay", mssql.VarChar(10), d.ngay)
    .input("co_so", mssql.NVarChar(255), d.coSo)
    .input("sc", mssql.Int, d.sucChua)
    .input("gc", mssql.NVarChar(500), d.ghiChu)
    .query(`UPDATE ${LOP_TABLE} SET hang = @hang, khoa = @khoa, ngay_khai_giang = CONVERT(date, @ngay, 23),
              co_so = @co_so, suc_chua = @sc, ghi_chu = @gc WHERE id = @id`);
  return layLop(pool, lop.id);
}

/** Xoá lớp dự kiến: trả học viên về danh sách đủ điều kiện */
async function xoaLop(id) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await layLop(pool, id);
  canDuKien(lop);
  await trongGiaoDich(async (tx) => {
    await new mssql.Request(tx).input("id", mssql.Int, lop.id)
      .query(`UPDATE ${TABLE} SET lop_id = NULL, xep_lop_at = NULL, nhom_id = NULL WHERE lop_id = @id;
              IF OBJECT_ID('lop_nhom_gv_xe') IS NOT NULL DELETE FROM lop_nhom_gv_xe WHERE lop_id = @id;
              DELETE FROM ${LOP_TABLE} WHERE id = @id`);
  });
  return { id: lop.id };
}

/** Học viên đủ điều kiện, chưa xếp lớp — kèm bộ lọc + số liệu nhanh */
async function duDieuKien(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(query.limit, 10) || 10));
  const req = pool.request();
  const loai = locLoai(query.loai, HANG_HV);
  const loaiLop = locLoai(query.loai, "hang");
  const where = [DU_DIEU_KIEN, "h.lop_id IS NULL", loai];
  if (chuoi(query.search)) {
    req.input("q", mssql.NVarChar(255), `%${chuoi(query.search)}%`);
    where.push("(h.ho_ten LIKE @q OR h.cccd LIKE @q OR h.ma_ho_so LIKE @q OR h.ma_ho_so_cu LIKE @q OR h.dien_thoai LIKE @q)");
  }
  for (const [k, col] of [["co_so", "h.dia_diem_hoc"], ["hang", HANG_HV], ["dau_moi", "h.dau_moi"]]) {
    if (chuoi(query[k])) {
      req.input(k, mssql.NVarChar(255), chuoi(query[k]));
      where.push(`${col} = @${k}`);
    }
  }
  req.input("offset", mssql.Int, (page - 1) * limit).input("limit", mssql.Int, limit);
  const w = where.join(" AND ");
  // Sắp xếp hồ sơ cũ -> mới (theo thời gian khai / mã hồ sơ); mặc định: đóng đủ học phí gần nhất lên đầu
  const cuDenMoi = ["1", "true"].includes(String(query.cu_den_moi));
  const r = await req.query(`
    SELECT COUNT(*) AS total FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE ${w};

    SELECT ${HV_COLUMNS}, h.gplx_hang, h.gplx_so, CONVERT(varchar(10), h.gplx_ngay_cap, 23) AS gplx_ngay_cap, h.kham_suc_khoe, CONVERT(varchar(10), h.ngay_kham, 23) AS ngay_kham, CAST(CASE WHEN h.anh_chan_dung IS NULL OR h.anh_chan_dung = '' THEN 0 ELSE 1 END AS BIT) AS co_anh, CONVERT(varchar(19), h.updated_at, 120) AS updated_at FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY}
    WHERE ${w}
    ORDER BY ${cuDenMoi ? "COALESCE(h.thoi_gian_khai, h.created_at) ASC, h.id ASC" : "t.lan_thu_cuoi DESC, h.id DESC"}
    OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;

    -- Bộ lọc + số liệu nhanh (toàn bộ học viên đủ điều kiện, không theo bộ lọc)
    SELECT DISTINCT h.dia_diem_hoc AS v FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE ${DU_DIEU_KIEN} AND ${loai} AND h.dia_diem_hoc IS NOT NULL;
    SELECT DISTINCT ${HANG_HV} AS v FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE ${DU_DIEU_KIEN} AND ${loai} AND h.hang IS NOT NULL;
    SELECT DISTINCT h.dau_moi AS v FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE ${DU_DIEU_KIEN} AND ${loai} AND h.dau_moi IS NOT NULL;
    SELECT COUNT(*) AS tong,
        SUM(CASE WHEN h.lop_id IS NULL THEN 1 ELSE 0 END) AS chua_xep,
        SUM(CASE WHEN h.lop_id IS NOT NULL THEN 1 ELSE 0 END) AS da_vao_lop,
        (SELECT COUNT(*) FROM ${LOP_TABLE} WHERE trang_thai = '${TT_LOP.VAO_KHOA}' AND ${loaiLop}) AS lop_dang_hoc,
        (SELECT COUNT(*) FROM ${LOP_TABLE} WHERE trang_thai = '${TT_LOP.DU_KIEN}' AND ${loaiLop}) AS lop_du_kien
      FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE ${DU_DIEU_KIEN} AND ${loai};
  `);
  const ds = (i) => r.recordsets[i].map((x) => x.v).filter(Boolean).sort((a, b) => String(a).localeCompare(String(b), "vi"));
  const tk = r.recordsets[5][0] || {};
  const total = r.recordsets[0][0]?.total || 0;
  return {
    data: r.recordsets[1],
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    bo_loc: { co_so: ds(2), hang: ds(3), dau_moi: ds(4) },
    thong_ke: { tong: tk.tong || 0, chua_xep: tk.chua_xep || 0, da_vao_lop: tk.da_vao_lop || 0, lop_dang_hoc: tk.lop_dang_hoc || 0, lop_du_kien: tk.lop_du_kien || 0 },
  };
}

/** Hồ sơ chưa trình kế toán (phai_thu = null): tính tạm số phải thu theo bảng giá hiện tại -> phai_thu_tam = true */
async function phaiThuTam(pool, rows) {
  const chuaChot = rows.filter((h) => h.phai_thu === null || h.phai_thu === undefined).map((h) => h.id);
  if (!chuaChot.length) return rows;
  const { NOP_KT_COLUMNS, rowNopKt, getCauHinh } = tiepSinh._internal;
  const tien = new Map();
  const cfg = await getCauHinh();
  for (let i = 0; i < chuaChot.length; i += 1000) {
    const lo = chuaChot.slice(i, i + 1000);
    const q = pool.request();
    lo.forEach((v, j) => q.input(`i${j}`, mssql.Int, v));
    const x = await q.query(`SELECT ${NOP_KT_COLUMNS} FROM ${TABLE} WITH (NOLOCK) WHERE id IN (${lo.map((_, j) => `@i${j}`).join(",")})`);
    for (const hs of x.recordset) tien.set(hs.id, rowNopKt(hs, cfg).so_tien ?? null);
  }
  return rows.map((h) => (h.phai_thu === null || h.phai_thu === undefined ? { ...h, phai_thu: tien.get(h.id) ?? null, phai_thu_tam: true } : h));
}

async function chiTietLop(id) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await layLop(pool, id);
  const r = await pool.request().input("id", mssql.Int, lop.id).query(`
    SELECT ${HV_COLUMNS}, h.nhom_id, n.stt AS nhom_stt, n.giao_vien, n.xe, n.xe_b1
    FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} LEFT JOIN ${NHOM_TABLE} n WITH (NOLOCK) ON n.id = h.nhom_id
    WHERE h.lop_id = @id ORDER BY ISNULL(n.stt, 9999), h.xep_lop_at, h.id;

    SELECT n.id, n.stt, n.giao_vien, n.xe, n.xe_b1, (SELECT COUNT(*) FROM ${TABLE} x WITH (NOLOCK) WHERE x.nhom_id = n.id) AS so_hv
    FROM ${NHOM_TABLE} n WITH (NOLOCK) WHERE n.lop_id = @id ORDER BY n.stt;`);
  return { lop, hoc_vien: r.recordsets[0], nhom: r.recordsets[1], o_to: laHangOTo(lop.hang) };
}

/** Thêm học viên vào lớp (chọn trong danh sách hoặc quét QR). Lớp ô tô chỉ thêm qua màn Vào khóa ô tô (opts.oto) */
async function themVaoLop(id, ids = [], nguoi = null, opts = {}) {
  await ensureTables();
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Boolean))];
  if (!list.length) throw httpError(400, "Chưa chọn học viên");
  const pool = await connectSQL();
  const lop = await layLop(pool, id);
  canDuKien(lop);
  if (laHangOTo(lop.hang) && !opts.oto) throw httpError(400, `Lớp ${lop.hang} - ${lop.khoa} là lớp ô tô — xếp học viên theo giáo viên ở màn Vào khóa ô tô`);

  const req = pool.request();
  list.forEach((v, i) => req.input(`i${i}`, mssql.Int, v));
  const r = await req.query(`SELECT h.id, h.ma_ho_so, h.ho_ten, ${HANG_HV} AS hang, h.lop_id, h.bo_hoc_at, h.nop_kt_so_tien, t.da_thu,
      CASE WHEN ${DU_DIEU_KIEN} THEN 1 ELSE 0 END AS du_dk
    FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE h.id IN (${list.map((_, i) => `@i${i}`).join(",")})`);
  const loi = [];
  for (const hv of r.recordset) {
    const ten = `${hv.ho_ten} (${hv.ma_ho_so})`;
    if (!hv.du_dk) loi.push(`${ten} chưa đủ điều kiện (chưa đóng đủ học phí, đang chờ kế toán xử lý chuyển hạng hoặc đã bỏ học)`);
    else if (hv.lop_id === lop.id) loi.push(`${ten} đã ở trong lớp này`);
    else if (hv.lop_id) loi.push(`${ten} đã được xếp vào lớp khác`);
    else if (String(hv.hang || "").toUpperCase() !== lop.hang) loi.push(`${ten} học hạng ${hv.hang || "—"}, không khớp lớp hạng ${lop.hang}`);
  }
  if (r.recordset.length < list.length) loi.push("Có học viên không tồn tại");
  if (loi.length) throw httpError(400, loi.join("; "));
  if (lop.si_so + list.length > lop.suc_chua) {
    throw httpError(400, `Lớp chỉ còn ${Math.max(0, lop.suc_chua - lop.si_so)} chỗ trống (sức chứa ${lop.suc_chua})`);
  }

  await trongGiaoDich(async (tx, log) => {
    const u = new mssql.Request(tx).input("lop", mssql.Int, lop.id);
    list.forEach((v, i) => u.input(`i${i}`, mssql.Int, v));
    await u.query(`UPDATE ${TABLE} SET lop_id = @lop, xep_lop_at = GETDATE()
                   WHERE lop_id IS NULL AND id IN (${list.map((_, i) => `@i${i}`).join(",")})`);
    for (const hvId of list) await log(hvId, "xep_lop", `Xếp vào lớp dự kiến ${lop.hang} - ${lop.khoa}`, nguoi);
  });
  return chiTietLop(lop.id);
}

/** Tra cứu hồ sơ theo mã (nội dung QR = mã hồ sơ) để xem lại trước khi đưa vào lớp */
async function traCuu(ma) {
  await ensureTables();
  const maHs = chuoi(ma, 50);
  if (!maHs) throw httpError(400, "Không đọc được mã hồ sơ");
  const pool = await connectSQL();
  const r = await pool.request().input("ma", mssql.VarChar(50), maHs).query(`
    SELECT TOP 1 ${HV_COLUMNS}, h.kham_suc_khoe, CONVERT(varchar(10), h.ngay_kham, 23) AS ngay_kham,
      CONVERT(varchar(16), h.thoi_gian_kham, 120) AS thoi_gian_kham, dm.dien_thoai AS dau_moi_sdt,
      h.nop_kt_so_tien AS phai_thu, t.da_thu, h.bo_hoc_at,
      CASE WHEN ${DU_DIEU_KIEN} THEN 1 ELSE 0 END AS du_dk,
      l.hang AS lop_hang, l.khoa AS lop_khoa
    FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY}
    LEFT JOIN ${DAU_MOI_TABLE} dm WITH (NOLOCK) ON dm.ten = h.dau_moi
    LEFT JOIN ${LOP_TABLE} l WITH (NOLOCK) ON l.id = h.lop_id
    -- mã cũ (QR in trước khi đổi định dạng); mã TS thiếu gạch -> thêm gạch
    WHERE h.ma_ho_so = @ma OR h.ma_ho_so_cu = @ma OR (@ma LIKE 'TS[0-9]%' AND h.ma_ho_so = STUFF(@ma, 3, 0, '-'))`);
  const hv = r.recordset[0];
  if (!hv) throw httpError(404, `Không tìm thấy hồ sơ mã ${maHs}`);
  let canh_bao = null;
  if (hv.bo_hoc_at) canh_bao = "Học viên đã bỏ học";
  else if (!hv.du_dk) canh_bao = hv.phai_thu === null || !hv.da_thu ? "Học viên chưa đóng học phí" : "Học viên chưa đóng đủ học phí";
  else if (hv.lop_id) canh_bao = `Học viên đã được xếp vào lớp ${hv.lop_hang} - ${hv.lop_khoa}`;
  return { ...hv, du_dk: !!hv.du_dk, canh_bao };
}

// ─── Quản lý đầu mối ─────────────────────────────
const MAC_DINH_DM = "TT";
const DM_INFO = `ISNULL(dm.ma_ctv, dm.ma) AS ma, dm.la_ctv, dm.ten, dm.dien_thoai, dm.nv_phu_trach, dm.ghi_chu, CONVERT(varchar(10), dm.han_thu, 23) AS han_thu, dm.so_lan`;
// HV còn nợ học phí: chưa bỏ học và (chưa thu đồng nào, hoặc thu chưa đủ số đã chốt)
const CHUA_THU_SQL = "h.bo_hoc_at IS NULL AND (t.da_thu = 0 OR (h.nop_kt_so_tien IS NOT NULL AND t.da_thu < h.nop_kt_so_tien))";

/** Đầu mối có trong hồ sơ nhưng chưa có trong danh sách -> thêm vào; cấp mã ĐMxxx cho đầu mối chưa có mã */
async function chuanHoaDauMoi(pool) {
  await pool.request().query(`
    INSERT INTO ${DAU_MOI_TABLE} (ten, so_lan)
      SELECT DISTINCT h.dau_moi, 0 FROM ${TABLE} h WITH (NOLOCK)
      WHERE h.dau_moi IS NOT NULL AND LTRIM(RTRIM(h.dau_moi)) <> ''
        AND NOT EXISTS (SELECT 1 FROM ${DAU_MOI_TABLE} d WHERE d.ten = h.dau_moi);
    UPDATE ${DAU_MOI_TABLE} SET ma = N'ĐM000' WHERE ten = N'${MAC_DINH_DM}' AND ma IS NULL;
    IF EXISTS (SELECT 1 FROM ${DAU_MOI_TABLE} WHERE ma IS NULL)
    BEGIN
      DECLARE @max INT = (SELECT ISNULL(MAX(TRY_CAST(SUBSTRING(ma, 3, 10) AS INT)), 0) FROM ${DAU_MOI_TABLE} WHERE ma IS NOT NULL);
      WITH x AS (SELECT ten, ROW_NUMBER() OVER (ORDER BY updated_at, ten) AS rn FROM ${DAU_MOI_TABLE} WHERE ma IS NULL)
      UPDATE d SET ma = N'ĐM' + RIGHT('000' + CAST(@max + x.rn AS varchar(10)), CASE WHEN @max + x.rn > 999 THEN 4 ELSE 3 END)
      FROM ${DAU_MOI_TABLE} d JOIN x ON x.ten = d.ten;
    END`);
}

/** Danh sách đầu mối + số HV / số HV chưa thu (cột trái màn Quản lý đầu mối) */
async function danhSachDauMoi() {
  await ensureTables();
  const pool = await connectSQL();
  await chuanHoaDauMoi(pool);
  const r = await pool.request().query(`
    WITH hv AS (
      SELECT h.dau_moi, COUNT(*) AS tong,
        SUM(CASE WHEN ${CHUA_THU_SQL} THEN 1 ELSE 0 END) AS chua_thu,
        SUM(CASE WHEN ${DU_DIEU_KIEN} AND h.lop_id IS NULL THEN 1 ELSE 0 END) AS cho_xep,
        SUM(CASE WHEN h.lop_id IS NOT NULL THEN 1 ELSE 0 END) AS da_xep
      FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE h.dau_moi IS NOT NULL GROUP BY h.dau_moi
    )
    SELECT ${DM_INFO}, ISNULL(hv.tong, 0) AS tong, ISNULL(hv.chua_thu, 0) AS chua_thu,
      ISNULL(hv.cho_xep, 0) AS cho_xep, ISNULL(hv.da_xep, 0) AS da_xep
    FROM ${DAU_MOI_TABLE} dm LEFT JOIN hv ON hv.dau_moi = dm.ten
    WHERE dm.la_ctv = 1
    ORDER BY ISNULL(hv.tong, 0) DESC, dm.ma_ctv;

    SELECT DISTINCT v FROM (
      SELECT nv_phu_trach AS v FROM ${DAU_MOI_TABLE} UNION SELECT nguoi_tiep_nhan FROM ${TABLE} WITH (NOLOCK)
    ) x WHERE v IS NOT NULL AND LTRIM(RTRIM(v)) <> '' ORDER BY v;`);
  return { data: r.recordsets[0], goi_y_nv: r.recordsets[1].map((x) => x.v) };
}

const trangThaiThuDm = (h) => (h.bo_hoc_at ? "bo_hoc"
  : h.da_thu > 0 && (h.phai_thu === null || h.da_thu >= h.phai_thu) ? "da_thu"
    : h.da_thu > 0 ? "thu_thieu" : "chua_thu");
const trangThaiDaoTao = (h) => (h.bo_hoc_at ? "bo_hoc"
  : h.lop_id ? (h.khai_giang_at ? "dang_hoc" : h.lop_trang_thai === TT_LOP.VAO_KHOA ? "da_vao_khoa" : "da_xep_lop")
    : h.du_dk ? "cho_xep_lop" : "dau_moi");

/** Chi tiết 1 đầu mối: thông tin + học viên (thu phí, đào tạo) + lịch sử phiếu thu */
async function chiTietDauMoi(ten) {
  await ensureTables();
  const tenDm = chuoi(ten);
  if (!tenDm) throw httpError(400, "Thiếu tên đầu mối");
  const pool = await connectSQL();
  await chuanHoaDauMoi(pool);
  const r = await pool.request().input("ten", mssql.NVarChar(255), tenDm).query(`
    SELECT ${DM_INFO} FROM ${DAU_MOI_TABLE} dm WHERE dm.ten = @ten;

    SELECT ${HV_COLUMNS}, h.bo_hoc_at, h.nop_kt_at, h.nop_kt_so_tien AS phai_thu, t.da_thu,
      CAST(CASE WHEN h.anh_chan_dung IS NULL OR h.anh_chan_dung = '' THEN 0 ELSE 1 END AS BIT) AS co_anh, CONVERT(varchar(19), h.updated_at, 120) AS updated_at,
      CONVERT(varchar(19), h.khai_giang_at, 120) AS khai_giang_at,
      CASE WHEN ${DU_DIEU_KIEN} THEN 1 ELSE 0 END AS du_dk, l.hang AS lop_hang, l.khoa AS lop_khoa, l.trang_thai AS lop_trang_thai
    FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY}
    LEFT JOIN ${LOP_TABLE} l WITH (NOLOCK) ON l.id = h.lop_id
    WHERE h.dau_moi = @ten
    ORDER BY COALESCE(h.thoi_gian_khai, h.created_at) DESC, h.id DESC;

    SELECT TOP 500 p.id, p.so_phieu, p.so_tien, p.hinh_thuc, p.ghi_chu, p.nguoi_thu, CONVERT(varchar(19), p.created_at, 120) AS created_at,
      h.id AS ho_so_id, h.ma_ho_so, h.ho_ten
    FROM ${PHIEU_TABLE} p WITH (NOLOCK) JOIN ${TABLE} h WITH (NOLOCK) ON h.id = p.ho_so_id
    WHERE h.dau_moi = @ten ORDER BY p.created_at DESC, p.id DESC;`);
  const dm = r.recordsets[0][0];
  if (!dm) throw httpError(404, `Không tìm thấy đầu mối ${tenDm}`);

  // HV chưa trình kế toán: chưa chốt số phải thu -> tính tạm theo bảng giá hiện tại
  const rows = await phaiThuTam(pool, r.recordsets[1]);
  const hocVien = rows.map((h) => {
    const daThu = Number(h.da_thu || 0);
    const conLai = h.bo_hoc_at || h.phai_thu === null ? 0 : Math.max(0, Number(h.phai_thu) - daThu);
    return {
      ...h, du_dk: !!h.du_dk, da_thu: daThu, con_lai: conLai,
      lop: h.lop_id ? `${h.lop_hang} - ${h.lop_khoa}` : null,
      trang_thai_thu: trangThaiThuDm({ ...h, da_thu: daThu }), trang_thai_dao_tao: trangThaiDaoTao(h),
    };
  });
  const dem = (f) => hocVien.filter(f).length;
  return {
    dau_moi: dm,
    thong_ke: {
      tong: hocVien.length,
      da_thu: dem((h) => h.trang_thai_thu === "da_thu"),
      chua_thu: dem((h) => ["chua_thu", "thu_thieu"].includes(h.trang_thai_thu)),
      bo_hoc: dem((h) => h.trang_thai_thu === "bo_hoc"),
      tien_con_thu: hocVien.reduce((s, h) => s + h.con_lai, 0),
      tien_da_thu: hocVien.reduce((s, h) => s + h.da_thu, 0),
    },
    hoc_vien: hocVien,
    giao_dich: r.recordsets[2],
  };
}

/** Thêm / sửa CTV: tên, SĐT, NV phụ trách, ghi chú, hạn thu (đổi tên -> cập nhật luôn hồ sơ đang dùng tên cũ).
 *  Tên trùng 1 đầu mối đã có (chưa là CTV) -> đánh dấu đầu mối đó là CTV, giữ nguyên học viên của họ. */
async function luuDauMoi(body = {}) {
  await ensureTables();
  const ten = chuoi(String(body.ten || "").replace(/\s+/g, " "));
  if (!ten) throw httpError(400, "Vui lòng nhập tên đầu mối");
  const tenCu = chuoi(body.ten_cu);
  if (tenCu === MAC_DINH_DM && ten !== tenCu) throw httpError(400, "Không đổi tên được đầu mối mặc định TT");
  const han = chuoi(body.han_thu, 10);
  if (han && !/^\d{4}-\d{2}-\d{2}$/.test(han)) throw httpError(400, "Hạn thu không hợp lệ");
  const pool = await connectSQL();
  if (!tenCu || tenCu !== ten) {
    const trung = await pool.request().input("ten", mssql.NVarChar(255), ten).query(`SELECT la_ctv FROM ${DAU_MOI_TABLE} WHERE ten = @ten`);
    const daCo = trung.recordset[0];
    if (daCo && (tenCu || daCo.la_ctv)) throw httpError(400, daCo.la_ctv ? `CTV "${ten}" đã có` : `Tên "${ten}" đang là đầu mối khác, không đổi tên trùng được`);
  }
  await trongGiaoDich(async (tx) => {
    await new mssql.Request(tx).input("ten", mssql.NVarChar(255), ten).input("cu", mssql.NVarChar(255), tenCu)
      .input("sdt", mssql.VarChar(20), chuoi(String(body.dien_thoai || "").replace(/[^\d+]/g, ""), 20))
      .input("nv", mssql.NVarChar(255), chuoi(body.nv_phu_trach))
      .input("gc", mssql.NVarChar(500), chuoi(body.ghi_chu, 500))
      .input("han", mssql.VarChar(10), han)
      .query(`
        IF @cu IS NOT NULL AND @cu <> @ten
        BEGIN
          UPDATE ${DAU_MOI_TABLE} SET ten = @ten WHERE ten = @cu;
          UPDATE ${TABLE} SET dau_moi = @ten WHERE dau_moi = @cu;
          -- bảng giá riêng của CTV đi theo tên mới
          IF COL_LENGTH('bang_gia_hoc_phi', 'dau_moi') IS NOT NULL UPDATE bang_gia_hoc_phi SET dau_moi = @ten WHERE dau_moi = @cu;
          IF COL_LENGTH('bang_gia_hoc_phi_lich_su', 'dau_moi') IS NOT NULL UPDATE bang_gia_hoc_phi_lich_su SET dau_moi = @ten WHERE dau_moi = @cu;
        END
        MERGE ${DAU_MOI_TABLE} t USING (SELECT ISNULL(@ten, '') AS ten) s ON t.ten = s.ten
        WHEN MATCHED THEN UPDATE SET -- thêm mới trùng tên đầu mối đã có: ô để trống thì giữ thông tin cũ
          dien_thoai = CASE WHEN @cu IS NULL THEN ISNULL(@sdt, t.dien_thoai) ELSE @sdt END,
          nv_phu_trach = CASE WHEN @cu IS NULL THEN ISNULL(@nv, t.nv_phu_trach) ELSE @nv END,
          ghi_chu = CASE WHEN @cu IS NULL THEN ISNULL(@gc, t.ghi_chu) ELSE @gc END,
          han_thu = CASE WHEN @cu IS NULL THEN ISNULL(CONVERT(date, @han, 23), t.han_thu) ELSE CONVERT(date, @han, 23) END,
          la_ctv = 1, updated_at = GETDATE()
        WHEN NOT MATCHED THEN INSERT (ten, so_lan, dien_thoai, nv_phu_trach, ghi_chu, han_thu, la_ctv) VALUES (@ten, 0, @sdt, @nv, @gc, CONVERT(date, @han, 23), 1);
        -- cấp mã CTVxxx cho CTV mới
        IF EXISTS (SELECT 1 FROM ${DAU_MOI_TABLE} WHERE ten = @ten AND ma_ctv IS NULL)
          UPDATE ${DAU_MOI_TABLE} SET ma_ctv = N'CTV' + RIGHT('000' + CAST(n AS varchar(10)), CASE WHEN n > 999 THEN 4 ELSE 3 END)
          FROM (SELECT ISNULL(MAX(TRY_CAST(SUBSTRING(ma_ctv, 4, 10) AS INT)), 0) + 1 AS n FROM ${DAU_MOI_TABLE} WITH (UPDLOCK, HOLDLOCK) WHERE ma_ctv IS NOT NULL) x
          WHERE ten = @ten;`);
  });
  return chiTietDauMoi(ten);
}

/** Bỏ 1 người khỏi danh sách CTV (học viên vẫn giữ đầu mối cũ; thêm lại sau thì giữ nguyên mã CTV) */
async function boCtv(body = {}) {
  await ensureTables();
  const ten = chuoi(body.ten);
  if (!ten) throw httpError(400, "Thiếu tên CTV");
  const pool = await connectSQL();
  const r = await pool.request().input("ten", mssql.NVarChar(255), ten)
    .query(`UPDATE ${DAU_MOI_TABLE} SET la_ctv = 0, updated_at = GETDATE() WHERE ten = @ten AND la_ctv = 1; SELECT @@ROWCOUNT AS n;`);
  if (!r.recordset[0].n) throw httpError(404, `Không tìm thấy CTV ${ten}`);
  return { ten };
}

/** Đổi đầu mối cho nhiều học viên (để trống = về đầu mối mặc định TT, tức "xoá khỏi đầu mối") */
async function doiDauMoi(body = {}, nguoi = null) {
  await ensureTables();
  const list = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean))];
  if (!list.length) throw httpError(400, "Chưa chọn học viên");
  const ten = chuoi(String(body.dau_moi || "").replace(/\s+/g, " ")) || MAC_DINH_DM;
  await trongGiaoDich(async (tx, log) => {
    const u = new mssql.Request(tx).input("ten", mssql.NVarChar(255), ten);
    list.forEach((v, i) => u.input(`i${i}`, mssql.Int, v));
    const r = await u.query(`
      IF NOT EXISTS (SELECT 1 FROM ${DAU_MOI_TABLE} WHERE ten = @ten) INSERT INTO ${DAU_MOI_TABLE} (ten, so_lan) VALUES (@ten, 0);
      DECLARE @o TABLE (id INT, cu NVARCHAR(255));
      UPDATE ${TABLE} SET dau_moi = @ten OUTPUT INSERTED.id, DELETED.dau_moi INTO @o
      WHERE id IN (${list.map((_, i) => `@i${i}`).join(",")}) AND ISNULL(dau_moi, '') <> @ten;
      SELECT id, cu FROM @o;`);
    for (const x of r.recordset) await log(x.id, "doi_dau_moi", `Đổi đầu mối: ${x.cu || "—"} → ${ten}`, nguoi);
  });
  return { so_hv: list.length, dau_moi: ten };
}

/** Xác nhận sau khi quét QR: lưu thời gian khám sức khoẻ (nếu có) rồi đưa vào lớp */
async function quetQr(id, ma, nguoi = null, body = {}) {
  const hv = await traCuu(ma);
  const tgk = chuoi(body.thoi_gian_kham, 16);
  if (tgk && !/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(tgk)) throw httpError(400, "Thời gian khám sức khoẻ không hợp lệ");
  const kq = await themVaoLop(id, [hv.id], nguoi);
  if (tgk && tgk !== hv.thoi_gian_kham) {
    const pool = await connectSQL();
    await pool.request().input("id", mssql.Int, hv.id).input("t", mssql.VarChar(16), tgk)
      .query(`UPDATE ${TABLE} SET thoi_gian_kham = CONVERT(datetime, @t, 120) WHERE id = @id`);
  }
  return { ...kq, vua_them: kq.hoc_vien.find((h) => h.id === hv.id) };
}

async function boKhoiLop(id, ids = [], nguoi = null) {
  await ensureTables();
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Boolean))];
  if (!list.length) throw httpError(400, "Chưa chọn học viên");
  const pool = await connectSQL();
  const lop = await layLop(pool, id);
  canDuKien(lop);
  await trongGiaoDich(async (tx, log) => {
    const u = new mssql.Request(tx).input("lop", mssql.Int, lop.id);
    list.forEach((v, i) => u.input(`i${i}`, mssql.Int, v));
    await u.query(`UPDATE ${TABLE} SET lop_id = NULL, xep_lop_at = NULL, nhom_id = NULL
                   WHERE lop_id = @lop AND id IN (${list.map((_, i) => `@i${i}`).join(",")})`);
    for (const hvId of list) await log(hvId, "bo_xep_lop", `Bỏ khỏi lớp dự kiến ${lop.hang} - ${lop.khoa}`, nguoi);
  });
  return chiTietLop(lop.id);
}

/** Vào khoá: chốt lớp, chuyển sang "Danh sách lớp" */
async function vaoKhoa(id, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await layLop(pool, id);
  canDuKien(lop);
  if (!lop.si_so) throw httpError(400, "Lớp chưa có học viên nào");
  await trongGiaoDich(async (tx, log) => {
    const req = new mssql.Request(tx).input("id", mssql.Int, lop.id).input("nguoi", mssql.NVarChar(255), nguoi);
    const r = await req.query(`
      UPDATE ${LOP_TABLE} SET trang_thai = '${TT_LOP.VAO_KHOA}', vao_khoa_at = GETDATE(), nguoi_vao_khoa = @nguoi WHERE id = @id;
      DECLARE @o TABLE (id INT);
      UPDATE ${TABLE} SET da_vao_khoa = 1 OUTPUT INSERTED.id INTO @o WHERE lop_id = @id;
      SELECT id FROM @o;`);
    for (const { id: hvId } of r.recordset) await log(hvId, "vao_khoa", `Vào khoá ${lop.hang} - ${lop.khoa}`, nguoi);
  });
  return chiTietLop(lop.id);
}

// ─── Khai giảng ─────────────────────────────

/** Sĩ số tối thiểu để khai giảng: nhập riêng cho lớp, mặc định 90% sức chứa */
const nguongSiSo = (l) => l.si_so_toi_thieu || Math.ceil((l.suc_chua || 0) * 0.9);

function congViec(l) {
  return [
    { key: "hoc_vien", label: "Danh sách học viên", done: l.si_so >= nguongSiSo(l), cho: `Chưa đủ sĩ số (${l.si_so}/${nguongSiSo(l)})` },
    { key: "phong_hoc", label: "Phòng học", done: !!l.phong_hoc, cho: "Chưa xếp phòng" },
    { key: "xe", label: "Xe thực hành", done: !!l.cv_xe && !!l.xe_thuc_hanh, cho: "Chưa xác nhận" },
    { key: "giao_vien", label: "Giáo viên giảng dạy", done: !!l.cv_giao_vien && !!l.giao_vien, cho: "Chưa phân công" },
    { key: "tai_lieu", label: "Tài liệu lớp học", done: !!l.cv_tai_lieu, cho: "Chưa chuẩn bị" },
  ];
}

function rowKhaiGiang(l) {
  const nguong = nguongSiSo(l);
  return {
    ...l,
    cv_xe: !!l.cv_xe,
    cv_giao_vien: !!l.cv_giao_vien,
    cv_tai_lieu: !!l.cv_tai_lieu,
    nguong_si_so: nguong,
    ty_le: l.suc_chua ? Math.round((l.si_so / l.suc_chua) * 100) : 0,
    trang_thai_kg: l.khai_giang_at ? "da_khai_giang" : l.si_so >= nguong ? "san_sang" : "cho_si_so",
    cong_viec: congViec(l),
  };
}

/** Tất cả lớp (dự kiến + đã vào khoá + đã khai giảng) kèm trạng thái khai giảng + số liệu */
async function danhSachKhaiGiang(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  // Ô tô: sắp theo thời gian tạo khoá (mới tạo trước); mô tô giữ theo ngày khai giảng
  const r = await pool.request().query(`SELECT ${LOP_COLUMNS} FROM ${LOP_TABLE} l ORDER BY ${query.loai === "oto" ? "l.created_at DESC, l.id DESC" : "l.ngay_khai_giang, l.id"}`);
  // Khai giảng tách 2 màn: loai = "oto" | "moto" -> chỉ lớp của loại xe đó (số liệu cũng tính riêng)
  const all = r.recordset.map(rowKhaiGiang)
    .filter((l) => (query.loai === "oto" ? laHangOTo(l.hang) : query.loai === "moto" ? !laHangOTo(l.hang) : true));
  const q = String(query.search || "").trim().toLowerCase();
  const hang = chuoi(query.hang, 20);
  const thang = chuoi(query.thang, 7); // YYYY-MM
  const data = all.filter(
    (l) =>
      (!hang || l.hang === hang) &&
      (!thang || String(l.ngay_khai_giang || "").startsWith(thang)) &&
      (!q || [`${l.hang} - ${l.khoa}`, l.nguoi_phu_trach, l.co_so, l.phong_hoc].some((v) => String(v || "").toLowerCase().includes(q))),
  );
  const chuaKg = all.filter((l) => !l.khai_giang_at);
  return {
    data,
    hang: [...new Set(all.map((l) => l.hang))].sort(),
    thong_ke: {
      lop_tam: chuaKg.length,
      hoc_vien: all.reduce((s, l) => s + l.si_so, 0),
      san_sang: chuaKg.filter((l) => l.trang_thai_kg === "san_sang").length,
      cho_si_so: chuaKg.filter((l) => l.trang_thai_kg === "cho_si_so").length,
      da_khai_giang: all.length - chuaKg.length,
    },
  };
}

function docKhaiGiang(body = {}) {
  const raw = body.si_so_toi_thieu;
  const ssMin = raw === null || raw === "" || raw === undefined ? null : parseInt(raw, 10);
  if (ssMin !== null && (!ssMin || ssMin < 1)) throw httpError(400, "Sĩ số tối thiểu không hợp lệ");
  return {
    ssMin,
    phuTrach: chuoi(body.nguoi_phu_trach),
    phong: chuoi(body.phong_hoc),
    xe: chuoi(body.xe_thuc_hanh),
    gv: chuoi(body.giao_vien),
    cvXe: body.cv_xe ? 1 : 0,
    cvGv: body.cv_giao_vien ? 1 : 0,
    cvTl: body.cv_tai_lieu ? 1 : 0,
  };
}

async function luuKhaiGiang(pool, id, body, lop) {
  const d = docLop(body);
  const k = docKhaiGiang(body);
  if (lop) {
    if (d.sucChua < lop.si_so) throw httpError(400, `Lớp đang có ${lop.si_so} học viên, sức chứa không được nhỏ hơn`);
    if (d.hang !== lop.hang && lop.si_so > 0) throw httpError(400, "Lớp đã có học viên, không đổi hạng được");
  }
  if (k.ssMin !== null && k.ssMin > d.sucChua) throw httpError(400, "Sĩ số tối thiểu không được lớn hơn sức chứa");
  await pool.request().input("id", mssql.Int, id)
    .input("hang", mssql.NVarChar(20), d.hang)
    .input("khoa", mssql.NVarChar(50), d.khoa)
    .input("ngay", mssql.VarChar(10), d.ngay)
    .input("co_so", mssql.NVarChar(255), d.coSo)
    .input("sc", mssql.Int, d.sucChua)
    .input("gc", mssql.NVarChar(500), d.ghiChu)
    .input("ssmin", mssql.Int, k.ssMin)
    .input("pt", mssql.NVarChar(255), k.phuTrach)
    .input("ph", mssql.NVarChar(255), k.phong)
    .input("xe", mssql.NVarChar(255), k.xe)
    .input("gv", mssql.NVarChar(255), k.gv)
    .input("cvxe", mssql.Bit, k.cvXe)
    .input("cvgv", mssql.Bit, k.cvGv)
    .input("cvtl", mssql.Bit, k.cvTl)
    .query(`UPDATE ${LOP_TABLE} SET hang = @hang, khoa = @khoa, ngay_khai_giang = CONVERT(date, @ngay, 23), co_so = @co_so,
              suc_chua = @sc, ghi_chu = @gc, si_so_toi_thieu = @ssmin, nguoi_phu_trach = @pt, phong_hoc = @ph,
              xe_thuc_hanh = @xe, giao_vien = @gv, cv_xe = @cvxe, cv_giao_vien = @cvgv, cv_tai_lieu = @cvtl
            WHERE id = @id`);
}

async function taoLopKhaiGiang(body = {}, nguoi = null) {
  await ensureTables();
  docKhaiGiang(body);
  const lop = await taoLop(body, nguoi);
  const pool = await connectSQL();
  await luuKhaiGiang(pool, lop.id, body, null);
  return rowKhaiGiang(await layLop(pool, lop.id));
}

async function suaKhaiGiang(id, body = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await layLop(pool, id);
  if (lop.khai_giang_at) throw httpError(400, `Lớp ${lop.hang} - ${lop.khoa} đã khai giảng, không sửa được nữa`);
  await luuKhaiGiang(pool, lop.id, body, lop);
  return rowKhaiGiang(await layLop(pool, lop.id));
}

/** Khai giảng: đủ công việc chuẩn bị -> chốt lớp (vào khoá nếu chưa) + đánh dấu đã khai giảng */
async function khaiGiang(id, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = rowKhaiGiang(await layLop(pool, id));
  if (lop.khai_giang_at) throw httpError(400, `Lớp ${lop.hang} - ${lop.khoa} đã khai giảng`);
  const thieu = lop.cong_viec.filter((c) => !c.done);
  if (thieu.length) throw httpError(400, `Chưa đủ điều kiện khai giảng: ${thieu.map((c) => `${c.label} (${c.cho.toLowerCase()})`).join("; ")}`);
  await trongGiaoDich(async (tx, log) => {
    const r = await new mssql.Request(tx).input("id", mssql.Int, lop.id).input("nguoi", mssql.NVarChar(255), nguoi).query(`
      UPDATE ${LOP_TABLE} SET khai_giang_at = GETDATE(), nguoi_khai_giang = @nguoi,
        trang_thai = '${TT_LOP.VAO_KHOA}', vao_khoa_at = ISNULL(vao_khoa_at, GETDATE()), nguoi_vao_khoa = ISNULL(nguoi_vao_khoa, @nguoi)
      WHERE id = @id;
      DECLARE @o TABLE (id INT);
      UPDATE ${TABLE} SET da_vao_khoa = 1, khai_giang_at = GETDATE() OUTPUT INSERTED.id INTO @o WHERE lop_id = @id;
      SELECT id FROM @o;`);
    for (const { id: hvId } of r.recordset) await log(hvId, "khai_giang", `Khai giảng lớp ${lop.hang} - ${lop.khoa}`, nguoi);
  });
  return rowKhaiGiang(await layLop(pool, lop.id));
}

module.exports = {
  danhSachKhaiGiang, taoLopKhaiGiang, suaKhaiGiang, khaiGiang, danhSachLop, taoLop, suaLop, xoaLop, duDieuKien, chiTietLop, themVaoLop, traCuu, danhSachDauMoi, chiTietDauMoi, luuDauMoi, doiDauMoi, boCtv, quetQr, boKhoiLop, vaoKhoa, LOG_TABLE,
  _internal: { ensureTables, LOP_TABLE, TABLE, PHIEU_TABLE, DA_THU_APPLY, DU_DIEU_KIEN, HV_COLUMNS, TT_LOP, NHOM_TABLE, HANG_O_TO, laHangOTo, layLop, canDuKien, phaiThuTam, rowKhaiGiang, chuoi, httpError, trongGiaoDich } };
