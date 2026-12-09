"use strict";

/**
 * Vào khóa ô tô (tách riêng mô tô):
 *  - Setup giáo viên – xe: mỗi GV gắn sẵn xe tập lái chính (B2 / C1) + xe B1 số tự động đi kèm.
 *    Lần đầu tự lấy từ lịch sử phân công gần nhất (bảng dang_ky_xe_gv), sau đó sửa ở màn Setup GV – xe.
 *  - Xếp lớp theo nhóm: chọn 1 GV (xe tự gắn theo GV) -> chọn tối đa 5 học viên đúng hạng -> GV tiếp theo...
 *    Hạng B1: chỉ cần xe B1. Hạng B2, C1: xe chính + xe B1 đi kèm.
 */

const mssql = require("mssql");
const connectSQL = require("../configs/sql");
const xepLop = require("./xepLop.service");

const { ensureTables: ensureXepLop, LOP_TABLE, TABLE, NHOM_TABLE, laHangOTo, layLop, canDuKien, chuoi, httpError, trongGiaoDich } = xepLop._internal;
const GV_XE_TABLE = "giao_vien_xe";
const XE_TABLE = "xe";
const DK_TABLE = "dang_ky_xe_gv";
const HV_MOI_GV = 5;

// Biển số chuẩn hoá để so khớp (bỏ gạch, chấm, khoảng trắng)
const BIEN_SO_SQL = (cot) => `REPLACE(REPLACE(REPLACE(UPPER(${cot}), '-', ''), '.', ''), ' ', '')`;
const chuanBienSo = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const khoaTen = (v) => String(v || "").trim().replace(/\s+/g, " ").toLowerCase();
/** Hạng lớp cần xe B1 đi kèm */
const canXeB1 = (hang) => ["B2", "C1"].includes(String(hang || "").toUpperCase());

let _initPromise = null;
function ensureTables() {
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    await ensureXepLop();
    const pool = await connectSQL();
    await pool.request().query(`
      IF COL_LENGTH('${LOP_TABLE}', 'ngay_ket_thuc') IS NULL ALTER TABLE ${LOP_TABLE} ADD ngay_ket_thuc DATE NULL;
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${GV_XE_TABLE}')
      BEGIN
        CREATE TABLE ${GV_XE_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          giao_vien NVARCHAR(255) NOT NULL,
          xe_chinh NVARCHAR(50) NULL,
          xe_b1 NVARCHAR(50) NULL,
          dang_day BIT NOT NULL DEFAULT 1,
          ghi_chu NVARCHAR(500) NULL,
          updated_at DATETIME NOT NULL DEFAULT GETDATE()
        );
        CREATE UNIQUE INDEX UX_${GV_XE_TABLE}_gv ON ${GV_XE_TABLE}(giao_vien);

        -- Lần đầu: lấy xe của lần phân công gần nhất mỗi giáo viên
        IF OBJECT_ID('${DK_TABLE}') IS NOT NULL
          INSERT INTO ${GV_XE_TABLE} (giao_vien, xe_chinh, xe_b1)
          SELECT g.ten, NULLIF(LTRIM(RTRIM(x.xe_b2)), ''), NULLIF(LTRIM(RTRIM(x.xe_b1)), '')
          FROM (
            SELECT LTRIM(RTRIM(giao_vien)) AS ten, MAX(id) AS id_cuoi
            FROM ${DK_TABLE} WITH (NOLOCK)
            WHERE giao_vien IS NOT NULL AND LTRIM(RTRIM(giao_vien)) <> ''
            GROUP BY LTRIM(RTRIM(giao_vien))
          ) g
          JOIN ${DK_TABLE} x WITH (NOLOCK) ON x.id = g.id_cuoi;
      END
    `);
  })().catch((err) => {
    _initPromise = null;
    throw err;
  });
  return _initPromise;
}

/** Danh sách xe tập lái (lọc theo hạng nếu có) */
async function danhSachXe(hang) {
  await ensureTables();
  const pool = await connectSQL();
  const req = pool.request();
  const h = chuoi(hang, 20);
  if (h) req.input("hang", mssql.NVarChar(20), h.toUpperCase());
  const r = await req.query(`
    SELECT bien_so_xe, hang_xe_tap_lai AS hang, nhan_hieu, loai_xe, CONVERT(varchar(10), ngay_het_han_gpxtl, 23) AS het_han_gpxtl
    FROM ${XE_TABLE} WITH (NOLOCK) ${h ? "WHERE hang_xe_tap_lai = @hang" : ""} ORDER BY hang_xe_tap_lai, bien_so_xe`);
  return r.recordset;
}

/**
 * Giáo viên (đã setup xe) — kèm hạng của xe, số HV đã ghép trong lớp đang xếp (lopId) và lớp khác đang dạy.
 * tat_ca = true: cả GV đã ngừng (màn Setup).
 */
async function danhSachGiaoVien(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const lopId = Number(query.lop_id) || 0;
  const tatCa = ["1", "true"].includes(String(query.tat_ca));
  const r = await pool.request().input("lop", mssql.Int, lopId).query(`
    SELECT g.id, g.giao_vien, g.xe_chinh, g.xe_b1, CAST(g.dang_day AS bit) AS dang_day, g.ghi_chu,
      xc.hang_xe_tap_lai AS hang_xe_chinh, CONVERT(varchar(10), xc.ngay_het_han_gpxtl, 23) AS het_han_xe_chinh,
      xb.hang_xe_tap_lai AS hang_xe_b1, CONVERT(varchar(10), xb.ngay_het_han_gpxtl, 23) AS het_han_xe_b1
    FROM ${GV_XE_TABLE} g WITH (NOLOCK)
    OUTER APPLY (SELECT TOP 1 * FROM ${XE_TABLE} x WITH (NOLOCK) WHERE ${BIEN_SO_SQL("x.bien_so_xe")} = ${BIEN_SO_SQL("g.xe_chinh")}) xc
    OUTER APPLY (SELECT TOP 1 * FROM ${XE_TABLE} x WITH (NOLOCK) WHERE ${BIEN_SO_SQL("x.bien_so_xe")} = ${BIEN_SO_SQL("g.xe_b1")}) xb
    ${tatCa ? "" : "WHERE g.dang_day = 1"}
    ORDER BY g.giao_vien;

    -- Nhóm GV – xe ở lớp chưa kết thúc (lớp dự kiến / đang học chưa qua ngày kết thúc)
    SELECT n.lop_id, n.giao_vien, n.xe, n.xe_b1, l.hang, l.khoa, l.trang_thai,
      (SELECT COUNT(*) FROM ${TABLE} h WITH (NOLOCK) WHERE h.nhom_id = n.id) AS so_hv
    FROM ${NHOM_TABLE} n WITH (NOLOCK) JOIN ${LOP_TABLE} l WITH (NOLOCK) ON l.id = n.lop_id
    WHERE n.giao_vien IS NOT NULL AND (n.lop_id = @lop OR l.trang_thai = 'du_kien'
      OR (l.ngay_ket_thuc IS NOT NULL AND l.ngay_ket_thuc >= CAST(GETDATE() AS date)));`);

  const trongLop = new Map();
  const lopKhac = new Map();
  for (const n of r.recordsets[1]) {
    const k = khoaTen(n.giao_vien);
    if (n.lop_id === lopId) trongLop.set(k, (trongLop.get(k) || 0) + n.so_hv);
    else if (n.so_hv) (lopKhac.get(k) || lopKhac.set(k, []).get(k)).push(`${n.hang} - ${n.khoa} (${n.so_hv} HV)`);
  }
  return r.recordsets[0].map((g) => ({
    ...g,
    da_co_trong_lop: trongLop.get(khoaTen(g.giao_vien)) || 0,
    lop_khac: lopKhac.get(khoaTen(g.giao_vien)) || [],
  }));
}

/** Thêm / sửa setup GV – xe ({ id?, giao_vien, xe_chinh, xe_b1, dang_day, ghi_chu }) */
async function luuGiaoVien(body = {}) {
  await ensureTables();
  const ten = chuoi(String(body.giao_vien || "").replace(/\s+/g, " "));
  if (!ten) throw httpError(400, "Vui lòng nhập tên giáo viên");
  const id = Number(body.id) || null;
  const pool = await connectSQL();
  const trung = await pool.request().input("ten", mssql.NVarChar(255), ten).input("id", mssql.Int, id)
    .query(`SELECT id FROM ${GV_XE_TABLE} WHERE giao_vien = @ten AND (@id IS NULL OR id <> @id)`);
  if (trung.recordset.length) throw httpError(400, `Giáo viên "${ten}" đã có trong danh sách`);
  const req = pool.request().input("id", mssql.Int, id).input("ten", mssql.NVarChar(255), ten)
    .input("xc", mssql.NVarChar(50), chuoi(body.xe_chinh, 50))
    .input("xb", mssql.NVarChar(50), chuoi(body.xe_b1, 50))
    .input("dd", mssql.Bit, body.dang_day === undefined ? true : !!body.dang_day)
    .input("gc", mssql.NVarChar(500), chuoi(body.ghi_chu, 500));
  if (id) {
    const r = await req.query(`UPDATE ${GV_XE_TABLE} SET giao_vien = @ten, xe_chinh = @xc, xe_b1 = @xb, dang_day = @dd, ghi_chu = @gc, updated_at = GETDATE()
      WHERE id = @id; SELECT @@ROWCOUNT AS n`);
    if (!r.recordset[0].n) throw httpError(404, "Không tìm thấy giáo viên");
  } else {
    await req.query(`INSERT INTO ${GV_XE_TABLE} (giao_vien, xe_chinh, xe_b1, dang_day, ghi_chu) VALUES (@ten, @xc, @xb, @dd, @gc)`);
  }
  return { giao_vien: ten };
}

async function xoaGiaoVien(id) {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool.request().input("id", mssql.Int, Number(id)).query(`DELETE FROM ${GV_XE_TABLE} WHERE id = @id; SELECT @@ROWCOUNT AS n`);
  if (!r.recordset[0].n) throw httpError(404, "Không tìm thấy giáo viên");
  return { id: Number(id) };
}

/**
 * Đưa học viên vào lớp ô tô theo nhóm GV – xe.
 * body.nhom = [{ giao_vien, xe, xe_b1, ids: [hồ sơ...] }] — mỗi GV tối đa 5 HV (tính cả HV đã ghép trước trong lớp).
 */
async function themVaoLopOto(lopId, body = {}, nguoi = null) {
  await ensureTables();
  // gộp nhóm trùng giáo viên trong cùng 1 lần gửi
  const gop = new Map();
  for (const n of Array.isArray(body.nhom) ? body.nhom : []) {
    const ids = [...new Set((Array.isArray(n?.ids) ? n.ids : []).map(Number).filter(Boolean))];
    if (!ids.length) continue;
    const gv = chuoi(String(n.giao_vien || "").replace(/\s+/g, " "));
    if (!gv) throw httpError(400, "Có nhóm học viên chưa chọn giáo viên");
    const k = khoaTen(gv);
    const cu = gop.get(k);
    gop.set(k, { giao_vien: gv, xe: chuoi(n.xe, 50) || cu?.xe || null, xe_b1: chuoi(n.xe_b1, 50) || cu?.xe_b1 || null, ids: [...(cu?.ids || []), ...ids] });
  }
  const nhom = [...gop.values()];
  if (!nhom.length) throw httpError(400, "Chưa chọn học viên");
  const tatCa = nhom.flatMap((n) => n.ids);
  if (new Set(tatCa).size !== tatCa.length) throw httpError(400, "Một học viên chỉ thuộc 1 giáo viên");

  const pool = await connectSQL();
  const lop = await layLop(pool, lopId);
  canDuKien(lop);
  if (!laHangOTo(lop.hang)) throw httpError(400, `Lớp ${lop.hang} - ${lop.khoa} là lớp mô tô — xếp ở màn Vào khóa mô tô`);

  const daCo = await pool.request().input("lop", mssql.Int, lop.id).query(`
    SELECT n.id, n.stt, n.giao_vien, n.xe, n.xe_b1, (SELECT COUNT(*) FROM ${TABLE} h WITH (NOLOCK) WHERE h.nhom_id = n.id) AS so_hv
    FROM ${NHOM_TABLE} n WITH (NOLOCK) WHERE n.lop_id = @lop`);
  const loi = [];
  for (const n of nhom) {
    const ex = daCo.recordset.find((x) => khoaTen(x.giao_vien) === khoaTen(n.giao_vien));
    n.nhomCu = ex || null;
    n.xe = n.xe || ex?.xe || null;
    n.xe_b1 = n.xe_b1 || ex?.xe_b1 || null;
    if (!n.xe) loi.push(`GV ${n.giao_vien} chưa có xe tập lái`);
    if (canXeB1(lop.hang) && !n.xe_b1) loi.push(`GV ${n.giao_vien} chưa có xe B1 (số tự động) đi kèm`);
    const tong = (ex?.so_hv || 0) + n.ids.length;
    if (tong > HV_MOI_GV) {
      loi.push(`GV ${n.giao_vien} ${ex?.so_hv ? `đã có ${ex.so_hv} HV trong lớp, ` : ""}chỉ nhận tối đa ${HV_MOI_GV} học viên (đang chọn thêm ${n.ids.length})`);
    }
  }
  if (loi.length) throw httpError(400, loi.join("; "));

  // Kiểm tra đủ điều kiện / đúng hạng / sức chứa + đưa vào lớp
  await xepLop.themVaoLop(lop.id, tatCa, nguoi, { oto: true });

  await trongGiaoDich(async (tx, log) => {
    let stt = daCo.recordset.reduce((m, x) => Math.max(m, x.stt), 0);
    for (const n of nhom) {
      let nhomId = n.nhomCu?.id;
      if (nhomId) {
        await new mssql.Request(tx).input("id", mssql.Int, nhomId).input("xe", mssql.NVarChar(50), n.xe).input("xb", mssql.NVarChar(50), n.xe_b1)
          .query(`UPDATE ${NHOM_TABLE} SET xe = @xe, xe_b1 = @xb WHERE id = @id`);
      } else {
        const r = await new mssql.Request(tx).input("lop", mssql.Int, lop.id).input("stt", mssql.Int, ++stt)
          .input("gv", mssql.NVarChar(255), n.giao_vien).input("xe", mssql.NVarChar(50), n.xe).input("xb", mssql.NVarChar(50), n.xe_b1)
          .query(`INSERT INTO ${NHOM_TABLE} (lop_id, stt, giao_vien, xe, xe_b1) OUTPUT INSERTED.id VALUES (@lop, @stt, @gv, @xe, @xb)`);
        nhomId = r.recordset[0].id;
      }
      const q = new mssql.Request(tx).input("n", mssql.Int, nhomId).input("lop", mssql.Int, lop.id);
      n.ids.forEach((v, i) => q.input(`i${i}`, mssql.Int, v));
      await q.query(`UPDATE ${TABLE} SET nhom_id = @n WHERE lop_id = @lop AND id IN (${n.ids.map((_, i) => `@i${i}`).join(",")})`);
      const xeTxt = [n.xe, n.xe_b1].filter(Boolean).join(" + ");
      for (const hvId of n.ids) await log(hvId, "ghep_gv_xe", `Giáo viên ${n.giao_vien}${xeTxt ? ` – xe ${xeTxt}` : ""}`, nguoi);
    }
  });
  return xepLop.chiTietLop(lop.id);
}

/** Xe mặc định theo setup GV: lớp B1 dùng xe B1; lớp B2 / C1 dùng xe chính + xe B1 đi kèm */
const xeMacDinh = (g, hang) => (String(hang || "").toUpperCase() === "B1"
  ? { xe: g?.xe_b1 || null, xe_b1: null }
  : { xe: g?.xe_chinh || null, xe_b1: canXeB1(hang) ? g?.xe_b1 || null : null });

async function layNhomLop(pool, lopId) {
  const r = await pool.request().input("lop", mssql.Int, lopId).query(`
    SELECT n.id, n.stt, n.giao_vien, n.xe, n.xe_b1, (SELECT COUNT(*) FROM ${TABLE} h WITH (NOLOCK) WHERE h.nhom_id = n.id) AS so_hv
    FROM ${NHOM_TABLE} n WITH (NOLOCK) WHERE n.lop_id = @lop ORDER BY n.stt`);
  return r.recordset;
}

/** Xoá nhóm rỗng + đánh số lại 1..n (lớp dự kiến) */
async function donNhom(tx, lopId) {
  await new mssql.Request(tx).input("lop", mssql.Int, lopId).query(`
    DELETE n FROM ${NHOM_TABLE} n WHERE n.lop_id = @lop AND NOT EXISTS (SELECT 1 FROM ${TABLE} h WHERE h.nhom_id = n.id);
    WITH x AS (SELECT id, ROW_NUMBER() OVER (ORDER BY stt, id) AS rn FROM ${NHOM_TABLE} WHERE lop_id = @lop)
    UPDATE n SET stt = x.rn FROM ${NHOM_TABLE} n JOIN x ON x.id = n.id;`);
}

/**
 * Kiểm tra & xác nhận danh sách học viên lớp ô tô: tổng quát, phân công theo GV, các cảnh báo
 * (trùng lớp, trùng lịch GV / xe, phân công đủ GV – xe, hồ sơ thiếu thông tin, GV thiếu học viên, xe hết hạn GPXTL).
 */
async function kiemTraLop(lopId) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await layLop(pool, lopId);
  const r = await pool.request().input("id", mssql.Int, lop.id).query(`
    SELECT h.id, h.ma_ho_so, h.ho_ten, CONVERT(varchar(10), h.ngay_sinh, 23) AS ngay_sinh, h.cccd, h.dien_thoai, h.dia_chi, h.hang,
      h.dau_moi, h.nhom_id, n.stt AS nhom_stt, n.giao_vien, n.xe, n.xe_b1, CONVERT(varchar(19), h.xep_lop_at, 120) AS xep_lop_at
    FROM ${TABLE} h WITH (NOLOCK) LEFT JOIN ${NHOM_TABLE} n WITH (NOLOCK) ON n.id = h.nhom_id
    WHERE h.lop_id = @id ORDER BY ISNULL(n.stt, 9999), h.xep_lop_at, h.id;

    -- cùng CCCD đang ở lớp khác
    SELECT h.cccd, l.hang, l.khoa FROM ${TABLE} h WITH (NOLOCK) JOIN ${LOP_TABLE} l WITH (NOLOCK) ON l.id = h.lop_id
    WHERE h.lop_id <> @id AND h.bo_hoc_at IS NULL AND h.cccd IS NOT NULL
      AND h.cccd IN (SELECT cccd FROM ${TABLE} WITH (NOLOCK) WHERE lop_id = @id AND cccd IS NOT NULL);

    -- nhóm GV – xe của lớp khác chưa kết thúc
    SELECT n.giao_vien, n.xe, n.xe_b1, l.hang, l.khoa, CONVERT(varchar(10), l.ngay_khai_giang, 23) AS bd, CONVERT(varchar(10), l.ngay_ket_thuc, 23) AS kt
    FROM ${NHOM_TABLE} n WITH (NOLOCK) JOIN ${LOP_TABLE} l WITH (NOLOCK) ON l.id = n.lop_id
    WHERE n.lop_id <> @id AND (l.trang_thai = 'du_kien' OR l.ngay_ket_thuc IS NULL OR l.ngay_ket_thuc >= CAST(GETDATE() AS date))
      AND EXISTS (SELECT 1 FROM ${TABLE} h WITH (NOLOCK) WHERE h.nhom_id = n.id);

    SELECT bien_so_xe, CONVERT(varchar(10), ngay_het_han_gpxtl, 23) AS het_han FROM ${XE_TABLE} WITH (NOLOCK);`);
  const hv = r.recordsets[0];
  const nhom = await layNhomLop(pool, lop.id);
  const canB1 = canXeB1(lop.hang);

  // 1. Trùng lớp
  const trungLop = [];
  const demCccd = new Map();
  hv.forEach((h) => h.cccd && demCccd.set(h.cccd, [...(demCccd.get(h.cccd) || []), h.ho_ten]));
  for (const [cccd, ten] of demCccd) if (ten.length > 1) trungLop.push(`CCCD ${cccd} trùng ${ten.length} lần trong lớp (${ten.join(", ")})`);
  for (const x of r.recordsets[1]) {
    const h = hv.find((y) => y.cccd === x.cccd);
    trungLop.push(`${h?.ho_ten || x.cccd} đang ở lớp ${x.hang} - ${x.khoa}`);
  }

  // 2. Trùng lịch GV / xe với lớp khác (thời gian giao nhau)
  const bd = lop.ngay_khai_giang || "0000-00-00";
  const kt = lop.ngay_ket_thuc || "9999-12-31";
  const trungLich = [];
  for (const k of r.recordsets[2]) {
    if (!((k.bd || "0000-00-00") <= kt && (k.kt || "9999-12-31") >= bd)) continue;
    for (const n of nhom) {
      if (!n.so_hv) continue;
      if (n.giao_vien && k.giao_vien && khoaTen(n.giao_vien) === khoaTen(k.giao_vien)) trungLich.push(`GV ${n.giao_vien} đang dạy lớp ${k.hang} - ${k.khoa}`);
      for (const xe of [n.xe, n.xe_b1].filter(Boolean)) {
        if ([k.xe, k.xe_b1].some((y) => y && chuanBienSo(y) === chuanBienSo(xe))) trungLich.push(`Xe ${xe} (GV ${n.giao_vien}) đang dùng cho lớp ${k.hang} - ${k.khoa}`);
      }
    }
  }

  // 3. Phân công đủ GV – xe
  const chuaGv = hv.filter((h) => !h.nhom_id || !h.giao_vien);
  const thieuXe = nhom.filter((n) => n.so_hv && (!n.xe || (canB1 && !n.xe_b1)));
  const phanCong = [
    ...(chuaGv.length ? [`${chuaGv.length} học viên chưa có giáo viên (${chuaGv.slice(0, 5).map((h) => h.ho_ten).join(", ")}${chuaGv.length > 5 ? "…" : ""})`] : []),
    ...thieuXe.map((n) => `GV ${n.giao_vien} chưa đủ xe (${!n.xe ? "xe tập lái" : "xe BSTĐ"})`),
  ];

  // 4. Hồ sơ thiếu thông tin bắt buộc
  const BAT_BUOC = [["ngay_sinh", "ngày sinh"], ["cccd", "CCCD"], ["dia_chi", "địa chỉ"]];
  const thieuTt = hv.map((h) => ({ h, thieu: BAT_BUOC.filter(([k]) => !String(h[k] || "").trim()).map(([, t]) => t) }))
    .filter((x) => x.thieu.length).map((x) => `${x.h.ho_ten} (${x.h.ma_ho_so || x.h.id}): thiếu ${x.thieu.join(", ")}`);

  // 5. GV chưa đủ 5 học viên
  const thieuHv = nhom.filter((n) => n.so_hv > 0 && n.so_hv < HV_MOI_GV).map((n) => `GV ${n.giao_vien || "—"} mới có ${n.so_hv}/${HV_MOI_GV} học viên`);

  // 6. Xe hết hạn GPXTL trước ngày khai giảng (hoặc hôm nay)
  const hh = new Map(r.recordsets[3].map((x) => [chuanBienSo(x.bien_so_xe), x.het_han]));
  const moc = lop.ngay_khai_giang || new Date().toISOString().slice(0, 10);
  const xeHetHan = [];
  for (const n of nhom) {
    for (const xe of [n.xe, n.xe_b1].filter(Boolean)) {
      const k = chuanBienSo(xe);
      if (!hh.has(k)) xeHetHan.push(`Xe ${xe} (GV ${n.giao_vien}) không có trong Danh sách xe`);
      else if (hh.get(k) && hh.get(k) < moc) xeHetHan.push(`Xe ${xe} (GV ${n.giao_vien}) hết hạn GPXTL ${hh.get(k).split("-").reverse().join("/")}`);
    }
  }

  const muc = (key, okText, loiText, ds, chan = false) => ({ key, ok: !ds.length, text: ds.length ? loiText : okText, chi_tiet: [...new Set(ds)], chan });
  const kiemTra = [
    muc("trung_lop", "Không có học viên trùng lớp", "Có học viên trùng lớp", trungLop),
    muc("trung_lich", "Giáo viên và xe không bị trùng lịch", "Giáo viên / xe bị trùng lịch", trungLich),
    muc("phan_cong", "Đã phân công đủ giáo viên và xe", "Chưa phân công đủ giáo viên và xe", phanCong, true),
    muc("thieu_tt", "Không có hồ sơ thiếu thông tin bắt buộc", "Có hồ sơ thiếu thông tin bắt buộc", thieuTt),
    muc("du_hv", `Mỗi giáo viên đủ ${HV_MOI_GV} học viên`, `Giáo viên chưa đủ ${HV_MOI_GV} học viên`, thieuHv),
    muc("xe_han", "Xe tập lái còn hạn giấy phép", "Xe hết hạn / không có trong danh sách xe", xeHetHan),
  ];
  if (!hv.length) kiemTra.unshift({ key: "rong", ok: false, text: "Lớp chưa có học viên", chi_tiet: [], chan: true });
  const gv = new Set(nhom.filter((n) => n.so_hv && n.giao_vien).map((n) => khoaTen(n.giao_vien)));
  const xeTl = new Set(nhom.filter((n) => n.so_hv && n.xe).map((n) => chuanBienSo(n.xe)));
  const xeB1 = new Set(nhom.filter((n) => n.so_hv && n.xe_b1).map((n) => chuanBienSo(n.xe_b1)));
  return {
    lop,
    hoc_vien: hv,
    nhom: nhom.filter((n) => n.so_hv),
    tong: { hoc_vien: hv.length, giao_vien: gv.size, xe_tap_lai: xeTl.size, xe_bstd: xeB1.size, xe: xeTl.size + xeB1.size },
    kiem_tra: kiemTra,
    chan_chuyen: kiemTra.some((k) => k.chan && !k.ok),
  };
}

/** Chỉnh sửa phân công: chuyển các HV (đã trong lớp) sang GV khác — tối đa 5 HV / GV; xe mặc định theo setup GV */
async function phanCong(lopId, body = {}, nguoi = null) {
  await ensureTables();
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean))];
  if (!ids.length) throw httpError(400, "Chưa chọn học viên");
  const gvTen = chuoi(String(body.giao_vien || "").replace(/\s+/g, " "));
  if (!gvTen) throw httpError(400, "Chọn giáo viên");
  const pool = await connectSQL();
  const lop = await layLop(pool, lopId);
  canDuKien(lop);
  const q = pool.request().input("lop", mssql.Int, lop.id);
  ids.forEach((v, i) => q.input(`i${i}`, mssql.Int, v));
  const hv = await q.query(`SELECT id, ho_ten, nhom_id FROM ${TABLE} WITH (NOLOCK) WHERE lop_id = @lop AND id IN (${ids.map((_, i) => `@i${i}`).join(",")})`);
  if (hv.recordset.length !== ids.length) throw httpError(400, "Có học viên không thuộc lớp này");

  const nhom = await layNhomLop(pool, lop.id);
  const cu = nhom.find((n) => khoaTen(n.giao_vien) === khoaTen(gvTen));
  const daTrong = cu ? hv.recordset.filter((h) => h.nhom_id === cu.id).length : 0;
  const tong = (cu?.so_hv || 0) - daTrong + ids.length;
  if (tong > HV_MOI_GV) throw httpError(400, `GV ${gvTen} ${cu?.so_hv ? `đã có ${cu.so_hv} HV, ` : ""}chỉ nhận tối đa ${HV_MOI_GV} học viên`);
  let xe = chuoi(body.xe, 50) || cu?.xe || null;
  let xeB1 = chuoi(body.xe_b1, 50) || cu?.xe_b1 || null;
  if (!cu && (!xe || (canXeB1(lop.hang) && !xeB1))) {
    const g = await pool.request().input("ten", mssql.NVarChar(255), gvTen).query(`SELECT TOP 1 xe_chinh, xe_b1 FROM ${GV_XE_TABLE} WHERE giao_vien = @ten`);
    const md = xeMacDinh(g.recordset[0], lop.hang);
    xe = xe || md.xe;
    xeB1 = xeB1 || md.xe_b1;
  }

  await trongGiaoDich(async (tx, log) => {
    let nhomId = cu?.id;
    if (nhomId) {
      await new mssql.Request(tx).input("id", mssql.Int, nhomId).input("xe", mssql.NVarChar(50), xe).input("xb", mssql.NVarChar(50), xeB1)
        .query(`UPDATE ${NHOM_TABLE} SET xe = @xe, xe_b1 = @xb WHERE id = @id`);
    } else {
      const stt = nhom.reduce((m, n) => Math.max(m, n.stt), 0) + 1;
      const x = await new mssql.Request(tx).input("lop", mssql.Int, lop.id).input("stt", mssql.Int, stt)
        .input("gv", mssql.NVarChar(255), gvTen).input("xe", mssql.NVarChar(50), xe).input("xb", mssql.NVarChar(50), xeB1)
        .query(`INSERT INTO ${NHOM_TABLE} (lop_id, stt, giao_vien, xe, xe_b1) OUTPUT INSERTED.id VALUES (@lop, @stt, @gv, @xe, @xb)`);
      nhomId = x.recordset[0].id;
    }
    const u = new mssql.Request(tx).input("n", mssql.Int, nhomId).input("lop", mssql.Int, lop.id);
    ids.forEach((v, i) => u.input(`i${i}`, mssql.Int, v));
    await u.query(`UPDATE ${TABLE} SET nhom_id = @n WHERE lop_id = @lop AND id IN (${ids.map((_, i) => `@i${i}`).join(",")})`);
    await donNhom(tx, lop.id);
    for (const h of hv.recordset) await log(h.id, "ghep_gv_xe", `Đổi phân công: giáo viên ${gvTen}${xe ? ` – xe ${[xe, xeB1].filter(Boolean).join(" + ")}` : ""}`, nguoi);
  });
  return kiemTraLop(lop.id);
}

/** Đổi xe của 1 nhóm GV trong lớp */
async function suaXeNhom(lopId, nhomId, body = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const lop = await layLop(pool, lopId);
  canDuKien(lop);
  const xe = chuoi(body.xe, 50);
  const xeB1 = canXeB1(lop.hang) ? chuoi(body.xe_b1, 50) : null;
  if (!xe) throw httpError(400, "Chọn xe tập lái");
  if (canXeB1(lop.hang) && !xeB1) throw httpError(400, "Chọn xe B1 (số tự động) đi kèm");
  const r = await pool.request().input("id", mssql.Int, Number(nhomId)).input("lop", mssql.Int, lop.id)
    .input("xe", mssql.NVarChar(50), xe).input("xb", mssql.NVarChar(50), xeB1)
    .query(`UPDATE ${NHOM_TABLE} SET xe = @xe, xe_b1 = @xb WHERE id = @id AND lop_id = @lop; SELECT @@ROWCOUNT AS n`);
  if (!r.recordset[0].n) throw httpError(404, "Không tìm thấy nhóm giáo viên");
  return kiemTraLop(lop.id);
}

module.exports = { danhSachXe, danhSachGiaoVien, luuGiaoVien, xoaGiaoVien, themVaoLopOto, kiemTraLop, phanCong, suaXeNhom, chuanBienSo, HV_MOI_GV };
