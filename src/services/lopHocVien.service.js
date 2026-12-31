"use strict";

/**
 * Đào tạo — popup "Danh sách học viên trong lớp" (màn Vào khóa):
 *  - danh sách HV của lớp kèm trạng thái học phí / đào tạo + số liệu
 *  - ảnh chân dung (thumbnail), chi tiết 1 HV
 *  - cập nhật đào tạo (đã sát hạch / hoàn thành), chuyển lớp, sửa nhanh SĐT / khám SK / ghi chú
 *  - xuất Excel có gắn ảnh HV, tuỳ chọn kèm thư mục ảnh (file .zip)
 */

const fs = require("fs");
const path = require("path");
const mssql = require("mssql");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const sharp = require("sharp");
const connectSQL = require("../configs/sql");
const xepLop = require("./xepLop.service");
const tiepSinh = require("./tiepSinh.service");
const { ROOT: ANH_ROOT } = require("../helpers/anhTiepSinh.helper");

const { ensureTables: ensureXepLop, LOP_TABLE, TABLE, PHIEU_TABLE, DA_THU_APPLY, HV_COLUMNS, TT_LOP, NHOM_TABLE, laHangOTo, layLop, canDuKien, phaiThuTam, chuoi, httpError, trongGiaoDich } = xepLop._internal;
const { LOG_TABLE } = tiepSinh._internal;

let _init = null;
function ensureTables() {
  if (_init) return _init;
  _init = (async () => {
    await ensureXepLop();
    // cột sat_hach_at / hoan_thanh_at: thêm ở tiepSinh.service (bảng gốc + VIEW gộp)
  })().catch((e) => {
    _init = null;
    throw e;
  });
  return _init;
}

const idList = (ids) => [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Boolean))];
const inList = (req, list, p = "i") => {
  list.forEach((v, i) => req.input(`${p}${i}`, mssql.Int, v));
  return list.map((_, i) => `@${p}${i}`).join(",");
};

const COT_LOP = `${HV_COLUMNS}, h.gioi_tinh, h.bo_hoc_at, h.nop_kt_so_tien AS phai_thu, t.da_thu, h.kham_suc_khoe,
  CONVERT(varchar(10), h.ngay_kham, 23) AS ngay_kham, CONVERT(varchar(16), h.thoi_gian_kham, 120) AS thoi_gian_kham,
  CONVERT(varchar(19), h.khai_giang_at, 120) AS khai_giang_at, CONVERT(varchar(19), h.sat_hach_at, 120) AS sat_hach_at,
  CONVERT(varchar(19), h.hoan_thanh_at, 120) AS hoan_thanh_at, CONVERT(varchar(19), h.updated_at, 120) AS updated_at,
  CAST(CASE WHEN h.anh_chan_dung IS NULL OR h.anh_chan_dung = '' THEN 0 ELSE 1 END AS BIT) AS co_anh, h.ghi_chu,
  h.gplx_hang, h.gplx_so, CONVERT(varchar(10), h.gplx_ngay_cap, 23) AS gplx_ngay_cap`;

const TT_THU = { da_thu: "Đã thu", thu_thieu: "Thu thiếu", chua_thu: "Chưa thu", bo_hoc: "Bỏ học" };
const TT_DAO_TAO = { cho_khai_giang: "Chờ khai giảng", dang_hoc: "Đang học", da_sat_hach: "Đã sát hạch", hoan_thanh: "Hoàn thành", bo_hoc: "Bỏ học" };

function boSung(h) {
  const daThu = Number(h.da_thu || 0);
  const conLai = h.bo_hoc_at || h.phai_thu === null ? 0 : Math.max(0, Number(h.phai_thu) - daThu);
  const thu = h.bo_hoc_at ? "bo_hoc" : daThu > 0 && (h.phai_thu === null || daThu >= h.phai_thu) ? "da_thu" : daThu > 0 ? "thu_thieu" : "chua_thu";
  const daoTao = h.bo_hoc_at ? "bo_hoc" : h.hoan_thanh_at ? "hoan_thanh" : h.sat_hach_at ? "da_sat_hach" : h.khai_giang_at ? "dang_hoc" : "cho_khai_giang";
  return { ...h, da_thu: daThu, con_lai: conLai, trang_thai_thu: thu, trang_thai_dao_tao: daoTao };
}

/** Danh sách HV trong lớp + số liệu */
async function hocVienLop(id) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await layLop(pool, id);
  const r = await pool.request().input("id", mssql.Int, lop.id)
    .query(`SELECT ${COT_LOP} FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE h.lop_id = @id ORDER BY h.xep_lop_at, h.id`);
  const hv = (await phaiThuTam(pool, r.recordset)).map(boSung);
  const dem = (k, v) => hv.filter((h) => h[k] === v).length;
  return {
    lop,
    hoc_vien: hv,
    thong_ke: {
      tong: hv.length,
      da_thu: dem("trang_thai_thu", "da_thu"),
      chua_thu: hv.filter((h) => ["chua_thu", "thu_thieu"].includes(h.trang_thai_thu)).length,
      cho_khai_giang: dem("trang_thai_dao_tao", "cho_khai_giang"),
      dang_hoc: dem("trang_thai_dao_tao", "dang_hoc"),
      da_sat_hach: dem("trang_thai_dao_tao", "da_sat_hach"),
      hoan_thanh: dem("trang_thai_dao_tao", "hoan_thanh"),
      tien_con_thu: hv.reduce((s, h) => s + h.con_lai, 0),
    },
  };
}

/** Chi tiết 1 HV (panel "Thông tin học viên"): hồ sơ + phiếu thu + lớp + lịch sử */
async function chiTietHocVien(id) {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool.request().input("id", mssql.Int, Number(id)).query(`
    SELECT ${COT_LOP}, CONVERT(varchar(10), h.ngay_cap_cccd, 23) AS ngay_cap_cccd, h.noi_cap, h.quoc_tich, h.noi_o_hien_tai, h.email,
      h.nguoi_duyet, CONVERT(varchar(19), h.duyet_at, 120) AS duyet_at, h.trang_thai, h.ly_do_bo_hoc,
      h.chiet_khau, h.tien_duoc_chuyen
    FROM ${TABLE} h WITH (NOLOCK) ${DA_THU_APPLY} WHERE h.id = @id;

    SELECT id, so_phieu, so_tien, hinh_thuc, ghi_chu, nguoi_thu, CONVERT(varchar(19), created_at, 120) AS created_at
    FROM ${PHIEU_TABLE} WITH (NOLOCK) WHERE ho_so_id = @id ORDER BY id DESC;

    SELECT TOP 50 hanh_dong, noi_dung, nguoi, CONVERT(varchar(19), created_at, 120) AS created_at
    FROM ${LOG_TABLE} WITH (NOLOCK) WHERE ho_so_id = @id ORDER BY id DESC;`);
  const goc = r.recordsets[0][0];
  if (!goc) throw httpError(404, "Không tìm thấy học viên");
  const [hv] = (await phaiThuTam(pool, [goc])).map(boSung);
  const lop = hv.lop_id ? await layLop(pool, hv.lop_id).catch(() => null) : null;
  return { ...hv, lop, phieu_thu: r.recordsets[1], lich_su: r.recordsets[2] };
}

// ─── Ảnh chân dung ─────────────────────────────
async function docAnhGoc(val) {
  if (!val) return null;
  if (val.startsWith("file:")) {
    const file = path.resolve(ANH_ROOT, val.slice(5));
    if (!file.startsWith(path.resolve(ANH_ROOT))) return null;
    return fs.promises.readFile(file).catch(() => null);
  }
  const m = /^data:image\/[\w+.-]+;base64,(.+)$/s.exec(val);
  return m ? Buffer.from(m[1], "base64") : null;
}

/** Ảnh HV (JPEG). w = chiều rộng thumbnail (mặc định ảnh gốc) */
async function anhHocVien(id, w) {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool.request().input("id", mssql.Int, Number(id)).query(`SELECT anh_chan_dung FROM ${TABLE} WITH (NOLOCK) WHERE id = @id`);
  const buf = await docAnhGoc(r.recordset[0]?.anh_chan_dung);
  if (!buf) return null;
  const rong = Math.min(800, Math.max(0, parseInt(w, 10) || 0));
  try {
    const img = sharp(buf).rotate();
    return await (rong ? img.resize({ width: rong, withoutEnlargement: true }) : img).jpeg({ quality: 82 }).toBuffer();
  } catch {
    return null;
  }
}

// ─── Thao tác ─────────────────────────────
/** Cập nhật đào tạo: dang_hoc (bỏ đánh dấu) | da_sat_hach | hoan_thanh */
async function capNhatDaoTao(lopId, ids, trangThai, nguoi) {
  await ensureTables();
  const list = idList(ids);
  if (!list.length) throw httpError(400, "Chưa chọn học viên");
  const set = {
    dang_hoc: ["sat_hach_at = NULL, hoan_thanh_at = NULL", "Bỏ đánh dấu sát hạch / hoàn thành"],
    da_sat_hach: ["sat_hach_at = ISNULL(sat_hach_at, GETDATE()), hoan_thanh_at = NULL", "Đánh dấu đã sát hạch"],
    hoan_thanh: ["sat_hach_at = ISNULL(sat_hach_at, GETDATE()), hoan_thanh_at = ISNULL(hoan_thanh_at, GETDATE())", "Đánh dấu hoàn thành khoá học"],
  }[trangThai];
  if (!set) throw httpError(400, "Trạng thái đào tạo không hợp lệ");
  await trongGiaoDich(async (tx, log) => {
    const q = new mssql.Request(tx).input("lop", mssql.Int, Number(lopId));
    const r = await q.query(`DECLARE @o TABLE (id INT);
      UPDATE ${TABLE} SET ${set[0]} OUTPUT INSERTED.id INTO @o
      WHERE lop_id = @lop AND bo_hoc_at IS NULL AND id IN (${inList(q, list)});
      SELECT id FROM @o;`);
    for (const { id } of r.recordset) await log(id, "dao_tao", set[1], nguoi);
  });
  return hocVienLop(lopId);
}

/** Chuyển HV sang lớp dự kiến khác (cùng hạng, còn chỗ) */
async function chuyenLop(lopId, ids, lopMoiId, nguoi) {
  await ensureTables();
  const list = idList(ids);
  if (!list.length) throw httpError(400, "Chưa chọn học viên");
  const pool = await connectSQL();
  const [cu, moi] = await Promise.all([layLop(pool, lopId), layLop(pool, lopMoiId)]);
  if (cu.id === moi.id) throw httpError(400, "Chọn lớp khác lớp hiện tại");
  canDuKien(cu);
  canDuKien(moi);
  if (moi.si_so + list.length > moi.suc_chua) throw httpError(400, `Lớp ${moi.hang} - ${moi.khoa} chỉ còn ${Math.max(0, moi.suc_chua - moi.si_so)} chỗ trống`);
  const q = pool.request().input("lop", mssql.Int, cu.id);
  const r = await q.query(`SELECT h.id, h.ho_ten, CASE WHEN h.loai_hinh LIKE N'%A.02%' THEN 'A.02' ELSE h.hang END AS hang
    FROM ${TABLE} h WHERE h.lop_id = @lop AND h.id IN (${inList(q, list)})`);
  if (r.recordset.length < list.length) throw httpError(400, "Có học viên không thuộc lớp hiện tại");
  const sai = r.recordset.filter((h) => String(h.hang || "").toUpperCase() !== moi.hang);
  if (sai.length) throw httpError(400, `${sai.map((h) => h.ho_ten).join(", ")} không cùng hạng ${moi.hang} của lớp mới`);
  await trongGiaoDich(async (tx, log) => {
    const u = new mssql.Request(tx).input("cu", mssql.Int, cu.id).input("moi", mssql.Int, moi.id);
    await u.query(`UPDATE ${TABLE} SET lop_id = @moi, xep_lop_at = GETDATE(), nhom_id = NULL WHERE lop_id = @cu AND id IN (${inList(u, list)})`);
    for (const id of list) await log(id, "chuyen_lop", `Chuyển lớp ${cu.hang} - ${cu.khoa} → ${moi.hang} - ${moi.khoa}`, nguoi);
  });
  return hocVienLop(cu.id);
}

/** Sửa nhanh: SĐT, thời gian khám sức khoẻ, ghi chú (không ảnh hưởng học phí) */
async function suaHocVien(id, body = {}, nguoi) {
  await ensureTables();
  const sdt = body.dien_thoai === undefined ? undefined : chuoi(String(body.dien_thoai || "").replace(/[^\d+]/g, ""), 20);
  const tgk = body.thoi_gian_kham === undefined ? undefined : chuoi(body.thoi_gian_kham, 16);
  if (tgk && !/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(tgk)) throw httpError(400, "Thời gian khám sức khoẻ không hợp lệ");
  const set = [];
  const pool = await connectSQL();
  const q = pool.request().input("id", mssql.Int, Number(id));
  if (sdt !== undefined) set.push("dien_thoai = @sdt") && q.input("sdt", mssql.VarChar(20), sdt);
  if (tgk !== undefined) set.push("thoi_gian_kham = CONVERT(datetime, @tgk, 120)") && q.input("tgk", mssql.VarChar(16), tgk);
  if (body.ghi_chu !== undefined) set.push("ghi_chu = @gc") && q.input("gc", mssql.NVarChar(1000), chuoi(body.ghi_chu, 1000));
  if (!set.length) throw httpError(400, "Không có gì để cập nhật");
  const r = await q.query(`UPDATE ${TABLE} SET ${set.join(", ")}, updated_at = GETDATE() WHERE id = @id`);
  if (!r.rowsAffected[0]) throw httpError(404, "Không tìm thấy học viên");
  await trongGiaoDich(async (tx, log) => log(Number(id), "cap_nhat", `Sửa nhanh ở lớp: ${Object.keys(body).join(", ")}`, nguoi));
  return chiTietHocVien(id);
}

// ─── Xuất Excel ─────────────────────────────
const boDau = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D");
const fmtNgay = (v) => (v ? String(v).slice(0, 10).split("-").reverse().join("/") : "");
const fmtGio = (v) => (v ? `${String(v).slice(11, 16)} ${fmtNgay(v)}`.trim() : "");

/**
 * Excel danh sách HV lớp, mỗi dòng gắn ảnh chân dung.
 * opts: { ids (chỉ xuất HV đã chọn), kem_anh (gắn ảnh vào Excel, mặc định có), thu_muc (kèm thư mục ảnh -> trả .zip),
 *   cot (tên các cột cần xuất; không gửi = đủ cột. "Ảnh" / "Tên file ảnh" theo kem_anh / thu_muc) }
 */
async function xuatExcel(lopId, opts = {}) {
  const { lop, hoc_vien: tatCa } = await hocVienLop(lopId);
  const chon = idList(opts.ids);
  const ds = chon.length ? tatCa.filter((h) => chon.includes(h.id)) : tatCa;
  if (!ds.length) throw httpError(400, "Không có học viên để xuất");
  const kemAnh = opts.kem_anh !== false;
  const thuMuc = !!opts.thu_muc;
  const tenLop = `${lop.hang} - ${lop.khoa}`;
  // Lớp ô tô: thêm cột giáo viên / xe tập lái / xe BSTĐ + sheet phân công GV – xe
  const oto = laHangOTo(lop.hang);
  const pc = new Map();
  let nhomOto = [];
  if (oto) {
    const pool = await connectSQL();
    const x = await pool.request().input("id", mssql.Int, lop.id).query(`
      SELECT h.id, n.giao_vien, n.xe, n.xe_b1 FROM ${TABLE} h WITH (NOLOCK) LEFT JOIN ${NHOM_TABLE} n WITH (NOLOCK) ON n.id = h.nhom_id WHERE h.lop_id = @id;
      SELECT n.stt, n.giao_vien, n.xe, n.xe_b1, (SELECT COUNT(*) FROM ${TABLE} h WITH (NOLOCK) WHERE h.nhom_id = n.id) AS so_hv
      FROM ${NHOM_TABLE} n WITH (NOLOCK) WHERE n.lop_id = @id ORDER BY n.stt;`);
    x.recordsets[0].forEach((y) => pc.set(y.id, y));
    nhomOto = x.recordsets[1].filter((n) => n.so_hv);
    ds.sort((a, b) => String(pc.get(a.id)?.giao_vien || "~").localeCompare(String(pc.get(b.id)?.giao_vien || "~"), "vi") || a.id - b.id);
  }

  // ảnh gốc từng HV (đọc 1 lần, dùng cho cả Excel lẫn thư mục)
  const anh = new Map();
  if (kemAnh || thuMuc) {
    const pool = await connectSQL();
    for (let i = 0; i < ds.length; i += 200) {
      const lo = ds.slice(i, i + 200).filter((h) => h.co_anh).map((h) => h.id);
      if (!lo.length) continue;
      const q = pool.request();
      const r = await q.query(`SELECT id, anh_chan_dung FROM ${TABLE} WITH (NOLOCK) WHERE id IN (${inList(q, lo)})`);
      for (const x of r.recordset) {
        const buf = await docAnhGoc(x.anh_chan_dung);
        if (!buf) continue;
        try {
          anh.set(x.id, {
            goc: await sharp(buf).rotate().jpeg({ quality: 90 }).toBuffer(),
            nho: kemAnh ? await sharp(buf).rotate().resize({ width: 150, height: 188, fit: "cover", position: "top" }).jpeg({ quality: 80 }).toBuffer() : null,
          });
        } catch { /* ảnh hỏng -> bỏ qua */ }
      }
    }
  }

  const wb = new ExcelJS.Workbook();
  wb.creator = "Quản lý đào tạo";
  const ws = wb.addWorksheet("Danh sách học viên", { views: [{ state: "frozen", ySplit: 4 }] });
  const tenFile = (h, i) => `${String(i + 1).padStart(3, "0")}_${h.ma_ho_so || h.id}_${boDau(h.ho_ten).replace(/[^\w]+/g, "_")}.jpg`;
  // [tên cột, độ rộng, giá trị(h, i)]
  const tatCaCot = [
    ["STT", 6, (h, i) => i + 1], ...(kemAnh ? [["Ảnh", 11, () => ""]] : []), ["Mã hồ sơ", 19, (h) => h.ma_ho_so], ["Họ và tên", 26, (h) => h.ho_ten],
    ["Ngày sinh", 12, (h) => fmtNgay(h.ngay_sinh)], ["Giới tính", 9, (h) => h.gioi_tinh || ""], ["CCCD", 15, (h) => h.cccd || ""],
    ["SĐT", 13, (h) => h.dien_thoai || ""], ["Địa chỉ", 36, (h) => h.dia_chi || ""],
    ["Loại hình", 26, (h) => h.loai_hinh || ""], ["Khoá học", 24, (h) => h.khoa_hoc || ""], ["Hạng", 7, (h) => h.hang || ""],
    // GPLX đã có + khám sức khoẻ (cùng bộ cột bảng Tiếp sinh / Kế toán)
    ["Hạng GPLX", 10, (h) => h.gplx_hang || ""], ["Số GPLX", 15, (h) => h.gplx_so || ""], ["Ngày cấp GPLX", 13, (h) => fmtNgay(h.gplx_ngay_cap)],
    ["Khám SK", 30, (h) => (h.kham_suc_khoe ? `${h.kham_suc_khoe}${h.ngay_kham ? ` · ${fmtNgay(h.ngay_kham)}` : ""}` : "")],
    ...(oto ? [["Giáo viên phụ trách", 22, (h) => pc.get(h.id)?.giao_vien || ""], ["Xe tập lái", 13, (h) => pc.get(h.id)?.xe || ""], ["Xe BSTĐ", 13, (h) => pc.get(h.id)?.xe_b1 || ""]] : []),
    ["Đầu mối", 20, (h) => h.dau_moi || ""], ["Cơ sở", 16, (h) => h.co_so || ""],
    // cùng bộ cột bảng "Vào khóa"
    ["Thời gian khai", 17, (h) => fmtGio(h.thoi_gian_khai)], ["Ngày nộp hồ sơ", 17, (h) => fmtGio(h.ngay_nop)],
    ["Ngày đóng đủ HP", 17, (h) => fmtGio(h.ngay_du_dk)], ["Kế toán duyệt", 20, (h) => h.kt_nguoi_duyet || ""], ["Người tiếp nhận", 20, (h) => h.nguoi_tiep_nhan || ""],
    ["Phải thu", 13, (h) => h.phai_thu ?? ""], ["Đã thu", 13, (h) => h.da_thu], ["Còn lại", 13, (h) => h.con_lai],
    ["Học phí", 12, (h) => TT_THU[h.trang_thai_thu]], ["Đào tạo", 15, (h) => TT_DAO_TAO[h.trang_thai_dao_tao]], ["Ngày vào lớp", 13, (h) => fmtNgay(h.xep_lop_at)],
    ...(thuMuc ? [["Tên file ảnh", 34, (h, i) => (anh.has(h.id) ? `anh_hoc_vien/${tenFile(h, i)}` : "(chưa có ảnh)")]] : []),
  ];
  // chọn cột: "Ảnh" / "Tên file ảnh" luôn theo kem_anh / thu_muc
  const chonCot = Array.isArray(opts.cot) && opts.cot.length ? new Set([...opts.cot.map(String), "Ảnh", "Tên file ảnh"]) : null;
  const cot = chonCot ? tatCaCot.filter(([t]) => chonCot.has(t)) : tatCaCot;
  if (!cot.some(([t]) => !["Ảnh", "Tên file ảnh"].includes(t))) throw httpError(400, "Chọn ít nhất 1 cột để xuất");
  const cotAnh = cot.findIndex(([t]) => t === "Ảnh");
  ws.columns = cot.map(([, w]) => ({ width: w }));
  ws.mergeCells(1, 1, 1, cot.length);
  ws.getCell(1, 1).value = `DANH SÁCH HỌC VIÊN LỚP ${tenLop.toUpperCase()}`;
  ws.getCell(1, 1).font = { bold: true, size: 15, color: { argb: "FF0646A8" } };
  ws.getCell(1, 1).alignment = { horizontal: "center" };
  ws.mergeCells(2, 1, 2, cot.length);
  ws.getCell(2, 1).value = `Khai giảng: ${fmtNgay(lop.ngay_khai_giang) || "—"} · Cơ sở: ${lop.co_so || "—"} · Sĩ số: ${ds.length} · Xuất lúc ${new Date().toLocaleString("vi-VN")}`;
  ws.getCell(2, 1).alignment = { horizontal: "center" };
  ws.getCell(2, 1).font = { italic: true, color: { argb: "FF555555" } };
  const head = ws.getRow(4);
  cot.forEach(([t], i) => {
    const c = head.getCell(i + 1);
    c.value = t;
    c.font = { bold: true, color: { argb: "FFFFFFFF" } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF16357A" } };
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
  });
  head.height = 24;

  const GIUA = new Set(["STT", "Ảnh", "Ngày sinh", "Giới tính", "Hạng", "Hạng GPLX", "Ngày cấp GPLX", "Học phí", "Đào tạo", "Ngày vào lớp"]);
  const vien = { style: "thin", color: { argb: "FFD7E5F8" } };
  ds.forEach((h, i) => {
    const row = ws.getRow(5 + i);
    const gt = cot.map(([, , f]) => f(h, i));
    gt.forEach((v, j) => {
      const c = row.getCell(j + 1);
      c.value = v;
      c.border = { top: vien, left: vien, bottom: vien, right: vien };
      c.alignment = { vertical: "middle", wrapText: true, horizontal: GIUA.has(cot[j][0]) ? "center" : undefined };
      if (["Phải thu", "Đã thu", "Còn lại"].includes(cot[j][0])) c.numFmt = "#,##0";
    });
    row.height = kemAnh ? 72 : 20;
    const a = anh.get(h.id);
    if (kemAnh && a?.nho && cotAnh >= 0) {
      const imgId = wb.addImage({ buffer: a.nho, extension: "jpeg" });
      ws.addImage(imgId, { tl: { col: cotAnh + 0.12, row: 4 + i + 0.06 }, ext: { width: 60, height: 75 }, editAs: "oneCell" });
    }
  });

  if (oto) {
    const ws2 = wb.addWorksheet("Phân công GV - Xe");
    ws2.columns = [{ width: 6 }, { width: 28 }, { width: 15 }, { width: 15 }, { width: 8 }, { width: 70 }];
    ws2.mergeCells(1, 1, 1, 6);
    ws2.getCell(1, 1).value = `PHÂN CÔNG GIÁO VIÊN – XE LỚP ${tenLop.toUpperCase()}`;
    ws2.getCell(1, 1).font = { bold: true, size: 14, color: { argb: "FF0646A8" } };
    ws2.getCell(1, 1).alignment = { horizontal: "center" };
    const h2 = ws2.getRow(3);
    ["STT", "Giáo viên", "Xe tập lái", "Xe BSTĐ", "Số HV", "Học viên"].forEach((t, i) => {
      const c = h2.getCell(i + 1);
      c.value = t;
      c.font = { bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF16357A" } };
      c.alignment = { horizontal: "center" };
    });
    nhomOto.forEach((n, i) => {
      const ten = tatCa.filter((h) => pc.get(h.id)?.giao_vien === n.giao_vien).map((h) => h.ho_ten).join(", ");
      const row = ws2.getRow(4 + i);
      [i + 1, n.giao_vien || "", n.xe || "", n.xe_b1 || "", n.so_hv, ten].forEach((v, j) => {
        const c = row.getCell(j + 1);
        c.value = v;
        c.border = { top: vien, left: vien, bottom: vien, right: vien };
        c.alignment = { vertical: "middle", wrapText: true, horizontal: [0, 4].includes(j) ? "center" : undefined };
      });
    });
  }

  const excel = Buffer.from(await wb.xlsx.writeBuffer());
  const goc = `DS_lop_${boDau(tenLop).replace(/[^\w]+/g, "_")}`;
  if (!thuMuc) return { buffer: excel, filename: `${goc}.xlsx`, type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
  const zip = new JSZip();
  zip.file(`${goc}.xlsx`, excel);
  const dir = zip.folder("anh_hoc_vien");
  ds.forEach((h, i) => {
    const a = anh.get(h.id);
    if (a) dir.file(tenFile(h, i), a.goc);
  });
  return { buffer: await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), filename: `${goc}.zip`, type: "application/zip" };
}

module.exports = { hocVienLop, chiTietHocVien, anhHocVien, capNhatDaoTao, chuyenLop, suaHocVien, xuatExcel, TT_LOP };
