"use strict";

/**
 * Đào tạo — quản lý tiến độ đào tạo của 1 lớp:
 *  1. Danh sách học viên của lớp
 *  2. Ghép giáo viên – xe theo nhóm (mặc định 5 học viên / 1 GV – xe), có tự động ghép đề xuất
 *  3. Tổng quan khoá học + báo cáo
 *  4. Xác thực dữ liệu (đủ điều kiện mới in báo cáo gửi Cục)
 *
 * Giáo viên / xe gợi ý lấy từ dữ liệu sẵn có: bảng `xe` (danh sách xe tập lái) + `dang_ky_xe_gv` (lịch sử phân công).
 */

const mssql = require("mssql");
const connectSQL = require("../configs/sql");
const xepLop = require("./xepLop.service");

const { ensureTables: ensureXepLop, LOP_TABLE, TABLE, DA_THU_APPLY, DU_DIEU_KIEN, HV_COLUMNS, layLop, rowKhaiGiang, chuoi, httpError, trongGiaoDich } = xepLop._internal;
const HANG_HV = "(CASE WHEN h.loai_hinh LIKE N'%A.02%' THEN 'A.02' ELSE h.hang END)";
// Hạng cần thêm xe B1 (xe số tự động) đi kèm xe chính
const canXeB1 = (hang) => ["B2", "C1"].includes(String(hang || "").toUpperCase());
const NHOM_TABLE = "lop_nhom_gv_xe";
const XE_TABLE = "xe";
const DK_TABLE = "dang_ky_xe_gv";
const GV_TABLE = "giao_vien_dao_tao"; // danh sách giáo viên nhập XML từ Sở
const HV_MOI_NHOM = 5;
const HV_MOI_LOP_LT = 35; // lớp lý thuyết tối đa 35 học viên
const HANG_MO_TO = ["A", "A1"]; // mô tô: không bắt buộc xe tập lái

let _initPromise = null;
function ensureTables() {
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    await ensureXepLop();
    const pool = await connectSQL();
    await pool.request().query(`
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
      -- Lý thuyết: cả lớp 1 giáo viên lý thuyết phụ trách (phòng học dùng chung cột phong_hoc của lớp)
      IF COL_LENGTH('${LOP_TABLE}', 'gv_ly_thuyet') IS NULL ALTER TABLE ${LOP_TABLE} ADD gv_ly_thuyet NVARCHAR(255) NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'ngay_ket_thuc') IS NULL ALTER TABLE ${LOP_TABLE} ADD ngay_ket_thuc DATE NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'ghi_chu_tien_do') IS NULL ALTER TABLE ${LOP_TABLE} ADD ghi_chu_tien_do NVARCHAR(1000) NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'xac_thuc_at') IS NULL ALTER TABLE ${LOP_TABLE} ADD xac_thuc_at DATETIME NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'nguoi_xac_thuc') IS NULL ALTER TABLE ${LOP_TABLE} ADD nguoi_xac_thuc NVARCHAR(255) NULL;
      -- Bước 1: duyệt danh sách học viên mới sang bước 2 · Lý thuyết: chia lớp ≤ 35 HV (nhóm thuộc lớp LT nào) · GV chủ nhiệm TH theo lớp
      IF COL_LENGTH('${LOP_TABLE}', 'duyet_ds_at') IS NULL ALTER TABLE ${LOP_TABLE} ADD duyet_ds_at DATETIME NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'duyet_ds_nguoi') IS NULL ALTER TABLE ${LOP_TABLE} ADD duyet_ds_nguoi NVARCHAR(255) NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'so_lop_lt') IS NULL ALTER TABLE ${LOP_TABLE} ADD so_lop_lt INT NULL;
      IF COL_LENGTH('${LOP_TABLE}', 'gvcn_th') IS NULL ALTER TABLE ${LOP_TABLE} ADD gvcn_th NVARCHAR(MAX) NULL;
      IF COL_LENGTH('${NHOM_TABLE}', 'lop_lt') IS NULL ALTER TABLE ${NHOM_TABLE} ADD lop_lt INT NULL;
    `);
  })().catch((err) => {
    _initPromise = null;
    throw err;
  });
  return _initPromise;
}

const laMoTo = (hang) => HANG_MO_TO.includes(String(hang || "").toUpperCase());
const chuanBienSo = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Giáo viên của Sở có nội dung đào tạo lý thuyết (bảng danh sách GV nhập từ XML; chưa có bảng -> rỗng) */
async function gvLyThuyetCuaSo(pool) {
  try {
    const r = await pool.request().query(`
      SELECT DISTINCT LTRIM(RTRIM(ho_ten)) AS ten FROM ${GV_TABLE} WITH (NOLOCK)
      WHERE loai_hinh_dao_tao LIKE N'%lý thuyết%' AND ho_ten IS NOT NULL ORDER BY 1`);
    return r.recordset.map((x) => x.ten);
  } catch {
    return [];
  }
}

/** Danh sách xe tập lái (theo hạng) + giáo viên kèm xe hay dùng gần nhất */
async function goiY(hang) {
  await ensureTables();
  const pool = await connectSQL();
  const req = pool.request();
  let whereXe = "";
  if (chuoi(hang, 20) && !laMoTo(hang)) {
    req.input("hang", mssql.NVarChar(20), chuoi(hang, 20));
    whereXe = "WHERE hang_xe_tap_lai = @hang";
  }
  const r = await req.query(`
    SELECT bien_so_xe, hang_xe_tap_lai AS hang, nhan_hieu, CONVERT(varchar(10), ngay_het_han_gpxtl, 23) AS het_han_gpxtl
    FROM ${XE_TABLE} WITH (NOLOCK) ${whereXe} ORDER BY bien_so_xe;

    -- Mỗi giáo viên: xe B1/B2 của lần phân công gần nhất
    SELECT g.giao_vien, x.xe_b1, x.xe_b2, g.so_hv
    FROM (
      SELECT giao_vien, MAX(id) AS id_cuoi, COUNT(*) AS so_hv
      FROM ${DK_TABLE} WITH (NOLOCK) WHERE giao_vien IS NOT NULL AND LTRIM(RTRIM(giao_vien)) <> ''
      GROUP BY giao_vien
    ) g
    JOIN ${DK_TABLE} x WITH (NOLOCK) ON x.id = g.id_cuoi
    ORDER BY g.id_cuoi DESC;

    -- Giáo viên lý thuyết đã phân công cho lớp trước đây (gần nhất trước)
    SELECT LTRIM(RTRIM(gv_ly_thuyet)) AS ten, MAX(id) AS id_cuoi FROM ${LOP_TABLE} WITH (NOLOCK)
    WHERE gv_ly_thuyet IS NOT NULL AND LTRIM(RTRIM(gv_ly_thuyet)) <> '' GROUP BY LTRIM(RTRIM(gv_ly_thuyet)) ORDER BY MAX(id) DESC;

    -- Phòng học đã dùng ở các lớp
    SELECT DISTINCT LTRIM(RTRIM(phong_hoc)) AS p FROM ${LOP_TABLE} WITH (NOLOCK)
    WHERE phong_hoc IS NOT NULL AND LTRIM(RTRIM(phong_hoc)) <> '' ORDER BY 1;`);
  return {
    xe: r.recordsets[0],
    giao_vien: r.recordsets[1].map((g) => ({ ten: g.giao_vien, xe_b1: g.xe_b1, xe_b2: g.xe_b2, so_hv: g.so_hv })),
    gv_ly_thuyet: [...new Set([...r.recordsets[2].map((g) => g.ten), ...(await gvLyThuyetCuaSo(pool))])].map((ten) => ({ ten })),
    phong_hoc: r.recordsets[3].map((x) => x.p),
  };
}

async function layNhom(pool, lopId) {
  const r = await pool.request().input("lop", mssql.Int, lopId).query(`
    SELECT n.id, n.stt, n.giao_vien, n.xe, n.xe_b1, n.lop_lt, CONVERT(varchar(19), n.created_at, 120) AS created_at, (SELECT COUNT(*) FROM ${TABLE} h WITH (NOLOCK) WHERE h.nhom_id = n.id) AS so_hv
    FROM ${NHOM_TABLE} n WITH (NOLOCK) WHERE n.lop_id = @lop ORDER BY n.stt`);
  return r.recordset;
}

/** Lớp khác (chưa kết thúc) có thời gian trùng mà dùng cùng giáo viên / xe */
async function trungLich(pool, lop, nhom) {
  if (!nhom.length) return [];
  const r = await pool.request().input("id", mssql.Int, lop.id).query(`
    SELECT n.giao_vien, n.xe, n.xe_b1, l.hang, l.khoa, CONVERT(varchar(10), l.ngay_khai_giang, 23) AS bd, CONVERT(varchar(10), l.ngay_ket_thuc, 23) AS kt
    FROM ${NHOM_TABLE} n WITH (NOLOCK) JOIN ${LOP_TABLE} l WITH (NOLOCK) ON l.id = n.lop_id
    WHERE n.lop_id <> @id AND (l.ngay_ket_thuc IS NULL OR l.ngay_ket_thuc >= CAST(GETDATE() AS date))`);
  const bd = lop.ngay_khai_giang || "0000-00-00";
  const kt = lop.ngay_ket_thuc || "9999-12-31";
  const out = [];
  for (const k of r.recordset) {
    const giao = (k.bd || "0000-00-00") <= kt && (k.kt || "9999-12-31") >= bd;
    if (!giao) continue;
    for (const n of nhom) {
      if (n.giao_vien && k.giao_vien && n.giao_vien.trim().toLowerCase() === k.giao_vien.trim().toLowerCase()) {
        out.push(`Giáo viên ${n.giao_vien} (nhóm ${n.stt}) đang dạy lớp ${k.hang} - ${k.khoa}`);
      }
      const xeKia = [k.xe, k.xe_b1].filter(Boolean).map(chuanBienSo);
      for (const x of [n.xe, n.xe_b1].filter(Boolean)) {
        if (xeKia.includes(chuanBienSo(x))) out.push(`Xe ${x} (nhóm ${n.stt}) đang dùng cho lớp ${k.hang} - ${k.khoa}`);
      }
    }
  }
  return [...new Set(out)];
}

/** Xe hết hạn giấy phép xe tập lái trước khi lớp kết thúc / xe không có trong danh sách xe */
async function kiemTraXe(pool, lop, nhom) {
  const ds = nhom.flatMap((n) => [n.xe && { stt: n.stt, xe: n.xe }, n.xe_b1 && { stt: n.stt, xe: n.xe_b1 }]).filter(Boolean);
  if (!ds.length) return [];
  const r = await pool.request().query(`SELECT bien_so_xe, CONVERT(varchar(10), ngay_het_han_gpxtl, 23) AS het_han FROM ${XE_TABLE} WITH (NOLOCK)`);
  const map = new Map(r.recordset.map((x) => [chuanBienSo(x.bien_so_xe), x.het_han]));
  const moc = lop.ngay_ket_thuc || lop.ngay_khai_giang || new Date().toISOString().slice(0, 10);
  const out = [];
  for (const n of ds) {
    const k = chuanBienSo(n.xe);
    if (!map.has(k)) out.push(`Xe ${n.xe} (nhóm ${n.stt}) không có trong danh sách xe tập lái`);
    else if (map.get(k) && map.get(k) < moc) out.push(`Xe ${n.xe} (nhóm ${n.stt}) hết hạn giấy phép xe tập lái ngày ${map.get(k).split("-").reverse().join("/")}`);
  }
  return out;
}

/** Giáo viên / xe đang bận ở lớp khác có thời gian trùng lớp này (để lọc danh sách còn trống) */
async function banLop(pool, lop) {
  const r = await pool.request().input("id", mssql.Int, lop.id).query(`
    SELECT n.giao_vien, n.xe, n.xe_b1, CONVERT(varchar(10), l.ngay_khai_giang, 23) AS bd, CONVERT(varchar(10), l.ngay_ket_thuc, 23) AS kt
    FROM ${NHOM_TABLE} n WITH (NOLOCK) JOIN ${LOP_TABLE} l WITH (NOLOCK) ON l.id = n.lop_id
    WHERE n.lop_id <> @id AND (l.ngay_ket_thuc IS NULL OR l.ngay_ket_thuc >= CAST(GETDATE() AS date))`);
  const bd = lop.ngay_khai_giang || "0000-00-00";
  const kt = lop.ngay_ket_thuc || "9999-12-31";
  const gv = new Set();
  const xe = new Set();
  for (const k of r.recordset) {
    if (!((k.bd || "0000-00-00") <= kt && (k.kt || "9999-12-31") >= bd)) continue;
    if (k.giao_vien) gv.add(k.giao_vien.trim().toLowerCase());
    for (const x of [k.xe, k.xe_b1]) if (x) xe.add(chuanBienSo(x));
  }
  return { giao_vien: [...gv], xe: [...xe] };
}

/**
 * Phân lớp lý thuyết hiệu lực: nhóm đã gán lớp giữ nguyên; nhóm chưa gán xếp vào lớp đầu tiên còn chỗ (≤ 35 HV).
 * Số lớp = max(số lớp đã lưu, ceil(tổng HV / 35), lớp lớn nhất đang dùng), tối thiểu 1.
 */
function phanLopLt(nhom, soLopLuu) {
  const tong = nhom.reduce((t, n) => t + n.so_hv, 0);
  const k = Math.max(1, Math.ceil(tong / HV_MOI_LOP_LT), Number(soLopLuu) || 0, ...nhom.map((n) => Number(n.lop_lt) || 0));
  const tai = Array(k).fill(0);
  const lt = new Map();
  for (const n of nhom) if (n.lop_lt >= 1 && n.lop_lt <= k) { lt.set(n.id, n.lop_lt); tai[n.lop_lt - 1] += n.so_hv; }
  for (const n of nhom) {
    if (lt.has(n.id)) continue;
    let i = tai.findIndex((t) => t + n.so_hv <= HV_MOI_LOP_LT);
    if (i < 0) i = tai.indexOf(Math.min(...tai));
    lt.set(n.id, i + 1);
    tai[i] += n.so_hv;
  }
  return { so_lop: k, lt, tai };
}
const docGvcn = (v) => { try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a.map((x) => (x ? String(x) : null)) : []; } catch { return []; } };

/** SL giáo viên / xe: của khoá · đang dùng (mọi lớp chưa kết thúc) · tổng hiện có */
async function nguonLuc(pool, nhom) {
  const r = await pool.request().query(`
    SELECT n.giao_vien, n.xe, n.xe_b1 FROM ${NHOM_TABLE} n WITH (NOLOCK) JOIN ${LOP_TABLE} l WITH (NOLOCK) ON l.id = n.lop_id
    WHERE l.ngay_ket_thuc IS NULL OR l.ngay_ket_thuc >= CAST(GETDATE() AS date);
    SELECT COUNT(DISTINCT REPLACE(REPLACE(UPPER(bien_so_xe), '-', ''), '.', '')) AS n FROM ${XE_TABLE} WITH (NOLOCK);`);
  let gvTong = null;
  try {
    const g = await pool.request().query(`SELECT COUNT(DISTINCT LTRIM(RTRIM(ho_ten))) AS n FROM ${GV_TABLE} WITH (NOLOCK) WHERE ho_ten IS NOT NULL`);
    gvTong = g.recordset[0].n;
  } catch { gvTong = null; }
  const gvSet = (ds) => new Set(ds.map((n) => n.giao_vien && n.giao_vien.trim().toLowerCase()).filter(Boolean));
  const xeSet = (ds) => new Set(ds.flatMap((n) => [n.xe, n.xe_b1]).filter(Boolean).map(chuanBienSo));
  const dung = r.recordsets[0];
  return {
    gv_khoa: gvSet(nhom).size, gv_dang_dung: gvSet(dung).size, gv_tong: gvTong,
    xe_khoa: xeSet(nhom).size, xe_dang_dung: xeSet(dung).size, xe_tong: r.recordsets[1][0].n,
  };
}

async function chiTiet(id) {
  await ensureTables();
  const pool = await connectSQL();
  const goc = await layLop(pool, id);
  const ext = await pool.request().input("id", mssql.Int, goc.id).query(`
    SELECT CONVERT(varchar(10), ngay_ket_thuc, 23) AS ngay_ket_thuc, ghi_chu_tien_do,
      CONVERT(varchar(19), xac_thuc_at, 120) AS xac_thuc_at, nguoi_xac_thuc, gv_ly_thuyet, phong_hoc,
      CONVERT(varchar(19), duyet_ds_at, 120) AS duyet_ds_at, duyet_ds_nguoi, so_lop_lt, gvcn_th FROM ${LOP_TABLE} WHERE id = @id`);
  const { gvcn_th: gvcnRaw, ...extLop } = ext.recordset[0];
  const lop = { ...rowKhaiGiang(goc), ...extLop };
  const [hv, nhom0] = await Promise.all([
    pool.request().input("id", mssql.Int, lop.id).query(`
      SELECT ${HV_COLUMNS}, h.nhom_id, CONVERT(varchar(16), h.thoi_gian_kham, 120) AS thoi_gian_kham, h.gplx_so, h.gplx_hang
      FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE h.lop_id = @id ORDER BY h.ho_ten, h.id`),
    layNhom(pool, lop.id),
  ]);
  const hocVien = hv.recordset;
  // Lớp lý thuyết (≤ 35 HV / lớp) + GV chủ nhiệm thực hành (mỗi lớp 1 GV)
  const plt = phanLopLt(nhom0, lop.so_lop_lt);
  const nhom = nhom0.map((n) => ({ ...n, lt: plt.lt.get(n.id) }));
  const gvcn = Array.from({ length: plt.so_lop }, (_, i) => docGvcn(gvcnRaw)[i] || null);
  const lyThuyet = { toi_da: HV_MOI_LOP_LT, so_lop: plt.so_lop, lop: plt.tai.map((so, i) => ({ so: i + 1, hv: so, gvcn: gvcn[i] })) };
  const daGhep = hocVien.filter((h) => h.nhom_id).length;
  const thieuGvXe = nhom.filter((n) => !n.giao_vien || (!n.xe && !laMoTo(lop.hang)) || (canXeB1(lop.hang) && !n.xe_b1));
  const [trung, loiXe, ban] = await Promise.all([trungLich(pool, lop, nhom), kiemTraXe(pool, lop, nhom), banLop(pool, lop)]);
  // Trùng ngay trong lớp: 1 GV / 1 xe ở 2 nhóm, 1 CCCD 2 hồ sơ
  const trungTrong = [];
  const dem = (arr) => arr.reduce((m, [k, v]) => (k ? m.set(k, [...(m.get(k) || []), v]) : m), new Map());
  for (const [, ds] of dem(nhom.map((n) => [n.giao_vien && n.giao_vien.trim().toLowerCase(), n]))) {
    if (ds.length > 1) trungTrong.push(`Giáo viên ${ds[0].giao_vien} có ở ${ds.length} nhóm (${ds.map((n) => n.stt).join(", ")})`);
  }
  for (const [, ds] of dem(nhom.flatMap((n) => [[n.xe && chuanBienSo(n.xe), { stt: n.stt, xe: n.xe }], [n.xe_b1 && chuanBienSo(n.xe_b1), { stt: n.stt, xe: n.xe_b1 }]]))) {
    if (ds.length > 1) trungTrong.push(`Xe ${ds[0].xe} dùng cho ${ds.length} nhóm (${[...new Set(ds.map((n) => n.stt))].join(", ")})`);
  }
  for (const [, ds] of dem(hocVien.map((h) => [h.cccd && String(h.cccd).trim(), h]))) {
    if (ds.length > 1) trungTrong.push(`CCCD ${ds[0].cccd} trùng ${ds.length} hồ sơ (${ds.map((h) => h.ho_ten).join(", ")})`);
  }
  const quaTai = nhom.filter((n) => n.so_hv > HV_MOI_NHOM);

  const canhBao = [];
  if (!nhom.length) canhBao.push({ muc: "warn", text: "Chưa có nhóm giáo viên – xe nào" });
  else if (thieuGvXe.length) canhBao.push({ muc: "warn", text: `${thieuGvXe.length} nhóm chưa đủ giáo viên${laMoTo(lop.hang) ? "" : " / xe"} (nhóm ${thieuGvXe.map((n) => n.stt).join(", ")})` });
  else if (!loiXe.length) canhBao.push({ muc: "ok", text: "Tất cả giáo viên, xe đều đủ điều kiện" });
  loiXe.forEach((t) => canhBao.push({ muc: "error", text: t }));
  trungTrong.forEach((t) => canhBao.push({ muc: "error", text: `Trùng: ${t}` }));
  quaTai.forEach((n) => canhBao.push({ muc: "error", text: `Nhóm ${n.stt} có ${n.so_hv} học viên (tối đa ${HV_MOI_NHOM})` }));
  if (nhom.length) {
    if (trung.length) trung.forEach((t) => canhBao.push({ muc: "error", text: `Trùng lịch: ${t}` }));
    else canhBao.push({ muc: "ok", text: "Không trùng lịch với lớp khác" });
  }
  canhBao.push(lop.gv_ly_thuyet
    ? { muc: "ok", text: `Giáo viên lý thuyết: ${lop.gv_ly_thuyet}` }
    : { muc: "warn", text: "Chưa có giáo viên lý thuyết phụ trách lớp" });
  const conLai = hocVien.length - daGhep;
  canhBao.push(conLai ? { muc: "warn", text: `Còn ${conLai} học viên chưa ghép nhóm` } : { muc: "ok", text: "Tất cả học viên đã được ghép nhóm" });
  if (!lop.ngay_ket_thuc) canhBao.push({ muc: "warn", text: "Chưa nhập ngày dự kiến kết thúc" });
  if (!laMoTo(lop.hang)) {
    lyThuyet.lop.filter((l) => l.hv > HV_MOI_LOP_LT).forEach((l) => canhBao.push({ muc: "error", text: `Lớp lý thuyết LT${String(l.so).padStart(2, "0")} có ${l.hv} học viên (tối đa ${HV_MOI_LOP_LT})` }));
    const thieuCn = lyThuyet.lop.filter((l) => l.hv && !l.gvcn);
    if (nhom.length && thieuCn.length) canhBao.push({ muc: "warn", text: `Chưa chọn GV chủ nhiệm thực hành cho ${thieuCn.length} lớp` });
  }

  const loi = canhBao.filter((c) => c.muc !== "ok").map((c) => c.text);
  return {
    lop,
    hoc_vien: hocVien,
    nhom,
    hv_moi_nhom: HV_MOI_NHOM,
    bat_buoc_xe: !laMoTo(lop.hang),
    ly_thuyet: lyThuyet,
    nguon_luc: await nguonLuc(pool, nhom),
    can_xe_b1: canXeB1(lop.hang),
    ban,
    canh_bao: canhBao,
    du_dieu_kien_xac_thuc: hocVien.length > 0 && !loi.length,
    tong_quan: {
      tong_hv: hocVien.length,
      da_ghep: daGhep,
      giao_vien: new Set(nhom.map((n) => n.giao_vien && n.giao_vien.trim().toLowerCase()).filter(Boolean)).size,
      xe: new Set(nhom.map((n) => n.xe && chuanBienSo(n.xe)).filter(Boolean)).size,
      xe_b1: new Set(nhom.map((n) => n.xe_b1 && chuanBienSo(n.xe_b1)).filter(Boolean)).size,
    },
  };
}

async function canSua(pool, id) {
  const lop = await layLop(pool, id);
  const r = await pool.request().input("id", mssql.Int, lop.id).query(`SELECT xac_thuc_at FROM ${LOP_TABLE} WHERE id = @id`);
  if (r.recordset[0]?.xac_thuc_at) throw httpError(400, `Lớp ${lop.hang} - ${lop.khoa} đã xác thực dữ liệu, không sửa được nữa (bỏ xác thực trước)`);
  return lop;
}

async function luuThongTin(id, body = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await layLop(pool, id);
  const kt = chuoi(body.ngay_ket_thuc, 10);
  if (kt && !/^\d{4}-\d{2}-\d{2}$/.test(kt)) throw httpError(400, "Ngày kết thúc không hợp lệ");
  if (kt && lop.ngay_khai_giang && kt < lop.ngay_khai_giang) throw httpError(400, "Ngày kết thúc phải sau ngày khai giảng");
  await pool.request().input("id", mssql.Int, lop.id).input("kt", mssql.VarChar(10), kt).input("gc", mssql.NVarChar(1000), chuoi(body.ghi_chu_tien_do, 1000))
    .query(`UPDATE ${LOP_TABLE} SET ngay_ket_thuc = CONVERT(date, @kt, 23), ghi_chu_tien_do = @gc WHERE id = @id`);
  return chiTiet(lop.id);
}

/** Tạo / sửa nhóm: { giao_vien, xe } */
async function luuNhom(lopId, nhomId, body = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await canSua(pool, lopId);
  const gv = chuoi(body.giao_vien);
  const xe = chuoi(body.xe, 50);
  const xeB1 = canXeB1(lop.hang) ? chuoi(body.xe_b1, 50) : null;
  if (xe && xeB1 && chuanBienSo(xe) === chuanBienSo(xeB1)) throw httpError(400, "Xe B1 đi kèm phải khác xe tập lái chính");
  if (nhomId) {
    const r = await pool.request().input("id", mssql.Int, Number(nhomId)).input("lop", mssql.Int, lop.id)
      .input("gv", mssql.NVarChar(255), gv).input("xe", mssql.NVarChar(50), xe).input("b1", mssql.NVarChar(50), xeB1)
      .query(`UPDATE ${NHOM_TABLE} SET giao_vien = @gv, xe = @xe, xe_b1 = @b1 WHERE id = @id AND lop_id = @lop; SELECT @@ROWCOUNT AS n`);
    if (!r.recordset[0].n) throw httpError(404, "Không tìm thấy nhóm");
  } else {
    await pool.request().input("lop", mssql.Int, lop.id).input("gv", mssql.NVarChar(255), gv).input("xe", mssql.NVarChar(50), xe).input("b1", mssql.NVarChar(50), xeB1)
      .query(`INSERT INTO ${NHOM_TABLE} (lop_id, stt, giao_vien, xe, xe_b1)
              SELECT @lop, ISNULL(MAX(stt), 0) + 1, @gv, @xe, @b1 FROM ${NHOM_TABLE} WHERE lop_id = @lop`);
  }
  return chiTiet(lop.id);
}

/** Lý thuyết: 1 giáo viên lý thuyết phụ trách cả lớp + phòng học (mọi học viên của lớp thuộc giáo viên này) */
async function luuLyThuyet(lopId, body = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await canSua(pool, lopId);
  await pool.request().input("id", mssql.Int, lop.id)
    .input("gv", mssql.NVarChar(255), chuoi(body.gv_ly_thuyet)).input("ph", mssql.NVarChar(255), chuoi(body.phong_hoc))
    .query(`UPDATE ${LOP_TABLE} SET gv_ly_thuyet = @gv, phong_hoc = @ph WHERE id = @id`);
  return chiTiet(lop.id);
}

async function xoaNhom(lopId, nhomId) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await canSua(pool, lopId);
  await trongGiaoDich(async (tx) => {
    await new mssql.Request(tx).input("id", mssql.Int, Number(nhomId)).input("lop", mssql.Int, lop.id).query(`
      UPDATE ${TABLE} SET nhom_id = NULL WHERE nhom_id = @id AND lop_id = @lop;
      DELETE FROM ${NHOM_TABLE} WHERE id = @id AND lop_id = @lop;`);
    // đánh số lại nhóm 1..n
    await new mssql.Request(tx).input("lop", mssql.Int, lop.id).query(`
      WITH x AS (SELECT id, ROW_NUMBER() OVER (ORDER BY stt) AS rn FROM ${NHOM_TABLE} WHERE lop_id = @lop)
      UPDATE n SET stt = x.rn FROM ${NHOM_TABLE} n JOIN x ON x.id = n.id;`);
  });
  return chiTiet(lop.id);
}

/** Đưa học viên vào nhóm (nhom_id = null -> bỏ khỏi nhóm) */
async function ganNhom(lopId, body = {}) {
  await ensureTables();
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean))];
  if (!ids.length) throw httpError(400, "Chưa chọn học viên");
  const pool = await connectSQL();
  const lop = await canSua(pool, lopId);
  const nhomId = body.nhom_id ? Number(body.nhom_id) : null;
  if (nhomId) {
    const n = await pool.request().input("id", mssql.Int, nhomId).input("lop", mssql.Int, lop.id)
      .query(`SELECT id FROM ${NHOM_TABLE} WHERE id = @id AND lop_id = @lop`);
    if (!n.recordset[0]) throw httpError(404, "Không tìm thấy nhóm");
    const c = pool.request().input("n", mssql.Int, nhomId);
    ids.forEach((v, i) => c.input(`i${i}`, mssql.Int, v));
    const sau = await c.query(`SELECT COUNT(*) AS so FROM ${TABLE} WHERE nhom_id = @n OR id IN (${ids.map((_, i) => `@i${i}`).join(",")})`);
    if (sau.recordset[0].so > HV_MOI_NHOM) throw httpError(400, `Mỗi nhóm tối đa ${HV_MOI_NHOM} học viên — nhóm này sẽ có ${sau.recordset[0].so}`);
  }
  const req = pool.request().input("lop", mssql.Int, lop.id).input("nhom", mssql.Int, nhomId);
  ids.forEach((v, i) => req.input(`i${i}`, mssql.Int, v));
  await req.query(`UPDATE ${TABLE} SET nhom_id = @nhom WHERE lop_id = @lop AND id IN (${ids.map((_, i) => `@i${i}`).join(",")})`);
  return chiTiet(lop.id);
}

/**
 * Tự động ghép đề xuất: chia học viên chưa có nhóm thành nhóm 5 người.
 * Ưu tiên lấp chỗ trống nhóm có sẵn; nhóm mới lấy giáo viên + xe quen dùng (lịch sử phân công),
 * bỏ qua giáo viên / xe đã có trong lớp này hoặc đang bận lớp khác.
 */
async function tuDongGhep(lopId) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await canSua(pool, lopId);
  const ct = await chiTiet(lop.id);
  let cho = ct.hoc_vien.filter((h) => !h.nhom_id).map((h) => h.id);
  if (!cho.length) throw httpError(400, "Tất cả học viên đã được ghép nhóm");

  const ganTheo = []; // [nhomId, [hvIds]]
  for (const n of ct.nhom) {
    const trong = HV_MOI_NHOM - n.so_hv;
    if (trong > 0 && cho.length) ganTheo.push([n.id, cho.splice(0, trong)]);
  }
  const soNhomMoi = Math.ceil(cho.length / HV_MOI_NHOM);
  const nhomMoi = [];
  if (soNhomMoi) {
    const [gy, ban] = await Promise.all([
      goiY(lop.hang),
      pool.request().input("id", mssql.Int, lop.id).query(`
        SELECT n.giao_vien, n.xe, n.xe_b1 FROM ${NHOM_TABLE} n JOIN ${LOP_TABLE} l ON l.id = n.lop_id
        WHERE n.lop_id = @id OR l.ngay_ket_thuc IS NULL OR l.ngay_ket_thuc >= CAST(GETDATE() AS date)`),
    ]);
    const gvBan = new Set(ban.recordset.map((b) => String(b.giao_vien || "").trim().toLowerCase()).filter(Boolean));
    const xeBan = new Set(ban.recordset.flatMap((b) => [b.xe, b.xe_b1]).map(chuanBienSo).filter(Boolean));
    const xeHopLe = new Map(gy.xe.map((x) => [chuanBienSo(x.bien_so_xe), x]));
    const moc = lop.ngay_ket_thuc || lop.ngay_khai_giang || new Date().toISOString().slice(0, 10);
    const xeConHan = (bs) => {
      const x = xeHopLe.get(chuanBienSo(bs));
      return x && (!x.het_han_gpxtl || x.het_han_gpxtl >= moc);
    };
    const moTo = laMoTo(lop.hang);
    const cot = String(lop.hang).toUpperCase() === "B1" ? "xe_b1" : "xe_b2";
    for (const g of gy.giao_vien) {
      if (nhomMoi.length >= soNhomMoi) break;
      if (gvBan.has(g.ten.trim().toLowerCase())) continue;
      let xe = null;
      if (!moTo) {
        xe = [g[cot], g.xe_b2, g.xe_b1].find((bs) => bs && !xeBan.has(chuanBienSo(bs)) && xeConHan(bs)) || null;
        if (!xe) continue;
        xeBan.add(chuanBienSo(xe));
      }
      let xeB1 = null;
      if (canXeB1(lop.hang) && g.xe_b1 && chuanBienSo(g.xe_b1) !== chuanBienSo(xe) && !xeBan.has(chuanBienSo(g.xe_b1))) {
        xeB1 = g.xe_b1;
        xeBan.add(chuanBienSo(xeB1));
      }
      gvBan.add(g.ten.trim().toLowerCase());
      nhomMoi.push({ giao_vien: g.ten, xe, xe_b1: xeB1 });
    }
    while (nhomMoi.length < soNhomMoi) nhomMoi.push({ giao_vien: null, xe: null }); // thiếu GV/xe -> để trống, phân công tay
  }

  await trongGiaoDich(async (tx) => {
    for (const [nhomId, hvIds] of ganTheo) {
      const q = new mssql.Request(tx).input("n", mssql.Int, nhomId);
      hvIds.forEach((v, i) => q.input(`i${i}`, mssql.Int, v));
      await q.query(`UPDATE ${TABLE} SET nhom_id = @n WHERE id IN (${hvIds.map((_, i) => `@i${i}`).join(",")})`);
    }
    let stt = ct.nhom.reduce((m, n) => Math.max(m, n.stt), 0);
    for (const nm of nhomMoi) {
      const hvIds = cho.splice(0, HV_MOI_NHOM);
      const r = await new mssql.Request(tx).input("lop", mssql.Int, lop.id).input("stt", mssql.Int, ++stt)
        .input("gv", mssql.NVarChar(255), nm.giao_vien).input("xe", mssql.NVarChar(50), nm.xe).input("b1", mssql.NVarChar(50), nm.xe_b1 || null)
        .query(`INSERT INTO ${NHOM_TABLE} (lop_id, stt, giao_vien, xe, xe_b1) OUTPUT INSERTED.id VALUES (@lop, @stt, @gv, @xe, @b1)`);
      const q = new mssql.Request(tx).input("n", mssql.Int, r.recordset[0].id);
      hvIds.forEach((v, i) => q.input(`i${i}`, mssql.Int, v));
      await q.query(`UPDATE ${TABLE} SET nhom_id = @n WHERE id IN (${hvIds.map((_, i) => `@i${i}`).join(",")})`);
    }
  });
  return chiTiet(lop.id);
}

/** Học viên đủ điều kiện, chưa vào lớp nào, cùng hạng lớp -> ứng viên để thêm / thay thế */
async function ungVien(lopId, query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await layLop(pool, lopId);
  const req = pool.request().input("hang", mssql.NVarChar(20), lop.hang);
  let tim = "";
  if (chuoi(query.search)) {
    req.input("q", mssql.NVarChar(255), `%${chuoi(query.search)}%`);
    tim = "AND (h.ho_ten LIKE @q OR h.cccd LIKE @q OR h.ma_ho_so LIKE @q OR h.dien_thoai LIKE @q)";
  }
  const r = await req.query(`SELECT TOP 200 ${HV_COLUMNS} FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY}
    WHERE ${DU_DIEU_KIEN} AND h.lop_id IS NULL AND ${HANG_HV} = @hang ${tim}
    ORDER BY COALESCE(h.thoi_gian_khai, h.created_at), h.id`);
  return r.recordset;
}

/**
 * Điều chỉnh học viên của lớp (trước khi xác thực):
 *  - thay: { cu, moi } học viên mới vào đúng nhóm của người cũ, người cũ trả về danh sách chờ
 *  - them: { ids, nhom_id }   - bo: { ids }
 */
async function dieuChinhHocVien(lopId, body = {}, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await canSua(pool, lopId);
  if (lop.khai_giang_at) throw httpError(400, `Lớp ${lop.hang} - ${lop.khoa} đã khai giảng, không thay đổi học viên được nữa`);
  const ten = `${lop.hang} - ${lop.khoa}`;
  const kieu = body.kieu;
  const ids = (v) => [...new Set((Array.isArray(v) ? v : [v]).map(Number).filter(Boolean))];

  const kiemTraMoi = async (list) => {
    const q = pool.request();
    list.forEach((v, i) => q.input(`i${i}`, mssql.Int, v));
    const r = await q.query(`SELECT h.id, h.ma_ho_so, h.ho_ten, ${HANG_HV} AS hang, h.lop_id, CASE WHEN ${DU_DIEU_KIEN} THEN 1 ELSE 0 END AS du_dk
      FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE h.id IN (${list.map((_, i) => `@i${i}`).join(",")})`);
    const loi = [];
    if (r.recordset.length < list.length) loi.push("Có học viên không tồn tại");
    for (const h of r.recordset) {
      const t = `${h.ho_ten} (${h.ma_ho_so})`;
      if (!h.du_dk) loi.push(`${t} chưa đủ điều kiện`);
      else if (h.lop_id) loi.push(`${t} đã ở lớp khác`);
      else if (String(h.hang || "").toUpperCase() !== String(lop.hang).toUpperCase()) loi.push(`${t} học hạng ${h.hang || "—"}, không khớp lớp ${lop.hang}`);
    }
    if (loi.length) throw httpError(400, loi.join("; "));
  };
  const trongLop = async (list) => {
    const q = pool.request().input("lop", mssql.Int, lop.id);
    list.forEach((v, i) => q.input(`i${i}`, mssql.Int, v));
    const r = await q.query(`SELECT id, nhom_id FROM ${TABLE} WHERE lop_id = @lop AND id IN (${list.map((_, i) => `@i${i}`).join(",")})`);
    if (r.recordset.length < list.length) throw httpError(400, "Có học viên không thuộc lớp này");
    return r.recordset;
  };
  const vao = (tx, list, nhomId) => {
    const u = new mssql.Request(tx).input("lop", mssql.Int, lop.id).input("n", mssql.Int, nhomId || null);
    list.forEach((v, i) => u.input(`i${i}`, mssql.Int, v));
    return u.query(`UPDATE ${TABLE} SET lop_id = @lop, nhom_id = @n, xep_lop_at = GETDATE(), da_vao_khoa = ${lop.trang_thai === "da_vao_khoa" ? 1 : 0}
                    WHERE lop_id IS NULL AND id IN (${list.map((_, i) => `@i${i}`).join(",")})`);
  };
  const ra = (tx, list) => {
    const u = new mssql.Request(tx).input("lop", mssql.Int, lop.id);
    list.forEach((v, i) => u.input(`i${i}`, mssql.Int, v));
    return u.query(`UPDATE ${TABLE} SET lop_id = NULL, nhom_id = NULL, xep_lop_at = NULL, da_vao_khoa = 0
                    WHERE lop_id = @lop AND id IN (${list.map((_, i) => `@i${i}`).join(",")})`);
  };

  if (kieu === "thay") {
    const [cu] = ids(body.cu);
    const [moi] = ids(body.moi);
    if (!cu || !moi) throw httpError(400, "Chọn học viên cần thay và học viên thay thế");
    const [hvCu] = await trongLop([cu]);
    await kiemTraMoi([moi]);
    await trongGiaoDich(async (tx, log) => {
      await ra(tx, [cu]);
      await vao(tx, [moi], hvCu.nhom_id);
      await log(cu, "bo_xep_lop", `Được thay ra khỏi lớp ${ten}`, nguoi);
      await log(moi, "xep_lop", `Thay vào lớp ${ten}`, nguoi);
    });
  } else if (kieu === "them") {
    const list = ids(body.ids);
    if (!list.length) throw httpError(400, "Chưa chọn học viên");
    await kiemTraMoi(list);
    const si = await pool.request().input("lop", mssql.Int, lop.id).query(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE lop_id = @lop`);
    if (lop.suc_chua && si.recordset[0].n + list.length > lop.suc_chua) throw httpError(400, `Lớp chỉ còn ${Math.max(0, lop.suc_chua - si.recordset[0].n)} chỗ trống`);
    await trongGiaoDich(async (tx, log) => {
      await vao(tx, list, null);
      for (const v of list) await log(v, "xep_lop", `Thêm vào lớp ${ten}`, nguoi);
    });
  } else if (kieu === "bo") {
    const list = ids(body.ids);
    if (!list.length) throw httpError(400, "Chưa chọn học viên");
    await trongLop(list);
    await trongGiaoDich(async (tx, log) => {
      await ra(tx, list);
      for (const v of list) await log(v, "bo_xep_lop", `Bỏ khỏi lớp ${ten}`, nguoi);
    });
  } else throw httpError(400, "Thao tác không hợp lệ");
  return chiTiet(lop.id);
}

/** Xác thực dữ liệu: đủ điều kiện (không còn cảnh báo) mới cho in báo cáo gửi Cục. huy=true -> bỏ xác thực */
/** Bước 1: duyệt danh sách học viên (đủ nhóm, ≤ 5 HV/nhóm, nhóm có giáo viên) -> mới sang bước 2 */
async function duyetDs(id, nguoi = null, huy = false) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await canSua(pool, id);
  if (!huy) {
    const ct = await chiTiet(lop.id);
    const loi = [];
    if (!ct.hoc_vien.length) loi.push("Lớp chưa có học viên");
    const chua = ct.hoc_vien.filter((h) => !h.nhom_id).length;
    if (chua) loi.push(`Còn ${chua} học viên chưa vào nhóm`);
    ct.nhom.filter((n) => n.so_hv > HV_MOI_NHOM).forEach((n) => loi.push(`Nhóm ${n.stt} có ${n.so_hv} học viên (tối đa ${HV_MOI_NHOM})`));
    const thieuGv = ct.nhom.filter((n) => n.so_hv && !n.giao_vien);
    if (thieuGv.length) loi.push(`Nhóm ${thieuGv.map((n) => n.stt).join(", ")} chưa có giáo viên`);
    if (loi.length) throw httpError(400, `Chưa duyệt được danh sách: ${loi.join("; ")}`);
  }
  await pool.request().input("id", mssql.Int, lop.id).input("ng", mssql.NVarChar(255), huy ? null : nguoi)
    .query(`UPDATE ${LOP_TABLE} SET duyet_ds_at = ${huy ? "NULL" : "GETDATE()"}, duyet_ds_nguoi = @ng WHERE id = @id`);
  return chiTiet(lop.id);
}

/**
 * Lớp lý thuyết. body.kieu:
 *  can_bang: chia lại đều (số lớp = ceil(HV/35)) · chuyen: { nhom_ids, lop } chuyển nhóm sang lớp khác
 *  them_lop: thêm 1 lớp trống · xoa_lop: { lop } xoá lớp trống
 */
async function lopLyThuyet(lopId, body = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await canSua(pool, lopId);
  const ext = await pool.request().input("id", mssql.Int, lop.id).query(`SELECT so_lop_lt, gvcn_th FROM ${LOP_TABLE} WHERE id = @id`);
  const nhom = await layNhom(pool, lop.id);
  const plt = phanLopLt(nhom, ext.recordset[0].so_lop_lt);
  let gvcn = docGvcn(ext.recordset[0].gvcn_th);
  let soLop = plt.so_lop;
  const gan = new Map(plt.lt);
  const kieu = String(body.kieu || "");
  if (kieu === "can_bang") {
    const tong = nhom.reduce((t, n) => t + n.so_hv, 0);
    soLop = Math.max(1, Math.ceil(tong / HV_MOI_LOP_LT));
    const muc = Math.ceil(tong / soLop);
    const tai = Array(soLop).fill(0);
    let i = 0;
    for (const n of nhom) {
      if (tai[i] + n.so_hv > muc && i < soLop - 1) i++;
      gan.set(n.id, i + 1);
      tai[i] += n.so_hv;
    }
  } else if (kieu === "chuyen") {
    const den = Number(body.lop);
    const ids = new Set((Array.isArray(body.nhom_ids) ? body.nhom_ids : []).map(Number));
    if (!ids.size) throw httpError(400, "Chưa chọn nhóm");
    if (!(den >= 1 && den <= soLop)) throw httpError(400, "Lớp lý thuyết không hợp lệ");
    for (const n of nhom) if (ids.has(n.id)) gan.set(n.id, den);
    const tai = nhom.reduce((t, n) => (gan.get(n.id) === den ? t + n.so_hv : t), 0);
    if (tai > HV_MOI_LOP_LT) throw httpError(400, `Lớp LT${String(den).padStart(2, "0")} sẽ có ${tai} học viên (tối đa ${HV_MOI_LOP_LT})`);
  } else if (kieu === "them_lop") {
    soLop += 1;
  } else if (kieu === "xoa_lop") {
    const x = Number(body.lop);
    if (!(x >= 1 && x <= soLop)) throw httpError(400, "Lớp lý thuyết không hợp lệ");
    if (soLop <= 1) throw httpError(400, "Phải còn ít nhất 1 lớp");
    if (nhom.some((n) => gan.get(n.id) === x)) throw httpError(400, "Chỉ xoá được lớp không còn nhóm nào");
    for (const n of nhom) if (gan.get(n.id) > x) gan.set(n.id, gan.get(n.id) - 1);
    gvcn = gvcn.filter((_, i) => i !== x - 1);
    soLop -= 1;
  } else throw httpError(400, "Thao tác không hợp lệ");

  await trongGiaoDich(async (tx) => {
    for (const n of nhom) {
      await new mssql.Request(tx).input("id", mssql.Int, n.id).input("lt", mssql.Int, gan.get(n.id)).query(`UPDATE ${NHOM_TABLE} SET lop_lt = @lt WHERE id = @id`);
    }
    await new mssql.Request(tx).input("id", mssql.Int, lop.id).input("k", mssql.Int, soLop).input("cn", mssql.NVarChar(mssql.MAX), JSON.stringify(gvcn.slice(0, soLop)))
      .query(`UPDATE ${LOP_TABLE} SET so_lop_lt = @k, gvcn_th = @cn WHERE id = @id`);
  });
  return chiTiet(lop.id);
}

/** GV chủ nhiệm thực hành theo lớp lý thuyết: { gvcn: [tên lớp 1, tên lớp 2, ...] } — chọn trong GV của khoá */
async function luuGvcn(lopId, body = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await canSua(pool, lopId);
  const ds = (Array.isArray(body.gvcn) ? body.gvcn : []).slice(0, 100).map((x) => chuoi(x));
  const nhom = await layNhom(pool, lop.id);
  const gvKhoa = new Set(nhom.map((n) => n.giao_vien && n.giao_vien.trim().toLowerCase()).filter(Boolean));
  const ngoai = ds.filter((x) => x && !gvKhoa.has(x.trim().toLowerCase()));
  if (ngoai.length) throw httpError(400, `GV chủ nhiệm phải là giáo viên của khoá: ${ngoai.join(", ")}`);
  await pool.request().input("id", mssql.Int, lop.id).input("cn", mssql.NVarChar(mssql.MAX), JSON.stringify(ds))
    .query(`UPDATE ${LOP_TABLE} SET gvcn_th = @cn WHERE id = @id`);
  return chiTiet(lop.id);
}

async function xacThuc(id, nguoi = null, huy = false) {
  await ensureTables();
  const pool = await connectSQL();
  const ct = await chiTiet(id);
  if (!huy && !ct.du_dieu_kien_xac_thuc) {
    throw httpError(400, `Chưa xác thực được: ${ct.canh_bao.filter((c) => c.muc !== "ok").map((c) => c.text).join("; ")}`);
  }
  await pool.request().input("id", mssql.Int, ct.lop.id).input("ng", mssql.NVarChar(255), huy ? null : nguoi)
    .query(`UPDATE ${LOP_TABLE} SET xac_thuc_at = ${huy ? "NULL" : "GETDATE()"}, nguoi_xac_thuc = @ng WHERE id = @id`);
  return chiTiet(ct.lop.id);
}

module.exports = { duyetDs, lopLyThuyet, luuGvcn, chiTiet, goiY, luuThongTin, luuNhom, luuLyThuyet, xoaNhom, ganNhom, tuDongGhep, xacThuc, ungVien, dieuChinhHocVien };
