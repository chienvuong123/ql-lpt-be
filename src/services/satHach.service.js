const connectSQL = require("../configs/sql");
const sql = require("mssql");
const repository = require("../repositories/satHach.repository");
const Parser = require("../utils/satHachXmlParser");
const { jp2ToJpeg, isJp2 } = require("../utils/jp2.util");

const { COT_DIEM } = repository;

const TRANG_THAI = {
  DAT: "DAT",
  TRUOT: "TRUOT",
  CHUA_THI: "CHUA_THI", // phần phải thi nhưng chưa có điểm / vắng (-1)
  DUNG_THI: "DUNG_THI", // phần chưa thi vì đã trượt phần khác
  KHONG_THI: "KHONG_THI", // phần không nằm trong nội dung sát hạch của thí sinh
  BAO_LUU: "BAO_LUU", // phần không phải thi vì đã đạt ở kỳ trước (cùng CCCD)
  CHUA_HOAN_THANH: "CHUA_HOAN_THANH", // kết quả chung: chưa trượt phần nào nhưng còn phần chưa thi
};

// NOI_DUNG_SH trong file danh sách → các phần phải thi.
// Suy ra từ dữ liệu kỳ 3050362036 (07/07/2026): thí sinh có điểm phần nào trong 3 file kết quả.
const NOI_DUNG_SH = {
  2: { parts: ["L"], ten: "Lý thuyết" },
  3: { parts: ["L", "H"], ten: "Lý thuyết + Sa hình" },
  4: { parts: ["L", "H", "D"], ten: "Lý thuyết + Sa hình + Đường trường" },
  5: { parts: ["H", "D"], ten: "Sa hình + Đường trường" },
  6: { parts: ["D"], ten: "Đường trường" },
  7: { parts: ["H"], ten: "Sa hình" },
  8: { parts: ["H"], ten: "Sa hình" },
  11: { parts: ["L", "H", "D"], ten: "Thi mới (LT + Sa hình + Đường trường)" },
  18: { parts: ["L", "D"], ten: "Lý thuyết + Đường trường" },
};

// Điểm đạt mặc định khi file không ghi điểm chuẩn.
// Đường trường (và sa hình mô tô): DIEM_CHUAN trong file là thang điểm (100), điểm đạt là 80.
// Sa hình ô tô thì file ghi đúng điểm đạt (80).
const DIEM_DAT_MAC_DINH = { M: 35, H: 80, D: 80 };

const nguongDat = (p, chuan) => {
  if (p === "D" || p === "H") return chuan != null && chuan < 100 ? chuan : DIEM_DAT_MAC_DINH[p];
  return chuan ?? DIEM_DAT_MAC_DINH[p] ?? null;
};

const coDiem = (diem) => diem != null && diem >= 0;

const danhGiaPhan = (p, diem, chuan) => {
  if (!coDiem(diem)) return TRANG_THAI.CHUA_THI;
  const nguong = nguongDat(p, chuan);
  if (nguong == null) return TRANG_THAI.CHUA_THI;
  return diem >= nguong ? TRANG_THAI.DAT : TRANG_THAI.TRUOT;
};

// Hạng mô tô trong file danh sách có hậu tố "m" (Am, A1m) → hiển thị A, A1
const hienThiHang = (hang) => (hang == null ? hang : String(hang).trim().replace(/^(A\S*?)m$/, "$1"));

// Gắn trạng thái từng phần + kết quả chung cho 1 dòng thí sinh
const danhGiaThiSinh = (raw) => {
  const row = { ...raw, hang_gplx: hienThiHang(raw.hang_gplx) };
  const cauHinh = NOI_DUNG_SH[row.noi_dung_sh];
  // Mô phỏng chỉ tính khi có điểm thật (các kỳ hiện tại file trả -1 cho tất cả)
  const coDiemM = coDiem(row[COT_DIEM.M.diem]);
  let required = cauHinh ? [...cauHinh.parts] : ["L", "H", "D"].filter((p) => coDiem(row[COT_DIEM[p].diem]));
  if (coDiemM && !required.includes("M")) required = ["L", "M", "H", "D"].filter((p) => p === "M" || required.includes(p));

  const phan = {};
  for (const p of Object.keys(COT_DIEM)) {
    const diem = row[COT_DIEM[p].diem];
    const chuan = row[COT_DIEM[p].chuan];
    const batBuoc = required.includes(p);
    let trangThai = danhGiaPhan(p, diem, chuan);
    if (!batBuoc && trangThai === TRANG_THAI.CHUA_THI) trangThai = TRANG_THAI.KHONG_THI;
    phan[p] = {
      diem: coDiem(diem) ? diem : null,
      diem_dat: nguongDat(p, chuan),
      diem_toi_da: p === "D" ? chuan ?? 100 : null,
      bat_buoc: batBuoc,
      trang_thai: trangThai,
    };
  }

  let ketQua;
  if (Object.values(phan).some((x) => x.trang_thai === TRANG_THAI.TRUOT)) {
    ketQua = TRANG_THAI.TRUOT;
    // Trượt phần trước thì không được thi các phần sau
    for (const x of Object.values(phan)) {
      if (x.trang_thai === TRANG_THAI.CHUA_THI) x.trang_thai = TRANG_THAI.DUNG_THI;
    }
  } else if (required.length > 0 && required.every((p) => phan[p].trang_thai === TRANG_THAI.DAT)) ketQua = TRANG_THAI.DAT;
  else ketQua = TRANG_THAI.CHUA_HOAN_THANH;

  return {
    ...row,
    noi_dung_sh_ten: cauHinh?.ten || (row.noi_dung_sh != null ? `Nội dung ${row.noi_dung_sh}` : null),
    phan_thi: required,
    ly_thuyet: phan.L,
    mo_phong: phan.M,
    sa_hinh: phan.H,
    duong_truong: phan.D,
    ket_qua: ketQua,
  };
};

const PHAN_KEYS = ["ly_thuyet", "mo_phong", "sa_hinh", "duong_truong"];

/**
 * Thi lại: phần đã ĐẠT ở kỳ trước (cùng CCCD, trong vòng 1 năm) → các kỳ sau bảo lưu kết quả đạt,
 * kể cả khi kỳ sau vẫn xếp phần đó vào nội dung (hiện "Chưa thi" / "Dừng thi") hoặc không xếp (không thi).
 * Phần thi lại có điểm ở kỳ này (đạt / trượt) giữ nguyên. Sau đó tính lại kết quả chung.
 * lichSuTheoCmt: Map CCCD → các lần thi đã đánh giá, kỳ mới nhất trước.
 */
const BAO_LUU_NGAY = 365;
const CO_THE_BAO_LUU = [TRANG_THAI.KHONG_THI, TRANG_THAI.CHUA_THI, TRANG_THAI.DUNG_THI];
const soNgay = (a, b) => (new Date(a) - new Date(b)) / 86400000;

const ganBaoLuu = (row, ngaySh, lichSuTheoCmt) => {
  const lichSu = (lichSuTheoCmt.get(khoaLichSu(row)) || []).filter((h) => h.ma_ky_sh !== row.ma_ky_sh && h.ngay_sh < ngaySh);
  if (lichSu.length === 0) return row;
  const kq = { ...row };
  let coBaoLuu = false;
  for (const key of PHAN_KEYS) {
    if (!kq[key] || !CO_THE_BAO_LUU.includes(kq[key].trang_thai)) continue;
    const truoc = lichSu.find((h) => h[key]?.trang_thai === TRANG_THAI.DAT && (!ngaySh || !h.ngay_sh || soNgay(ngaySh, h.ngay_sh) <= BAO_LUU_NGAY));
    if (!truoc) continue;
    coBaoLuu = true;
    kq[key] = {
      ...kq[key],
      trang_thai: TRANG_THAI.BAO_LUU,
      dat_truoc: { ma_ky_sh: truoc.ma_ky_sh, ten_ky_sh: truoc.ten_ky_sh, ngay_sh: truoc.ngay_sh, diem: truoc[key].diem },
    };
  }
  if (!coBaoLuu) return kq;
  // Kết quả chung: trượt phần nào -> Trượt; mọi phần phải thi đều Đạt / Bảo lưu -> Đạt; còn lại chưa hoàn thành
  const ds = PHAN_KEYS.map((k) => kq[k]).filter(Boolean);
  const canXet = ds.filter((x) => x.bat_buoc || x.trang_thai === TRANG_THAI.BAO_LUU);
  if (ds.some((x) => x.trang_thai === TRANG_THAI.TRUOT)) kq.ket_qua = TRANG_THAI.TRUOT;
  else if (canXet.length && canXet.every((x) => [TRANG_THAI.DAT, TRANG_THAI.BAO_LUU].includes(x.trang_thai))) kq.ket_qua = TRANG_THAI.DAT;
  else kq.ket_qua = TRANG_THAI.CHUA_HOAN_THANH;
  return kq;
};

// Lịch sử / bảo lưu tách theo loại xe: cùng CCCD nhưng thi mô tô và ô tô là 2 hồ sơ khác nhau
const loaiXe = (hang) => (/^\s*A/i.test(String(hang || "")) ? "moto" : "oto");
const khoaLichSu = (r) => `${r.so_cmt}|${loaiXe(r.hang_gplx)}`;

const nhomTheoCmt = (rows) => {
  const map = new Map();
  for (const r of rows) {
    if (!r.so_cmt) continue;
    const k = khoaLichSu(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
};

const thongKe = (rows) => {
  const tk = {
    tong: rows.length,
    dat: 0,
    truot: 0,
    chua_hoan_thanh: 0,
    phan: {},
    theo_hang: {},
  };
  for (const key of PHAN_KEYS) {
    tk.phan[key] = { tong: 0, dat: 0, truot: 0, chua_thi: 0, ty_le_dat: null };
  }

  for (const r of rows) {
    if (r.ket_qua === TRANG_THAI.DAT) tk.dat++;
    else if (r.ket_qua === TRANG_THAI.TRUOT) tk.truot++;
    else tk.chua_hoan_thanh++;

    const hang = r.hang_gplx || "Khác";
    tk.theo_hang[hang] = tk.theo_hang[hang] || { tong: 0, dat: 0, truot: 0, chua_hoan_thanh: 0 };
    tk.theo_hang[hang].tong++;
    if (r.ket_qua === TRANG_THAI.DAT) tk.theo_hang[hang].dat++;
    else if (r.ket_qua === TRANG_THAI.TRUOT) tk.theo_hang[hang].truot++;
    else tk.theo_hang[hang].chua_hoan_thanh++;

    for (const key of Object.keys(tk.phan)) {
      const p = r[key];
      if ([TRANG_THAI.KHONG_THI, TRANG_THAI.DUNG_THI, TRANG_THAI.BAO_LUU].includes(p.trang_thai)) continue;
      const s = tk.phan[key];
      s.tong++;
      if (p.trang_thai === TRANG_THAI.DAT) s.dat++;
      else if (p.trang_thai === TRANG_THAI.TRUOT) s.truot++;
      else s.chua_thi++;
    }
  }

  for (const s of Object.values(tk.phan)) {
    const daThi = s.dat + s.truot;
    s.ty_le_dat = daThi > 0 ? Math.round((s.dat / daThi) * 1000) / 10 : null;
  }
  return tk;
};

const LOAI_FILE_THEO_PHAN = { L: "ly_thuyet", M: "mo_phong", H: "sa_hinh", D: "duong_truong" };

/**
 * Import 1..n file XML của ngày thi. Mỗi file tự nhận diện loại:
 * danh sách (<SAT_HACH>) hoặc kết quả lý thuyết / sa hình / đường trường (<DULIEU_SATHACH>).
 * File danh sách được ghi trước để thông tin cá nhân lấy từ nguồn chuẩn.
 */
const docFiles = async (files) => {
  const parsed = [];
  for (const f of files) {
    const tenFile = Buffer.from(f.originalname, "latin1").toString("utf8");
    try {
      const data = await Parser.parseBuffer(f.buffer);
      parsed.push({ tenFile, ...data });
    } catch (err) {
      parsed.push({ tenFile, error: err.message });
    }
  }
  return parsed;
};

// "K26LPTAA130_20261121.xml" → "2026-11-21"
const ngayTuTenFile = (ten) => {
  const m = String(ten || "").match(/(?:^|[^\d])(20\d{2})(\d{2})(\d{2})(?!\d)/);
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.getUTCDate() !== Number(m[3]) ? null : `${m[1]}-${m[2]}-${m[3]}`;
};

const ngayIso = (v) => (v ? (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)) : null);

/**
 * Đọc thử các file (không ghi DB) để hỏi lại ngày thi trước khi import.
 * Ngày đề xuất cho mỗi kỳ: ngày sát hạch trong file danh sách (file tổng) → ngày đã lưu → ngày trong tên file.
 */
const xemTruocImport = async (files) => {
  await repository.createTableIfNotExists();
  const parsed = await docFiles(files);
  const kyMap = new Map();
  const loi = [];
  for (const file of parsed) {
    if (file.error) {
      loi.push({ ten_file: file.tenFile, loi: file.error });
      continue;
    }
    const isDanhSach = file.type === Parser.FILE_TYPE.DANH_SACH;
    const loai = isDanhSach ? ["danh_sach"] : file.parts.map((p) => LOAI_FILE_THEO_PHAN[p]);
    const theoKy = new Map();
    for (const r of file.records) {
      if (!theoKy.has(r.ma_ky_sh)) theoKy.set(r.ma_ky_sh, []);
      theoKy.get(r.ma_ky_sh).push(r);
    }
    for (const [maKy, recs] of theoKy) {
      if (!kyMap.has(maKy)) kyMap.set(maKy, { ma_ky_sh: maKy, ten_ky_sh: null, ngay_file_tong: null, ngay_ten_file: null, files: [], ma_dk: new Set(), moto: new Set() });
      const k = kyMap.get(maKy);
      if (maKy === file.ky?.ma_ky_sh) {
        k.ten_ky_sh = k.ten_ky_sh || file.ky.ten_ky_sh || null;
        if (isDanhSach && file.ky.ngay_sh) k.ngay_file_tong = file.ky.ngay_sh;
      }
      k.ngay_ten_file = k.ngay_ten_file || ngayTuTenFile(file.tenFile);
      k.files.push({ ten_file: file.tenFile, loai, so_thi_sinh: recs.length });
      for (const r of recs) {
        k.ma_dk.add(r.ma_dk);
        if (laMoto(r.hang_gplx)) k.moto.add(r.ma_dk);
      }
    }
  }

  const ky = [];
  for (const k of kyMap.values()) {
    const daCo = await repository.getKy(k.ma_ky_sh);
    const ngayDaLuu = ngayIso(daCo?.ngay_sh);
    ky.push({
      ma_ky_sh: k.ma_ky_sh,
      ten_ky_sh: k.ten_ky_sh || daCo?.ten_ky_sh || null,
      da_co: !!daCo,
      ngay_file_tong: k.ngay_file_tong,
      ngay_da_luu: ngayDaLuu,
      ngay_ten_file: k.ngay_ten_file,
      ngay_de_xuat: k.ngay_file_tong || ngayDaLuu || k.ngay_ten_file || null,
      nguon_ngay: k.ngay_file_tong ? "file_tong" : ngayDaLuu ? "da_luu" : k.ngay_ten_file ? "ten_file" : null,
      so_thi_sinh: k.ma_dk.size,
      so_moto: k.moto.size,
      files: k.files,
    });
  }
  return { ky, loi };
};

const importXml = async (files, { ngayThi, ngayTheoKy } = {}) => {
  await repository.createTableIfNotExists();

  const parsed = await docFiles(files);
  parsed.sort((a, b) => (a.type === Parser.FILE_TYPE.DANH_SACH ? -1 : 0) - (b.type === Parser.FILE_TYPE.DANH_SACH ? -1 : 0));

  const pool = await connectSQL();
  const ketQuaFile = [];
  const kySet = new Set();

  for (const file of parsed) {
    if (file.error) {
      ketQuaFile.push({ ten_file: file.tenFile, loai: null, loi: file.error });
      continue;
    }

    const isDanhSach = file.type === Parser.FILE_TYPE.DANH_SACH;
    const loai = isDanhSach ? ["danh_sach"] : file.parts.map((p) => LOAI_FILE_THEO_PHAN[p]);
    if (!isDanhSach && file.parts.length === 0) {
      ketQuaFile.push({ ten_file: file.tenFile, loai: null, loi: "File không có điểm phần thi nào" });
      continue;
    }

    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const kyTrongFile = [...new Set(file.records.map((r) => r.ma_ky_sh))];
      for (const maKy of kyTrongFile) {
        await repository.upsertKy(tx, {
          ...(maKy === file.ky.ma_ky_sh ? file.ky : {}),
          ma_ky_sh: maKy,
          // ngày thi chọn trên giao diện chỉ dùng khi kỳ chưa có ngày (chưa import file danh sách)
          ngay_sh_du_phong: ngayThi || null,
          // ngày người dùng đã xác nhận ở bước hỏi lại → ghi đè ngày của kỳ
          ngay_sh_chot: ngayTheoKy?.[maKy] || null,
        });
        for (const l of loai) await repository.markFileImported(tx, maKy, l, file.tenFile);
        kySet.add(maKy);
      }

      let inserted = 0;
      let updated = 0;
      for (const rec of file.records) {
        const action = await repository.upsertThiSinh(tx, rec, { overwriteBase: isDanhSach, parts: file.parts });
        if (action === "inserted") inserted++;
        else updated++;
      }
      await tx.commit();
      ketQuaFile.push({ ten_file: file.tenFile, loai, so_thi_sinh: file.records.length, inserted, updated, ma_ky_sh: kyTrongFile });
    } catch (err) {
      await tx.rollback().catch(() => { });
      ketQuaFile.push({ ten_file: file.tenFile, loai, loi: err.message });
    }
  }

  return { files: ketQuaFile, ma_ky_sh: [...kySet] };
};

// Mô tô: hạng A, A1, A2...; còn lại (B, B.01, B1, B2, C, C1, D...) là ô tô
const laMoto = (hang) => /^\s*A/i.test(String(hang || ""));
const theoLoai = (loai) => (r) => (loai === "moto" ? laMoto(r.hang_gplx) : loai === "oto" ? !laMoto(r.hang_gplx) : true);

// loai: "oto" | "moto" -> chỉ các kỳ có thí sinh loại đó, so_thi_sinh đếm theo loại
const getKyList = async (loai = null) => {
  await repository.createTableIfNotExists();
  const ds = await repository.getKyList();
  if (loai !== "oto" && loai !== "moto") return ds;
  return ds.filter((k) => k[`so_${loai}`] > 0).map((k) => ({ ...k, so_thi_sinh: k[`so_${loai}`] }));
};

const getKetQuaKy = async (maKySh, loai = null) => {
  await repository.createTableIfNotExists();
  const ky = await repository.getKy(maKySh);
  if (!ky) return null;
  const lichSuTheoCmt = nhomTheoCmt((await repository.getLichSuTruocKy(maKySh)).map(danhGiaThiSinh));
  const rows = (await repository.getThiSinhByKy([maKySh]))
    .map(danhGiaThiSinh)
    .map((r) => ganBaoLuu(r, ky.ngay_sh, lichSuTheoCmt))
    .filter(theoLoai(loai));
  return { ky, rows, thong_ke: thongKe(rows) };
};

// Tỷ lệ đạt từng phần thi qua các kỳ gần nhất (biểu đồ)
const getThongKeCacKy = async (limit = 5, denKy = null, loai = null) => {
  let kyList = await getKyList(loai);
  if (denKy) {
    const idx = kyList.findIndex((k) => k.ma_ky_sh === denKy);
    if (idx >= 0) kyList = kyList.slice(idx);
  }
  kyList = kyList.slice(0, limit);
  const rows = (await repository.getThiSinhByKy(kyList.map((k) => k.ma_ky_sh))).map(danhGiaThiSinh).filter(theoLoai(loai));
  return kyList
    .map((k) => {
      const tk = thongKe(rows.filter((r) => r.ma_ky_sh === k.ma_ky_sh));
      return {
        ma_ky_sh: k.ma_ky_sh,
        ten_ky_sh: k.ten_ky_sh,
        ngay_sh: k.ngay_sh,
        tong: tk.tong,
        dat: tk.dat,
        ly_thuyet: tk.phan.ly_thuyet.ty_le_dat,
        sa_hinh: tk.phan.sa_hinh.ty_le_dat,
        duong_truong: tk.phan.duong_truong.ty_le_dat,
      };
    })
    .reverse();
};

const getLichSu = async ({ soCmt, maDk, loai = null }) => {
  await repository.createTableIfNotExists();
  const rows = (await repository.getLichSu({ soCmt, maDk })).map(danhGiaThiSinh).filter(theoLoai(loai));
  const lichSuTheoCmt = nhomTheoCmt(rows);
  return rows.map((r) => ganBaoLuu(r, r.ngay_sh, lichSuTheoCmt));
};

const boDau = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();

/**
 * Tìm học viên trong tất cả các kỳ (cả ô tô và mô tô) theo tên / CCCD / SBD / mã đăng ký.
 * Kết quả có kèm bảo lưu (tính theo lịch sử cùng loại xe) và loại xe để mở đúng màn.
 */
const timKiemThiSinh = async (q, limit = 200) => {
  await repository.createTableIfNotExists();
  const kw = boDau(String(q || "").trim()).replace(/\s+/g, " ");
  if (kw.length < 2) return { tong: 0, rows: [] };
  const all = (await repository.getTatCaThiSinh()).map(danhGiaThiSinh);
  const sbd = /^\d+$/.test(kw) ? Number(kw) : null;
  const khop = all.filter(
    (r) =>
      boDau(r.ho_ten).includes(kw) ||
      (r.so_cmt || "").includes(kw) ||
      boDau(r.ma_dk).includes(kw) ||
      (sbd != null && kw.length <= 4 && r.so_bao_danh === sbd),
  );
  const lichSuTheoCmt = nhomTheoCmt(all);
  const rows = khop.slice(0, limit).map((r) => ({
    ...ganBaoLuu(r, r.ngay_sh, lichSuTheoCmt),
    loai: laMoto(r.hang_gplx) ? "moto" : "oto",
  }));
  return { tong: khop.length, rows };
};

// Trả ảnh JPEG; lần đầu chuyển từ JPEG 2000 rồi lưu lại để lần sau khỏi giải mã
const getAnh = async (maKySh, id) => {
  const row = await repository.getAnh(maKySh, id);
  if (!row) return null;
  if (row.anh_jpeg) return { buffer: row.anh_jpeg, contentType: "image/jpeg" };
  if (!row.anh_jp2) return null;
  if (!isJp2(row.anh_jp2)) return { buffer: row.anh_jp2, contentType: "image/jpeg" };

  const jpeg = await jp2ToJpeg(row.anh_jp2);
  await repository.saveAnhJpeg(row.id, jpeg);
  return { buffer: jpeg, contentType: "image/jpeg" };
};

module.exports = {
  TRANG_THAI,
  danhGiaThiSinh,
  thongKe,
  importXml,
  xemTruocImport,
  getKyList,
  getKetQuaKy,
  getThongKeCacKy,
  getLichSu,
  timKiemThiSinh,
  getAnh,
};
