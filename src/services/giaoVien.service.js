"use strict";

/**
 * Danh sách giáo viên của cơ sở đào tạo — nhập từ file XML của Sở (DSGV_<MaSo>_<MaCSDT>_<thời gian>.xml).
 * Mỗi lần nhập: cập nhật theo Mã GV (thêm mới / cập nhật), ảnh chân dung thu nhỏ lưu kèm.
 */

const mssql = require("mssql");
const sharp = require("sharp");
const connectSQL = require("../configs/sql");
const xepLop = require("./xepLop.service");

const { chuoi, httpError } = xepLop._internal;
const GV_TABLE = "giao_vien_dao_tao";
const IMPORT_TABLE = "giao_vien_dao_tao_nhap";

let _initPromise = null;
function ensureTables() {
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    const pool = await connectSQL();
    await pool.request().query(`
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${GV_TABLE}')
      BEGIN
        CREATE TABLE ${GV_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          ma_gv VARCHAR(20) NOT NULL,
          ma_so_gtvt VARCHAR(10) NULL,
          ma_csdt VARCHAR(10) NULL,
          ho_ten_dem NVARCHAR(100) NULL,
          ten NVARCHAR(50) NULL,
          ho_ten NVARCHAR(160) NULL,
          ngay_sinh DATE NULL,
          gioi_tinh NVARCHAR(5) NULL,
          cccd VARCHAR(20) NULL,
          noi_cu_tru NVARCHAR(255) NULL,
          dien_thoai VARCHAR(20) NULL,
          hinh_thuc_tuyen_dung NVARCHAR(100) NULL,
          trinh_do_van_hoa NVARCHAR(100) NULL,
          trinh_do_chuyen_mon NVARCHAR(100) NULL,
          trinh_do_su_pham NVARCHAR(255) NULL,
          hang_gplx NVARCHAR(50) NULL,
          ngay_cap_gplx DATE NULL,
          ngay_hh_gplx DATE NULL,
          tham_nien NVARCHAR(20) NULL,
          so_qd_gcn VARCHAR(30) NULL,
          ngay_qd_gcn DATE NULL,
          loai_hinh_dao_tao NVARCHAR(255) NULL,
          hang_duoc_dao_tao NVARCHAR(50) NULL,
          trang_thai_so VARCHAR(5) NULL,
          ghi_chu NVARCHAR(500) NULL,
          anh VARBINARY(MAX) NULL,
          nhap_id INT NULL,
          created_at DATETIME NOT NULL DEFAULT GETDATE(),
          updated_at DATETIME NOT NULL DEFAULT GETDATE()
        );
        CREATE UNIQUE INDEX UX_${GV_TABLE}_ma ON ${GV_TABLE}(ma_gv);
      END
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${IMPORT_TABLE}')
      BEGIN
        CREATE TABLE ${IMPORT_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          ten_file NVARCHAR(255) NULL,
          ma_giao_dich VARCHAR(60) NULL,
          ngay_gui DATE NULL,
          tong INT NOT NULL DEFAULT 0,
          them_moi INT NOT NULL DEFAULT 0,
          cap_nhat INT NOT NULL DEFAULT 0,
          nguoi NVARCHAR(255) NULL,
          created_at DATETIME NOT NULL DEFAULT GETDATE()
        );
      END
    `);
  })().catch((err) => {
    _initPromise = null;
    throw err;
  });
  return _initPromise;
}

// ─── Đọc XML ─────────────────────────────
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const giaiMa = (s) => String(s ?? "")
  .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => (e[0] === "#"
    ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
    : ENT[e.toLowerCase()] ?? m))
  .trim();
const the = (khoi, ten) => {
  const m = new RegExp(`<${ten}>([\\s\\S]*?)</${ten}>`).exec(khoi);
  return m ? giaiMa(m[1]) : "";
};
/** "18061987" (ddMMyyyy) hoặc "20241018" (yyyyMMdd) -> "YYYY-MM-DD" */
const ngay = (v, kieu) => {
  const s = String(v || "").replace(/\D/g, "");
  if (s.length !== 8) return null;
  const [y, m, d] = kieu === "dmy" ? [s.slice(4), s.slice(2, 4), s.slice(0, 2)] : [s.slice(0, 4), s.slice(4, 6), s.slice(6)];
  const iso = `${y}-${m}-${d}`;
  return Number(y) > 1900 && Number(m) >= 1 && Number(m) <= 12 && Number(d) >= 1 && Number(d) <= 31 ? iso : null;
};

function docXml(buf) {
  const s = buf.toString("utf8").replace(/^﻿/, "");
  if (!/<DANH_SACH_GIAO_VIEN[\s>]/.test(s)) throw httpError(400, "File không phải danh sách giáo viên (thiếu thẻ DANH_SACH_GIAO_VIEN)");
  const header = (/<HEADER>([\s\S]*?)<\/HEADER>/.exec(s) || [])[1] || "";
  const ds = [];
  const re = /<GIAOVIEN>([\s\S]*?)<\/GIAOVIEN>/g;
  let m;
  while ((m = re.exec(s))) {
    const k = m[1];
    const hoDem = the(k, "HoTenDem");
    const ten = the(k, "TenGV");
    const gt = the(k, "GioiTinh");
    ds.push({
      ma_gv: the(k, "MaGV"),
      ma_so_gtvt: the(k, "MaSoGTVT"),
      ma_csdt: the(k, "MaCSDT"),
      ho_ten_dem: hoDem,
      ten,
      ho_ten: [hoDem, ten].filter(Boolean).join(" "),
      ngay_sinh: ngay(the(k, "NgaySinh"), "dmy"),
      gioi_tinh: gt === "M" ? "Nam" : gt === "F" ? "Nữ" : gt,
      cccd: the(k, "SoCMT"),
      noi_cu_tru: the(k, "NoiCT"),
      dien_thoai: the(k, "DienThoai"),
      hinh_thuc_tuyen_dung: the(k, "HinhThuc_TuyenDung"),
      trinh_do_van_hoa: the(k, "TrinhDo_VanHoa"),
      trinh_do_chuyen_mon: the(k, "TrinhDo_ChuyenMon"),
      trinh_do_su_pham: the(k, "TrinhDo_SuPham"),
      hang_gplx: the(k, "HangGPLX"),
      ngay_cap_gplx: ngay(the(k, "NgayCapGPLX")),
      ngay_hh_gplx: ngay(the(k, "NgayHHGPLX")),
      tham_nien: the(k, "ThamNien_LaiXe"),
      so_qd_gcn: the(k, "SoQD_GCN"),
      ngay_qd_gcn: ngay(the(k, "NgayQD_GCN")),
      loai_hinh_dao_tao: the(k, "LoaiHinh_DaoTao"),
      hang_duoc_dao_tao: the(k, "CacHangGPLXDuocDT"),
      trang_thai_so: the(k, "TrangThai"),
      ghi_chu: the(k, "GhiChu"),
      anh_b64: (/<AnhCD>([\s\S]*?)<\/AnhCD>/.exec(k) || [])[1]?.replace(/\s/g, "") || "",
    });
  }
  return {
    ma_giao_dich: the(header, "MA_GIAO_DICH"),
    ngay_gui: ngay(the(header, "NGAY_GUI")),
    tong_khai_bao: Number(the(header, "TONG_SO_BAN_GHI")) || null,
    ds: ds.filter((g) => g.ma_gv),
  };
}

/** Ảnh chân dung -> JPEG 360px (đủ xem chi tiết, nhẹ cho danh sách) */
async function thuNhoAnh(b64) {
  if (!b64) return null;
  try {
    return await sharp(Buffer.from(b64, "base64")).rotate().resize({ width: 360, height: 480, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  } catch {
    return null;
  }
}

const COT = [
  ["ma_so_gtvt", mssql.VarChar(10)], ["ma_csdt", mssql.VarChar(10)], ["ho_ten_dem", mssql.NVarChar(100)], ["ten", mssql.NVarChar(50)],
  ["ho_ten", mssql.NVarChar(160)], ["ngay_sinh", mssql.VarChar(10), "date"], ["gioi_tinh", mssql.NVarChar(5)], ["cccd", mssql.VarChar(20)],
  ["noi_cu_tru", mssql.NVarChar(255)], ["dien_thoai", mssql.VarChar(20)], ["hinh_thuc_tuyen_dung", mssql.NVarChar(100)],
  ["trinh_do_van_hoa", mssql.NVarChar(100)], ["trinh_do_chuyen_mon", mssql.NVarChar(100)], ["trinh_do_su_pham", mssql.NVarChar(255)],
  ["hang_gplx", mssql.NVarChar(50)], ["ngay_cap_gplx", mssql.VarChar(10), "date"], ["ngay_hh_gplx", mssql.VarChar(10), "date"],
  ["tham_nien", mssql.NVarChar(20)], ["so_qd_gcn", mssql.VarChar(30)], ["ngay_qd_gcn", mssql.VarChar(10), "date"],
  ["loai_hinh_dao_tao", mssql.NVarChar(255)], ["hang_duoc_dao_tao", mssql.NVarChar(50)], ["trang_thai_so", mssql.VarChar(5)], ["ghi_chu", mssql.NVarChar(500)],
];

/** Nhập file XML: cập nhật theo Mã GV. Ảnh: file có ảnh thì thay, không có thì giữ ảnh cũ. */
async function nhapXml(file, nguoi = null) {
  await ensureTables();
  if (!file?.buffer?.length) throw httpError(400, "Chưa chọn file XML");
  const x = docXml(file.buffer);
  if (!x.ds.length) throw httpError(400, "File không có giáo viên nào");
  const pool = await connectSQL();
  const cu = await pool.request().query(`SELECT ma_gv FROM ${GV_TABLE}`);
  const daCo = new Set(cu.recordset.map((r) => r.ma_gv));

  const tx = new mssql.Transaction(pool);
  await tx.begin();
  let them = 0;
  let sua = 0;
  try {
    const nhap = await new mssql.Request(tx)
      .input("f", mssql.NVarChar(255), chuoi(file.originalname, 255))
      .input("ma", mssql.VarChar(60), chuoi(x.ma_giao_dich, 60))
      .input("ng", mssql.VarChar(10), x.ngay_gui)
      .input("tong", mssql.Int, x.ds.length)
      .input("nguoi", mssql.NVarChar(255), nguoi)
      .query(`INSERT INTO ${IMPORT_TABLE} (ten_file, ma_giao_dich, ngay_gui, tong, nguoi) OUTPUT INSERTED.id
              VALUES (@f, @ma, CONVERT(date, @ng, 23), @tong, @nguoi)`);
    const nhapId = nhap.recordset[0].id;
    for (const g of x.ds) {
      const anh = await thuNhoAnh(g.anh_b64);
      const q = new mssql.Request(tx).input("ma_gv", mssql.VarChar(20), g.ma_gv).input("anh", mssql.VarBinary(mssql.MAX), anh).input("nhap", mssql.Int, nhapId);
      for (const [k, t] of COT) q.input(k, t, g[k] || null);
      const val = (k, kieu) => (kieu === "date" ? `CONVERT(date, @${k}, 23)` : `@${k}`);
      await q.query(`
        IF EXISTS (SELECT 1 FROM ${GV_TABLE} WHERE ma_gv = @ma_gv)
          UPDATE ${GV_TABLE} SET ${COT.map(([k, , kieu]) => `${k} = ${val(k, kieu)}`).join(", ")},
            anh = COALESCE(@anh, anh), nhap_id = @nhap, updated_at = GETDATE()
          WHERE ma_gv = @ma_gv;
        ELSE
          INSERT INTO ${GV_TABLE} (ma_gv, ${COT.map(([k]) => k).join(", ")}, anh, nhap_id)
          VALUES (@ma_gv, ${COT.map(([k, , kieu]) => val(k, kieu)).join(", ")}, @anh, @nhap);`);
      if (daCo.has(g.ma_gv)) sua += 1;
      else them += 1;
    }
    await new mssql.Request(tx).input("id", mssql.Int, nhapId).input("t", mssql.Int, them).input("s", mssql.Int, sua)
      .query(`UPDATE ${IMPORT_TABLE} SET them_moi = @t, cap_nhat = @s WHERE id = @id`);
    await tx.commit();
  } catch (e) {
    await tx.rollback().catch(() => {});
    throw e;
  }
  const maFile = new Set(x.ds.map((g) => g.ma_gv));
  return {
    ma_giao_dich: x.ma_giao_dich,
    tong: x.ds.length,
    tong_khai_bao: x.tong_khai_bao,
    them_moi: them,
    cap_nhat: sua,
    khong_co_trong_file: [...daCo].filter((m) => !maFile.has(m)).length,
  };
}

// ─── Danh sách ─────────────────────────────
// Loại GV: ô tô / mô tô / lý thuyết — đọc từ "Loại hình đào tạo" của Sở
const LOAI_SQL = `(CASE WHEN g.loai_hinh_dao_tao LIKE N'%mô tô%' THEN 'moto' WHEN g.loai_hinh_dao_tao LIKE N'%ô tô%' THEN 'oto'
  WHEN g.loai_hinh_dao_tao LIKE N'%lý thuyết%' THEN 'ly_thuyet' ELSE 'khac' END)`;
const COT_DS = `g.id, g.ma_gv, g.ma_csdt, g.ho_ten, g.ho_ten_dem, g.ten, CONVERT(varchar(10), g.ngay_sinh, 23) AS ngay_sinh, g.gioi_tinh, g.cccd,
  g.noi_cu_tru, g.dien_thoai, g.hinh_thuc_tuyen_dung, g.trinh_do_van_hoa, g.trinh_do_chuyen_mon, g.trinh_do_su_pham, g.hang_gplx,
  CONVERT(varchar(10), g.ngay_cap_gplx, 23) AS ngay_cap_gplx, CONVERT(varchar(10), g.ngay_hh_gplx, 23) AS ngay_hh_gplx, g.tham_nien,
  g.so_qd_gcn, CONVERT(varchar(10), g.ngay_qd_gcn, 23) AS ngay_qd_gcn, g.loai_hinh_dao_tao, g.hang_duoc_dao_tao, g.trang_thai_so, g.ghi_chu,
  CAST(CASE WHEN g.anh IS NULL THEN 0 ELSE 1 END AS bit) AS co_anh, ${LOAI_SQL} AS loai,
  CONVERT(varchar(19), g.updated_at, 120) AS updated_at`;
const SAP_HET_HAN_NGAY = 90;

async function danhSach(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(query.limit, 10) || 20));
  const req = pool.request().input("offset", mssql.Int, (page - 1) * limit).input("limit", mssql.Int, limit).input("sap", mssql.Int, SAP_HET_HAN_NGAY);
  const where = ["1 = 1"];
  if (chuoi(query.search)) {
    req.input("q", mssql.NVarChar(255), `%${chuoi(query.search)}%`);
    where.push("(g.ho_ten LIKE @q OR g.ma_gv LIKE @q OR g.cccd LIKE @q OR g.dien_thoai LIKE @q OR g.so_qd_gcn LIKE @q)");
  }
  if (["oto", "moto", "ly_thuyet", "khac"].includes(query.loai)) where.push(`${LOAI_SQL} = '${query.loai}'`);
  if (chuoi(query.hang, 10)) {
    req.input("hang", mssql.NVarChar(20), `%${chuoi(query.hang, 10)}%`);
    where.push("g.hang_duoc_dao_tao LIKE @hang");
  }
  if (query.gplx === "het_han") where.push("g.ngay_hh_gplx < CAST(GETDATE() AS date)");
  else if (query.gplx === "sap_het") where.push("g.ngay_hh_gplx >= CAST(GETDATE() AS date) AND g.ngay_hh_gplx < DATEADD(day, @sap, CAST(GETDATE() AS date))");
  const w = where.join(" AND ");
  const r = await req.query(`
    SELECT COUNT(*) AS total FROM ${GV_TABLE} g WITH (NOLOCK) WHERE ${w};
    SELECT ${COT_DS} FROM ${GV_TABLE} g WITH (NOLOCK) WHERE ${w}
    ORDER BY g.ma_gv OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;
    SELECT COUNT(*) AS tong,
      SUM(CASE WHEN ${LOAI_SQL} = 'oto' THEN 1 ELSE 0 END) AS oto,
      SUM(CASE WHEN ${LOAI_SQL} = 'moto' THEN 1 ELSE 0 END) AS moto,
      SUM(CASE WHEN ${LOAI_SQL} IN ('ly_thuyet', 'khac') THEN 1 ELSE 0 END) AS khac,
      SUM(CASE WHEN g.ngay_hh_gplx < CAST(GETDATE() AS date) THEN 1 ELSE 0 END) AS gplx_het_han,
      SUM(CASE WHEN g.ngay_hh_gplx >= CAST(GETDATE() AS date) AND g.ngay_hh_gplx < DATEADD(day, @sap, CAST(GETDATE() AS date)) THEN 1 ELSE 0 END) AS gplx_sap_het
    FROM ${GV_TABLE} g WITH (NOLOCK);
    SELECT DISTINCT g.hang_duoc_dao_tao AS v FROM ${GV_TABLE} g WITH (NOLOCK) WHERE g.hang_duoc_dao_tao IS NOT NULL;
    SELECT TOP 1 ten_file, ma_giao_dich, CONVERT(varchar(10), ngay_gui, 23) AS ngay_gui, tong, them_moi, cap_nhat, nguoi,
      CONVERT(varchar(19), created_at, 120) AS created_at FROM ${IMPORT_TABLE} ORDER BY id DESC;`);
  const total = r.recordsets[0][0]?.total || 0;
  const tk = r.recordsets[2][0] || {};
  return {
    data: r.recordsets[1],
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    thong_ke: { tong: tk.tong || 0, oto: tk.oto || 0, moto: tk.moto || 0, khac: tk.khac || 0, gplx_het_han: tk.gplx_het_han || 0, gplx_sap_het: tk.gplx_sap_het || 0, sap_het_ngay: SAP_HET_HAN_NGAY },
    hang: [...new Set(r.recordsets[3].flatMap((x) => String(x.v).split(",")).map((v) => v.trim()).filter(Boolean))].sort(),
    lan_nhap_cuoi: r.recordsets[4][0] || null,
  };
}

async function anh(id) {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool.request().input("id", mssql.Int, Number(id)).query(`SELECT anh FROM ${GV_TABLE} WHERE id = @id`);
  return r.recordset[0]?.anh || null;
}

/** Mã GV lý thuyết tiếp theo: LP001, LP002, ... (tịnh tiến theo mã LP lớn nhất) */
async function maLpTiepTheo(pool) {
  if (!pool) { await ensureTables(); pool = await connectSQL(); }
  const r = await pool.request().query(`SELECT MAX(TRY_CONVERT(int, SUBSTRING(ma_gv, 3, 18))) AS m FROM ${GV_TABLE}
    WHERE ma_gv LIKE 'LP[0-9]%' AND SUBSTRING(ma_gv, 3, 18) NOT LIKE '%[^0-9]%'`);
  return `LP${String((Number(r.recordset[0]?.m) || 0) + 1).padStart(3, "0")}`;
}

// ─── Thêm / sửa giáo viên trên phần mềm ─────────────────────────────
const NOI_DUNG_DT = ["Thực hành", "Lý thuyết", "Lý thuyết và Thực hành"];
const ngayIso = (v) => {
  const s = chuoi(v, 10);
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw httpError(400, `Ngày không hợp lệ: ${s}`);
  return s;
};

/**
 * Tạo (id null) / sửa giáo viên. body: các cột như bảng + loai_gv ("oto" | "moto") + noi_dung_dt + anh (base64, tuỳ chọn).
 * Mã GV để trống -> tự cấp mã tiếp theo. Loại hình ĐT ghi theo mẫu của Sở: "Loại: GV ô tô - NDĐT: Lý thuyết và Thực hành".
 */
async function luu(id, body = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const hoTen = chuoi(body.ho_ten, 160)?.replace(/\s+/g, " ");
  if (!hoTen) throw httpError(400, "Nhập họ và tên giáo viên");
  const nd = chuoi(body.noi_dung_dt, 50);
  if (!NOI_DUNG_DT.includes(nd)) throw httpError(400, "Chọn nội dung đào tạo: Thực hành / Lý thuyết / Lý thuyết và Thực hành");
  if (!id && nd !== "Lý thuyết") throw httpError(400, "Chỉ thêm mới giáo viên lý thuyết (giáo viên thực hành lấy từ file XML của Sở)");
  const loai = body.loai_gv === "moto" ? "mô tô" : "ô tô";
  const cccd = chuoi(body.cccd, 20);
  if (cccd && !/^\d{9,12}$/.test(cccd)) throw httpError(400, "CCCD phải gồm 9–12 chữ số");
  const tach = hoTen.lastIndexOf(" ");
  const g = {
    ho_ten: hoTen,
    ho_ten_dem: tach > 0 ? hoTen.slice(0, tach) : "",
    ten: tach > 0 ? hoTen.slice(tach + 1) : hoTen,
    ngay_sinh: ngayIso(body.ngay_sinh),
    gioi_tinh: ["Nam", "Nữ"].includes(body.gioi_tinh) ? body.gioi_tinh : null,
    cccd,
    noi_cu_tru: chuoi(body.noi_cu_tru, 255),
    dien_thoai: chuoi(body.dien_thoai, 20),
    hinh_thuc_tuyen_dung: chuoi(body.hinh_thuc_tuyen_dung, 100),
    trinh_do_van_hoa: chuoi(body.trinh_do_van_hoa, 100),
    trinh_do_chuyen_mon: chuoi(body.trinh_do_chuyen_mon, 100),
    trinh_do_su_pham: chuoi(body.trinh_do_su_pham, 255),
    hang_gplx: chuoi(body.hang_gplx, 50),
    ngay_cap_gplx: ngayIso(body.ngay_cap_gplx),
    ngay_hh_gplx: ngayIso(body.ngay_hh_gplx),
    tham_nien: chuoi(body.tham_nien, 20),
    so_qd_gcn: chuoi(body.so_qd_gcn, 30),
    ngay_qd_gcn: ngayIso(body.ngay_qd_gcn),
    loai_hinh_dao_tao: `Loại: GV ${loai} - NDĐT: ${nd}`,
    hang_duoc_dao_tao: chuoi(body.hang_duoc_dao_tao, 50),
    ghi_chu: chuoi(body.ghi_chu, 500),
  };
  const cot = COT.filter(([k]) => k in g);
  let ma = chuoi(body.ma_gv, 20);
  if (!id && /lý thuyết/i.test(nd)) {
    ma = await maLpTiepTheo(pool); // GV lý thuyết thêm mới: mã luôn tự sinh LP001, LP002, ...
  } else if (!ma && !id) {
    // mã tiếp theo: số lớn nhất trong các mã toàn số + 1
    const r = await pool.request().query(`SELECT MAX(TRY_CONVERT(bigint, ma_gv)) AS m FROM ${GV_TABLE} WHERE ma_gv NOT LIKE '%[^0-9]%'`);
    ma = String((Number(r.recordset[0]?.m) || 0) + 1);
  }
  if (ma) {
    const t = await pool.request().input("ma", mssql.VarChar(20), ma).input("id", mssql.Int, id ? Number(id) : 0)
      .query(`SELECT TOP 1 ho_ten FROM ${GV_TABLE} WHERE ma_gv = @ma AND id <> @id`);
    if (t.recordset[0]) throw httpError(400, `Mã GV ${ma} đã có (${t.recordset[0].ho_ten})`);
  }
  if (cccd) {
    const t = await pool.request().input("c", mssql.VarChar(20), cccd).input("id", mssql.Int, id ? Number(id) : 0)
      .query(`SELECT TOP 1 ho_ten, ma_gv FROM ${GV_TABLE} WHERE cccd = @c AND id <> @id`);
    if (t.recordset[0]) throw httpError(400, `CCCD ${cccd} đã có ở giáo viên ${t.recordset[0].ho_ten} (mã ${t.recordset[0].ma_gv})`);
  }
  const anhMoi = body.anh ? await thuNhoAnh(String(body.anh).replace(/^data:[^,]*,/, "")) : null;
  if (body.anh && !anhMoi) throw httpError(400, "Ảnh không hợp lệ");
  const q = pool.request().input("anh", mssql.VarBinary(mssql.MAX), anhMoi);
  for (const [k, t] of cot) q.input(k, t, g[k] || null);
  const val = (k, kieu) => (kieu === "date" ? `CONVERT(date, @${k}, 23)` : `@${k}`);
  if (id) {
    q.input("id", mssql.Int, Number(id)).input("ma_gv", mssql.VarChar(20), ma);
    const r = await q.query(`UPDATE ${GV_TABLE} SET ${ma ? "ma_gv = @ma_gv, " : ""}${cot.map(([k, , kieu]) => `${k} = ${val(k, kieu)}`).join(", ")},
      anh = COALESCE(@anh, anh), updated_at = GETDATE() WHERE id = @id; SELECT @@ROWCOUNT AS n`);
    if (!r.recordset[0].n) throw httpError(404, "Không tìm thấy giáo viên");
    return { id: Number(id), ma_gv: ma };
  }
  q.input("ma_gv", mssql.VarChar(20), ma);
  const r = await q.query(`INSERT INTO ${GV_TABLE} (ma_gv, ${cot.map(([k]) => k).join(", ")}, anh) OUTPUT INSERTED.id
    VALUES (@ma_gv, ${cot.map(([k, , kieu]) => val(k, kieu)).join(", ")}, @anh)`);
  return { id: r.recordset[0].id, ma_gv: ma };
}

module.exports = { nhapXml, danhSach, anh, luu, maLpTiepTheo, NOI_DUNG_DT, _internal: { GV_TABLE, docXml } };
