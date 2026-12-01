"use strict";
/**
 * Chuyển ảnh chân dung tiếp sinh đang lưu base64 trong DB ra ổ đĩa (TS_IMG_DIR, mặc định D:\ts-img)
 * theo tháng tạo hồ sơ. Chạy: node scripts/chuyenAnhTiepSinhRaO.js
 */
require("dotenv").config();
const mssql = require("mssql");
const connectSQL = require("../src/configs/sql");
const { luuAnh, ROOT } = require("../src/helpers/anhTiepSinh.helper");

(async () => {
  const pool = await connectSQL();
  const ids = (await pool.request().query(
    "SELECT id FROM ho_so_tiep_sinh WHERE anh_chan_dung LIKE 'data:image/%' ORDER BY id",
  )).recordset.map((r) => r.id);
  console.log(`Có ${ids.length} ảnh cần chuyển ra ${ROOT}`);
  let ok = 0;
  for (const id of ids) {
    const hs = (await pool.request().input("id", mssql.Int, id).query(
      "SELECT id, ma_ho_so, hang, khoa_hoc, created_at, anh_chan_dung FROM ho_so_tiep_sinh WHERE id = @id",
    )).recordset[0];
    try {
      const v = await luuAnh(hs, hs.anh_chan_dung, new Date(hs.created_at));
      await pool.request().input("id", mssql.Int, id).input("anh", mssql.VarChar(mssql.MAX), v)
        .query("UPDATE ho_so_tiep_sinh SET anh_chan_dung = @anh WHERE id = @id");
      ok++;
    } catch (e) {
      console.error(`Lỗi hồ sơ ${hs.ma_ho_so || id}: ${e.message}`);
    }
  }
  console.log(`Xong: ${ok}/${ids.length}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
